/**
 * Control-plane MCP tools: the platform's own control surface, exposed as
 * agent-callable meta-MCP tools alongside the directory tools.
 *
 * These are the control plane eating its own dogfood — the same operations the
 * ops HTTP routes and the `control` CLI subtree drive, callable by any MCP
 * agent with a platform bearer/M2M token (the gateway's /mcp endpoint already
 * sits behind that auth).
 *
 * RESERVED ALIAS: `control` is the platform's control-surface alias and must
 * never be a fleet app name. The scaffold/provision/registry routes reject the
 * name `control` (see RESERVED_APP_NAME in ../reserved.ts).
 */
import { Auth } from "@vibevarium/auth";
import { McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Acl } from "../acl/index.ts";
import { AppProxy } from "./proxy.ts";
import { PlatformConfigService } from "../config/index.ts";
import { AppSecrets } from "../integrations/app-secrets.ts";
import { Integrations } from "../integrations/service.ts";
import { Events } from "../events/service.ts";
import { Directory, Discovery } from "../discovery/index.ts";
import { Provisioning, ProvisionSpec } from "../provisioning/index.ts";
import { Registry } from "../registry/index.ts";
import { RESERVED_APP_NAME } from "../reserved.ts";
import {
  queryAppErrors,
  queryAppLogs,
  queryControlPlaneErrors,
  queryControlPlaneLogs,
  queryTrace,
  TelemetryProvider,
  TelemetryRelayCache,
  type TelemetryAccessDeps,
} from "../telemetry/index.ts";
import {
  canCallerAccessApp,
  DIRECTORY_LIST_APPS,
  isCallerAppAdmin,
  isCallerSuperadmin,
  resolveCallerAccess,
  syncGatewayTools,
} from "./tools.ts";

export const CONTROL_LIST_APPS = "control_list_apps";
export const CONTROL_LIST_PREVIEWS = "control_list_previews";
export const CONTROL_PROVISION_APP = "control_provision_app";
export const CONTROL_DELETE_APP = "control_delete_app";
export const CONTROL_JOB_STATUS = "control_job_status";
export const CONTROL_APP_HISTORY = "control_app_history";
export const CONTROL_PREVIEWS = "control_previews";
export const CONTROL_GET_ACL = "control_get_acl";
export const CONTROL_APP_LOGS = "control_app_logs";
export const CONTROL_APP_ERRORS = "control_app_errors";
export const CONTROL_TRACE = "control_trace";
export const CONTROL_PLATFORM_LOGS = "control_platform_logs";
export const CONTROL_PROVISIONING_OPTIONS = "control_provisioning_options";
export const CONTROL_PROVISIONING_REQUIREMENTS = "control_provisioning_requirements";
export const CONTROL_DISCOVER = "control_discover";
export const CONTROL_GET_APP_SETTINGS = "control_get_app_settings";
export const CONTROL_UPDATE_APP_SETTINGS = "control_update_app_settings";
export const CONTROL_EVENT_SOURCES = "control_event_sources";
export const CONTROL_EVENT_SUBSCRIPTIONS = "control_event_subscriptions";
export const CONTROL_EVENT_SUBSCRIBE = "control_event_subscribe";
export const CONTROL_EVENT_DELIVERIES = "control_event_deliveries";
export const CONTROL_SECRET_NAMES = "control_secret_names";
export const CONTROL_INTEGRATIONS = "control_integrations";
export const CONTROL_INTEGRATION_GRANTS = "control_integration_grants";
export const CONTROL_INTEGRATION_AUDIT = "control_integration_audit";
export const CONTROL_PLATFORM_ERRORS = "control_platform_errors";
export const CONTROL_TELEMETRY_STATUS = "control_telemetry_status";

