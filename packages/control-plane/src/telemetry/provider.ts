/**
 * Pluggable observability / telemetry backend seam.
 *
 * Adding a new OTel SaaS or self-hosted consumer (Grafana Cloud / Loki+Tempo,
 * Honeycomb, Better Stack, VictoriaLogs, OpenObserve, etc.):
 *   1. Copy `axiom.ts` into a new sibling file (e.g. `grafana.ts`).
 *   2. Implement `TelemetryProvider`'s four methods (`ingest`, `queryLogs`,
 *      `queryErrors`, `getTrace`) plus `info`.
 *   3. Register the provider name in `config/index.ts` and `server.ts`.
 *
 * The OTLP write contract, HMAC auth, ACL enforcement, redaction, HTTP routes,
 * meta-MCP tools, and CLI commands stay completely unchanged.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { scrubString, type OtlpSignal } from "./scrub.ts";

export const CONTROL_PLANE_SERVICE_NAME = "vibevarium-control-plane";

export type TelemetryTargetKind = "prod" | "preview" | "control-plane";
export type TelemetryLogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  readonly timestamp: string;
  readonly service: string;
  readonly environment?: string | undefined;
  readonly level: string;
  readonly message: string;
  readonly traceId?: string | undefined;
  readonly spanId?: string | undefined;
  readonly attributes?: Readonly<Record<string, unknown>> | undefined;
}

export interface ErrorGroup {
  readonly fingerprint: string;
  readonly service: string;
  readonly kind: "log" | "span";
  readonly message: string;
  readonly count: number;
  readonly lastSeen: string;
  readonly sampleTraceId?: string | undefined;
}

export interface TraceSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string | undefined;
  readonly service: string;
  readonly name: string;
  readonly startTime: string;
  readonly durationMs: number;
  readonly status: "ok" | "error" | "unset";
  readonly statusMessage?: string | undefined;
  readonly attributes?: Readonly<Record<string, unknown>> | undefined;
}

export interface TraceView {
  readonly traceId: string;
  readonly spans: ReadonlyArray<TraceSpan>;
  readonly logs: ReadonlyArray<LogEntry>;
  /** Number of spans/logs omitted because the caller lacks ACL access to their service. */
  readonly redactedCount?: number | undefined;
}

export interface LogQuery {
  readonly service: string;
  readonly target: TelemetryTargetKind;
  readonly sinceMs: number;
  readonly level?: TelemetryLogLevel | undefined;
  readonly search?: string | undefined;
  readonly traceId?: string | undefined;
  readonly limit: number;
}

export interface ErrorQuery {
  readonly service: string;
  readonly target: TelemetryTargetKind;
  readonly sinceMs: number;
  readonly limit: number;
}

export interface TraceQuery {
  readonly traceId: string;
  /** Optional target hint (`prod` | `preview` | `control-plane`). Omit to search all datasets. */
  readonly target?: TelemetryTargetKind | undefined;
  /** Optional service filter pushed down to the backend when querying a specific app. */
  readonly service?: string | undefined;
}

export interface TelemetryProviderInfo {
  readonly provider: string;
  readonly configured: boolean;
  readonly datasets?: Readonly<Record<string, string>> | undefined;
}

export class TelemetryError extends Error {
  readonly _tag = "TelemetryError";
  readonly status: number;
  readonly code: string;
  constructor(
    status: number,
    code: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "TelemetryError";
    this.status = status;
    this.code = code;
  }
}

export interface TelemetryProviderShape {
  readonly info: TelemetryProviderInfo;
  /** Forward a sanitized OTLP JSON payload to the configured backend. */
  readonly ingest: (
    signal: OtlpSignal,
    target: TelemetryTargetKind,
    payload: Record<string, unknown>,
  ) => Effect.Effect<void, TelemetryError>;
  /** Query structured logs scoped to a single ACL-authorized service. */
  readonly queryLogs: (query: LogQuery) => Effect.Effect<ReadonlyArray<LogEntry>, TelemetryError>;
  /** Query grouped recent errors/5xxs scoped to a single ACL-authorized service. */
  readonly queryErrors: (query: ErrorQuery) => Effect.Effect<ReadonlyArray<ErrorGroup>, TelemetryError>;
  /** Fetch spans + correlated logs for a single traceId (caller filters by ACL afterwards). */
  readonly getTrace: (query: TraceQuery) => Effect.Effect<TraceView, TelemetryError>;
}

