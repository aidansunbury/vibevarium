import * as Redacted from "effect/Redacted";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { aclConfigFromEnv, AppAcl } from "./acl.ts";
import { Auth, authConfigFromEnv, CurrentActor, requireAuth } from "./auth.ts";
import {
  AuthFlow,
  authFlowConfigFromEnv,
  callbackRoute,
  loginRoute,
  logoutRoute,
  meRoute,
} from "./auth-flow.ts";
import { eventsSecretFromEnv, platformHookRoute } from "./hooks.ts";
import { makeAppTelemetry, otelConfigFromEnv } from "./telemetry.ts";

export const Database = Cloudflare.D1.Database("Database", {
  name: process.env.D1_DATABASE_NAME ?? "vibevarium-app-data",
  migrations: "./migrations",
});

/** Optional per-app object storage, bound to the Worker as `Bucket`. */
const bucketName = process.env.R2_BUCKET_NAME?.trim();
export const Bucket = bucketName ? Cloudflare.R2.Bucket("Bucket", { name: bucketName }) : undefined;

// AUTH SEAM: off by default. Deploy with TERRARIUM_ISSUER set (and optionally
// TERRARIUM_AUDIENCE / TERRARIUM_PLATFORM_AUDIENCE) to require a credential on
// every API surface — a platform/own-audience bearer, or the D1-backed session
// cookie from the auth-code + PKCE flow (src/auth-flow.ts, on when
// TERRARIUM_CLIENT_ID/SECRET are set). Unauthenticated: API requests get 401
// + WWW-Authenticate, HTML requests get 302 → /auth/login. The SPA discovers
// the mode from the public /auth/status route.
const issuer = process.env.TERRARIUM_ISSUER;
const audience = process.env.TERRARIUM_AUDIENCE;
const platformAudience = process.env.TERRARIUM_PLATFORM_AUDIENCE;

/** Paths that always run through the Worker instead of the asset layer. */
const workerFirstPaths = [
  "/mcp*",
  "/whoami",
  "/auth/*",
  "/health",
  "/d1-health",
  "/hooks/*",
];

const registerPlaceholderTools = Layer.effectDiscard(
  Effect.gen(function*() {
    const server = yield* McpServer.McpServer;
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "ping",
        description: "Check that the app MCP server is reachable.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      }),
      annotations: Context.empty(),
      handle: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
            structuredContent: { ok: true },
          }),
        ),
    });
  }),
);