/** Control tools are always visible (they are not per-app directory rows). */
export const controlToolNames = new Set([
  CONTROL_LIST_APPS,
  CONTROL_LIST_PREVIEWS,
  CONTROL_PROVISION_APP,
  CONTROL_DELETE_APP,
  CONTROL_JOB_STATUS,
  CONTROL_APP_HISTORY,
  CONTROL_PREVIEWS,
  CONTROL_GET_ACL,
  CONTROL_APP_LOGS,
  CONTROL_APP_ERRORS,
  CONTROL_TRACE,
  CONTROL_PLATFORM_LOGS,
  CONTROL_PROVISIONING_OPTIONS,
  CONTROL_PROVISIONING_REQUIREMENTS,
  CONTROL_DISCOVER,
  CONTROL_GET_APP_SETTINGS,
  CONTROL_UPDATE_APP_SETTINGS,
  CONTROL_EVENT_SOURCES,
  CONTROL_EVENT_SUBSCRIPTIONS,
  CONTROL_EVENT_SUBSCRIBE,
  CONTROL_EVENT_DELIVERIES,
  CONTROL_SECRET_NAMES,
  CONTROL_INTEGRATIONS,
  CONTROL_INTEGRATION_GRANTS,
  CONTROL_INTEGRATION_AUDIT,
  CONTROL_PLATFORM_ERRORS,
  CONTROL_TELEMETRY_STATUS,
]);

const jsonResult = (value: unknown, isError = false) =>
  new McpSchema.CallToolResult({
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    isError,
  });

const errorResult = (message: string) => jsonResult({ error: { message } }, true);

const invalidArguments = (cause: Schema.SchemaError) =>
  new McpSchema.InvalidParams({ message: cause.message });

const appNameSchema = Schema.String.check(
  Schema.isPattern(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/),
);

export interface ControlToolsOptions {
  readonly telemetrySigningSecret?: string | undefined;
}

/**
 * Register the control-plane tools. Same registration pattern as
 * registerDirectoryTools: added to the meta-MCP server once at boot; auth is
 * whatever the gateway /mcp endpoint already enforces (platform bearer/M2M).
 */
