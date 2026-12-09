/**
 * Cloudflare Workers for Platforms Dynamic Dispatch Worker (`vibevarium-edge-gateway`).
 *
 * Mounted on `*.<domain>/*` with a Dispatch Namespace binding (`VibevariumApps`).
 * Deployed once by platform infra (`packages/infra/src/main-ecs.ts`), never
 * redeployed when apps or PR previews are created/deleted.
 */
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { createEdgeGatewayHandler, type DispatchNamespaceLike } from "./handler.ts";

const envValue = (primary: string, legacy?: string): string | undefined =>
  process.env[primary] ?? (legacy === undefined ? undefined : process.env[legacy]);

const domain = envValue("VIBEVARIUM_DOMAIN", "TERRARIUM_DOMAIN") ?? "vibevarium.local";
const zoneId = process.env.CLOUDFLARE_ZONE_ID?.trim();
const dispatchNamespaceName = process.env.CLOUDFLARE_DISPATCH_NAMESPACE ?? "vibevarium-apps";
const issuerEnv = envValue("VIBEVARIUM_ISSUER", "TERRARIUM_ISSUER");

export const AppsDispatchNamespace = Cloudflare.WorkersForPlatforms.DispatchNamespace(
  "VibevariumApps",
  {
    name: dispatchNamespaceName,
  },
);

export default class EdgeGatewayWorker extends Cloudflare.Worker<EdgeGatewayWorker>()(
  "EdgeGatewayWorker",
  {
    name: process.env.EDGE_GATEWAY_WORKER_NAME ?? "vibevarium-edge-gateway",
    main: import.meta.url,
    workersDev: false,
    ...(zoneId ? { routes: [{ zoneId, pattern: `*.${domain}/*` }] } : {}),
    env: {
      VIBEVARIUM_DOMAIN: domain,
      VIBEVARIUM_CONTROL_PLANE_URL: process.env.CONTROL_PLANE_BASE_URL ?? `https://api.${domain}`,
      ...(issuerEnv === undefined ? {} : { VIBEVARIUM_ISSUER: issuerEnv }),
      ...(process.env.PLATFORM_OIDC_AUDIENCE === undefined
        ? {}
        : { VIBEVARIUM_PLATFORM_AUDIENCE: process.env.PLATFORM_OIDC_AUDIENCE }),
      ...(process.env.EDGE_GATEWAY_SECRET === undefined
        ? {}
        : { EDGE_GATEWAY_SECRET: Redacted.make(process.env.EDGE_GATEWAY_SECRET) }),
    },
  },
  Effect.gen(function*() {
    const dispatch = yield* Cloudflare.WorkersForPlatforms.Get(yield* AppsDispatchNamespace);
    const env = Option.getOrElse(
      yield* Effect.serviceOption(Cloudflare.Workers.WorkerEnvironment),
      () => ({} as Record<string, unknown>),
    );

    let activeDispatcher: DispatchNamespaceLike | undefined;
    const lazyDispatcher: DispatchNamespaceLike = {
      get: (name, args, options) => {
        if (activeDispatcher === undefined) {
          throw new Error("DispatchNamespace runtime binding is not initialized");
        }
        return activeDispatcher.get(name, args, options);
      },
    };

    const readWorkerEnv = (primary: string, legacy: string): string | undefined => {
      const value = env[primary] ?? env[legacy];
      return typeof value === "string" && value.length > 0 ? value : undefined;
    };

    const handle = createEdgeGatewayHandler(
      {
        domain: readWorkerEnv("VIBEVARIUM_DOMAIN", "TERRARIUM_DOMAIN") ?? domain,
        controlPlaneUrl: readWorkerEnv("VIBEVARIUM_CONTROL_PLANE_URL", "TERRARIUM_CONTROL_PLANE_URL") ?? `https://api.${domain}`,
        edgeSecret: String(env["EDGE_GATEWAY_SECRET"] ?? ""),
        oidcIssuer: readWorkerEnv("VIBEVARIUM_ISSUER", "TERRARIUM_ISSUER"),
        platformAudience: readWorkerEnv("VIBEVARIUM_PLATFORM_AUDIENCE", "TERRARIUM_PLATFORM_AUDIENCE"),
      },
      { dispatcher: lazyDispatcher },
    );

    return {
      fetch: Effect.gen(function*() {
        const rawDispatcher = (yield* dispatch.raw) as unknown as DispatchNamespaceLike | undefined;
        if (rawDispatcher === undefined) {
          return HttpServerResponse.text("Edge gateway dispatcher binding is missing", { status: 503 });
        }
        activeDispatcher = rawDispatcher;
        const request = yield* HttpServerRequest;
        const webRequest = request.source instanceof Request
          ? request.source
          : new Request(request.url, {
              method: request.method,
              headers: request.headers,
            });
        const response = yield* Effect.tryPromise(() => handle(webRequest)).pipe(Effect.orDie);
        return HttpServerResponse.fromWeb(response);
      }),
    };
  }).pipe(
    Effect.provide(Cloudflare.WorkersForPlatforms.GetBinding),
    Effect.orDie,
  ),
) {}
