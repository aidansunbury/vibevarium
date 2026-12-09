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
import { CurrentActor, isEdgeMode, requireAuth } from "./auth.ts";
import { eventsSecretFromEnv, platformHookRoute } from "./hooks.ts";
import { makeAppTelemetry, otelConfigFromEnv } from "./telemetry.ts";

export const Database = Cloudflare.D1.Database("Database", {
  name: process.env.D1_DATABASE_NAME ?? "vibevarium-app-data",
  migrations: "./migrations",
});

/** Optional per-app object storage, bound to the Worker as `Bucket`. */
const bucketName = process.env.R2_BUCKET_NAME?.trim();
export const Bucket = bucketName ? Cloudflare.R2.Bucket("Bucket", { name: bucketName }) : undefined;

/**
 * When deployed into a Cloudflare Workers for Platforms Dispatch Namespace
 * (`CLOUDFLARE_DISPATCH_NAMESPACE`), all traffic (including static SPA assets)
 * enters exclusively through the platform's Edge Dispatch Worker — no direct
 * custom domain or `workers.dev` route exists.
 */
const dispatchNamespace = process.env.CLOUDFLARE_DISPATCH_NAMESPACE?.trim() || undefined;

/** Paths that always run through the Worker instead of the asset layer. */
const workerFirstPaths = [
  "/mcp*",
  "/whoami",
  "/_vibevarium/*",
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

const resolveDomain = () => {
  if (dispatchNamespace !== undefined) return { namespace: dispatchNamespace, domain: null };
  if (process.env.APP_HOSTNAME === undefined) return { domain: null };
  const zoneId = process.env.CLOUDFLARE_ZONE_ID?.trim();
  if (!zoneId) {
    throw new Error("APP_HOSTNAME requires CLOUDFLARE_ZONE_ID when not deploying to a dispatch namespace");
  }
  return {
    domain: {
      name: process.env.APP_HOSTNAME,
      zoneId,
    },
  };
};

const envValue = (primary: string, legacy: string): string | undefined =>
  process.env[primary] ?? process.env[legacy];

const edgeMode = envValue("VIBEVARIUM_EDGE_MODE", "TERRARIUM_EDGE_MODE");
const issuer = envValue("VIBEVARIUM_ISSUER", "TERRARIUM_ISSUER");
const platformAudience = envValue("VIBEVARIUM_PLATFORM_AUDIENCE", "TERRARIUM_PLATFORM_AUDIENCE");
const m2mClientId = envValue("VIBEVARIUM_M2M_CLIENT_ID", "TERRARIUM_M2M_CLIENT_ID");
const m2mClientSecret = envValue("VIBEVARIUM_M2M_CLIENT_SECRET", "TERRARIUM_M2M_CLIENT_SECRET");
const eventsSecretEnv = envValue("VIBEVARIUM_EVENTS_SECRET", "TERRARIUM_EVENTS_SECRET");

export default class AppWorker extends Cloudflare.Worker<AppWorker>()(
  "AppWorker",
  {
    name: process.env.WORKER_NAME ?? "vibevarium-app",
    main: import.meta.url,
    ...resolveDomain(),
    assets: {
      directory: "./web/dist",
      runWorkerFirst: workerFirstPaths,
      notFoundHandling: "single-page-application",
    },
    env: {
      ...(edgeMode === undefined ? {} : { VIBEVARIUM_EDGE_MODE: edgeMode }),
      ...(process.env.OTEL_EXPORTER_OTLP_ENDPOINT === undefined
        ? {}
        : { OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT }),
      ...(process.env.OTEL_EXPORTER_OTLP_HEADERS === undefined
        ? {}
        : { OTEL_EXPORTER_OTLP_HEADERS: Redacted.make(process.env.OTEL_EXPORTER_OTLP_HEADERS) }),
      ...(issuer === undefined ? {} : { VIBEVARIUM_ISSUER: issuer }),
      ...(platformAudience === undefined ? {} : { VIBEVARIUM_PLATFORM_AUDIENCE: platformAudience }),
      ...(m2mClientId === undefined ? {} : { VIBEVARIUM_M2M_CLIENT_ID: m2mClientId }),
      ...(m2mClientSecret === undefined ? {} : { VIBEVARIUM_M2M_CLIENT_SECRET: Redacted.make(m2mClientSecret) }),
      ...(eventsSecretEnv === undefined ? {} : { VIBEVARIUM_EVENTS_SECRET: eventsSecretEnv }),
    },
  },
  Effect.gen(function*() {
    const database = yield* Cloudflare.D1.QueryDatabase(yield* Database);
    if (Bucket !== undefined) {
      yield* Cloudflare.R2.ReadWriteBucket(yield* Bucket);
    }
    const env = Option.getOrElse(
      yield* Effect.serviceOption(Cloudflare.Workers.WorkerEnvironment),
      () => ({} as Record<string, unknown>),
    );
    const mcp = yield* registerPlaceholderTools.pipe(
      Layer.provideMerge(McpServer.layerHttpRequestScoped({
        name: process.env.WORKER_NAME ?? "app",
        version: "0.0.1",
        path: "/mcp",
        protocols: [McpProtocol.v2026_07_28],
      })),
      HttpRouter.toHttpEffect,
    );

    const eventsSecret = eventsSecretFromEnv(env);
    const telemetry = yield* makeAppTelemetry(
      otelConfigFromEnv(env, process.env.WORKER_NAME ?? "vibevarium-app"),
    );

    const protect = <E, R, EX = never>(
      surface: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | EX>,
    ): Effect.Effect<HttpServerResponse.HttpServerResponse, E, Exclude<R, CurrentActor> | EX> =>
      requireAuth(surface, env) as Effect.Effect<
        HttpServerResponse.HttpServerResponse,
        E,
        Exclude<R, CurrentActor> | EX
      >;

    const whoami = Effect.gen(function*() {
      const actor = yield* Effect.serviceOption(CurrentActor);
      return yield* HttpServerResponse.json({
        actor: Option.getOrNull(actor),
        auth: isEdgeMode(env) ? "edge" : "local",
      });
    });

    return {
      fetch: telemetry.traceRequest(
        Effect.gen(function*() {
          const request = yield* HttpServerRequest;
          const path = new URL(request.url, "http://app.local").pathname;

          if (path === "/health") return HttpServerResponse.text("ok");
          if (path === "/hooks/platform") {
            return yield* platformHookRoute(eventsSecret, (_envelope) => Effect.void).pipe(Effect.orDie);
          }
          if (path === "/d1-health") {
            const row = yield* database.prepare(
              "SELECT value FROM app_metadata WHERE key = 'surface'",
            ).all<{ value: string }>();
            return yield* HttpServerResponse.json({ d1: "bound", rows: row.results });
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
