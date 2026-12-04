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
import { AppSecrets } from "../integrations/app-secrets.ts";
import { Provisioning, ProvisionSpec } from "../provisioning/index.ts";
import { Registry } from "../registry/index.ts";
import { RESERVED_APP_NAME } from "../reserved.ts";
import { Scaffold } from "../scaffold/index.ts";
import {
  queryAppErrors,
  queryAppLogs,
  queryControlPlaneLogs,
  queryTrace,
  rotateAppTelemetryToken,
  TelemetryProvider,
  TelemetryRelayCache,
  type TelemetryAccessDeps,
} from "../telemetry/index.ts";
import { canCallerAccessApp, DIRECTORY_LIST_APPS, resolveCallerAccess } from "./tools.ts";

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
export const CONTROL_ROTATE_TELEMETRY_TOKEN = "control_rotate_telemetry_token";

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
  CONTROL_ROTATE_TELEMETRY_TOKEN,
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
  const provisioning = yield* Provisioning;
  // Captured at registration (handlers can't see services beyond the MCP
  // runtime). Option so a server build without the Acl/Auth/Telemetry layer still answers.
  const aclOption = yield* Effect.serviceOption(Acl);
  const authOption = yield* Effect.serviceOption(Auth);
  const scaffoldOption = yield* Effect.serviceOption(Scaffold);
  const telemetryOption = yield* Effect.serviceOption(TelemetryProvider);
  const relayCacheOption = yield* Effect.serviceOption(TelemetryRelayCache);
  const appSecretsOption = yield* Effect.serviceOption(AppSecrets);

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
        "Delete a registered app or PR preview: tears down its Cloudflare resources (Worker, custom domain, D1 database, optional R2 bucket), Casdoor credentials, any child previews, and its control-plane registry entry. Optionally deletes the source repository when `deleteRepo` is true (defaults to false; previews never delete the parent repository).",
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
        if (Option.isNone(scaffoldOption)) {
          return errorResult("Scaffold service is not available on this control plane");
        }
        const access = yield* resolveCallerAccess(authOption);
        if (Option.isSome(aclOption) && access._tag === "actor") {
          const existing = yield* registry.get(name);
          const aclTarget = Option.isSome(existing) ? (existing.value.previewOf ?? name) : name;
          const isAdmin = yield* aclOption.value.isAdmin(aclTarget, access.sub);
          if (!isAdmin) return errorResult(`Admin access required to delete ${name}`);
        }
        return yield* scaffoldOption.value.remove(name, { deleteRepo: deleteRepo === true }).pipe(
          Effect.map((removed) => jsonResult(removed)),
          Effect.catch((error) => Effect.succeed(errorResult(error.message))),
        );
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: CONTROL_JOB_STATUS,
      description: "Get a provision job's status and step states by jobId.",
      inputSchema: {
        type: "object",
        properties: { jobId: { type: "string", description: "Job id from control_provision_app." } },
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
        return yield* provisioning.get(jobId).pipe(
          Effect.map((status) => jsonResult(status)),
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
        "App access-control view (docs/previews-and-acl.md): visibility (internal|restricted), the creator seed, and the member list. Reads the control plane's ACL policy rows; enforcement lives at the app/router/gateway at request time. When the app predates the ACL store, the internal default applies (any platform user passes).",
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
        const current = Option.getOrElse(view, () => ({
          app,
          visibility: "internal" as const,
          createdBy: null,
          createdByName: null,
          createdByEmail: null,
        }));
        return jsonResult({
          app: current.app,
          visibility: current.visibility,
          createdBy: current.createdBy,
          createdByName: current.createdByName,
          createdByEmail: current.createdByEmail,
          members,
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
      name: CONTROL_ROTATE_TELEMETRY_TOKEN,
      description:
        "Rotate an app's write-only OTLP telemetry ingest token by incrementing its HMAC key version (app admin only). Immediately invalidates prior tokens and updates the Cloudflare Worker secret when configured.",
      inputSchema: {
        type: "object",
        properties: {
          app: { type: "string", description: "App or preview name." },
        },
        required: ["app"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const { app } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ app: appNameSchema }),
        )(payload).pipe(Effect.mapError(invalidArguments));
        const deps = telemetryDeps();
        if (deps === undefined) return errorResult("Telemetry service is not available on this control plane");
        const access = yield* resolveCallerAccess(authOption);
        return yield* rotateAppTelemetryToken(deps, access, app).pipe(
          Effect.map((result) => jsonResult(result)),
          Effect.catch((error) => Effect.succeed(errorResult(error.message))),
        );
      }),
  });
});

export const makeControlToolsRegistration = (options: ControlToolsOptions = {}) =>
  Layer.effectDiscard(registerControlTools(options));

export const controlToolsRegistration = makeControlToolsRegistration();

/** Keep DIRECTORY_LIST_APPS referenced so the two tool families stay adjacent. */
void DIRECTORY_LIST_APPS;
