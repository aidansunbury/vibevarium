import {
  ApiError,
  AppErrorsResponse,
  AppLogsResponse,
  ControlPlaneError,
  isUnauthenticated,
  TelemetryLogLevel,
  TelemetryStatus,
  TraceViewResponse,
} from "../api";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";
import * as Schema from "effect/Schema";
import { TelemetryTag, useApi, withAuthBoundary } from "./common";

const isTelemetryUnconfiguredError = (error: ControlPlaneError): boolean =>
  error instanceof ApiError &&
  error.status === 503 &&
  typeof error.body === "object" &&
  error.body !== null &&
  "error" in error.body &&
  (error.body as { readonly error?: unknown }).error === "telemetry_not_configured";

/** Retry transient server/network errors, but fail fast on 4xx or unconfigured telemetry. */
const retryTelemetryQuery = <A>(
  effect: Effect.Effect<A, ControlPlaneError>,
): Effect.Effect<A, ControlPlaneError> =>
  effect.pipe(
    Effect.retry({
      times: 2,
      while: (error) => {
        if (isUnauthenticated(error) || isTelemetryUnconfiguredError(error)) return false;
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
        return true;
      },
    }),
  );

export class TelemetryStatusQuery extends Query.Service<TelemetryStatusQuery>()(
  "control-plane/TelemetryStatus",
  {
    success: TelemetryStatus,
    error: ControlPlaneError,
    staleTime: "60 seconds",
    tags: [TelemetryTag],
  },
) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryTelemetryQuery(api.telemetryStatus), boundary)
  ));
}

export class AppLogs extends Query.Service<AppLogs>()("control-plane/AppLogs", {
  args: {
    app: Schema.String,
    since: Schema.optional(Schema.String),
    level: Schema.optional(TelemetryLogLevel),
    search: Schema.optional(Schema.String),
    traceId: Schema.optional(Schema.String),
    limit: Schema.optional(Schema.Number),
  },
  success: AppLogsResponse,
  error: ControlPlaneError,
  staleTime: "5 seconds",
  tags: [TelemetryTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ app, ...filter }) =>
    withAuthBoundary(retryTelemetryQuery(api.appLogs(app, filter)), boundary)
  ));
}

export class AppErrors extends Query.Service<AppErrors>()("control-plane/AppErrors", {
  args: {
    app: Schema.String,
    since: Schema.optional(Schema.String),
    limit: Schema.optional(Schema.Number),
  },
  success: AppErrorsResponse,
  error: ControlPlaneError,
  staleTime: "10 seconds",
  tags: [TelemetryTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ app, ...filter }) =>
    withAuthBoundary(retryTelemetryQuery(api.appErrors(app, filter)), boundary)
  ));
}

export class AppTrace extends Query.Service<AppTrace>()("control-plane/AppTrace", {
  args: {
    app: Schema.String,
    traceId: Schema.String,
  },
  success: TraceViewResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [TelemetryTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ app, traceId }) =>
    withAuthBoundary(retryTelemetryQuery(api.appTrace(app, traceId)), boundary)
  ));
}
