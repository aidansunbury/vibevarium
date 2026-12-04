/**
 * Shared ACL-enforced telemetry query & rotation helpers consumed by both the
 * HTTP routes (`telemetry/routes.ts`, backing the CLI & GUI) and the meta-MCP
 * tools (`gateway/control-tools.ts`).
 *
 * Centralizing ACL checks here guarantees both surfaces enforce identical
 * boundaries:
 * - App logs/errors/traces require `Acl.canAccess(app, sub)` (which already
 *   follows `previewOf` lineage so previews of private apps stay private).
 * - Bare trace lookups filter every span & log entry by per-service ACL and
 *   return 404 when nothing is visible (preventing existence probing).
 * - Control-plane logs/errors require `Acl.isSuperadmin(sub)`.
 * - Token rotation requires `Acl.isAdmin(app, sub)`.
 */
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Acl } from "../acl/index.ts";
import { AppSecrets } from "../integrations/app-secrets.ts";
import { Registry } from "../registry/index.ts";
import {
  CONTROL_PLANE_SERVICE_NAME,
  parseSinceMs,
  TelemetryError,
  TelemetryProvider,
  type ErrorGroup,
  type LogEntry,
  type TelemetryLogLevel,
  type TraceView,
} from "./provider.ts";
import { TelemetryRelayCache } from "./relay.ts";
import { formatOtlpAuthHeader, mintTelemetryToken } from "./tokens.ts";

export type TelemetryCaller =
  | { readonly _tag: "unrestricted" }
  | { readonly _tag: "denied" }
  | { readonly _tag: "actor"; readonly sub: string };

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TRACE_ID_PATTERN = /^[a-fA-F0-9]{16,64}$/;
const VALID_LEVELS = new Set<string>(["debug", "info", "warn", "error"]);

const clampLimit = (raw: number | undefined, fallback: number, max: number): number => {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.min(Math.max(1, Math.trunc(raw)), max);
};

const normalizeOptionalLevel = (raw: string | undefined): TelemetryLogLevel | undefined => {
  if (raw === undefined || raw.trim() === "") return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "warning") return "warn";
  return VALID_LEVELS.has(lower) ? (lower as TelemetryLogLevel) : undefined;
};

export interface TelemetryAccessDeps {
  readonly registry: Context.Service.Shape<typeof Registry>;
  readonly telemetry: Context.Service.Shape<typeof TelemetryProvider>;
  readonly acl: Option.Option<Context.Service.Shape<typeof Acl>>;
  readonly relayCache?: Option.Option<Context.Service.Shape<typeof TelemetryRelayCache>> | undefined;
  readonly appSecrets?: Option.Option<Context.Service.Shape<typeof AppSecrets>> | undefined;
  readonly signingSecret?: string | undefined;
}

const requireAppAccess = (
  deps: TelemetryAccessDeps,
  caller: TelemetryCaller,
  app: string,
) =>
  Effect.gen(function*() {
    if (!DNS_LABEL.test(app)) {
      return yield* Effect.fail(new TelemetryError(400, "invalid_app", `Invalid app name: ${app}`));
    }
    if (caller._tag === "denied") {
      return yield* Effect.fail(new TelemetryError(403, "forbidden", "Access denied"));
    }
    if (caller._tag === "actor" && Option.isSome(deps.acl)) {
      const allowed = yield* deps.acl.value.canAccess(app, caller.sub);
      if (!allowed) {
        return yield* Effect.fail(new TelemetryError(403, "forbidden", `Access denied to telemetry for ${app}`));
      }
    }
    const existing = yield* deps.registry.get(app);
    if (Option.isNone(existing)) {
      return yield* Effect.fail(new TelemetryError(404, "app_not_found", `App ${app} is not registered`));
    }
    return existing.value;
  });

const requireSuperadmin = (
  deps: TelemetryAccessDeps,
  caller: TelemetryCaller,
) =>
  Effect.gen(function*() {
    if (caller._tag === "denied") {
      return yield* Effect.fail(new TelemetryError(403, "forbidden", "Superadmin access required"));
    }
    if (caller._tag === "actor" && Option.isSome(deps.acl)) {
      const ok = yield* deps.acl.value.isSuperadmin(caller.sub);
      if (!ok) {
        return yield* Effect.fail(
          new TelemetryError(403, "forbidden", "Superadmin access required for control-plane telemetry"),
        );
      }
    }
  });

