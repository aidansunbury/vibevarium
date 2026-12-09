import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import { Auth, CurrentActor, InvalidTokenError, requireAuth } from "@vibevarium/auth";
import { PlatformMcpProtocol } from "@vibevarium/auth/mcp";
import { McpProtocol, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { createServer } from "node:http";
import { Directory, Discovery } from "./discovery/index.ts";
import { mintDiscoveryToken } from "./discovery/token.ts";
import { AppProxy } from "./gateway/proxy.ts";
import { makeControlToolsRegistration } from "./gateway/control-tools.ts";
import { MCP_INTERNAL_PATH, mcpGateRoutes } from "./gateway/mcp-gate.ts";
import { gatewayRegistrations, syncGatewayTools } from "./gateway/tools.ts";
import { GuiAuth, authFlowRoutes, sessionFromRequest, sessionRefreshErrorResponse } from "./auth-flow.ts";
import { guiRoutes } from "./gui.ts";
import { Connections } from "./connections/index.ts";
import { connectionRoutes } from "./connections/routes.ts";
import { secretsRoutes } from "./integrations/secrets-routes.ts";
import { integrationRoutes } from "./integrations/routes.ts";
import { SecretsProvider } from "./integrations/secrets.ts";
import { AppSecrets } from "./integrations/app-secrets.ts";
import { Integrations } from "./integrations/service.ts";
import { bootSecretsReport } from "./secrets/boot.ts";
import { RegisterAppInput, Registry } from "./registry/index.ts";
import { Acl, type AppPolicySummary } from "./acl/index.ts";
import { aclRoutes } from "./acl/routes.ts";
import { AccessSync } from "./access-sync/index.ts";
import { Credentials, isApiKeyToken } from "./credentials/index.ts";
import { credentialsRoutes } from "./credentials/routes.ts";
import { edgeRoutes } from "./edge/routes.ts";
import { OAuthBroker } from "./oauth-broker/index.ts";
import { oauthBrokerRoutes } from "./oauth-broker/routes.ts";
import { GitHubAppProvider, Scaffold, type ScaffoldOptions } from "./scaffold/index.ts";
import { Database } from "./store/database.ts";
import { PlatformConfigService, type PlatformConfig } from "./config/index.ts";
import {
  axiomTelemetryLayer,
  makeOtelRelay,
  TelemetryProvider,
  telemetryRoutes,
} from "./telemetry/index.ts";
import { Provisioning } from "./provisioning/index.ts";
import { Handlers, JobRunner } from "./jobs/index.ts";
import {
  deliverWebhookHandler,
  deployAppHandler,
  deployPreviewHandler,
  provisionHandler,
  syncAppAccessHandler,
  teardownPreviewHandler,
} from "./jobs/handlers.ts";
import { previewWebhookRoutes } from "./previews/webhook.ts";
import { deployRoutes } from "./deploys/routes.ts";
import { DEFAULT_ALLOWED_WORKFLOW_REF, type GitHubOidcConfig } from "./deploys/github-oidc.ts";
import { Events } from "./events/service.ts";
import { connectionsConfig as defaultConnectionsConfig } from "./config/connections.config.ts";
import { ConnectionsConfigService, validateConnectionsConfig, type ConnectionsConfig } from "./config/connections-schema.ts";
import { eventsRoutes } from "./events/routes.ts";

export interface ControlPlaneOptions {
  readonly port?: number | undefined;
  readonly host?: string | undefined;
  /** Public origin of this control plane (https://platform.vibevarium.com) — the MCP gate builds internal forwards + discovery URLs from it. */
  readonly baseUrl?: string | undefined;
  /** Full postgres:// URL — when set, the store uses real Postgres (RDS prod). Wins over databasePath. */
  readonly databaseUrl?: string | undefined;
  /** PGlite data directory — local-dev fallback when databaseUrl is unset. */
  readonly databasePath?: string | undefined;
  readonly discoveryIntervalMs?: number | undefined;
  readonly discoveryTimeoutMs?: number | undefined;
  readonly callTimeoutMs?: number | undefined;
  readonly discoveryToken?: string | undefined;
  /** Gateway → child-app discovery auth via an M2M client credential. */
  readonly discoveryM2M?: {
    readonly issuer: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly resource: string;
    readonly scope: string;
  } | undefined;
  readonly githubOidc?: GitHubOidcConfig | undefined;
  readonly scaffold?: ScaffoldOptions | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
  /**
   * AUTH SEAM: OIDC config for the control plane's own HTTP surfaces (ops
   * routes, scaffold, integration admin, proxy caller auth, whoami). Unset
   * means unauthenticated local-dev mode.
   */
  readonly oidc?: { readonly issuer: string; readonly audience: string } | undefined;
  /** Pre-M2M app credentials for the integration proxy (app name → shared secret). */
  readonly appSecrets?: Readonly<Record<string, string>> | undefined;
  /** Shared secret authenticating the Cloudflare Workers for Platforms Edge Dispatch Worker. */
  readonly edgeGatewaySecret?: string | undefined;
  /** Signing secret for the Control-Plane MCP OAuth 2.1 Broker (defaults to SESSION_ENCRYPTION_KEY). */
  readonly oauthBrokerSigningSecret?: string | undefined;
  /** Force advertising the Control-Plane OAuth 2.1 Broker in RFC 9728/8414 metadata (defaults to guiAuthEnabled). */
  readonly advertiseOAuthBroker?: boolean | undefined;
  /** Connections provider-token refresh skew (ms). Overrides the 60s default; demos set it low to prove rotation. */
  readonly connectionsRefreshSkewMs?: number | undefined;
  /** Static OAuth, proxied-secret, and webhook catalog. Defaults to config/connections.config.ts. */
  readonly connectionsConfig?: ConnectionsConfig | undefined;
  /** Webhook delivery worker retry/polling settings. Sources are enabled by their presence in connectionsConfig. */
  readonly events?: {
    readonly maxAttempts: number;
    readonly retryScheduleMs: ReadonlyArray<number>;
    readonly pollMs: number;
  } | undefined;
  /** Built GUI directory (vite output) served at /. Unset disables the GUI. */
  readonly guiDir?: string | undefined;
  /**
   * Observability / OTel configuration (docs/observability.md):
   * - Ingest relay (`/otel/v1/{logs,traces,metrics}`) authenticated by per-app HMAC tokens
   * - Pluggable `TelemetryProvider` (`axiom` | `memory` | `none`) for ACL-gated queries
   */
  readonly telemetry?: Partial<PlatformConfig["telemetry"]> | undefined;
  /**
   * Real GUI login (Logto auth-code + PKCE, cookie session). When set, the
   * /auth/* routes are mounted and ops endpoints accept the GUI session cookie
   * in addition to bearer tokens.
   */
  readonly guiAuth?: {
    readonly issuer: string;
    readonly clientId: string;
    readonly clientSecret: string;
    readonly baseUrl: string;
    readonly guiOrigin?: string | undefined;
    readonly cookieDomain?: string | undefined;
    readonly resource: string;
    readonly sessionTtlMs?: number | undefined;
    readonly refreshSkewMs?: number | undefined;
  } | undefined;
}

export const runDiscoveryAndSync = Effect.gen(function*() {
  const discovery = yield* Discovery;
  const results = yield* discovery.discoverAll();
  yield* syncGatewayTools;
  return results;
});

const hasAwsCredentialsForCheck = () =>
  process.env.AWS_ACCESS_KEY_ID !== undefined ||
  process.env.AWS_PROFILE !== undefined ||
  process.env.AWS_ROLE_ARN !== undefined ||
  process.env.AWS_WEB_IDENTITY_TOKEN_FILE !== undefined ||
  process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI !== undefined ||
  process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI !== undefined ||
  process.env.AWS_EC2_METADATA_DISABLED !== "true";

/**
 * The ops gate: bearer token (CLI / programmatic) OR the GUI session cookie.
 * Provides CurrentActor on the request context for the wrapped handler.
 */
const makeGated = (options: { readonly authEnabled: boolean; readonly guiAuthEnabled: boolean }) =>
  options.authEnabled
    ? <E, R>(
        handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
      ): Effect.Effect<
        HttpServerResponse.HttpServerResponse,
        E,
        | Auth
        | HttpServerRequest.HttpServerRequest
        | Exclude<R, CurrentActor>
        | GuiAuth
      > =>
        Effect.gen(function*() {
          if (options.guiAuthEnabled) {
            const resolved = yield* Effect.result(sessionFromRequest);
            if (resolved._tag === "Failure") return sessionRefreshErrorResponse();
            const session = resolved.success;
            if (session !== undefined) {
              return yield* handler.pipe(
                Effect.provideService(CurrentActor, { sub: session.sub, name: session.name }),
              );
            }
          }
          // Support human Personal Access Tokens (`vv_pat_*`) on control-plane REST APIs
          // ONLY when the PAT is explicitly authorized for control-plane management (`allowControlPlane`).
          const request = yield* HttpServerRequest.HttpServerRequest;
          const bearer = request.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
          if (bearer !== undefined && isApiKeyToken(bearer)) {
            const credentialsOption = yield* Effect.serviceOption(Credentials);
            if (Option.isSome(credentialsOption)) {
              const introspected = yield* credentialsOption.value.introspectRawKey(bearer);
              if (introspected.active && introspected.principalType === "user") {
                if (!introspected.allowControlPlane) {
                  return HttpServerResponse.jsonUnsafe(
                    {
                      error: "forbidden",
                      error_description: "This personal access token is not authorized for control-plane management APIs",
                    },
                    { status: 403, headers: { "cache-control": "no-store" } },
                  );
                }
                return yield* handler.pipe(
                  Effect.provideService(CurrentActor, {
                    sub: introspected.sub,
                    ...(introspected.name ? { name: introspected.name } : {}),
                  }),
                );
              }
            }
            return HttpServerResponse.jsonUnsafe(
              { error: "invalid_token", error_description: "Invalid or revoked personal access token" },
              { status: 401, headers: { "cache-control": "no-store" } },
            );
          }
          return yield* requireAuth(handler);
        })
    : <E, R>(handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>) => handler;

const appSiteUrl = (url: string): string => url.replace(/\/mcp\/?$/, "");

const resolvePolicyAppName = (
  app: { readonly name: string; readonly previewOf: string | null },
  byName: ReadonlyMap<string, { readonly previewOf: string | null }>,
): string => {
  const seen = new Set<string>();
  let current = app.name;
  while (!seen.has(current)) {
    seen.add(current);
    const parent = byName.get(current)?.previewOf ?? null;
    if (parent === null) return current;
    current = parent;
  }
  return app.name;
};

const enrichApp = <
  T extends {
    readonly name: string;
    readonly url: string;
    readonly repoUrl: string | null;
    readonly previewOf: string | null;
    readonly iconData: string | null;
    readonly iconHash: string | null;
  },
>(
  app: T,
  options: {
    readonly githubOrg?: string | undefined;
    readonly policy?: AppPolicySummary | undefined;
    readonly toolCount?: number | undefined;
  } = {},
) => {
  const { iconData, ...rest } = app;
  const hasIcon = iconData !== null && app.iconHash !== null;
  return {
    ...rest,
    siteUrl: appSiteUrl(app.url),
    repoUrl: app.repoUrl ?? (options.githubOrg === undefined ? null : `https://github.com/${options.githubOrg}/${app.previewOf ?? app.name}`),
    visibility: options.policy?.visibility ?? ("internal" as const),
    memberCount: options.policy?.memberCount ?? 0,
    toolCount: options.toolCount ?? 0,
    iconUrl: hasIcon ? `/apps/${encodeURIComponent(app.name)}/icon?v=${encodeURIComponent(app.iconHash)}` : null,
  };
};

const operationalRoutes = (options: {
  readonly authEnabled: boolean;
  readonly guiAuthEnabled: boolean;
  readonly githubOrg?: string | undefined;
}) =>
  HttpRouter.use((router) =>
    Effect.gen(function*() {
      const registry = yield* Registry;
      const directory = yield* Directory;
      const discovery = yield* Discovery;
      const proxy = yield* AppProxy;
      const mcpServer = yield* McpServer.McpServer;
      const aclOption = yield* Effect.serviceOption(Acl);
      const context = Context.make(Registry, registry).pipe(
        Context.add(Directory, directory),
        Context.add(Discovery, discovery),
        Context.add(AppProxy, proxy),
        Context.add(McpServer.McpServer, mcpServer),
      );
      const discover = Effect.provideContext(runDiscoveryAndSync, context);
      const gated = makeGated(options);

      const loadEnrichContext = Effect.fnUntraced(function*(
        allApps: ReadonlyArray<{ readonly name: string; readonly previewOf: string | null }>,
        tools?: ReadonlyArray<{ readonly appName: string; readonly stale: boolean }>,
      ) {
        const [policies, allTools] = yield* Effect.all([
          Option.isSome(aclOption)
            ? aclOption.value.listPolicySummaries()
            : Effect.succeed(new Map<string, AppPolicySummary>()),
          tools === undefined ? directory.list() : Effect.succeed(tools),
        ]);
        const byName = new Map(allApps.map((app) => [app.name, app]));
        const toolCounts = new Map<string, number>();
        for (const tool of allTools) {
          if (tool.stale) continue;
          toolCounts.set(tool.appName, (toolCounts.get(tool.appName) ?? 0) + 1);
        }
        return { policies, byName, toolCounts };
      });

      yield* router.add("GET", "/whoami", gated(Effect.gen(function*() {
        const actor = yield* Effect.serviceOption(CurrentActor);
        return yield* HttpServerResponse.json({
          actor: Option.getOrNull(actor),
          auth: options.authEnabled ? "on" : "off",
        });
      })));

      yield* router.add("POST", "/apps", gated(Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(RegisterAppInput)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return yield* HttpServerResponse.json({
            error: "Invalid app registration; expected a lower-kebab-case name and an http(s) MCP URL",
            details: decoded.failure.message,
          }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        const actorSub = Option.isSome(actor) ? actor.value.sub : undefined;
        const app = yield* registry.register(decoded.success, undefined, actorSub);
        return yield* HttpServerResponse.json(app, { status: 201 });
      })));

      yield* router.add("GET", "/apps", gated(Effect.gen(function*() {
        const actor = yield* Effect.serviceOption(CurrentActor);
        const allApps = yield* registry.list();
        const visibleApps = Option.isSome(actor) && Option.isSome(aclOption)
          ? yield* Effect.filter(allApps, (app) => aclOption.value.canAccess(app.name, actor.value.sub))
          : allApps;
        const { policies, byName, toolCounts } = yield* loadEnrichContext(allApps);
        const apps = visibleApps.map((app) =>
          enrichApp(app, {
            githubOrg: options.githubOrg,
            policy: policies.get(resolvePolicyAppName(app, byName)),
            toolCount: toolCounts.get(app.name) ?? 0,
          })
        );
        return yield* HttpServerResponse.json({ apps });
      })));

      yield* router.add("GET", "/apps/:name/icon", gated(Effect.gen(function*() {
        const params = yield* HttpRouter.params;
        const name = params.name ?? "";
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor) && Option.isSome(aclOption)) {
          const allowed = yield* aclOption.value.canAccess(name, actor.value.sub);
          if (!allowed) {
            return HttpServerResponse.empty({ status: 404 });
          }
        }
        const appOption = yield* registry.get(name);
        if (Option.isNone(appOption)) {
          return HttpServerResponse.empty({ status: 404 });
        }
        const app = appOption.value;
        if (app.iconData === null || app.iconContentType === null) {
          return HttpServerResponse.empty({ status: 404 });
        }
        const etag = app.iconHash === null ? undefined : `"${app.iconHash}"`;
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (etag !== undefined && request.headers["if-none-match"] === etag) {
          return HttpServerResponse.empty({
            status: 304,
            headers: {
              etag,
              "cache-control": "private, max-age=3600",
            },
          });
        }
        const bytes = new Uint8Array(Buffer.from(app.iconData, "base64"));
        return HttpServerResponse.uint8Array(bytes, {
          status: 200,
          headers: {
            "content-type": app.iconContentType,
            "cache-control": "private, max-age=3600",
            "x-content-type-options": "nosniff",
            "content-security-policy": "default-src 'none'; sandbox",
            ...(etag === undefined ? {} : { etag }),
          },
        });
      })));

      yield* router.add("GET", "/directory", gated(Effect.gen(function*() {
        const actor = yield* Effect.serviceOption(CurrentActor);
        const [allApps, allTools] = yield* Effect.all([registry.list(), directory.list()]);
        const { policies, byName, toolCounts } = yield* loadEnrichContext(allApps, allTools);
        const enrich = (app: (typeof allApps)[number]) =>
          enrichApp(app, {
            githubOrg: options.githubOrg,
            policy: policies.get(resolvePolicyAppName(app, byName)),
            toolCount: toolCounts.get(app.name) ?? 0,
          });
        if (Option.isNone(actor) || Option.isNone(aclOption)) {
          return yield* HttpServerResponse.json({
            apps: allApps.map(enrich),
            tools: allTools,
          });
        }
        const allowed = new Set<string>();
        for (const app of allApps) {
          if (yield* aclOption.value.canAccess(app.name, actor.value.sub)) {
            allowed.add(app.name);
          }
        }
        return yield* HttpServerResponse.json({
          apps: allApps.filter((app) => allowed.has(app.name)).map(enrich),
          tools: allTools.filter((tool) => allowed.has(tool.appName)),
        });
      })));

      yield* router.add("POST", "/discover", gated(Effect.gen(function*() {
        const results = yield* discover;
        return yield* HttpServerResponse.json({ results });
      })));
    })
  );