export class TelemetryProvider extends Context.Service<TelemetryProvider, TelemetryProviderShape>()(
  "@vibevarium/control-plane/telemetry/TelemetryProvider",
) {
  /** Unconfigured fallback — ingest drops cleanly or returns 503; reads return 503. */
  static readonly noopLayer = Layer.succeed(
    TelemetryProvider,
    TelemetryProvider.of({
      info: { provider: "none", configured: false },
      ingest: () =>
        Effect.fail(
          new TelemetryError(
            503,
            "telemetry_not_configured",
            "No telemetry provider is configured (set AXIOM_API_TOKEN or TELEMETRY_PROVIDER)",
          ),
        ),
      queryLogs: () =>
        Effect.fail(
          new TelemetryError(
            503,
            "telemetry_not_configured",
            "No telemetry provider is configured (set AXIOM_API_TOKEN or TELEMETRY_PROVIDER)",
          ),
        ),
      queryErrors: () =>
        Effect.fail(
          new TelemetryError(
            503,
            "telemetry_not_configured",
            "No telemetry provider is configured (set AXIOM_API_TOKEN or TELEMETRY_PROVIDER)",
          ),
        ),
      getTrace: () =>
        Effect.fail(
          new TelemetryError(
            503,
            "telemetry_not_configured",
            "No telemetry provider is configured (set AXIOM_API_TOKEN or TELEMETRY_PROVIDER)",
          ),
        ),
    }),
  );

  /**
   * Bounded in-memory ring-buffer provider for local dev (`TELEMETRY_PROVIDER=memory`)
   * and integration tests. Parses standard OTLP JSON directly so the entire
   * app → relay → query → ACL → MCP/CLI loop works with zero external accounts.
   */
  static readonly memoryLayer = (options?: { readonly maxEntries?: number | undefined }) =>
    Layer.sync(TelemetryProvider, () => makeMemoryTelemetryProvider(options));
}

// ---------------------------------------------------------------------------
// Shared duration & severity parsing helpers
// ---------------------------------------------------------------------------

const LEVEL_RANK: Readonly<Record<string, number>> = {
  trace: 1,
  debug: 2,
  info: 3,
  warn: 4,
  warning: 4,
  error: 5,
  fatal: 6,
};

export const normalizeLogLevel = (raw: string | undefined): string => {
  const lower = (raw ?? "info").toLowerCase();
  if (lower === "warning") return "warn";
  if (lower in LEVEL_RANK) return lower;
  return lower;
};

export const levelAtLeast = (entryLevel: string, minLevel: TelemetryLogLevel): boolean =>
  (LEVEL_RANK[normalizeLogLevel(entryLevel)] ?? 3) >= (LEVEL_RANK[minLevel] ?? 3);

/** Parse a human duration (`15m`, `1h`, `24h`, `7d`) into milliseconds. Clamped to [1m, 30d]. */
export const parseSinceMs = (raw: string | undefined, defaultMs = 3_600_000): number => {
  if (raw === undefined || raw.trim() === "") return defaultMs;
  const trimmed = raw.trim();
  const rel = /^(\d+)\s*(s|m|h|d)$/i.exec(trimmed);
  if (rel !== null) {
    const n = Number.parseInt(rel[1]!, 10);
    const unit = rel[2]!.toLowerCase();
    const mult = unit === "s" ? 1_000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000;
    return Math.min(Math.max(n * mult, 60_000), 30 * 86_400_000);
  }
  const iso = Date.parse(trimmed);
  if (!Number.isNaN(iso)) {
    const diff = Date.now() - iso;
    return Math.min(Math.max(diff, 60_000), 30 * 86_400_000);
  }
  return defaultMs;
};

// ---------------------------------------------------------------------------
// In-memory ring-buffer implementation (local dev & tests)
// ---------------------------------------------------------------------------

interface OtlpAttr {
  readonly key?: string;
  readonly value?: {
    readonly stringValue?: string;
    readonly intValue?: string | number;
    readonly doubleValue?: number;
    readonly boolValue?: boolean;
    readonly arrayValue?: { readonly values?: ReadonlyArray<unknown> };
    readonly kvlistValue?: { readonly values?: ReadonlyArray<OtlpAttr> };
  };
}

const decodeAnyValue = (v: OtlpAttr["value"]): unknown => {
  if (v === undefined || v === null) return undefined;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return v.doubleValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.arrayValue?.values !== undefined) {
    return v.arrayValue.values.map((item) => decodeAnyValue(item as OtlpAttr["value"]));
  }
  if (v.kvlistValue?.values !== undefined) {
    return decodeAttrs(v.kvlistValue.values);
  }
  return undefined;
};

const decodeAttrs = (attrs: unknown): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(attrs)) return out;
  for (const item of attrs) {
    if (item === null || typeof item !== "object") continue;
    const kv = item as OtlpAttr;
    if (typeof kv.key === "string") {
      out[kv.key] = decodeAnyValue(kv.value);
    }
  }
  return out;
};

