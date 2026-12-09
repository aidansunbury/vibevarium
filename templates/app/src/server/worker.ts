import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { makeMcpHandler } from "./mcp.ts";
import { eventsSecretFromEnv } from "./platform/hooks.ts";
import { makeAppTelemetry, otelConfigFromEnv } from "./platform/telemetry.ts";
import { makeAppRoutes } from "./routes.ts";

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
      directory: "./dist/web",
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
    const mcp = yield* makeMcpHandler(process.env.WORKER_NAME ?? "app");
    const eventsSecret = eventsSecretFromEnv(env);
    const telemetry = yield* makeAppTelemetry(
      otelConfigFromEnv(env, process.env.WORKER_NAME ?? "vibevarium-app"),
    );
    const handleRequest = makeAppRoutes({ database, env, eventsSecret, mcp });

    return {
      fetch: telemetry.traceRequest(
        handleRequest,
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
