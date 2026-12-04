/**
 * Axiom reference implementation of `TelemetryProvider`.
 *
 * Axiom requires separate datasets per OpenTelemetry signal (logs vs traces vs
 * optional metrics) so its native OTel Trace waterfall UI and Correlation Groups
 * work cleanly:
 *   - Default 2-dataset layout: `vibevarium-logs` + `vibevarium-traces`
 *     (prod and previews distinguished by `deployment.environment`).
 *   - Optional 4-dataset layout for shorter preview retention: also set
 *     `AXIOM_PREVIEWS_LOGS_DATASET` + `AXIOM_PREVIEWS_TRACES_DATASET`.
 *
 * Writes: standard OTLP/HTTP JSON to `${url}/v1/{logs,traces,metrics}` with
 * `X-Axiom-Dataset` routed by `(signal, target)`.
 *
 * Reads: Axiom Processing Language (APL) via `POST ${url}/v1/datasets/_apl?format=legacy`.
 * Zero external SDK dependency — just `fetch`, ~250 lines — designed as a clean
 * template to copy for Grafana Cloud, Honeycomb, VictoriaLogs, OpenObserve, etc.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  normalizeLogLevel,
  TelemetryError,
  TelemetryProvider,
  type ErrorGroup,
  type LogEntry,
  type TelemetryLogLevel,
  type TelemetryTargetKind,
  type TraceSpan,
} from "./provider.ts";
import { scrubString, type OtlpSignal } from "./scrub.ts";

export interface AxiomTelemetryOptions {
  readonly url: string;
  /** Token with Query (+ optionally Ingest) permissions on the datasets. */
  readonly apiToken: string;
  /** Optional dedicated write-only ingest token (defaults to `apiToken`). */
  readonly ingestToken?: string | undefined;
  /** Required only when using a Personal Access Token instead of an API Token. */
  readonly orgId?: string | undefined;
  readonly logsDataset: string;
  readonly tracesDataset: string;
  readonly metricsDataset?: string | undefined;
  readonly previewsLogsDataset?: string | undefined;
  readonly previewsTracesDataset?: string | undefined;
  readonly controlPlaneLogsDataset?: string | undefined;
  readonly controlPlaneTracesDataset?: string | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

const VALID_DATASET = /^[A-Za-z0-9_.-]{1,128}$/;

