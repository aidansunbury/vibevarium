/**
 * Per-app HMAC-derived write-only OTLP ingest tokens.
 *
 * Token format:
 *   vv_otel.<app>.<version>.<base64url(HMAC-SHA256(signingSecret, "<app>:v<version>"))>
 *
 * Properties:
 * - Zero separate DB token table: `registry_apps.telemetry_key_version` (default 1)
 *   acts as the per-app generation counter.
 * - Deterministic derivation: re-running a scaffold or deploy step reproduces
 *   the exact same token without storing plaintext credentials in Postgres.
 * - Per-app rotation: incrementing `telemetry_key_version` immediately invalidates
 *   older tokens for that single app without rotating the platform signing secret.
 * - Compute-agnostic: injected via standard OpenTelemetry env vars
 *   (`OTEL_EXPORTER_OTLP_ENDPOINT` + `OTEL_EXPORTER_OTLP_HEADERS`), so CF Workers,
 *   AWS Lambda, ECS, and local Node apps all use the exact same contract.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const TOKEN_PREFIX = "vv_otel";
const APP_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export interface ParsedTelemetryToken {
  readonly app: string;
  readonly version: number;
  readonly signature: string;
}

export type TelemetryTokenVerification =
  | { readonly ok: true; readonly app: string; readonly version: number }
  | {
      readonly ok: false;
      readonly reason: "malformed" | "invalid_version" | "invalid_signature";
    };

const sign = (signingSecret: string, app: string, version: number): string =>
  createHmac("sha256", signingSecret).update(`${app}:v${version}`).digest("base64url");

/** Deterministically derive the write-only OTLP ingest token for an app + key version. */
export const mintTelemetryToken = (
  signingSecret: string,
  app: string,
  version = 1,
): string => {
  if (!APP_NAME_PATTERN.test(app)) {
    throw new Error(`Invalid app name for telemetry token: ${app}`);
  }
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error(`Invalid telemetry key version: ${version}`);
  }
  return `${TOKEN_PREFIX}.${app}.${version}.${sign(signingSecret, app, version)}`;
};

/** Parse a raw bearer token without checking the signature. */
export const parseTelemetryToken = (raw: string): ParsedTelemetryToken | undefined => {
  const parts = raw.split(".");
  if (parts.length !== 4) return undefined;
  const [prefix, app, versionRaw, signature] = parts;
  if (prefix !== TOKEN_PREFIX) return undefined;
  if (app === undefined || !APP_NAME_PATTERN.test(app)) return undefined;
  if (versionRaw === undefined || !/^[1-9]\d*$/.test(versionRaw)) return undefined;
  const version = Number.parseInt(versionRaw, 10);
  if (!Number.isSafeInteger(version) || version < 1) return undefined;
  if (signature === undefined || signature.length < 16 || !/^[A-Za-z0-9_-]+$/.test(signature)) {
    return undefined;
  }
  return { app, version, signature };
};

/**
 * Constant-time verify a telemetry token against the platform signing secret
 * and the app's current `telemetry_key_version`.
 */
export const verifyTelemetryToken = (
  signingSecret: string,
  raw: string,
  expectedVersion: number,
): TelemetryTokenVerification => {
  const parsed = parseTelemetryToken(raw);
  if (parsed === undefined) {
    return { ok: false, reason: "malformed" };
  }
  if (parsed.version !== expectedVersion) {
    return { ok: false, reason: "invalid_version" };
  }
  const expected = sign(signingSecret, parsed.app, parsed.version);
  const actualBuf = Buffer.from(parsed.signature, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: "invalid_signature" };
  }
  return { ok: true, app: parsed.app, version: parsed.version };
};

/**
 * Format the standard `OTEL_EXPORTER_OTLP_HEADERS` env value
 * (`key=uriEncodedValue`) understood by Effect's `Otlp` modules and standard
 * OpenTelemetry SDKs.
 */
export const formatOtlpAuthHeader = (token: string): string =>
  `Authorization=${encodeURIComponent(`Bearer ${token}`)}`;

/** Standard OpenTelemetry env vars injected into an app at deploy/scaffold time. */
export const telemetryEnvForApp = (options: {
  readonly controlPlaneBaseUrl: string;
  readonly signingSecret: string;
  readonly app: string;
  readonly keyVersion?: number | undefined;
}): {
  readonly OTEL_EXPORTER_OTLP_ENDPOINT: string;
  readonly OTEL_EXPORTER_OTLP_HEADERS: string;
} => {
  const base = options.controlPlaneBaseUrl.replace(/\/+$/, "");
  const token = mintTelemetryToken(options.signingSecret, options.app, options.keyVersion ?? 1);
  return {
    OTEL_EXPORTER_OTLP_ENDPOINT: `${base}/otel`,
    OTEL_EXPORTER_OTLP_HEADERS: formatOtlpAuthHeader(token),
  };
};
