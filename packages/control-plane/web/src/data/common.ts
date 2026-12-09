import {
  ControlPlaneAuthBoundary,
  ControlPlaneApi,
  type ControlPlaneError,
  isUnauthenticated,
} from "../api";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";

export const AppsTag = Query.Tag("control-plane/apps");
export const DirectoryTag = Query.Tag("control-plane/directory");
export const PreviewsTag = Query.Tag("control-plane/previews");
export const AppTag = Query.Tag("control-plane/app");
export const ConnectionsTag = Query.Tag("control-plane/connections");
export const IntegrationsTag = Query.Tag("control-plane/integrations");
export const EventsTag = Query.Tag("control-plane/events");
export const TelemetryTag = Query.Tag("control-plane/telemetry");

export const USER_SEARCH_DEBOUNCE = "200 millis" as const;
export const PROVISIONING_POLL_INTERVAL = "2 seconds" as const;
export const PREVIEWS_POLL_INTERVAL = "3 seconds" as const;
export const HISTORY_POLL_INTERVAL = "3 seconds" as const;

export const pollProvisioning = (status: "pending" | "running" | "succeeded" | "failed" | "dead") =>
  status === "pending" || status === "running" ? PROVISIONING_POLL_INTERVAL : undefined;

export const pollHistory = (jobs: ReadonlyArray<{ readonly status: "pending" | "running" | "succeeded" | "failed" | "dead" }>) =>
  jobs.some((job) => job.status === "pending" || job.status === "running") ? HISTORY_POLL_INTERVAL : undefined;

/** TanStack's previous default: up to two retries, but never for a 401. */
export const retryQuery = <A>(
  effect: Effect.Effect<A, ControlPlaneError>,
): Effect.Effect<A, ControlPlaneError> =>
  effect.pipe(Effect.retry({ times: 2, while: (error) => !isUnauthenticated(error) }));

/** Redirect after the last 401, from the Effect runtime rather than a view. */
export const withAuthBoundary = <A>(
  effect: Effect.Effect<A, ControlPlaneError>,
  boundary: typeof ControlPlaneAuthBoundary.Service,
): Effect.Effect<A, ControlPlaneError> =>
  effect.pipe(Effect.tapError((error) =>
    isUnauthenticated(error) ? boundary.unauthenticated(error) : Effect.void
  ));

/** Capture the API and boundary once, when a query/command Layer is built. */
export const useApi = Effect.gen(function*() {
  const api = yield* ControlPlaneApi;
  const boundary = yield* ControlPlaneAuthBoundary;
  return { api, boundary } as const;
});
