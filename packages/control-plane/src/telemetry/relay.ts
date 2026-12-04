/**
 * Control-plane OTLP/HTTP ingest relay (`/otel/v1/{logs,traces,metrics}`).
 *
 * Apps running on ANY compute runtime (Cloudflare Workers, AWS Lambda, ECS,
 * local dev) ship standard OTLP/JSON batches here using their HMAC-derived
 * per-app write-only Bearer token (`vv_otel.<app>.<version>.<sig>`).
 *
 * Hot path is zero-DB: app registration + `telemetryKeyVersion` + `previewOf`
 * are cached in memory for 60s (with explicit invalidation on rotation/delete).
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Registry, type AppRegistration } from "../registry/index.ts";
import { TelemetryProvider, type TelemetryTargetKind } from "./provider.ts";
import { sanitizeOtlpPayload, type OtlpSignal } from "./scrub.ts";
import { parseTelemetryToken, verifyTelemetryToken } from "./tokens.ts";

export interface OtelRelayOptions {
  readonly signingSecret: string | undefined;
  readonly rateLimitPerMin?: number | undefined;
  readonly maxBodyBytes?: number | undefined;
  readonly cacheTtlMs?: number | undefined;
  /** Optional raw OTLP upstream override (for self-hosted collectors / custom SaaS). */
  readonly upstream?: {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  } | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

/** Shared cache handle so key rotation / app removal invalidates cached versions immediately. */
export class TelemetryRelayCache extends Context.Service<TelemetryRelayCache, {
  readonly invalidateApp: (app: string) => Effect.Effect<void>;
}>()("@vibevarium/control-plane/telemetry/TelemetryRelayCache") {
  static readonly make = () => {
    const entries = new Map<string, { readonly app: AppRegistration | undefined; readonly expiresAt: number }>();
    return {
      entries,
      service: TelemetryRelayCache.of({
        invalidateApp: (app: string) => Effect.sync(() => {
          entries.delete(app);
        }),
      }),
    };
  };
}

const jsonResponse = (body: unknown, status = 200, headers?: Record<string, string>) =>
  HttpServerResponse.json(body, { status, ...(headers === undefined ? {} : { headers }) }).pipe(
    Effect.orElseSucceed(() => HttpServerResponse.text("Internal JSON error", { status: 500 })),
  );