export default class AppWorker extends Cloudflare.Worker<AppWorker>()(
  "AppWorker",
  {
    name: process.env.WORKER_NAME ?? "vibevarium-app",
    main: import.meta.url,
    domain: process.env.APP_HOSTNAME === undefined
      ? null
      : {
          name: process.env.APP_HOSTNAME,
          // Zone for the hostname's base domain. Defaults to vibevarium.com;
          // forks override via CLOUDFLARE_ZONE_ID.
          zoneId: process.env.CLOUDFLARE_ZONE_ID ?? "c6ae3b555628f3c6c0fb3883c479dcc4",
        },
    // The React SPA, built by vite into web/dist. API paths run worker-first;
    // everything else serves assets, with SPA fallback for client-side routes.
    // NOTE: page loads (`GET /`) are served by the asset layer and never run
    // this Worker, so the no-logged-out-state guarantee is enforced
    // client-side: the SPA's first act is `/auth/me`, which 401s without a
    // session and bounces the browser to `/auth/login` (302 to the provider).
    // Worker-first API routes additionally 302 HTML requests to /auth/login.
    assets: {
      directory: "./web/dist",
      runWorkerFirst: workerFirstPaths,
      notFoundHandling: "single-page-application",
    },
    env: {
      // Standard OTel env vars (docs/observability.md): compute-agnostic OTLP
      // export to the control-plane ingest relay. Headers carry the write-only
      // HMAC token and are stored as an encrypted Worker secret via Redacted.
      ...(process.env.OTEL_EXPORTER_OTLP_ENDPOINT === undefined
        ? {}
        : { OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT }),
      ...(process.env.OTEL_EXPORTER_OTLP_HEADERS === undefined
        ? {}
        : { OTEL_EXPORTER_OTLP_HEADERS: Redacted.make(process.env.OTEL_EXPORTER_OTLP_HEADERS) }),
      ...(issuer === undefined
        ? {}
        : {
          TERRARIUM_ISSUER: issuer,
          ...(audience === undefined ? {} : { TERRARIUM_AUDIENCE: audience }),
          ...(platformAudience === undefined ? {} : { TERRARIUM_PLATFORM_AUDIENCE: platformAudience }),
          // The per-app OIDC client that powers the SPA's auth-code + PKCE login.
          // The scaffold's auto-registration provides these. Unset → the session
          // flow is off and only bearer auth applies.
          ...(process.env.TERRARIUM_CLIENT_ID === undefined
            ? {}
            : { TERRARIUM_CLIENT_ID: process.env.TERRARIUM_CLIENT_ID }),
          ...(process.env.TERRARIUM_CLIENT_SECRET === undefined
            ? {}
            : { TERRARIUM_CLIENT_SECRET: process.env.TERRARIUM_CLIENT_SECRET }),
          ...(process.env.TERRARIUM_M2M_CLIENT_ID === undefined
            ? {}
            : { TERRARIUM_M2M_CLIENT_ID: process.env.TERRARIUM_M2M_CLIENT_ID }),
          ...(process.env.TERRARIUM_M2M_CLIENT_SECRET === undefined
            ? {}
            : { TERRARIUM_M2M_CLIENT_SECRET: Redacted.make(process.env.TERRARIUM_M2M_CLIENT_SECRET) }),
          // Control-plane API origin for runtime ACL policy fetches (Phase 1).
          ...(process.env.TERRARIUM_CONTROL_PLANE_URL === undefined
            ? {}
            : { TERRARIUM_CONTROL_PLANE_URL: process.env.TERRARIUM_CONTROL_PLANE_URL }),
          ...(process.env.TERRARIUM_ACL_CACHE_TTL_MS === undefined
            ? {}
            : { TERRARIUM_ACL_CACHE_TTL_MS: process.env.TERRARIUM_ACL_CACHE_TTL_MS }),
          ...(process.env.TERRARIUM_ACL_STALE_MAX_MS === undefined
            ? {}
            : { TERRARIUM_ACL_STALE_MAX_MS: process.env.TERRARIUM_ACL_STALE_MAX_MS }),
          // Platform event delivery secret (docs/internal/events.md): the control plane
          // signs each /hooks/platform delivery with it. Provisioned by the
          // scaffold; unset → the events seam is off.
          ...(process.env.TERRARIUM_EVENTS_SECRET === undefined
            ? {}
            : { TERRARIUM_EVENTS_SECRET: process.env.TERRARIUM_EVENTS_SECRET }),
        }),
    },
  },
  Effect.gen(function*() {
    const database = yield* Cloudflare.D1.QueryDatabase(yield* Database);
    if (Bucket !== undefined) {
      yield* Cloudflare.R2.ReadWriteBucket(yield* Bucket);
    }
    // Worker init also runs while Alchemy plans the deploy, where the runtime
    // environment may not be provided. The runtime bridge always supplies it.
    const env = Option.getOrElse(
      yield* Effect.serviceOption(Cloudflare.Workers.WorkerEnvironment),
      () => ({}),
    );
    const authConfig = authConfigFromEnv(env);
    const mcp = yield* registerPlaceholderTools.pipe(
      Layer.provideMerge(McpServer.layerHttpRequestScoped({
        name: process.env.WORKER_NAME ?? "app",
        version: "0.0.1",
        path: "/mcp",
        protocols: [McpProtocol.v2026_07_28],
      })),
      HttpRouter.toHttpEffect,
    );

    // Build the Auth service once per isolate when auth is on: it fetches the
    // issuer's discovery document and holds a cached JWKS client.
    const authContext = authConfig === undefined
      ? undefined
      : Context.make(Auth, Context.get(yield* Layer.build(Auth.layer(authConfig)), Auth));

    // The session login flow (auth-code + PKCE, D1-backed sessions) is on only
    // when the per-app OIDC client is configured alongside the issuer.
    const flowConfig = authFlowConfigFromEnv(env as Record<string, unknown>);
    const flowService = flowConfig === undefined ? undefined : AuthFlow.make(flowConfig, database);

    // Runtime ACL enforcement (Phase 1): checks restricted app membership
    // against the control plane's /internal/authz/policy endpoint with short
    // isolate + D1 caching and fail-closed semantics.
    const aclConfig = aclConfigFromEnv(env as Record<string, unknown>);
    const aclService = aclConfig === undefined ? undefined : AppAcl.make(aclConfig, database);

    // The events seam (docs/internal/events.md): /hooks/platform receives platform-
    // signed event deliveries when the app has subscriptions. Off unless the
    // scaffold provisioned TERRARIUM_EVENTS_SECRET.
    const eventsSecret = eventsSecretFromEnv(env as Record<string, unknown>);

    // Compute-agnostic Effect v4 OTLP telemetry (docs/observability.md).
    // Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
    const telemetry = yield* makeAppTelemetry(
      otelConfigFromEnv(env as Record<string, unknown>, process.env.WORKER_NAME ?? "vibevarium-app"),
    );

    const withAcl = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      aclService === undefined
        ? effect
        : (effect.pipe(Effect.provideService(AppAcl, aclService)) as Effect.Effect<A, E, R>);

    /**
     * Wrap an API surface with auth when it is on. requireAuth needs Auth (and
     * optionally AuthFlow for session-cookie support and AppAcl for restricted
     * ACL enforcement) in the environment; the pre-built context provides them
     * per request without re-fetching discovery.
     */
    const protect = <E, R, EX = never>(
      surface: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | EX>,
    ): Effect.Effect<HttpServerResponse.HttpServerResponse, E, Exclude<R, CurrentActor> | EX> => {
      if (authContext === undefined) return surface as Effect.Effect<HttpServerResponse.HttpServerResponse, E, Exclude<R, CurrentActor> | EX>;
      const authed = requireAuth(surface);
      const withFlow = flowService === undefined
        ? authed
        : authed.pipe(Effect.provideService(AuthFlow, flowService));
      const provided = withAcl(withFlow).pipe(Effect.provide(authContext));
      return provided as Effect.Effect<HttpServerResponse.HttpServerResponse, E, Exclude<R, CurrentActor> | EX>;
    };

    const whoami = Effect.gen(function*() {
      const actor = yield* Effect.serviceOption(CurrentActor);
      return yield* HttpServerResponse.json({
        actor: Option.getOrNull(actor),
        auth: authConfig === undefined ? "off" : "on",
      });
    });

    return {
      fetch: telemetry.traceRequest(
        Effect.gen(function*() {
          const request = yield* HttpServerRequest;
          const path = new URL(request.url, "http://app.local").pathname;

          // Public operational + discovery routes.
          if (path === "/health") return HttpServerResponse.text("ok");
          // Platform event delivery (docs/internal/events.md): platform-signed, not
          // user-auth — the signature authenticates the control plane. The app
          // authorizes what it does with each verified event.
          if (path === "/hooks/platform") {
            return yield* platformHookRoute(eventsSecret, (envelope) =>
              aclService !== undefined && envelope.source === "platform" && envelope.type === "acl.updated"
                ? aclService.invalidate()
                : Effect.void
            ).pipe(Effect.orDie);
          }
          if (path === "/auth/status") {
            return yield* HttpServerResponse.json({
              enabled: authConfig !== undefined,
              ...(authConfig === undefined ? {} : { issuer: authConfig.issuer }),
            });
          }
          if (path === "/d1-health") {
            const row = yield* database.prepare(
              "SELECT value FROM app_metadata WHERE key = 'surface'",
            ).all<{ value: string }>();
            return yield* HttpServerResponse.json({ d1: "bound", rows: row.results });
          }

          // Session login flow (auth-code + PKCE). Public by design: these
          // routes ARE the way a user authenticates. Never wrapped by
          // requireAuth — that would be a redirect loop.
          if (flowService !== undefined) {
            if (path === "/auth/login") return yield* loginRoute.pipe(Effect.provideService(AuthFlow, flowService), Effect.orDie);
            if (path === "/auth/callback") {
              return yield* withAcl(callbackRoute.pipe(Effect.provideService(AuthFlow, flowService))).pipe(Effect.orDie);
            }
            if (path === "/auth/logout") {
              return yield* logoutRoute.pipe(Effect.provideService(AuthFlow, flowService), Effect.orDie);
            }
            if (path === "/auth/me") {
              return yield* withAcl(meRoute.pipe(Effect.provideService(AuthFlow, flowService))).pipe(Effect.orDie);
            }
          }

          if (path === "/whoami") return yield* protect(Effect.orDie(whoami));
          if (path.startsWith("/mcp")) return yield* protect(Effect.orDie(mcp));
          return HttpServerResponse.text("Not found", { status: 404 });
        }),
        (flush) =>
          Effect.serviceOption(Cloudflare.Workers.WorkerExecutionContext).pipe(
            Effect.flatMap(
              Option.match({
                onNone: () => flush,
                onSome: (ctx) => ctx.waitUntil(flush).pipe(Effect.orDie),
              }),
            ),
          ),
      ),
    };
  }).pipe(
    Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
    Effect.provide(Cloudflare.D1.QueryDatabaseBinding),
    Effect.orDie,
  ),
) {}
