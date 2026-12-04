/**
 * OTLP JSON identity stamping and secret/PII scrubbing for the control-plane
 * ingest relay.
 *
 * Every OTLP batch arriving from an app passes through `sanitizeOtlpPayload`
 * before it leaves Vibevarium:
 * 1. Overwrites `service.name`, `deployment.environment`, `vibevarium.app`,
 *    and (for previews) `vibevarium.preview_of` on every resource block so an
 *    app can never spoof another app's identity.
 * 2. Redacts sensitive attribute keys (`authorization`, `cookie`, `*secret*`,
 *    `*token*`, `*password*`, `*api_key*`, etc.) and common inline credential
 *    patterns (`Bearer ...`, JWTs, GitHub/Axiom/Stripe/Vibevarium tokens).
 * 3. Truncates oversized string values so a runaway `console.log(hugeObject)`
 *    cannot inflate observability bills or agent context windows.
 */

export type OtlpSignal = "logs" | "traces" | "metrics";

export interface AuthoritativeIdentity {
  readonly app: string;
  readonly environment: "prod" | "preview";
  readonly previewOf?: string | null | undefined;
  readonly previewPr?: string | null | undefined;
}

const MAX_STRING_LEN = 8_192;

const SENSITIVE_KEY_PATTERN =
  /(?:^|[._-])(authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|token|api[-_]?key|private[-_]?key|access[-_]?key|client[-_]?secret|credential|x-api-key|session[-_]?id)(?:$|[._-])/i;