const canReadService = (
  deps: TelemetryAccessDeps,
  caller: TelemetryCaller,
  service: string,
  cache: Map<string, boolean>,
): Effect.Effect<boolean> =>
  Effect.gen(function*() {
    const cached = cache.get(service);
    if (cached !== undefined) return cached;
    let allowed = false;
    if (caller._tag === "unrestricted" || Option.isNone(deps.acl)) {
      allowed = true;
    } else if (caller._tag === "denied") {
      allowed = false;
    } else if (service === CONTROL_PLANE_SERVICE_NAME) {
      allowed = yield* deps.acl.value.isSuperadmin(caller.sub);
    } else {
      allowed = yield* deps.acl.value.canAccess(service, caller.sub);
    }
    cache.set(service, allowed);
    return allowed;
  });

export const queryAppLogs = (
  deps: TelemetryAccessDeps,
  caller: TelemetryCaller,
  params: {
    readonly app: string;
    readonly since?: string | undefined;
    readonly level?: string | undefined;
    readonly search?: string | undefined;
    readonly traceId?: string | undefined;
    readonly limit?: number | undefined;
  },
): Effect.Effect<{
  readonly app: string;
  readonly environment: "prod" | "preview";
  readonly logs: ReadonlyArray<LogEntry>;
}, TelemetryError> =>
  Effect.gen(function*() {
    const app = yield* requireAppAccess(deps, caller, params.app);
    if (params.traceId !== undefined && !TRACE_ID_PATTERN.test(params.traceId)) {
      return yield* Effect.fail(new TelemetryError(400, "invalid_trace_id", "traceId must be 16–64 hex characters"));
    }
    const environment: "prod" | "preview" = app.previewOf !== null ? "preview" : "prod";
    const logs = yield* deps.telemetry.queryLogs({
      service: app.name,
      target: environment,
      sinceMs: parseSinceMs(params.since, 3_600_000),
      level: normalizeOptionalLevel(params.level),
      search: params.search,
      traceId: params.traceId,
      limit: clampLimit(params.limit, 50, 200),
    });
    return { app: app.name, environment, logs };
  });

export const queryAppErrors = (
  deps: TelemetryAccessDeps,
  caller: TelemetryCaller,
  params: {
    readonly app: string;
    readonly since?: string | undefined;
    readonly limit?: number | undefined;
  },
): Effect.Effect<{
  readonly app: string;
  readonly environment: "prod" | "preview";
  readonly errors: ReadonlyArray<ErrorGroup>;
}, TelemetryError> =>
  Effect.gen(function*() {
    const app = yield* requireAppAccess(deps, caller, params.app);
    const environment: "prod" | "preview" = app.previewOf !== null ? "preview" : "prod";
    const errors = yield* deps.telemetry.queryErrors({
      service: app.name,
      target: environment,
      sinceMs: parseSinceMs(params.since, 24 * 3_600_000),
      limit: clampLimit(params.limit, 25, 100),
    });
    return { app: app.name, environment, errors };
  });

export const queryTrace = (
  deps: TelemetryAccessDeps,
  caller: TelemetryCaller,
  params: {
    readonly traceId: string;
    readonly app?: string | undefined;
  },
): Effect.Effect<TraceView, TelemetryError> =>
  Effect.gen(function*() {
    if (!TRACE_ID_PATTERN.test(params.traceId)) {
      return yield* Effect.fail(new TelemetryError(400, "invalid_trace_id", "traceId must be 16–64 hex characters"));
    }
    if (caller._tag === "denied") {
      return yield* Effect.fail(new TelemetryError(403, "forbidden", "Access denied"));
    }

    let target: "prod" | "preview" | undefined;
    let scopedService: string | undefined;
    if (params.app !== undefined) {
      const app = yield* requireAppAccess(deps, caller, params.app);
      target = app.previewOf !== null ? "preview" : "prod";
      scopedService = app.name;
    }

    const raw = yield* deps.telemetry.getTrace({
      traceId: params.traceId,
      target,
      service: scopedService,
    });

    const decisionCache = new Map<string, boolean>();
    const visibleSpans = [];
    const visibleLogs = [];
    let redactedCount = 0;

    for (const span of raw.spans) {
      if (yield* canReadService(deps, caller, span.service, decisionCache)) {
        visibleSpans.push(span);
      } else {
        redactedCount += 1;
      }
    }
    for (const log of raw.logs) {
      if (yield* canReadService(deps, caller, log.service, decisionCache)) {
        visibleLogs.push(log);
      } else {
        redactedCount += 1;
      }
    }

    if (visibleSpans.length === 0 && visibleLogs.length === 0) {
      return yield* Effect.fail(
        new TelemetryError(404, "trace_not_found", `No accessible trace found for ${params.traceId}`),
      );
    }

    return {
      traceId: raw.traceId,
      spans: visibleSpans,
      logs: visibleLogs,
      ...(redactedCount > 0 ? { redactedCount } : {}),
    };
  });