/** Escape a string value for an APL single-quoted literal. */
const aplString = (value: string): string => `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;

const aplDataset = (name: string): string => {
  if (!VALID_DATASET.test(name)) {
    throw new TelemetryError(500, "invalid_dataset_name", `Invalid Axiom dataset name: ${name}`);
  }
  return `['${name}']`;
};

const unionExpr = (datasets: ReadonlyArray<string>): string => {
  const unique = Array.from(new Set(datasets)).map(aplDataset);
  return unique.length === 1 ? unique[0]! : `union ${unique.join(", ")}`;
};

const minSeverityLevels = (level: TelemetryLogLevel): ReadonlyArray<string> => {
  switch (level) {
    case "debug":
      return ["debug", "info", "warn", "warning", "error", "fatal"];
    case "info":
      return ["info", "warn", "warning", "error", "fatal"];
    case "warn":
      return ["warn", "warning", "error", "fatal"];
    case "error":
      return ["error", "fatal"];
  }
};

interface AxiomAplResponse {
  readonly matches?: ReadonlyArray<{
    readonly _time?: string;
    readonly data?: Record<string, unknown>;
  }>;
}

const getNested = (obj: Record<string, unknown> | undefined, path: string): unknown => {
  if (obj === undefined) return undefined;
  if (path in obj) return obj[path];
  const parts = path.split(".");
  let cur: unknown = obj;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
};

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const parseDurationMs = (value: unknown): number => {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Axiom stores OTel span duration in nanoseconds (or numeric ms depending on schema).
    return value > 100_000 ? Math.round((value / 1_000_000) * 100) / 100 : value;
  }
  if (typeof value === "string") {
    const msMatch = /^([\d.]+)\s*(ns|us|µs|ms|s)$/i.exec(value.trim());
    if (msMatch !== null) {
      const n = Number.parseFloat(msMatch[1]!);
      const unit = msMatch[2]!.toLowerCase();
      if (unit === "ns") return Math.round((n / 1_000_000) * 100) / 100;
      if (unit === "us" || unit === "µs") return Math.round((n / 1_000) * 100) / 100;
      if (unit === "s") return Math.round(n * 1_000 * 100) / 100;
      return n;
    }
    const parsed = Number.parseFloat(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
};

const parseSpanStatus = (data: Record<string, unknown>): "ok" | "error" | "unset" => {
  const code = getNested(data, "status.code") ?? data["status_code"];
  const normalized = String(code ?? "").toLowerCase();
  if (normalized === "error" || normalized === "status_code_error" || normalized === "2") return "error";
  if (normalized === "ok" || normalized === "status_code_ok" || normalized === "1") return "ok";
  return "unset";
};

const toLogEntry = (time: string, data: Record<string, unknown>, fallbackService: string): LogEntry => {
  const service =
    asString(getNested(data, "service.name")) ??
    asString(getNested(data, "resource.service.name")) ??
    asString(getNested(data, "attributes.vibevarium.app")) ??
    fallbackService;
  const environment =
    asString(getNested(data, "deployment.environment")) ??
    asString(getNested(data, "resource.deployment.environment"));
  const rawBody = data.body ?? data.message ?? getNested(data, "attributes.message") ?? "";
  const message = scrubString(typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody), 4_000);
  const rawLevel = asString(data.severity) ?? asString(data.severity_text) ?? asString(data.level) ?? "info";
  const traceId = asString(data.trace_id) ?? asString(data.traceId);
  const spanId = asString(data.span_id) ?? asString(data.spanId);
  const attrs = typeof data.attributes === "object" && data.attributes !== null && !Array.isArray(data.attributes)
    ? (data.attributes as Record<string, unknown>)
    : undefined;
  return {
    timestamp: time,
    service,
    ...(environment === undefined ? {} : { environment }),
    level: normalizeLogLevel(rawLevel),
    message,
    ...(traceId === undefined ? {} : { traceId }),
    ...(spanId === undefined ? {} : { spanId }),
    ...(attrs === undefined ? {} : { attributes: attrs }),
  };
};

const toTraceSpan = (time: string, data: Record<string, unknown>): TraceSpan => {
  const service =
    asString(getNested(data, "service.name")) ??
    asString(getNested(data, "resource.service.name")) ??
    "unknown";
  const parentSpanId = asString(data.parent_span_id) ?? asString(data.parentSpanId);
  const statusMessage = asString(getNested(data, "status.message"));
  const attrs = typeof data.attributes === "object" && data.attributes !== null && !Array.isArray(data.attributes)
    ? (data.attributes as Record<string, unknown>)
    : undefined;
  return {
    traceId: asString(data.trace_id) ?? asString(data.traceId) ?? "",
    spanId: asString(data.span_id) ?? asString(data.spanId) ?? "",
    ...(parentSpanId === undefined ? {} : { parentSpanId }),
    service,
    name: asString(data.name) ?? "span",
    startTime: time,
    durationMs: parseDurationMs(data.duration),
    status: parseSpanStatus(data),
    ...(statusMessage === undefined ? {} : { statusMessage: scrubString(statusMessage, 1_000) }),
    ...(attrs === undefined ? {} : { attributes: attrs }),
  };
};

export const axiomTelemetryLayer = (options: AxiomTelemetryOptions): Layer.Layer<TelemetryProvider> => {
  const baseUrl = options.url.replace(/\/+$/, "");
  const ingestToken = options.ingestToken ?? options.apiToken;
  const previewsLogsDataset = options.previewsLogsDataset ?? options.logsDataset;
  const previewsTracesDataset = options.previewsTracesDataset ?? options.tracesDataset;
  const controlPlaneLogsDataset = options.controlPlaneLogsDataset ?? options.logsDataset;
  const controlPlaneTracesDataset = options.controlPlaneTracesDataset ?? options.tracesDataset;
  const fetchFn = options.fetch ?? globalThis.fetch;

  const logsDatasetFor = (target: TelemetryTargetKind): string => {
    if (target === "preview") return previewsLogsDataset;
    if (target === "control-plane") return controlPlaneLogsDataset;
    return options.logsDataset;
  };

  const tracesDatasetFor = (target: TelemetryTargetKind): string => {
    if (target === "preview") return previewsTracesDataset;
    if (target === "control-plane") return controlPlaneTracesDataset;
    return options.tracesDataset;
  };

  const datasetForSignal = (signal: OtlpSignal, target: TelemetryTargetKind): string | undefined => {
    if (signal === "logs") return logsDatasetFor(target);
    if (signal === "traces") return tracesDatasetFor(target);
    return options.metricsDataset;
  };

  const runApl = (apl: string, sinceMs: number) =>
    Effect.tryPromise({
      try: async () => {
        const end = new Date();
        const start = new Date(end.getTime() - sinceMs);
        const headers: Record<string, string> = {
          authorization: `Bearer ${options.apiToken}`,
          "content-type": "application/json",
        };
        if (options.orgId !== undefined) {
          headers["x-axiom-org-id"] = options.orgId;
        }
        // Regional Axiom edge domains expose `/v1/query/_apl`; the global
        // `api.axiom.co` control-plane domain uses `/v1/datasets/_apl`.
        const aplPath = baseUrl.includes(".edge.axiom.co") ? "/v1/query/_apl" : "/v1/datasets/_apl";
        const response = await fetchFn(`${baseUrl}${aplPath}?format=legacy`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            apl,
            startTime: start.toISOString(),
            endTime: end.toISOString(),
          }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw new TelemetryError(
            502,
            "axiom_query_failed",
            `Axiom APL query failed (HTTP ${response.status}): ${text.slice(0, 300)}`,
          );
        }
        const body = (await response.json()) as AxiomAplResponse;
        return body.matches ?? [];
      },
      catch: (cause) =>
        cause instanceof TelemetryError
          ? cause
          : new TelemetryError(502, "axiom_query_failed", cause instanceof Error ? cause.message : String(cause)),
    });

  return Layer.succeed(
    TelemetryProvider,
    TelemetryProvider.of({
      info: {
        provider: "axiom",
        configured: true,
        datasets: {
          logs: options.logsDataset,
          traces: options.tracesDataset,
          previewsLogs: previewsLogsDataset,
          previewsTraces: previewsTracesDataset,
          controlPlaneLogs: controlPlaneLogsDataset,
          controlPlaneTraces: controlPlaneTracesDataset,
          ...(options.metricsDataset === undefined ? {} : { metrics: options.metricsDataset }),
        },
      },

      ingest: (signal, target, payload) => {
        const dataset = datasetForSignal(signal, target);
        if (dataset === undefined) {
          // Metrics dataset is optional; drop metrics quietly when unconfigured.
          return Effect.void;
        }
        return Effect.tryPromise({
          try: async () => {
            const headers: Record<string, string> = {
              authorization: `Bearer ${ingestToken}`,
              "content-type": "application/json",
              "x-axiom-dataset": dataset,
            };
            if (options.orgId !== undefined) {
              headers["x-axiom-org-id"] = options.orgId;
            }
            const response = await fetchFn(`${baseUrl}/v1/${signal}`, {
              method: "POST",
              headers,
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(10_000),
            });
            if (!response.ok) {
              const text = await response.text().catch(() => "");
              throw new TelemetryError(
                502,
                "axiom_ingest_failed",
                `Axiom OTLP ingest failed (HTTP ${response.status}): ${text.slice(0, 300)}`,
              );
            }
          },
          catch: (cause) =>
            cause instanceof TelemetryError
              ? cause
              : new TelemetryError(502, "axiom_ingest_failed", cause instanceof Error ? cause.message : String(cause)),
        });
      },

      queryLogs: (query) =>
        Effect.gen(function*() {
          const ds = aplDataset(logsDatasetFor(query.target));
          // Use `column_ifexists` so queries against fresh/sparse Axiom datasets
          // succeed cleanly even before a field (e.g. `trace_id`) has appeared.
          const filters: Array<string> = [`column_ifexists('service.name', '') == ${aplString(query.service)}`];
          if (query.level !== undefined) {
            const allowed = minSeverityLevels(query.level).map(aplString).join(", ");
            filters.push(
              `(tolower(tostring(column_ifexists('severity', ''))) in (${allowed}) or tolower(tostring(column_ifexists('severity_text', ''))) in (${allowed}))`,
            );
          }
          if (query.traceId !== undefined) {
            filters.push(`column_ifexists('trace_id', '') == ${aplString(query.traceId)}`);
          }
          if (query.search !== undefined && query.search.trim().length > 0) {
            filters.push(`tostring(column_ifexists('body', '')) contains ${aplString(query.search)}`);
          }
          const limit = Math.min(Math.max(1, query.limit), 200);
          const apl = `${ds} | where ${filters.join(" and ")} | sort by _time desc | limit ${limit}`;
          const matches = yield* runApl(apl, query.sinceMs);
          return matches.map((m) => toLogEntry(m._time ?? new Date().toISOString(), m.data ?? {}, query.service));
        }),

      queryErrors: (query) =>
        Effect.gen(function*() {
          const logDs = aplDataset(logsDatasetFor(query.target));
          const traceDs = aplDataset(tracesDatasetFor(query.target));
          const logApl = [
            logDs,
            `| where column_ifexists('service.name', '') == ${aplString(query.service)} and (tolower(tostring(column_ifexists('severity', ''))) in ('error', 'fatal') or tolower(tostring(column_ifexists('severity_text', ''))) in ('error', 'fatal'))`,
            `| sort by _time desc`,
            `| limit 250`,
          ].join(" ");
          const traceApl = [
            traceDs,
            `| where column_ifexists('service.name', '') == ${aplString(query.service)} and tolower(tostring(column_ifexists('status.code', ''))) == 'error'`,
            `| sort by _time desc`,
            `| limit 250`,
          ].join(" ");

          const [logMatches, traceMatches] = yield* Effect.all(
            [runApl(logApl, query.sinceMs), runApl(traceApl, query.sinceMs)],
            { concurrency: 2 },
          );

          const groups = new Map<string, {
            fingerprint: string;
            service: string;
            kind: "log" | "span";
            message: string;
            count: number;
            lastSeen: string;
            sampleTraceId?: string | undefined;
          }>();

          const recordGroup = (
            kind: "log" | "span",
            rawMsg: string,
            time: string,
            traceId: string | undefined,
          ) => {
            const message = scrubString(rawMsg, 1_000);
            const fp = `${kind}:${message.slice(0, 120)}`;
            const existing = groups.get(fp);
            if (existing === undefined) {
              groups.set(fp, {
                fingerprint: fp,
                service: query.service,
                kind,
                message,
                count: 1,
                lastSeen: time,
                sampleTraceId: traceId,
              });
            } else {
              existing.count += 1;
              if (time > existing.lastSeen) {
                existing.lastSeen = time;
                if (traceId !== undefined) existing.sampleTraceId = traceId;
              }
            }
          };

          for (const m of logMatches) {
            const data = m.data ?? {};
            const time = m._time ?? new Date().toISOString();
            const rawMsg =
              asString(getNested(data, "attributes.exception.message")) ??
              (typeof data.body === "string" ? data.body : JSON.stringify(data.body ?? ""));
            recordGroup("log", rawMsg, time, asString(data.trace_id));
          }

          for (const m of traceMatches) {
            const data = m.data ?? {};
            const time = m._time ?? new Date().toISOString();
            const rawMsg = `${asString(data.name) ?? "span"}: ${asString(getNested(data, "status.message")) ?? "error"}`;
            recordGroup("span", rawMsg, time, asString(data.trace_id));
          }

          return Array.from(groups.values())
            .toSorted((a, b) => b.lastSeen.localeCompare(a.lastSeen))
            .slice(0, Math.min(Math.max(1, query.limit), 100)) satisfies ReadonlyArray<ErrorGroup>;
        }),

      getTrace: (query) =>
        Effect.gen(function*() {
          const traceSource = query.target !== undefined
            ? aplDataset(tracesDatasetFor(query.target))
            : unionExpr([options.tracesDataset, previewsTracesDataset, controlPlaneTracesDataset]);
          const logSource = query.target !== undefined
            ? aplDataset(logsDatasetFor(query.target))
            : unionExpr([options.logsDataset, previewsLogsDataset, controlPlaneLogsDataset]);

          const filters = [`column_ifexists('trace_id', '') == ${aplString(query.traceId)}`];
          if (query.service !== undefined) {
            filters.push(`column_ifexists('service.name', '') == ${aplString(query.service)}`);
          }
          const whereClause = filters.join(" and ");
          const traceApl = `${traceSource} | where ${whereClause} | sort by _time asc | limit 500`;
          const logApl = `${logSource} | where ${whereClause} | sort by _time asc | limit 200`;

          // Look back 7 days for trace lookups (covers prod + previews comfortably).
          const [traceMatches, logMatches] = yield* Effect.all(
            [runApl(traceApl, 7 * 86_400_000), runApl(logApl, 7 * 86_400_000)],
            { concurrency: 2 },
          );

          const spans: Array<TraceSpan> = traceMatches.map((m) =>
            toTraceSpan(m._time ?? new Date().toISOString(), m.data ?? {}),
          );
          const logs: Array<LogEntry> = logMatches.map((m) =>
            toLogEntry(m._time ?? new Date().toISOString(), m.data ?? {}, query.service ?? "unknown"),
          );
          return { traceId: query.traceId, spans, logs };
        }),
    }),
  );
};