export const registerControlTools = (options: ControlToolsOptions = {}) => Effect.gen(function*() {
  const server = yield* McpServer.McpServer;
  const registry = yield* Registry;
  const discovery = yield* Discovery;
  const mcpServer = yield* McpServer.McpServer;
  const directory = yield* Directory;
  const appProxy = yield* AppProxy;
  const discoveryContext = Context.make(Registry, registry).pipe(
    Context.add(Directory, directory),
    Context.add(Discovery, discovery),
    Context.add(AppProxy, appProxy),
    Context.add(McpServer.McpServer, mcpServer),
  );
  const provisioning = yield* Provisioning;
  const config = yield* PlatformConfigService;
  // Captured at registration (handlers can't see services beyond the MCP
  // runtime). Option so a server build without the Acl/Auth/Telemetry layer still answers.
  const aclOption = yield* Effect.serviceOption(Acl);
  const authOption = yield* Effect.serviceOption(Auth);
  const telemetryOption = yield* Effect.serviceOption(TelemetryProvider);
  const relayCacheOption = yield* Effect.serviceOption(TelemetryRelayCache);
  const appSecretsOption = yield* Effect.serviceOption(AppSecrets);
  const eventsOption = yield* Effect.serviceOption(Events);
  const integrationsOption = yield* Effect.serviceOption(Integrations);

  const telemetryDeps = (): TelemetryAccessDeps | undefined =>
    Option.isNone(telemetryOption)
      ? undefined
      : {
          registry,
          telemetry: telemetryOption.value,
          acl: aclOption,
          relayCache: relayCacheOption,
          appSecrets: appSecretsOption,
          signingSecret: options.telemetrySigningSecret,
        };

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_LIST_APPS,
      description:
        "List registered apps on the platform (name, URL, status, preview lineage, last-known timestamps). Control-plane view of the fleet; same data as directory_list_apps.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: () =>
      Effect.gen(function*() {
        const access = yield* resolveCallerAccess(authOption);
        const allApps = yield* registry.list();
        const apps = yield* Effect.filter(allApps, (app) => canCallerAccessApp(aclOption, access, app.name));
        return jsonResult({ apps });
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_LIST_PREVIEWS,
      description:
        "List every preview app on the platform (all parents), or one parent's previews when `app` is given.",
      inputSchema: {
        type: "object",
        properties: {
          app: { type: "string", description: "Parent app name; omit for all previews." },
        },
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const { app } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ app: Schema.optional(appNameSchema) }),
        )(payload).pipe(Effect.mapError(invalidArguments));
        const access = yield* resolveCallerAccess(authOption);
        const previews = yield* Effect.filter(
          yield* provisioning.previews(app),
          (preview) => canCallerAccessApp(aclOption, access, preview.previewOf),
        );
        return jsonResult({ previews });
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_PROVISION_APP,
      description:
        "Start an app provision job (repo → OIDC client → deploy → router → directory → discovery). Returns a jobId; poll control_job_status for progress. The name `" +
        RESERVED_APP_NAME +
        "` is reserved for the platform control surface and is rejected.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "DNS-label-safe lower-kebab-case app name." },
          target: { type: "string", enum: ["cloudflare", "aws"] },
          database: { type: "string", enum: ["cf-d1", "planetscale-hyperdrive"] },
          features: { type: "array", items: { type: "string", enum: ["r2", "hyperdrive"] } },
          previewOf: { type: "string", description: "Parent app name when this is a PR preview." },
          previewPr: { type: "string", description: "PR number (previews only)." },
        },
        required: ["name"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const spec = yield* Schema.decodeUnknownEffect(ProvisionSpec)(payload).pipe(
          Effect.mapError(invalidArguments),
        );
        const access = yield* resolveCallerAccess(authOption);
        return yield* provisioning.start(spec, access._tag === "actor" ? access.sub : undefined).pipe(
          Effect.map((started) => jsonResult(started)),
          Effect.catch((error) => Effect.succeed(errorResult(error.message))),
        );
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_DELETE_APP,
      description:
        "Enqueue durable, resumable teardown of a registered app or PR preview across Cloudflare resources (Worker, custom domain, D1 database, optional R2 bucket), Casdoor credentials, any child previews, and its control-plane registry entry. Optionally deletes the source repository when `deleteRepo` is true (defaults to false; previews never delete the parent repository). Poll progress with `control_job_status`.",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "DNS-label-safe app or preview name to delete." },
          deleteRepo: {
            type: "boolean",
            description: "When true (and target is not a PR preview), also delete the source repository. Defaults to false.",
          },
        },
        required: ["name"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const { name, deleteRepo } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            name: appNameSchema,
            deleteRepo: Schema.optional(Schema.Boolean),
          }),
        )(payload).pipe(Effect.mapError(invalidArguments));
        const access = yield* resolveCallerAccess(authOption);
        if (Option.isSome(aclOption) && access._tag === "actor") {
          const existing = yield* registry.get(name);
          const aclTarget = Option.isSome(existing) ? (existing.value.previewOf ?? name) : name;
          const isAdmin = yield* aclOption.value.isAdmin(aclTarget, access.sub);
          if (!isAdmin) return errorResult(`Admin access required to delete ${name}`);
        }
        return yield* provisioning.startTeardown(name, { deleteRepo: deleteRepo === true }).pipe(
          Effect.map((started) => jsonResult(started)),
          Effect.catch((error) => Effect.succeed(errorResult(error.message))),
        );
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_JOB_STATUS,
      description: "Get a provision, deploy, or teardown job's status and step states by jobId.",
      inputSchema: {
        type: "object",
        properties: { jobId: { type: "string", description: "Job id from control_provision_app or control_delete_app." } },
        required: ["jobId"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const { jobId } = yield* Schema.decodeUnknownEffect(Schema.Struct({ jobId: Schema.String }))(
          payload,
        ).pipe(Effect.mapError(invalidArguments));
        const access = yield* resolveCallerAccess(authOption);
        return yield* provisioning.getJob(jobId).pipe(
          Effect.flatMap((status) => Effect.gen(function*() {
            const target = yield* registry.get(status.name);
            const superadmin = yield* isCallerSuperadmin(aclOption, access);
            if (Option.isNone(target) && !superadmin) return errorResult("Job app not found or access denied");
            const allowed = yield* canCallerAccessApp(aclOption, access, status.name);
            return allowed ? jsonResult(status) : errorResult("Access denied");
          })),
          Effect.catch((error) => Effect.succeed(errorResult(error.message))),
        );
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_APP_HISTORY,
      description: "Deploy history for an app: every provision job, newest first (previews included).",
      inputSchema: {
        type: "object",
        properties: { app: { type: "string", description: "App name." } },
        required: ["app"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const { app } = yield* Schema.decodeUnknownEffect(Schema.Struct({ app: appNameSchema }))(
          payload,
        ).pipe(Effect.mapError(invalidArguments));
        const access = yield* resolveCallerAccess(authOption);
        if (!(yield* canCallerAccessApp(aclOption, access, app))) return errorResult("Access denied");
        const history = yield* provisioning.history(app);
        return jsonResult({ history });
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_PREVIEWS,
      description: "Previews for a parent app (name, PR, URL, status).",
      inputSchema: {
        type: "object",
        properties: { app: { type: "string", description: "Parent app name." } },
        required: ["app"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const { app } = yield* Schema.decodeUnknownEffect(Schema.Struct({ app: appNameSchema }))(
          payload,
        ).pipe(Effect.mapError(invalidArguments));
        const access = yield* resolveCallerAccess(authOption);
        const previews = yield* Effect.filter(
          yield* provisioning.previews(app),
          (preview) => canCallerAccessApp(aclOption, access, preview.previewOf),
        );
        return jsonResult({ previews });
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_GET_ACL,
      description:
        "App access-control debugging view: visibility, members, authz manifest, public paths, policy inheritance, and caller permissions. Read-only; ACL mutations are CLI/GUI-only.",
      inputSchema: {
        type: "object",
        properties: { app: { type: "string", description: "App name." } },
        required: ["app"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const { app } = yield* Schema.decodeUnknownEffect(Schema.Struct({ app: appNameSchema }))(
          payload,
        ).pipe(Effect.mapError(invalidArguments));
        if (Option.isNone(aclOption)) {
          // SEAM: the Acl service isn't in this server's layer graph yet —
          // fall back to registry state so the tool still answers.
          const record = yield* registry.get(app);
          return jsonResult({
            app,
            registered: record._tag === "Some",
            acl: undefined,
            note: "ACL service not available on this control plane; showing registry state only",
          });
        }
        const acl = aclOption.value;
        const access = yield* resolveCallerAccess(authOption);
        if (!(yield* canCallerAccessApp(aclOption, access, app))) return errorResult("Access denied");
        const view = yield* acl.getAcl(app);
        const members = yield* acl.listMembers(app);
        const authzManifest = yield* acl.getAuthzManifest(app);
        const publicPaths = yield* acl.listPublicPaths(app);
        const admin = access._tag === "unrestricted" ||
          (access._tag === "actor" && (yield* acl.isAdmin(app, access.sub)));
        const superadmin = access._tag === "actor" && (yield* acl.isSuperadmin(access.sub));
        const current = Option.getOrElse(view, () => ({
          app,
          visibility: "internal" as const,
          createdBy: null,
          createdByName: null,
          createdByEmail: null,
        }));
        return jsonResult({
          app: current.app,
          policyApp: (yield* acl.policyApp(app)) ?? null,
          visibility: current.visibility,
          createdBy: current.createdBy,
          createdByName: current.createdByName,
          createdByEmail: current.createdByEmail,
          members,
          authzManifest,
          publicPaths,
          caller: {
            sub: access._tag === "actor" ? access.sub : null,
            isAdmin: admin,
            isSuperadmin: superadmin,
          },
        });
      }),
  });

  // -------------------------------------------------------------------------
  // Observability / OTel tools (ACL-gated; proxied through TelemetryProvider)
  // -------------------------------------------------------------------------

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_APP_LOGS,
      description:
        "Read recent structured logs for a production or preview app (ACL-gated: caller must have access to the app; previews inherit their parent app's ACL). Returns newest-first records with traceId for drill-down via control_trace.",
      inputSchema: {
        type: "object",
        properties: {
          app: { type: "string", description: "App or preview name (e.g. `tickets` or `tickets-pr-42`)." },
          since: { type: "string", description: "Lookback window, e.g. `15m`, `1h`, `24h`, `7d` (default `1h`)." },
          level: { type: "string", enum: ["debug", "info", "warn", "error"], description: "Minimum severity." },
          search: { type: "string", description: "Case-insensitive substring filter on log message." },
          traceId: { type: "string", description: "Filter logs belonging to one traceId (16–64 hex chars)." },
          limit: { type: "integer", description: "Max log entries to return (1–200, default 50)." },
        },
        required: ["app"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const args = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            app: appNameSchema,
            since: Schema.optional(Schema.String),
            level: Schema.optional(Schema.Literals(["debug", "info", "warn", "error"])),
            search: Schema.optional(Schema.String),
            traceId: Schema.optional(Schema.String),
            limit: Schema.optional(Schema.Number),
          }),
        )(payload).pipe(Effect.mapError(invalidArguments));
        const deps = telemetryDeps();
        if (deps === undefined) return errorResult("Telemetry service is not available on this control plane");
        const access = yield* resolveCallerAccess(authOption);
        return yield* queryAppLogs(deps, access, args).pipe(
          Effect.map((result) => jsonResult(result)),
          Effect.catch((error) => Effect.succeed(errorResult(error.message))),
        );
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_APP_ERRORS,
      description:
        "Summarized recent errors and failed spans for a production or preview app, grouped by fingerprint with counts, lastSeen, and a sample traceId for control_trace drill-down (ACL-gated).",
      inputSchema: {
        type: "object",
        properties: {
          app: { type: "string", description: "App or preview name." },
          since: { type: "string", description: "Lookback window, e.g. `1h`, `24h`, `7d` (default `24h`)." },
          limit: { type: "integer", description: "Max error groups to return (1–100, default 25)." },
        },
        required: ["app"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const args = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            app: appNameSchema,
            since: Schema.optional(Schema.String),
            limit: Schema.optional(Schema.Number),
          }),
        )(payload).pipe(Effect.mapError(invalidArguments));
        const deps = telemetryDeps();
        if (deps === undefined) return errorResult("Telemetry service is not available on this control plane");
        const access = yield* resolveCallerAccess(authOption);
        return yield* queryAppErrors(deps, access, args).pipe(
          Effect.map((result) => jsonResult(result)),
          Effect.catch((error) => Effect.succeed(errorResult(error.message))),
        );
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_TRACE,
      description:
        "Inspect a single request's OTel spans and correlated logs by traceId (e.g. from an HTTP `x-trace-id` header or `control_app_errors`). Enforces per-app ACLs and redacts unauthorized services.",
      inputSchema: {
        type: "object",
        properties: {
          traceId: { type: "string", description: "Hex traceId (16–64 hex chars)." },
          app: { type: "string", description: "Optional app or preview name to scope the trace lookup." },
        },
        required: ["traceId"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const args = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            traceId: Schema.String,
            app: Schema.optional(appNameSchema),
          }),
        )(payload).pipe(Effect.mapError(invalidArguments));
        const deps = telemetryDeps();
        if (deps === undefined) return errorResult("Telemetry service is not available on this control plane");
        const access = yield* resolveCallerAccess(authOption);
        return yield* queryTrace(deps, access, args).pipe(
          Effect.map((result) => jsonResult(result)),
          Effect.catch((error) => Effect.succeed(errorResult(error.message))),
        );
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_PLATFORM_LOGS,
      description:
        "Read recent structured logs for the Vibevarium control plane itself (superadmin only).",
      inputSchema: {
        type: "object",
        properties: {
          since: { type: "string", description: "Lookback window, e.g. `15m`, `1h`, `24h` (default `1h`)." },
          level: { type: "string", enum: ["debug", "info", "warn", "error"], description: "Minimum severity." },
          search: { type: "string", description: "Case-insensitive substring filter." },
          traceId: { type: "string", description: "Filter logs belonging to one traceId." },
          limit: { type: "integer", description: "Max log entries to return (1–200, default 50)." },
        },
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const args = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            since: Schema.optional(Schema.String),
            level: Schema.optional(Schema.Literals(["debug", "info", "warn", "error"])),
            search: Schema.optional(Schema.String),
            traceId: Schema.optional(Schema.String),
            limit: Schema.optional(Schema.Number),
          }),
        )(payload).pipe(Effect.mapError(invalidArguments));
        const deps = telemetryDeps();
        if (deps === undefined) return errorResult("Telemetry service is not available on this control plane");
        const access = yield* resolveCallerAccess(authOption);
        return yield* queryControlPlaneLogs(deps, access, args).pipe(
          Effect.map((result) => jsonResult(result)),
          Effect.catch((error) => Effect.succeed(errorResult(error.message))),
        );
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_PROVISIONING_OPTIONS,
      description: "Show enabled, credential-backed provisioning targets, databases, features, and defaults before creating an app.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: () => Effect.map(provisioning.options(), (report) => jsonResult({
      defaultTarget: config.defaultDeployTarget,
      defaultDatabase: config.database,
      authProvider: config.authProvider,
      ...report,
    })),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_PROVISIONING_REQUIREMENTS,
      description: "Preflight an app name and inspect repository/resource requirements before calling control_provision_app.",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string", description: "Candidate app name." } },
        required: ["name"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) => Effect.gen(function*() {
      const { name } = yield* Schema.decodeUnknownEffect(Schema.Struct({ name: appNameSchema }))(payload).pipe(
        Effect.mapError(invalidArguments),
      );
      return yield* provisioning.requirements(name).pipe(
        Effect.map((requirements) => jsonResult(requirements)),
        Effect.catch((error) => Effect.succeed(errorResult(error.message))),
      );
    }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_DISCOVER,
      description: "Immediately rediscover tools and metadata for every registered app and synchronize the meta-MCP directory.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: () => Effect.gen(function*() {
      const results = yield* discovery.discoverAll();
      yield* syncGatewayTools.pipe(Effect.provideContext(discoveryContext));
      const access = yield* resolveCallerAccess(authOption);
      const visible = yield* Effect.filter(results, (result) => canCallerAccessApp(aclOption, access, result.name));
      return jsonResult({ results: visible });
    }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_GET_APP_SETTINGS,
      description: "Read an app's automatic PR-preview and branch-push deployment settings.",
      inputSchema: {
        type: "object",
        properties: { app: { type: "string" } },
        required: ["app"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) => Effect.gen(function*() {
      const { app } = yield* Schema.decodeUnknownEffect(Schema.Struct({ app: appNameSchema }))(payload).pipe(
        Effect.mapError(invalidArguments),
      );
      const access = yield* resolveCallerAccess(authOption);
      if (!(yield* canCallerAccessApp(aclOption, access, app))) return errorResult("Access denied");
      const found = yield* registry.get(app);
      return Option.isNone(found)
        ? errorResult(`App ${app} not found`)
        : jsonResult({ name: app, settings: found.value.settings ?? {} });
    }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_UPDATE_APP_SETTINGS,
      description: "Update automatic PR-preview and/or branch-push deployment settings (app admin only). Omitted fields stay unchanged.",
      inputSchema: {
        type: "object",
        properties: {
          app: { type: "string" },
          autoPreviewDeploys: { type: "boolean" },
          autoPushDeploys: { type: "boolean" },
        },
        required: ["app"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) => Effect.gen(function*() {
      const args = yield* Schema.decodeUnknownEffect(Schema.Struct({
        app: appNameSchema,
        autoPreviewDeploys: Schema.optional(Schema.Boolean),
        autoPushDeploys: Schema.optional(Schema.Boolean),
      }))(payload).pipe(Effect.mapError(invalidArguments));
      const access = yield* resolveCallerAccess(authOption);
      if (!(yield* isCallerAppAdmin(aclOption, access, args.app))) return errorResult("App admin access required");
      const patch = {
        ...(args.autoPreviewDeploys === undefined ? {} : { autoPreviewDeploys: args.autoPreviewDeploys }),
        ...(args.autoPushDeploys === undefined ? {} : { autoPushDeploys: args.autoPushDeploys }),
      };
      if (Object.keys(patch).length === 0) return errorResult("Specify autoPreviewDeploys and/or autoPushDeploys");
      const updated = yield* registry.updateSettings(args.app, patch);
      return Option.isNone(updated)
        ? errorResult(`App ${args.app} not found`)
        : jsonResult({ name: args.app, settings: updated.value.settings ?? {} });
    }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_EVENT_SOURCES,
      description: "List configured webhook sources and whether their verification credentials are available (metadata only).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: () => Option.isNone(eventsOption)
      ? Effect.succeed(errorResult("Events service is not available"))
      : Effect.map(eventsOption.value.listSources(), (sources) => jsonResult({ sources })),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_EVENT_SUBSCRIPTIONS,
      description: "List webhook subscriptions visible to the caller, optionally narrowed by app and/or source.",
      inputSchema: {
        type: "object",
        properties: { app: { type: "string" }, source: { type: "string" } },
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) => Effect.gen(function*() {
      if (Option.isNone(eventsOption)) return errorResult("Events service is not available");
      const args = yield* Schema.decodeUnknownEffect(Schema.Struct({
        app: Schema.optional(appNameSchema),
        source: Schema.optional(Schema.String),
      }))(payload).pipe(Effect.mapError(invalidArguments));
      const access = yield* resolveCallerAccess(authOption);
      if (args.app !== undefined && !(yield* canCallerAccessApp(aclOption, access, args.app))) {
        return errorResult("Access denied");
      }
      const rows = yield* eventsOption.value.listSubscriptions({
        ...(args.app === undefined ? {} : { app: args.app }),
        ...(args.source === undefined ? {} : { source: args.source }),
      });
      const subscriptions = yield* Effect.filter(rows, (row) => canCallerAccessApp(aclOption, access, row.app));
      return jsonResult({ subscriptions });
    }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_EVENT_SUBSCRIBE,
      description: "Subscribe an accessible app to a configured webhook source, with optional event-type and repository/account scopes.",
      inputSchema: {
        type: "object",
        properties: {
          app: { type: "string" },
          source: { type: "string" },
          eventTypes: { type: "array", items: { type: "string" } },
          scopes: { type: "array", items: { type: "string" } },
        },
        required: ["app", "source"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) => Effect.gen(function*() {
      if (Option.isNone(eventsOption)) return errorResult("Events service is not available");
      const args = yield* Schema.decodeUnknownEffect(Schema.Struct({
        app: appNameSchema,
        source: Schema.String,
        eventTypes: Schema.optional(Schema.Array(Schema.String)),
        scopes: Schema.optional(Schema.Array(Schema.String)),
      }))(payload).pipe(Effect.mapError(invalidArguments));
      const access = yield* resolveCallerAccess(authOption);
      if (!(yield* canCallerAccessApp(aclOption, access, args.app))) return errorResult("Access denied");
      return yield* eventsOption.value.subscribe({
        ...args,
        ...(access._tag === "actor" ? { createdBy: access.sub } : {}),
      }).pipe(
        Effect.map((subscription) => jsonResult(subscription)),
        Effect.catch((error) => Effect.succeed(errorResult(error.message))),
      );
    }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_EVENT_DELIVERIES,
      description: "Inspect recent webhook delivery status and errors for apps visible to the caller; optionally narrow by subscription or status.",
      inputSchema: {
        type: "object",
        properties: {
          subscriptionId: { type: "string" },
          status: { type: "string", enum: ["pending", "running", "succeeded", "failed", "dead"] },
        },
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) => Effect.gen(function*() {
      if (Option.isNone(eventsOption)) return errorResult("Events service is not available");
      const args = yield* Schema.decodeUnknownEffect(Schema.Struct({
        subscriptionId: Schema.optional(Schema.String),
        status: Schema.optional(Schema.String),
      }))(payload).pipe(Effect.mapError(invalidArguments));
      const access = yield* resolveCallerAccess(authOption);
      const rows = yield* eventsOption.value.listDeliveries({
        ...(args.subscriptionId === undefined ? {} : { subscriptionId: args.subscriptionId }),
        ...(args.status === undefined ? {} : { status: args.status }),
      });
      const subscriptions = yield* eventsOption.value.listSubscriptions({});
      const visible = yield* Effect.filter(subscriptions, (row) => canCallerAccessApp(aclOption, access, row.app));
      const visibleIds = new Set(visible.map((row) => row.id));
      const deliveries = rows.filter((row) => {
        const subscriptionId = (row.payload as { subscriptionId?: unknown }).subscriptionId;
        return typeof subscriptionId === "string" && visibleIds.has(subscriptionId);
      }).map((row) => {
        const body = row.payload as { subscriptionId?: string; eventId?: string | null; source?: string; eventType?: string };
        return {
          id: row.id,
          subscriptionId: body.subscriptionId ?? "",
          eventId: body.eventId ?? null,
          source: body.source ?? "",
          eventType: body.eventType ?? "",
          status: row.status,
          attempts: row.attempts,
          lastError: row.error,
          lastStatus: row.result === null || row.result === undefined
            ? null
            : (() => {
                const status = (row.result as { status?: unknown }).status;
                return typeof status === "string" || typeof status === "number" ? String(status) : "";
              })(),
          createdAt: row.createdAt,
        };
      });
      return jsonResult({ deliveries });
    }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_SECRET_NAMES,
      description: "List an app's Worker secret NAMES only (never values); app admin only. Secret writes and token creation are intentionally CLI/GUI-only.",
      inputSchema: {
        type: "object",
        properties: { app: { type: "string" } },
        required: ["app"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) => Effect.gen(function*() {
      const { app } = yield* Schema.decodeUnknownEffect(Schema.Struct({ app: appNameSchema }))(payload).pipe(
        Effect.mapError(invalidArguments),
      );
      const access = yield* resolveCallerAccess(authOption);
      if (!(yield* isCallerAppAdmin(aclOption, access, app))) return errorResult("App admin access required");
      if (Option.isNone(appSecretsOption)) return errorResult("Cloudflare app-secret store is not configured");
      return yield* appSecretsOption.value.list(app).pipe(
        Effect.map((secrets) => jsonResult({ app, secrets })),
        Effect.catch((error) => Effect.succeed(errorResult(error.message))),
      );
    }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_INTEGRATIONS,
      description: "List configured shared integrations and credential availability (metadata only, never credential values).",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: () => Option.isNone(integrationsOption)
      ? Effect.succeed(errorResult("Integrations service is not available"))
      : Effect.map(integrationsOption.value.list(), (integrations) => jsonResult({ integrations })),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_INTEGRATION_GRANTS,
      description: "Read shared-integration grants for an accessible app, or all grants as a superadmin. Grant/revoke is CLI/GUI-only.",
      inputSchema: {
        type: "object",
        properties: { app: { type: "string" } },
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) => Effect.gen(function*() {
      if (Option.isNone(integrationsOption)) return errorResult("Integrations service is not available");
      const { app } = yield* Schema.decodeUnknownEffect(Schema.Struct({ app: Schema.optional(appNameSchema) }))(payload).pipe(
        Effect.mapError(invalidArguments),
      );
      const access = yield* resolveCallerAccess(authOption);
      const superadmin = yield* isCallerSuperadmin(aclOption, access);
      if (app === undefined && !superadmin) return errorResult("Specify an app; listing all grants requires a superadmin");
      if (app !== undefined && !(yield* canCallerAccessApp(aclOption, access, app))) return errorResult("Access denied");
      const rows = yield* integrationsOption.value.grants();
      return jsonResult({ grants: app === undefined ? rows : rows.filter((grant) => grant.app === app) });
    }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_INTEGRATION_AUDIT,
      description: "Read shared-integration proxy audit metadata (superadmin only); credential values are never returned.",
      inputSchema: {
        type: "object",
        properties: { integration: { type: "string" }, limit: { type: "integer" } },
        required: ["integration"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) => Effect.gen(function*() {
      if (Option.isNone(integrationsOption)) return errorResult("Integrations service is not available");
      const args = yield* Schema.decodeUnknownEffect(Schema.Struct({
        integration: Schema.String,
        limit: Schema.optional(Schema.Number),
      }))(payload).pipe(Effect.mapError(invalidArguments));
      const access = yield* resolveCallerAccess(authOption);
      if (!(yield* isCallerSuperadmin(aclOption, access))) return errorResult("Superadmin access required");
      const audit = yield* integrationsOption.value.audit(args.integration, args.limit ?? 50);
      return jsonResult({ audit });
    }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_PLATFORM_ERRORS,
      description: "Read grouped control-plane errors and failed spans (superadmin only).",
      inputSchema: {
        type: "object",
        properties: { since: { type: "string" }, limit: { type: "integer" } },
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) => Effect.gen(function*() {
      const args = yield* Schema.decodeUnknownEffect(Schema.Struct({
        since: Schema.optional(Schema.String),
        limit: Schema.optional(Schema.Number),
      }))(payload).pipe(Effect.mapError(invalidArguments));
      const deps = telemetryDeps();
      if (deps === undefined) return errorResult("Telemetry service is not available on this control plane");
      const access = yield* resolveCallerAccess(authOption);
      return yield* queryControlPlaneErrors(deps, access, args).pipe(
        Effect.map((result) => jsonResult(result)),
        Effect.catch((error) => Effect.succeed(errorResult(error.message))),
      );
    }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_TELEMETRY_STATUS,
      description: "Report the configured telemetry provider, datasets, and whether signed OTLP relay ingestion is enabled.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: () => Option.isNone(telemetryOption)
      ? Effect.succeed(errorResult("Telemetry service is not available on this control plane"))
      : Effect.succeed(jsonResult({
          ...telemetryOption.value.info,
          relayEnabled: options.telemetrySigningSecret !== undefined && options.telemetrySigningSecret.length > 0,
        })),
  });
});

export const makeControlToolsRegistration = (options: ControlToolsOptions = {}) =>
  Layer.effectDiscard(registerControlTools(options));

export const controlToolsRegistration = makeControlToolsRegistration();

/** Keep DIRECTORY_LIST_APPS referenced so the two tool families stay adjacent. */
void DIRECTORY_LIST_APPS;