export const queryControlPlaneLogs = (
  deps: TelemetryAccessDeps,
  caller: TelemetryCaller,
  params: {
    readonly since?: string | undefined;
    readonly level?: string | undefined;
    readonly search?: string | undefined;
    readonly traceId?: string | undefined;
    readonly limit?: number | undefined;
  },
): Effect.Effect<{
  readonly service: string;
  readonly logs: ReadonlyArray<LogEntry>;
}, TelemetryError> =>
  Effect.gen(function*() {
    yield* requireSuperadmin(deps, caller);
    if (params.traceId !== undefined && !TRACE_ID_PATTERN.test(params.traceId)) {
      return yield* Effect.fail(new TelemetryError(400, "invalid_trace_id", "traceId must be 16–64 hex characters"));
    }
    const logs = yield* deps.telemetry.queryLogs({
      service: CONTROL_PLANE_SERVICE_NAME,
      target: "control-plane",
      sinceMs: parseSinceMs(params.since, 3_600_000),
      level: normalizeOptionalLevel(params.level),
      search: params.search,
      traceId: params.traceId,
      limit: clampLimit(params.limit, 50, 200),
    });
    return { service: CONTROL_PLANE_SERVICE_NAME, logs };
  });

export const queryControlPlaneErrors = (
  deps: TelemetryAccessDeps,
  caller: TelemetryCaller,
  params: {
    readonly since?: string | undefined;
    readonly limit?: number | undefined;
  },
): Effect.Effect<{
  readonly service: string;
  readonly errors: ReadonlyArray<ErrorGroup>;
}, TelemetryError> =>
  Effect.gen(function*() {
    yield* requireSuperadmin(deps, caller);
    const errors = yield* deps.telemetry.queryErrors({
      service: CONTROL_PLANE_SERVICE_NAME,
      target: "control-plane",
      sinceMs: parseSinceMs(params.since, 24 * 3_600_000),
      limit: clampLimit(params.limit, 25, 100),
    });
    return { service: CONTROL_PLANE_SERVICE_NAME, errors };
  });

export const rotateAppTelemetryToken = (
  deps: TelemetryAccessDeps,
  caller: TelemetryCaller,
  appName: string,
): Effect.Effect<{
  readonly app: string;
  readonly telemetryKeyVersion: number;
  readonly workerSecretUpdated: boolean;
  readonly note?: string | undefined;
}, TelemetryError> =>
  Effect.gen(function*() {
    if (!DNS_LABEL.test(appName)) {
      return yield* Effect.fail(new TelemetryError(400, "invalid_app", `Invalid app name: ${appName}`));
    }
    if (caller._tag === "denied") {
      return yield* Effect.fail(new TelemetryError(403, "forbidden", "Admin access required"));
    }
    if (caller._tag === "actor" && Option.isSome(deps.acl)) {
      const ok = yield* deps.acl.value.isAdmin(appName, caller.sub);
      if (!ok) {
        return yield* Effect.fail(
          new TelemetryError(403, "forbidden", `Admin access required to rotate telemetry key for ${appName}`),
        );
      }
    }
    const nextVersionOpt = yield* deps.registry.rotateTelemetryKeyVersion(appName);
    if (Option.isNone(nextVersionOpt)) {
      return yield* Effect.fail(new TelemetryError(404, "app_not_found", `App ${appName} is not registered`));
    }
    const telemetryKeyVersion = nextVersionOpt.value;
    if (deps.relayCache !== undefined && Option.isSome(deps.relayCache)) {
      yield* deps.relayCache.value.invalidateApp(appName);
    }

    let workerSecretUpdated = false;
    let note: string | undefined;
    if (
      deps.signingSecret !== undefined &&
      deps.signingSecret.length > 0 &&
      deps.appSecrets !== undefined &&
      Option.isSome(deps.appSecrets)
    ) {
      const newToken = mintTelemetryToken(deps.signingSecret, appName, telemetryKeyVersion);
      const headerValue = formatOtlpAuthHeader(newToken);
      const putResult = yield* deps.appSecrets.value
        .put(appName, "OTEL_EXPORTER_OTLP_HEADERS", headerValue)
        .pipe(Effect.result);
      if (putResult._tag === "Success") {
        workerSecretUpdated = true;
      } else {
        note = `Key version bumped to ${telemetryKeyVersion}, but updating Worker secret failed (${putResult.failure.message}); redeploy the app to apply the new token.`;
      }
    } else {
      note = `Key version bumped to ${telemetryKeyVersion}; redeploy ${appName} to push the new OTLP token.`;
    }

    return {
      app: appName,
      telemetryKeyVersion,
      workerSecretUpdated,
      ...(note === undefined ? {} : { note }),
    };
  });