export const makeOtelRelay = (options: OtelRelayOptions) => {
  const cache = TelemetryRelayCache.make();
  const cacheTtlMs = options.cacheTtlMs ?? 60_000;
  const maxPerMin = options.rateLimitPerMin ?? 600;
  const maxBodyBytes = options.maxBodyBytes ?? 1_048_576;
  const fetchFn = options.fetch ?? globalThis.fetch;

  // Per-app fixed-window rate limiter (1 minute window).
  const rateWindows = new Map<string, { count: number; resetAt: number }>();
  const checkRateLimit = (app: string): { readonly allowed: boolean; readonly retryAfterSec?: number } => {
    const now = Date.now();
    const existing = rateWindows.get(app);
    if (existing === undefined || now >= existing.resetAt) {
      rateWindows.set(app, { count: 1, resetAt: now + 60_000 });
      return { allowed: true };
    }
    if (existing.count >= maxPerMin) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1_000)) };
    }
    existing.count += 1;
    return { allowed: true };
  };

  const cacheLayer = Layer.succeed(TelemetryRelayCache, cache.service);

  const routesLayer = HttpRouter.use((router) =>
    Effect.gen(function*() {
      const registry = yield* Registry;
      const telemetry = yield* TelemetryProvider;

      const lookupApp = (name: string) =>
        Effect.gen(function*() {
          const now = Date.now();
          const hit = cache.entries.get(name);
          if (hit !== undefined && hit.expiresAt > now) {
            return hit.app;
          }
          const row = Option.getOrUndefined(yield* registry.get(name));
          cache.entries.set(name, { app: row, expiresAt: now + cacheTtlMs });
          return row;
        });

      const handleSignal = (signal: OtlpSignal) =>
        Effect.gen(function*() {
          if (options.signingSecret === undefined || options.signingSecret.length === 0) {
            return yield* jsonResponse(
              { error: "telemetry_relay_disabled", error_description: "TELEMETRY_SIGNING_SECRET is not configured" },
              503,
            );
          }

          const request = yield* HttpServerRequest;
          const match = request.headers.authorization?.match(/^Bearer\s+(\S+)$/i);
          if (!match) {
            return yield* jsonResponse(
              { error: "invalid_token", error_description: "Expected Authorization: Bearer <telemetry-token>" },
              401,
            );
          }

          const parsed = parseTelemetryToken(match[1]!);
          if (parsed === undefined) {
            return yield* jsonResponse({ error: "invalid_token", error_description: "Malformed telemetry token" }, 401);
          }

          const app = yield* lookupApp(parsed.app);
          if (app === undefined) {
            return yield* jsonResponse({ error: "invalid_token", error_description: "Unknown or deleted app" }, 401);
          }

          const verified = verifyTelemetryToken(options.signingSecret, match[1]!, app.telemetryKeyVersion);
          if (!verified.ok) {
            return yield* jsonResponse(
              { error: "invalid_token", error_description: `Telemetry token rejected (${verified.reason})` },
              401,
            );
          }

          const rate = checkRateLimit(app.name);
          if (!rate.allowed) {
            return yield* jsonResponse(
              { error: "rate_limited", error_description: `Telemetry rate limit (${maxPerMin}/min) exceeded for ${app.name}` },
              429,
              { "retry-after": String(rate.retryAfterSec ?? 60) },
            );
          }

          const contentType = (request.headers["content-type"] ?? "").toLowerCase();
          if (contentType.length > 0 && !contentType.includes("application/json")) {
            return yield* jsonResponse(
              { error: "unsupported_media_type", error_description: "OTLP relay expects application/json" },
              415,
            );
          }

          const rawText = yield* request.text.pipe(Effect.catch(() => Effect.succeed("")));
          if (Buffer.byteLength(rawText, "utf8") > maxBodyBytes) {
            return yield* jsonResponse(
              { error: "payload_too_large", error_description: `OTLP batch exceeds ${maxBodyBytes} bytes` },
              413,
            );
          }

          let rawJson: unknown;
          try {
            rawJson = rawText.length === 0 ? {} : JSON.parse(rawText);
          } catch {
            return yield* jsonResponse({ error: "invalid_json", error_description: "Malformed OTLP JSON body" }, 400);
          }

          const environment: "prod" | "preview" = app.previewOf !== null ? "preview" : "prod";
          const target: TelemetryTargetKind = environment;

          let sanitized: Record<string, unknown>;
          try {
            sanitized = sanitizeOtlpPayload(signal, rawJson, {
              app: app.name,
              environment,
              previewOf: app.previewOf,
              previewPr: app.previewPr,
            });
          } catch (cause) {
            return yield* jsonResponse(
              { error: "invalid_otlp_payload", error_description: cause instanceof Error ? cause.message : String(cause) },
              400,
            );
          }

          // Optional custom OTLP collector override takes precedence for forwarding.
          if (options.upstream !== undefined) {
            const forward = yield* Effect.tryPromise({
              try: async () => {
                const res = await fetchFn(`${options.upstream!.url}/v1/${signal}`, {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    ...options.upstream!.headers,
                  },
                  body: JSON.stringify(sanitized),
                  signal: AbortSignal.timeout(10_000),
                });
                if (!res.ok) {
                  throw new Error(`Upstream OTLP returned HTTP ${res.status}`);
                }
              },
              catch: (cause) => cause instanceof Error ? cause.message : String(cause),
            }).pipe(Effect.result);
            if (forward._tag === "Failure") {
              return yield* jsonResponse({ error: "upstream_error", error_description: forward.failure }, 502);
            }
            return yield* jsonResponse({});
          }

          if (!telemetry.info.configured) {
            // Accept cleanly when no downstream backend is configured so apps never spiral on retries.
            return yield* jsonResponse({ partialSuccess: { rejectedCount: 0, errorMessage: "telemetry_not_configured" } });
          }

          const ingested = yield* telemetry.ingest(signal, target, sanitized).pipe(Effect.result);
          if (ingested._tag === "Failure") {
            return yield* jsonResponse(
              { error: ingested.failure.code, error_description: ingested.failure.message },
              ingested.failure.status,
            );
          }

          return yield* jsonResponse({});
        });

      yield* router.add("POST", "/otel/v1/logs", handleSignal("logs"));
      yield* router.add("POST", "/otel/v1/traces", handleSignal("traces"));
      yield* router.add("POST", "/otel/v1/metrics", handleSignal("metrics"));
    }),
  );

  return { cacheLayer, routesLayer };
};