// Inline secret/token patterns redacted inside freeform log messages and string attributes.
const INLINE_SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]"],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, "Basic [REDACTED]"],
  [/\bvv_otel\.[a-z0-9-]+\.\d+\.[A-Za-z0-9_-]+/g, "vv_otel.[REDACTED]"],
  [/\b(?:xaat|xait|xapt)-[A-Za-z0-9_-]{8,}/g, "[REDACTED_AXIOM_TOKEN]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{12,}/g, "[REDACTED_GITHUB_TOKEN]"],
  [/\b(?:sk_live|sk_test|rk_live|rk_test)_[A-Za-z0-9]{12,}/g, "[REDACTED_KEY]"],
  // Three-segment JWT (header.payload.signature)
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED_JWT]"],
  // Sensitive OAuth/auth query string parameters (e.g. /auth/callback?code=...&state=...)
  [
    /([?&]|^)(code|state|token|access_token|id_token|refresh_token|secret|client_secret|api_key|apikey|password|sig|signature)=([^&\s#]+)/gi,
    "$1$2=[REDACTED]",
  ],
];

export const scrubString = (input: string, maxLen = MAX_STRING_LEN): string => {
  let out = input;
  for (const [pattern, replacement] of INLINE_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  if (out.length > maxLen) {
    return `${out.slice(0, maxLen)}… [truncated ${out.length - maxLen} chars]`;
  }
  return out;
};

interface OtlpKeyValue {
  key: string;
  value?: OtlpAnyValue;
}

interface OtlpAnyValue {
  stringValue?: string;
  intValue?: string | number;
  doubleValue?: number;
  boolValue?: boolean;
  bytesValue?: string;
  arrayValue?: { values?: Array<OtlpAnyValue> };
  kvlistValue?: { values?: Array<OtlpKeyValue> };
}

const scrubAnyValue = (value: unknown): unknown => {
  if (value === null || value === undefined || typeof value !== "object") {
    return typeof value === "string" ? scrubString(value) : value;
  }
  const obj = value as OtlpAnyValue;
  const result: Record<string, unknown> = { ...obj };
  if (typeof obj.stringValue === "string") {
    result.stringValue = scrubString(obj.stringValue);
  }
  if (obj.arrayValue && Array.isArray(obj.arrayValue.values)) {
    result.arrayValue = { values: obj.arrayValue.values.map(scrubAnyValue) };
  }
  if (obj.kvlistValue && Array.isArray(obj.kvlistValue.values)) {
    result.kvlistValue = { values: scrubAttributes(obj.kvlistValue.values) };
  }
  return result;
};

const scrubAttributes = (attrs: unknown): Array<OtlpKeyValue> => {
  if (!Array.isArray(attrs)) return [];
  const out: Array<OtlpKeyValue> = [];
  for (const item of attrs) {
    if (item === null || typeof item !== "object") continue;
    const kv = item as OtlpKeyValue;
    if (typeof kv.key !== "string") continue;
    if (SENSITIVE_KEY_PATTERN.test(kv.key)) {
      out.push({ key: kv.key, value: { stringValue: "[REDACTED]" } });
    } else {
      out.push({ key: kv.key, value: scrubAnyValue(kv.value) as OtlpAnyValue });
    }
  }
  return out;
};

const RESERVED_RESOURCE_KEYS = new Set([
  "service.name",
  "deployment.environment",
  "deployment.environment.name",
  "vibevarium.app",
  "vibevarium.preview_of",
  "vibevarium.preview_pr",
]);

const stampResource = (resource: unknown, identity: AuthoritativeIdentity): Record<string, unknown> => {
  const existing = resource !== null && typeof resource === "object"
    ? (resource as Record<string, unknown>)
    : {};
  const scrubbed = scrubAttributes(existing.attributes).filter(
    (kv) => !RESERVED_RESOURCE_KEYS.has(kv.key),
  );
  const stamped: Array<OtlpKeyValue> = [
    ...scrubbed,
    { key: "service.name", value: { stringValue: identity.app } },
    { key: "deployment.environment", value: { stringValue: identity.environment } },
    { key: "deployment.environment.name", value: { stringValue: identity.environment } },
    { key: "vibevarium.app", value: { stringValue: identity.app } },
  ];
  if (identity.previewOf) {
    stamped.push({ key: "vibevarium.preview_of", value: { stringValue: identity.previewOf } });
  }
  if (identity.previewPr) {
    stamped.push({ key: "vibevarium.preview_pr", value: { stringValue: identity.previewPr } });
  }
  return { ...existing, attributes: stamped };
};

const scrubLogRecord = (record: unknown): unknown => {
  if (record === null || typeof record !== "object") return record;
  const r = record as Record<string, unknown>;
  return {
    ...r,
    ...(r.body !== undefined ? { body: scrubAnyValue(r.body) } : {}),
    ...(r.attributes !== undefined ? { attributes: scrubAttributes(r.attributes) } : {}),
  };
};

const scrubSpan = (span: unknown): unknown => {
  if (span === null || typeof span !== "object") return span;
  const s = span as Record<string, unknown>;
  const status = s.status !== null && typeof s.status === "object"
    ? {
        ...(s.status as Record<string, unknown>),
        ...(typeof (s.status as Record<string, unknown>).message === "string"
          ? { message: scrubString((s.status as Record<string, unknown>).message as string) }
          : {}),
      }
    : s.status;
  const events = Array.isArray(s.events)
    ? s.events.map((ev) => {
        if (ev === null || typeof ev !== "object") return ev;
        const e = ev as Record<string, unknown>;
        return {
          ...e,
          ...(e.attributes !== undefined ? { attributes: scrubAttributes(e.attributes) } : {}),
        };
      })
    : s.events;
  return {
    ...s,
    ...(typeof s.name === "string" ? { name: scrubString(s.name, 512) } : {}),
    ...(s.attributes !== undefined ? { attributes: scrubAttributes(s.attributes) } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(events !== undefined ? { events } : {}),
  };
};

/**
 * Sanitize and stamp an OTLP JSON payload for the given signal.
 * Returns a fresh object safe to serialize and forward upstream.
 */
export const sanitizeOtlpPayload = (
  signal: OtlpSignal,
  payload: unknown,
  identity: AuthoritativeIdentity,
): Record<string, unknown> => {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("OTLP payload must be a JSON object");
  }
  const obj = payload as Record<string, unknown>;

  if (signal === "logs") {
    const resourceLogs = Array.isArray(obj.resourceLogs) ? obj.resourceLogs : [];
    return {
      ...obj,
      resourceLogs: resourceLogs.map((rl) => {
        if (rl === null || typeof rl !== "object") return rl;
        const entry = rl as Record<string, unknown>;
        const scopeLogs = Array.isArray(entry.scopeLogs) ? entry.scopeLogs : [];
        return {
          ...entry,
          resource: stampResource(entry.resource, identity),
          scopeLogs: scopeLogs.map((sl) => {
            if (sl === null || typeof sl !== "object") return sl;
            const scopeEntry = sl as Record<string, unknown>;
            return {
              ...scopeEntry,
              ...(Array.isArray(scopeEntry.logRecords)
                ? { logRecords: scopeEntry.logRecords.map(scrubLogRecord) }
                : {}),
            };
          }),
        };
      }),
    };
  }

  if (signal === "traces") {
    const resourceSpans = Array.isArray(obj.resourceSpans) ? obj.resourceSpans : [];
    return {
      ...obj,
      resourceSpans: resourceSpans.map((rs) => {
        if (rs === null || typeof rs !== "object") return rs;
        const entry = rs as Record<string, unknown>;
        const scopeSpans = Array.isArray(entry.scopeSpans) ? entry.scopeSpans : [];
        return {
          ...entry,
          resource: stampResource(entry.resource, identity),
          scopeSpans: scopeSpans.map((ss) => {
            if (ss === null || typeof ss !== "object") return ss;
            const scopeEntry = ss as Record<string, unknown>;
            return {
              ...scopeEntry,
              ...(Array.isArray(scopeEntry.spans)
                ? { spans: scopeEntry.spans.map(scrubSpan) }
                : {}),
            };
          }),
        };
      }),
    };
  }

  // metrics
  const resourceMetrics = Array.isArray(obj.resourceMetrics) ? obj.resourceMetrics : [];
  return {
    ...obj,
    resourceMetrics: resourceMetrics.map((rm) => {
      if (rm === null || typeof rm !== "object") return rm;
      const entry = rm as Record<string, unknown>;
      return {
        ...entry,
        resource: stampResource(entry.resource, identity),
      };
    }),
  };
};