const nanoToIso = (nano: unknown): string => {
  if (typeof nano === "string" || typeof nano === "number") {
    try {
      const ms = Number(BigInt(nano) / 1_000_000n);
      if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
    } catch {
      // fall through
    }
  }
  return new Date().toISOString();
};

const nanoToMs = (nano: unknown): number => {
  if (typeof nano === "string" || typeof nano === "number") {
    try {
      return Number(BigInt(nano) / 1_000_000n);
    } catch {
      return Date.now();
    }
  }
  return Date.now();
};

const severityFromRecord = (record: Record<string, unknown>): string => {
  if (typeof record.severityText === "string" && record.severityText.length > 0) {
    return normalizeLogLevel(record.severityText);
  }
  const num = typeof record.severityNumber === "number" ? record.severityNumber : 9;
  if (num >= 21) return "fatal";
  if (num >= 17) return "error";
  if (num >= 13) return "warn";
  if (num >= 9) return "info";
  return "debug";
};

const makeMemoryTelemetryProvider = (
  options?: { readonly maxEntries?: number | undefined },
): TelemetryProviderShape => {
  const maxEntries = options?.maxEntries ?? 2_000;
  const logs: Array<{ readonly ts: number; readonly entry: LogEntry }> = [];
  const spans: Array<{ readonly ts: number; readonly span: TraceSpan }> = [];

  const pushBounded = <T>(arr: Array<T>, item: T) => {
    arr.push(item);
    if (arr.length > maxEntries) {
      arr.splice(0, arr.length - maxEntries);
    }
  };

  return TelemetryProvider.of({
    info: { provider: "memory", configured: true },
    ingest: (signal, _target, payload) =>
      Effect.sync(() => {
        if (signal === "logs" && Array.isArray(payload.resourceLogs)) {
          for (const rl of payload.resourceLogs as Array<Record<string, unknown>>) {
            const resAttrs = decodeAttrs((rl.resource as Record<string, unknown> | undefined)?.attributes);
            const service = String(resAttrs["service.name"] ?? "unknown");
            const environment = typeof resAttrs["deployment.environment"] === "string"
              ? resAttrs["deployment.environment"]
              : undefined;
            const scopeLogs = Array.isArray(rl.scopeLogs) ? (rl.scopeLogs as Array<Record<string, unknown>>) : [];
            for (const sl of scopeLogs) {
              const records = Array.isArray(sl.logRecords) ? (sl.logRecords as Array<Record<string, unknown>>) : [];
              for (const rec of records) {
                const bodyVal = decodeAnyValue(rec.body as OtlpAttr["value"]);
                const message = typeof bodyVal === "string" ? bodyVal : JSON.stringify(bodyVal ?? "");
                const attrs = decodeAttrs(rec.attributes);
                const ts = nanoToMs(rec.timeUnixNano ?? rec.observedTimeUnixNano);
                pushBounded(logs, {
                  ts,
                  entry: {
                    timestamp: new Date(ts).toISOString(),
                    service,
                    environment,
                    level: severityFromRecord(rec),
                    message: scrubString(message, 4_000),
                    ...(typeof rec.traceId === "string" && rec.traceId.length > 0 ? { traceId: rec.traceId } : {}),
                    ...(typeof rec.spanId === "string" && rec.spanId.length > 0 ? { spanId: rec.spanId } : {}),
                    ...(Object.keys(attrs).length > 0 ? { attributes: attrs } : {}),
                  },
                });
              }
            }
          }
        } else if (signal === "traces" && Array.isArray(payload.resourceSpans)) {
          for (const rs of payload.resourceSpans as Array<Record<string, unknown>>) {
            const resAttrs = decodeAttrs((rs.resource as Record<string, unknown> | undefined)?.attributes);
            const service = String(resAttrs["service.name"] ?? "unknown");
            const scopeSpans = Array.isArray(rs.scopeSpans) ? (rs.scopeSpans as Array<Record<string, unknown>>) : [];
            for (const ss of scopeSpans) {
              const spanList = Array.isArray(ss.spans) ? (ss.spans as Array<Record<string, unknown>>) : [];
              for (const sp of spanList) {
                const startMs = nanoToMs(sp.startTimeUnixNano);
                const endMs = nanoToMs(sp.endTimeUnixNano);
                const statusObj = sp.status as { code?: number | string; message?: string } | undefined;
                const statusCode = statusObj?.code;
                const status: "ok" | "error" | "unset" =
                  statusCode === 2 || statusCode === "STATUS_CODE_ERROR" || statusCode === "error"
                    ? "error"
                    : statusCode === 1 || statusCode === "STATUS_CODE_OK" || statusCode === "ok"
                      ? "ok"
                      : "unset";
                const attrs = decodeAttrs(sp.attributes);
                pushBounded(spans, {
                  ts: startMs,
                  span: {
                    traceId: String(sp.traceId ?? ""),
                    spanId: String(sp.spanId ?? ""),
                    ...(typeof sp.parentSpanId === "string" && sp.parentSpanId.length > 0
                      ? { parentSpanId: sp.parentSpanId }
                      : {}),
                    service,
                    name: String(sp.name ?? "span"),
                    startTime: nanoToIso(sp.startTimeUnixNano),
                    durationMs: Math.max(0, endMs - startMs),
                    status,
                    ...(typeof statusObj?.message === "string" && statusObj.message.length > 0
                      ? { statusMessage: statusObj.message }
                      : {}),
                    ...(Object.keys(attrs).length > 0 ? { attributes: attrs } : {}),
                  },
                });
              }
            }
          }
        }
      }),

    queryLogs: (query) =>
      Effect.sync(() => {
        const cutoff = Date.now() - query.sinceMs;
        const needle = query.search?.toLowerCase();
        const filtered: Array<LogEntry> = [];
        for (let i = logs.length - 1; i >= 0 && filtered.length < query.limit; i--) {
          const { ts, entry } = logs[i]!;
          if (ts < cutoff) continue;
          if (entry.service !== query.service) continue;
          if (query.level !== undefined && !levelAtLeast(entry.level, query.level)) continue;
          if (query.traceId !== undefined && entry.traceId !== query.traceId) continue;
          if (needle !== undefined) {
            const hay = `${entry.message} ${JSON.stringify(entry.attributes ?? {})}`.toLowerCase();
            if (!hay.includes(needle)) continue;
          }
          filtered.push(entry);
        }
        return filtered;
      }),

    queryErrors: (query) =>
      Effect.sync(() => {
        const cutoff = Date.now() - query.sinceMs;
        const groups = new Map<string, {
          fingerprint: string;
          service: string;
          kind: "log" | "span";
          message: string;
          count: number;
          lastSeen: string;
          sampleTraceId?: string | undefined;
        }>();

        for (const { ts, entry } of logs) {
          if (ts < cutoff || entry.service !== query.service) continue;
          if (!levelAtLeast(entry.level, "error")) continue;
          const excMsg = typeof entry.attributes?.["exception.message"] === "string"
            ? entry.attributes["exception.message"]
            : entry.message;
          const fp = `log:${excMsg.slice(0, 120)}`;
          const existing = groups.get(fp);
          if (existing === undefined) {
            groups.set(fp, {
              fingerprint: fp,
              service: entry.service,
              kind: "log",
              message: excMsg,
              count: 1,
              lastSeen: entry.timestamp,
              sampleTraceId: entry.traceId,
            });
          } else {
            existing.count += 1;
            if (entry.timestamp > existing.lastSeen) {
              existing.lastSeen = entry.timestamp;
              if (entry.traceId) existing.sampleTraceId = entry.traceId;
            }
          }
        }

        for (const { ts, span: sp } of spans) {
          if (ts < cutoff || sp.service !== query.service || sp.status !== "error") continue;
          const msg = sp.statusMessage ?? sp.name;
          const fp = `span:${sp.name}:${msg.slice(0, 100)}`;
          const existing = groups.get(fp);
          if (existing === undefined) {
            groups.set(fp, {
              fingerprint: fp,
              service: sp.service,
              kind: "span",
              message: `${sp.name}: ${msg}`,
              count: 1,
              lastSeen: sp.startTime,
              sampleTraceId: sp.traceId,
            });
          } else {
            existing.count += 1;
            if (sp.startTime > existing.lastSeen) {
              existing.lastSeen = sp.startTime;
              existing.sampleTraceId = sp.traceId;
            }
          }
        }

        return Array.from(groups.values())
          .toSorted((a, b) => b.lastSeen.localeCompare(a.lastSeen))
          .slice(0, query.limit);
      }),

    getTrace: (query) =>
      Effect.sync(() => {
        const matchedSpans = spans
          .filter((item) => item.span.traceId === query.traceId && (query.service === undefined || item.span.service === query.service))
          .toSorted((a, b) => a.ts - b.ts)
          .map((item) => item.span);
        const matchedLogs = logs
          .filter((item) => item.entry.traceId === query.traceId && (query.service === undefined || item.entry.service === query.service))
          .toSorted((a, b) => a.ts - b.ts)
          .map((item) => item.entry);
        return {
          traceId: query.traceId,
          spans: matchedSpans,
          logs: matchedLogs,
        };
      }),
  });
};