const scheduledDiscovery = (intervalMs: number) =>
  Layer.effectDiscard(Effect.gen(function*() {
    if (intervalMs <= 0) return;
    yield* runDiscoveryAndSync.pipe(
      Effect.repeat(Schedule.spaced(intervalMs)),
      Effect.forkScoped,
    );
  }));

export const controlPlaneServer = (options: ControlPlaneOptions = {}) => {
  const databaseLayer = Database.layerFromEnv({
    databaseUrl: options.databaseUrl,
    databasePath: options.databasePath,
  });
  // ACL (docs/previews-and-acl.md Part 2): the control plane owns the policy.
  // TERRARIUM_SUPERADMINS seeds the env-based superadmin list; the
  // platform_roles table holds runtime grants. Both are checked.
  // Gateway discovery M2M is included in systemSubs so restricted app Workers
  // continue allowing scheduled MCP tool & authz manifest discovery.
  const discoverySystemSubs = options.discoveryM2M === undefined
    ? []
    : [options.discoveryM2M.clientId, "admin/vibevarium-discovery"];
  const aclLayer = Acl.layer({
    superadmins: (process.env.TERRARIUM_SUPERADMINS ?? "")
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
    systemSubs: discoverySystemSubs,
  }).pipe(Layer.provide(databaseLayer));

  // provideMerge keeps Database in the output context so Integrations.layer can use it too.
  const storeLayer = Layer.mergeAll(Registry.layer, Directory.layer).pipe(Layer.provideMerge(databaseLayer));
  const servicesLayer = Layer.mergeAll(
    Discovery.layer({
      timeoutMs: options.discoveryTimeoutMs ?? 3_000,
      ...options.discoveryM2M !== undefined
        ? { token: mintDiscoveryToken(options.discoveryM2M) }
        : options.discoveryToken === undefined
          ? {}
          : { headers: { authorization: `Bearer ${options.discoveryToken}` } },
    }).pipe(Layer.provide(aclLayer)),
    AppProxy.layer({ timeoutMs: options.callTimeoutMs ?? 3_000 }),
  ).pipe(
    Layer.provideMerge(storeLayer),
    Layer.provide(
      options.fetch === undefined
        ? FetchHttpClient.layer
        : FetchHttpClient.layer.pipe(Layer.provide(Layer.succeed(FetchHttpClient.Fetch, options.fetch))),
    ),
  );

  const authEnabled = options.oidc !== undefined || options.guiAuth !== undefined;
  const guiAuthEnabled = options.guiAuth !== undefined;

  // One validated static catalog drives OAuth, proxied secrets, and webhooks.
  const validatedConnectionsConfig = validateConnectionsConfig(options.connectionsConfig ?? defaultConnectionsConfig);
  const connectionsConfigLayer = ConnectionsConfigService.layer(validatedConnectionsConfig);
  const connectionsBaseUrl = options.guiAuth?.baseUrl ?? options.baseUrl ?? `http://127.0.0.1:${options.port ?? 4100}`;
  const secretsLayer = Layer.unwrap(Effect.sync(SecretsProvider.layerFromEnv));
  const connectionsLayer = Connections.layer({ baseUrl: connectionsBaseUrl, refreshSkewMs: options.connectionsRefreshSkewMs }).pipe(
    Layer.provideMerge(databaseLayer),
    Layer.provide(secretsLayer),
    Layer.provide(connectionsConfigLayer),
  );
  // When the GUI login flow is off, provide a stub so route types stay uniform.
  const guiAuthLayer = options.guiAuth === undefined
    ? Layer.succeed(GuiAuth, GuiAuth.of({
        options: { issuer: "", clientId: "", clientSecret: "", baseUrl: "", resource: "" },
        createSession: () => Effect.succeed(""),
        getSession: () => Effect.succeed(undefined),
        destroySession: () => Effect.void,
        rememberPending: () => Effect.succeed(""),
        takePending: () => Effect.succeed(undefined),
      }))
    : GuiAuth.layer(options.guiAuth).pipe(
        Layer.provide(databaseLayer),
        Layer.provide(secretsLayer),
      );

  // Provisioning (docs/internal/provisioning.md): the config service + job engine. The
  // config layer parses env (Effect Config) once; provisioning consumes it,
  // the store, the scaffold pipeline, and the SecretsProvider for capability
  // validation. One shared scaffold layer serves both the legacy /scaffold
  // routes and the new /provisioning routes (Scaffold.layer needs the
  // registry/directory/discovery/proxy/McpServer services, which the outer
  // `routes` provideMerge already supplies at runtime).
  const configLayer = PlatformConfigService.layer;
  const credentialsLayer = Credentials.layer.pipe(
    Layer.provide(Layer.mergeAll(databaseLayer, aclLayer)),
  );

  const controlPlaneBaseUrl = (options.baseUrl ?? `http://127.0.0.1:${options.port ?? 4100}`).replace(/\/+$/, "");
  const oauthBrokerLayer = OAuthBroker.layer({
    issuer: controlPlaneBaseUrl,
    defaultResource: options.oidc?.audience ?? `https://api.vibevarium.com/mcp`,
    signingSecret:
      options.oauthBrokerSigningSecret ??
      process.env.OAUTH_BROKER_SIGNING_KEY ??
      process.env.SESSION_ENCRYPTION_KEY ??
      "vibevarium-local-dev-oauth-broker-key",
  }).pipe(Layer.provide(databaseLayer));

  // Shared GitHub App provider for access sync and PR preview comments.
  // Absent (Layer.empty) in local dev when GitHub App credentials are unset.
  const githubLayer = options.scaffold?.github === undefined
    ? Layer.empty
    : GitHubAppProvider.layer({
        ...options.scaffold.github,
        appsRoot: options.scaffold.appsRoot ?? "/tmp",
      });
  const dashboardBaseUrl = (options.guiAuth?.guiOrigin ?? options.baseUrl)?.replace(/\/+$/, "");
  const dispatchNamespace = options.scaffold?.cloudflare?.dispatchNamespace;
  const accessSyncLayer = Layer.unwrap(Effect.gen(function*() {
    let cloudflare: { readonly accountId: string; readonly apiToken: string } | undefined = undefined;
    // Under Workers for Platforms (dispatchNamespace), Cloudflare IAM is namespace-scoped
    // rather than per-Worker; retire per-Worker CF IAM sync while keeping GitHub repo sync.
    if (options.scaffold?.cloudflare !== undefined && dispatchNamespace === undefined) {
      const secrets = yield* SecretsProvider;
      const token = yield* secrets.resolve("CLOUDFLARE_API_TOKEN");
      if (Option.isSome(token)) {
        cloudflare = {
          accountId: options.scaffold.cloudflare.accountId,
          apiToken: token.value,
        };
      }
    }
    return AccessSync.layer({ cloudflare });
  })).pipe(
    Layer.provide(secretsLayer),
    Layer.provide(aclLayer),
    Layer.provide(githubLayer),
  );
  const deployWorkflowRef = options.githubOidc?.allowedWorkflowRef ?? process.env.GITHUB_DEPLOY_WORKFLOW_REF ?? DEFAULT_ALLOWED_WORKFLOW_REF;
  const deployAudience = (options.githubOidc?.audience || options.baseUrl || "https://api.vibevarium.com").replace(/\/+$/, "");
  const telemetrySigningSecret = options.telemetry?.signingSecret ?? process.env.TELEMETRY_SIGNING_SECRET;
  const telemetryBaseUrl = controlPlaneBaseUrl;
  const telemetryProviderLayer: Layer.Layer<TelemetryProvider> =
    options.telemetry?.provider === "memory"
      ? TelemetryProvider.memoryLayer()
      : options.telemetry?.provider === "axiom" && options.telemetry.axiom !== undefined
        ? axiomTelemetryLayer({
            ...options.telemetry.axiom,
            fetch: options.fetch,
          })
        : TelemetryProvider.noopLayer;
  const otelRelay = makeOtelRelay({
    signingSecret: telemetrySigningSecret,
    rateLimitPerMin: options.telemetry?.rateLimitPerMin,
    maxBodyBytes: options.telemetry?.maxBodyBytes,
    upstream: options.telemetry?.upstream,
    fetch: options.fetch,
  });
  const telemetryDeployConfig = telemetrySigningSecret === undefined || telemetrySigningSecret.length === 0
    ? undefined
    : { baseUrl: telemetryBaseUrl, signingSecret: telemetrySigningSecret };
  const scaffoldLayer = Scaffold.layer({
    ...options.scaffold,
    githubActions: { workflowRef: deployWorkflowRef, audience: deployAudience },
    ...(telemetryDeployConfig === undefined ? {} : { telemetry: telemetryDeployConfig }),
  }).pipe(Layer.provide(Layer.mergeAll(secretsLayer, databaseLayer, accessSyncLayer)));
  // Per-app secrets → the app's own Worker secrets (Cloudflare). Built only
  // when the Cloudflare target is configured; the CF API token resolves via
  // the SecretsProvider (CLOUDFLARE_API_TOKEN). Absent otherwise — the routes
  // report app_secrets_unavailable.
  const appSecretsLayer = options.scaffold?.cloudflare === undefined
    ? Layer.empty
    : Layer.unwrap(Effect.gen(function*() {
        const secrets = yield* SecretsProvider;
        const token = yield* secrets.resolve("CLOUDFLARE_API_TOKEN");
        if (Option.isNone(token)) {
          yield* Effect.logWarning("[app-secrets] CLOUDFLARE_API_TOKEN unresolvable — app-secret store disabled");
          return Layer.empty as Layer.Layer<AppSecrets>;
        }
        return AppSecrets.layer({
          accountId: options.scaffold!.cloudflare!.accountId,
          apiToken: token.value,
          dispatchNamespace,
        }) as Layer.Layer<AppSecrets>;
      })).pipe(Layer.provide(secretsLayer));
  // JobRunner (docs/internal/jobs.md): the single durable-async engine. One worker
  // drains the jobs table and dispatches on kind; the built-in handlers
  // (provision + deliver_webhook) resolve their services here, then the worker
  // runs against the jobs table. The boot reaper makes execution survive a
  // redeploy. Always on: both provisioning and events write jobs.
  const runnerConfig = {
    maxAttempts: options.events?.maxAttempts ?? 8,
    retryScheduleMs: options.events?.retryScheduleMs ?? [30_000, 120_000, 600_000, 1_800_000, 7_200_000, 28_800_000],
    pollMs: options.events?.pollMs ?? 5_000,
    staleMs: 60_000,
  };
  // Handlers are Effects resolving Scaffold/Database/SecretsProvider; build the
  // Handlers service from them, then the worker consumes it (+ Database).
  const handlersLayer = Layer.unwrap(Effect.gen(function*() {
    const provision = yield* provisionHandler;
    const deliverWebhook = yield* deliverWebhookHandler;
    const deployApp = yield* deployAppHandler;
    const deployPreview = yield* deployPreviewHandler({ dashboardBaseUrl });
    const teardownPreview = yield* teardownPreviewHandler({ dashboardBaseUrl });
    const syncAppAccess = yield* syncAppAccessHandler;
    return Layer.succeed(
      Handlers,
      Handlers.of({
        resolve: {
          provision,
          deliver_webhook: deliverWebhook,
          deploy_app: deployApp,
          deploy_preview: deployPreview,
          teardown_preview: teardownPreview,
          sync_app_access: syncAppAccess,
        },
      }),
    );
  })).pipe(
    Layer.provide(scaffoldLayer),
    Layer.provide(accessSyncLayer),
    Layer.provide(githubLayer),
    Layer.provide(databaseLayer),
    Layer.provide(secretsLayer),
    Layer.provide(connectionsConfigLayer),
  );
  const jobRunnerWorkerLayer = JobRunner.worker(runnerConfig).pipe(
    Layer.provide(handlersLayer),
    Layer.provide(databaseLayer),
  );
  // The JobRunner service itself (for enqueue/get/history from events +
  // provisioning routes) — same deps as the worker minus the fork.
  const jobRunnerLayer = JobRunner.layer(runnerConfig).pipe(
    Layer.provide(handlersLayer),
    Layer.provide(databaseLayer),
  );

  const provisioningLayer = Provisioning.layer.pipe(
    Layer.provide(scaffoldLayer),
    Layer.provide(databaseLayer),
    Layer.provide(configLayer),
    Layer.provide(jobRunnerLayer),
    Layer.provide(secretsLayer),
  );

  // Events service always loads; an empty webhook catalog disables ingress.
  const eventsEnabled = Object.keys(validatedConnectionsConfig.webhooks).length > 0;
  const eventsLayer = Events.layer({ enabled: eventsEnabled }).pipe(
    Layer.provide(databaseLayer),
    Layer.provide(secretsLayer),
    Layer.provide(jobRunnerLayer),
    Layer.provide(connectionsConfigLayer),
  );

  const routes = Layer.mergeAll(
    gatewayRegistrations.pipe(Layer.provide(aclLayer)),
    // Control-plane MCP tools (control_*): the platform's own control surface,
    // agent-callable under the reserved `control` alias. Needs Registry +
    // Provisioning (+ Acl, TelemetryProvider) in context — same bearer/M2M
    // auth as the rest of /mcp.
    makeControlToolsRegistration({ telemetrySigningSecret }).pipe(
      Layer.provide(provisioningLayer),
      Layer.provide(scaffoldLayer),
      Layer.provide(configLayer),
      Layer.provide(aclLayer),
      Layer.provide(telemetryProviderLayer),
      Layer.provide(otelRelay.cacheLayer),
      Layer.provide(appSecretsLayer),
    ),
    otelRelay.routesLayer.pipe(
      Layer.provide(telemetryProviderLayer),
    ),
    telemetryRoutes(makeGated({ authEnabled, guiAuthEnabled }), {
      signingSecret: telemetrySigningSecret,
    }).pipe(
      Layer.provide(telemetryProviderLayer),
      Layer.provide(aclLayer),
      Layer.provide(otelRelay.cacheLayer),
      Layer.provide(appSecretsLayer),
    ),
    operationalRoutes({ authEnabled, guiAuthEnabled, githubOrg: options.scaffold?.github?.org }).pipe(
      Layer.provide(aclLayer),
    ),
    previewWebhookRoutes(makeGated({ authEnabled, guiAuthEnabled })).pipe(
      Layer.provide(databaseLayer),
      Layer.provide(aclLayer),
      Layer.provide(secretsLayer),
      Layer.provide(jobRunnerLayer),
    ),
    deployRoutes({
      oidc: options.githubOidc ?? {
        audience: deployAudience,
        repositoryOwner: options.scaffold?.github?.org ?? process.env.GITHUB_ORG ?? "terrarium-sandbox",
        allowedWorkflowRef: deployWorkflowRef,
      },
      cloudflare: options.scaffold?.cloudflare === undefined
        ? undefined
        : {
          accountId: options.scaffold.cloudflare.accountId,
          domain: options.scaffold.cloudflare.domain,
          zoneId: options.scaffold.cloudflare.zoneId,
          dispatchNamespace: options.scaffold.cloudflare.dispatchNamespace,
        },
      casdoor: options.scaffold?.casdoor,
      telemetry: telemetryDeployConfig,
      dashboardBaseUrl,
    }).pipe(
      Layer.provide(databaseLayer),
      Layer.provide(secretsLayer),
      Layer.provide(githubLayer),
    ),
    eventsRoutes(makeGated({ authEnabled, guiAuthEnabled })).pipe(
      Layer.provide(eventsLayer),
      Layer.provide(aclLayer),
      Layer.provide(secretsLayer),
      Layer.provide(connectionsConfigLayer),
    ),
    jobRunnerWorkerLayer,
    authFlowRoutes(authEnabled).pipe(Layer.provide(aclLayer)),
    Scaffold.routes(makeGated({ authEnabled, guiAuthEnabled })).pipe(Layer.provide(scaffoldLayer)),
    Provisioning.routes(makeGated({ authEnabled, guiAuthEnabled })).pipe(
      Layer.provide(aclLayer),
      Layer.provide(provisioningLayer),
      Layer.provide(configLayer),
    ),
    aclRoutes(makeGated({ authEnabled, guiAuthEnabled }), {
      cloudflareAccountId: options.scaffold?.cloudflare?.accountId,
    }).pipe(
      Layer.provide(aclLayer),
      Layer.provide(jobRunnerLayer),
    ),
    credentialsRoutes(makeGated({ authEnabled, guiAuthEnabled })).pipe(
      Layer.provide(aclLayer),
    ),
    oauthBrokerRoutes(makeGated({ authEnabled, guiAuthEnabled }), {
      domain: options.scaffold?.cloudflare?.domain,
    }).pipe(
      Layer.provide(aclLayer),
    ),
    edgeRoutes({
      edgeSecret: options.edgeGatewaySecret ?? process.env.EDGE_GATEWAY_SECRET,
    }).pipe(
      Layer.provide(aclLayer),
    ),
    integrationRoutes({
      authEnabled,
      appSecrets: options.appSecrets ?? {},
    }, makeGated({ authEnabled, guiAuthEnabled })).pipe(
      Layer.provide(Integrations.layer),
      Layer.provide(connectionsConfigLayer),
      // The unified /proxy/:target/* dispatches to provider connections when
      // the target is a registered provider.
      Layer.provide(connectionsLayer),
      // SECRETS_PROVIDER=aws|env (default env) — see SECRETS-SPIKE.md
      Layer.provide(Layer.unwrap(Effect.sync(SecretsProvider.layerFromEnv))),
    ),
    connectionRoutes({
      authEnabled,
      guiAuthEnabled,
      appSecrets: options.appSecrets ?? {},
    }).pipe(
      Layer.provide(connectionsLayer),
      Layer.provide(secretsLayer),
    ),
    // App-scoped Worker secrets only. Platform secret values are externally
    // provisioned and can only be resolved by statically configured consumers.
    secretsRoutes(makeGated({ authEnabled, guiAuthEnabled })).pipe(
      Layer.provide(aclLayer),
      Layer.provide(appSecretsLayer),
    ),
    scheduledDiscovery(options.discoveryIntervalMs ?? 30_000),
  ).pipe(
    // The Effect MCP transport mounts on an internal-only path; the public
    // /mcp surface is the bearer gate + discovery docs in mcp-gate.ts.
    Layer.provide(McpServer.layerHttp({
      name: "vibevarium-meta-mcp",
      version: "0.0.1",
      path: MCP_INTERNAL_PATH,
      // External MCP clients can still connect over the older transport.
      protocols: [PlatformMcpProtocol, McpProtocol.v2025_11_25],
    })),
    Layer.provide(servicesLayer),
  );

  const mcpGate = mcpGateRoutes({
    baseUrl: controlPlaneBaseUrl,
    resource: options.oidc?.audience ?? `https://api.vibevarium.com/mcp`,
    authEnabled,
    issuer: options.oidc?.issuer,
    advertiseBroker: options.advertiseOAuthBroker ?? guiAuthEnabled,
  });

  // The GUI is mounted last: its /* fallback must lose to every API route.
  const allRoutes = Layer.mergeAll(
    routes,
    mcpGate,
    HttpRouter.add("GET", "/health", HttpServerResponse.text("ok")),
    // Config provenance for ops/debugging — key NAMES and providers only,
    // never values. Ungated intentionally (same trust level as /health).
    // See SECRETS-SPIKE.md.
    HttpRouter.add("GET", "/config-check", Effect.gen(function*() {
      const keys = [
        ["TERRARIUM_ISSUER", process.env.TERRARIUM_ISSUER],
        ["CONTROL_PLANE_ISSUER", process.env.CONTROL_PLANE_ISSUER],
        ["CONTROL_PLANE_AUDIENCE", process.env.CONTROL_PLANE_AUDIENCE],
        ["GIT_PROVIDER", process.env.GIT_PROVIDER],
        ["GITHUB_APP_ID", process.env.GITHUB_APP_ID],
        ["GITHUB_APP_INSTALLATION_ID", process.env.GITHUB_APP_INSTALLATION_ID],
        ["GITHUB_APP_PRIVATE_KEY", process.env.GITHUB_APP_PRIVATE_KEY],
        ["GITHUB_APP_PRIVATE_KEY_PATH", process.env.GITHUB_APP_PRIVATE_KEY_PATH],
        ["CLOUDFLARE_API_TOKEN", process.env.CLOUDFLARE_API_TOKEN],
        ["CLOUDFLARE_ACCOUNT_ID", process.env.CLOUDFLARE_ACCOUNT_ID],
        ["CLOUDFLARE_ZONE_ID", process.env.CLOUDFLARE_ZONE_ID],
        ["CLOUDFLARE_WORKERS_SUBDOMAIN", process.env.CLOUDFLARE_WORKERS_SUBDOMAIN],
        ["CLOUDFLARE_DISPATCH_NAMESPACE", process.env.CLOUDFLARE_DISPATCH_NAMESPACE],
        ["ROUTER_KV_NAMESPACE_ID", process.env.ROUTER_KV_NAMESPACE_ID],
        ["EDGE_GATEWAY_SECRET", process.env.EDGE_GATEWAY_SECRET],
        ["OAUTH_BROKER_SIGNING_KEY", process.env.OAUTH_BROKER_SIGNING_KEY],
        ["CASDOOR_ISSUER", process.env.CASDOOR_ISSUER],
        ["GUI_APP_ID", process.env.GUI_APP_ID],
        ["GUI_APP_SECRET", process.env.GUI_APP_SECRET],
        ["SESSION_ENCRYPTION_KEY", process.env.SESSION_ENCRYPTION_KEY],
        ["WORKOS_CLIENT_ID", process.env.WORKOS_CLIENT_ID],
        ["GITHUB_OAUTH_CLIENT_ID", process.env.GITHUB_OAUTH_CLIENT_ID],
        ["GITHUB_OAUTH_CLIENT_SECRET", process.env.GITHUB_OAUTH_CLIENT_SECRET],
        ["LINEAR_OAUTH_CLIENT_ID", process.env.LINEAR_OAUTH_CLIENT_ID],
        ["LINEAR_OAUTH_CLIENT_SECRET", process.env.LINEAR_OAUTH_CLIENT_SECRET],
        ["CONNECTIONS_TOKEN_ENCRYPTION_KEY", process.env.CONNECTIONS_TOKEN_ENCRYPTION_KEY],
        ["TELEMETRY_PROVIDER", process.env.TELEMETRY_PROVIDER],
        ["TELEMETRY_SIGNING_SECRET", process.env.TELEMETRY_SIGNING_SECRET],
        ["AXIOM_API_TOKEN", process.env.AXIOM_API_TOKEN],
        ["AXIOM_INGEST_TOKEN", process.env.AXIOM_INGEST_TOKEN],
        ["AXIOM_LOGS_DATASET", process.env.AXIOM_LOGS_DATASET],
        ["AXIOM_TRACES_DATASET", process.env.AXIOM_TRACES_DATASET],
        ["AXIOM_PREVIEWS_LOGS_DATASET", process.env.AXIOM_PREVIEWS_LOGS_DATASET],
        ["AXIOM_PREVIEWS_TRACES_DATASET", process.env.AXIOM_PREVIEWS_TRACES_DATASET],
      ] as const;
      const fromSecrets = new Set(bootSecretsReport.resolved);
      const config: Record<string, { set: boolean; source: string }> = {};
      for (const [name, value] of keys) {
        config[name] = {
          set: value !== undefined,
          source: fromSecrets.has(name)
            ? "aws-secrets-manager"
            : value !== undefined
            ? "env"
            : "unset",
        };
      }
      const body: Record<string, unknown> = {
        deployedGitSha: process.env.DEPLOYED_GIT_SHA ?? null,
        secretsProvider: process.env.SECRETS_PROVIDER === "aws" && hasAwsCredentialsForCheck()
          ? "aws"
          : "env",
        resolvedFromSecrets: bootSecretsReport.resolved,
        failedFromSecrets: bootSecretsReport.failed,
        config,
      };
      // Database provenance — driver + HOST ONLY, never credentials.
      const databaseUrl = process.env.DATABASE_URL;
      if (databaseUrl !== undefined) {
        try {
          const parsed = new URL(databaseUrl);
          body["database"] = {
            driver: "postgres",
            host: parsed.host,
            database: parsed.pathname.replace(/^\//, ""),
            source: bootSecretsReport.resolved.includes("DATABASE_URL")
              ? "aws-secrets-manager"
              : "env",
          };
        } catch {
          body["database"] = { driver: "postgres", host: "unparseable-url", source: "env" };
        }
      } else {
        body["database"] = {
          driver: "pglite",
          path: process.env.DATABASE_PATH ?? ":memory:",
          source: process.env.DATABASE_PATH !== undefined ? "env" : "unset",
        };
      }
      if (bootSecretsReport.prefix !== undefined) {
        body["secretsPrefix"] = bootSecretsReport.prefix;
      }
      return yield* HttpServerResponse.json(body);
    })),
    guiRoutes(options.guiDir === undefined ? {} : { staticDir: options.guiDir }),
  );

  const authLayer = options.oidc === undefined
    ? Layer.succeed(Auth, Auth.of({
        issuer: "auth-disabled",
        audience: "auth-disabled",
        verify: () => Effect.fail(new InvalidTokenError({ message: "Bearer authentication is disabled", cause: undefined })),
        refreshJwks: () => Effect.void,
      }))
    : Auth.layer(options.oidc);

  // CORS for the GUI when it's on a different subdomain (SPA on Cloudflare at
  // platform., API here at api.). Same-site, so the SameSite=Lax session
  // cookie rides along on credentialed fetches. Unset → same-origin (no CORS).
  const guiOrigin = options.guiAuth?.guiOrigin;

  const toHttpApp = HttpRouter.toHttpEffect(allRoutes);
  const toHttpAppCors = guiOrigin === undefined
    ? toHttpApp
    : Effect.map(toHttpApp, (app) =>
        HttpMiddleware.cors({
          allowedOrigins: [guiOrigin],
          allowedMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
          // Omit allowedHeaders so the preflight reflects whatever the browser
          // requests (browser tracing adds traceparent/b3/x-b3-* that a fixed
          // allow-list keeps rejecting).
          credentials: true,
        })(app),
      );

  return Layer.unwrap(
    Effect.map(toHttpAppCors, (app) => HttpServer.serve()(app)),
  ).pipe(
    Layer.provide(authLayer),
    Layer.provide(guiAuthLayer),
    Layer.provide(credentialsLayer),
    Layer.provide(oauthBrokerLayer),
    // Connections (with its Database/SecretsProvider inputs) stays in the
    // built context so the unified proxy dispatch and demos can reach it.
    Layer.provideMerge(connectionsLayer),
    Layer.provideMerge(secretsLayer),
    Layer.provideMerge(NodeHttpServer.layer(createServer, {
      port: options.port ?? 0,
      host: options.host ?? "127.0.0.1",
    })),
  ) as Layer.Layer<
    | HttpServer.HttpServer
    // provideMerge keeps Connections (and the Database/SecretsProvider services
    // it consumes) in the built context so the unified proxy dispatch and demo
    // scripts can reach them directly.
    | Connections
    | Database
    | SecretsProvider,
    import("@vibevarium/auth").DiscoveryError | import("effect/http/HttpServerError").ServeError,
    never
  >;
};

/** Build the control plane for the caller's Scope, returning its ephemeral or configured address. */
export const startControlPlane = (options: ControlPlaneOptions = {}) =>
  Effect.gen(function*() {
    const context = yield* Layer.build(controlPlaneServer(options));
    const server = Context.get(context, HttpServer.HttpServer);
    return { url: HttpServer.formatAddress(server.address).replace(/\/$/, "") };
  });
