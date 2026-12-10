/**
 * Compute-agnostic Effect v4 OTLP telemetry for Vibevarium apps.
 *
 * Reads standard OpenTelemetry env vars:
 *   - `OTEL_EXPORTER_OTLP_ENDPOINT` (e.g. `https://api.vibevarium.com/otel`)
 *   - `OTEL_EXPORTER_OTLP_HEADERS`  (e.g. `Authorization=Bearer%20vv_otel...`)
 *
 * When configured, installs `OtlpTracer` + `OtlpLogger` (merging with existing
 * console logging) and shares a single `OtlpExporter.Flusher` so serverless
 * runtimes (Cloudflare Workers via `waitUntil`, AWS Lambda before return) can
 * drain every buffered span and log line cleanly.
 *
 * When `OTEL_EXPORTER_OTLP_ENDPOINT` is unset (e.g. local dev without a relay),
 * `makeAppTelemetry` returns a lightweight no-op that still attaches spans
 * locally without making outbound HTTP calls.
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpTraceContext from "effect/http/HttpTraceContext";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpLogger from "effect/observability/OtlpLogger";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as OtlpTracer from "effect/observability/OtlpTracer";

export interface OtelEnvConfig {
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly serviceName: string;
}

const parseOtlpHeaders = (raw: string | undefined): Record<string, string> => {
  const headers: Record<string, string> = {};
  if (raw === undefined || raw.trim() === "") return headers;
  for (const part of raw.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key.length === 0) continue;
    try {
      headers[key] = decodeURIComponent(val);
    } catch {
      headers[key] = val;
    }
  }
  return headers;
};

export const otelConfigFromEnv = (
  env: Record<string, unknown>,
  fallbackServiceName: string,
): OtelEnvConfig | undefined => {
  const endpointRaw = env["OTEL_EXPORTER_OTLP_ENDPOINT"];
  if (typeof endpointRaw !== "string" || endpointRaw.trim().length === 0) {
    return undefined;
  }
  const headersRaw = env["OTEL_EXPORTER_OTLP_HEADERS"];
  const serviceNameRaw = env["OTEL_SERVICE_NAME"];
  return {
    endpoint: endpointRaw.trim().replace(/\/+$/, ""),
    headers: parseOtlpHeaders(typeof headersRaw === "string" ? headersRaw : undefined),
    serviceName: typeof serviceNameRaw === "string" && serviceNameRaw.trim().length > 0
      ? serviceNameRaw.trim()
      : fallbackServiceName,
  };
};

export interface AppTelemetryHandle {
  readonly enabled: boolean;
  /** Wrap an HTTP handler Effect with a root span, traceparent propagation, error logging, and `x-trace-id`. */
  readonly traceRequest: <E, R, RF = never>(
    handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
    scheduleFlush?: (flush: Effect.Effect<void>) => Effect.Effect<void, never, RF>,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | RF | HttpServerRequest>;
}

/**
 * Build an isolate-scoped OTLP telemetry handle from standard OTel env vars.
 * Call once during Worker/server initialization (inside a Scope).
 */
export const makeAppTelemetry = (config: OtelEnvConfig | undefined) =>
  Effect.gen(function*() {
    if (config === undefined) {
      return {
        enabled: false,
        traceRequest: (handler) => handler,
      } satisfies AppTelemetryHandle;
    }

    const resource = {
      serviceName: config.serviceName,
    };

    // Flush-only mode (`Duration.infinity` + unbounded batch size):
    // In Cloudflare Workers, any background fiber forked during isolate init
    // captures the first request's AsyncLocalStorage context; waking it from a
    // later request's `SpanImpl.end` throws "Cannot call this AsyncLocalStorage
    // bound function outside of the request in which it was created."
    // Disabling the periodic loop and mid-request batch fork guarantees every
    // OTLP export runs exclusively inside the active request's `ctx.waitUntil`
    // via `OtlpExporter.Flusher.flush`.
    const telemetryLayer = Layer.mergeAll(
      OtlpTracer.layer({
        url: `${config.endpoint}/v1/traces`,
        headers: config.headers,
        resource,
        exportInterval: Duration.infinity,
        maxBatchSize: Number.MAX_SAFE_INTEGER,
      }),
      OtlpLogger.layer({
        url: `${config.endpoint}/v1/logs`,
        headers: config.headers,
        resource,
        exportInterval: Duration.infinity,
        maxBatchSize: Number.MAX_SAFE_INTEGER,
        mergeWithExisting: true,
      }),
    ).pipe(
      Layer.provideMerge(OtlpExporter.layerFlusher),
      Layer.provide(OtlpSerialization.layerJson),
      Layer.provide(FetchHttpClient.layer),
    );

    const builtContext = yield* Layer.build(telemetryLayer);
    // Alchemy captures request listeners without Logger.CurrentLoggers. A
    // prebuilt Context carries the exporter, but cannot reinstall its logger set.
    const loggers = Context.get(builtContext, Logger.CurrentLoggers);
    const flusher = Context.get(builtContext, OtlpExporter.Flusher);
    const boundedFlush = flusher.flush.pipe(Effect.timeoutOption("2 seconds"), Effect.asVoid);

    const traceRequest: AppTelemetryHandle["traceRequest"] = (handler, scheduleFlush) =>
      Effect.gen(function*() {
        const request = yield* HttpServerRequest;
        const parsedUrl = new URL(request.url, "http://app.local");
        const parent = Option.getOrUndefined(HttpTraceContext.fromHeaders(request.headers));

        const run = Effect.gen(function*() {
          const spanOpt = yield* Effect.currentSpan.pipe(Effect.option);
          const traceId = Option.isSome(spanOpt) ? spanOpt.value.traceId : undefined;

          const response = yield* handler.pipe(
            Effect.tapError((error) =>
              Effect.logError(`Request failed: ${request.method} ${parsedUrl.pathname}`, error),
            ),
            Effect.tapDefect((cause) =>
              Effect.logError(`Unhandled defect: ${request.method} ${parsedUrl.pathname}`, cause),
            ),
          );

          yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status });
          yield* Effect.logInfo(`${request.method} ${parsedUrl.pathname} ${response.status}`);
          if (response.status >= 500) {
            yield* Effect.logError(
              `HTTP ${response.status} ${request.method} ${parsedUrl.pathname}`,
            );
          }

          return traceId === undefined
            ? response
            : HttpServerResponse.setHeader(response, "x-trace-id", traceId);
        }).pipe(
          Effect.withSpan(`${request.method} ${parsedUrl.pathname}`, {
            kind: "server",
            ...(parent === undefined ? {} : { parent }),
            attributes: {
              "http.request.method": request.method,
              "url.path": parsedUrl.pathname,
            },
          }),
          Effect.provideService(Logger.CurrentLoggers, loggers),
          Effect.provide(builtContext),
        );

        return yield* run.pipe(
          Effect.ensuring(
            scheduleFlush !== undefined ? scheduleFlush(boundedFlush) : boundedFlush,
          ),
        );
      });

    return {
      enabled: true,
      traceRequest,
    } satisfies AppTelemetryHandle;
  });
