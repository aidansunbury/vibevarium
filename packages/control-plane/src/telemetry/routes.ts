/**
 * ACL-gated HTTP routes for reading telemetry & rotating per-app OTLP tokens.
 * Consumed by the `vibevarium control` CLI subtree and the control-plane GUI.
 */
import { CurrentActor } from "@vibevarium/auth";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import { Acl } from "../acl/index.ts";
import { AppSecrets } from "../integrations/app-secrets.ts";
import { Registry } from "../registry/index.ts";
import {
  queryAppErrors,
  queryAppLogs,
  queryControlPlaneErrors,
  queryControlPlaneLogs,
  queryTrace,
  rotateAppTelemetryToken,
  type TelemetryAccessDeps,
  type TelemetryCaller,
} from "./access.ts";
import { TelemetryError, TelemetryProvider } from "./provider.ts";
import { TelemetryRelayCache } from "./relay.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Gated = <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, any>;

const jsonResponse = (body: unknown, status = 200) =>
  HttpServerResponse.json(body, { status }).pipe(
    Effect.orElseSucceed(() => HttpServerResponse.text("Internal JSON error", { status: 500 })),
  );

const respond = <A>(effect: Effect.Effect<A, TelemetryError>) =>
  effect.pipe(
    Effect.matchEffect({
      onFailure: (error) => jsonResponse({ error: error.code, error_description: error.message }, error.status),
      onSuccess: (value) => jsonResponse(value, 200),
    }),
  );

const queryParams = Effect.map(HttpServerRequest, (request) => {
  const url = new URL(request.originalUrl ?? request.url, "http://control-plane.local");
  return url.searchParams;
});

const parseLimit = (raw: string | null): number | undefined => {
  if (raw === null || raw.trim() === "") return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : undefined;
};

const callerFromActor = Effect.map(Effect.serviceOption(CurrentActor), (actorOpt): TelemetryCaller =>
  Option.isSome(actorOpt)
    ? { _tag: "actor", sub: actorOpt.value.sub }
    : { _tag: "unrestricted" },
);

export const telemetryRoutes = (
  gated: Gated,
  options: { readonly signingSecret?: string | undefined } = {},
) =>
  HttpRouter.use((router) =>
    Effect.gen(function*() {
      const registry = yield* Registry;
      const telemetry = yield* TelemetryProvider;
      const acl = yield* Effect.serviceOption(Acl);
      const relayCache = yield* Effect.serviceOption(TelemetryRelayCache);
      const appSecrets = yield* Effect.serviceOption(AppSecrets);

      const deps: TelemetryAccessDeps = {
        registry,
        telemetry,
        acl,
        relayCache,
        appSecrets,
        signingSecret: options.signingSecret,
      };

      yield* router.add(
        "GET",
        "/telemetry/status",
        gated(
          Effect.gen(function*() {
            return yield* jsonResponse({
              ...telemetry.info,
              relayEnabled: options.signingSecret !== undefined && options.signingSecret.length > 0,
            });
          }),
        ),
      );

      yield* router.add(
        "GET",
        "/telemetry/apps/:app/logs",
        gated(
          Effect.gen(function*() {
            const { app } = yield* HttpRouter.params;
            const params = yield* queryParams;
            const caller = yield* callerFromActor;
            return yield* respond(
              queryAppLogs(deps, caller, {
                app: app ?? "",
                since: params.get("since") ?? undefined,
                level: params.get("level") ?? undefined,
                search: params.get("search") ?? undefined,
                traceId: params.get("traceId") ?? undefined,
                limit: parseLimit(params.get("limit")),
              }),
            );
          }),
        ),
      );

      yield* router.add(
        "GET",
        "/telemetry/apps/:app/errors",
        gated(
          Effect.gen(function*() {
            const { app } = yield* HttpRouter.params;
            const params = yield* queryParams;
            const caller = yield* callerFromActor;
            return yield* respond(
              queryAppErrors(deps, caller, {
                app: app ?? "",
                since: params.get("since") ?? undefined,
                limit: parseLimit(params.get("limit")),
              }),
            );
          }),
        ),
      );

      yield* router.add(
        "GET",
        "/telemetry/apps/:app/traces/:traceId",
        gated(
          Effect.gen(function*() {
            const { app, traceId } = yield* HttpRouter.params;
            const caller = yield* callerFromActor;
            return yield* respond(queryTrace(deps, caller, { traceId: traceId ?? "", app: app ?? "" }));
          }),
        ),
      );

      yield* router.add(
        "GET",
        "/telemetry/traces/:traceId",
        gated(
          Effect.gen(function*() {
            const { traceId } = yield* HttpRouter.params;
            const params = yield* queryParams;
            const caller = yield* callerFromActor;
            return yield* respond(
              queryTrace(deps, caller, {
                traceId: traceId ?? "",
                app: params.get("app") ?? undefined,
              }),
            );
          }),
        ),
      );

      yield* router.add(
        "GET",
        "/telemetry/control-plane/logs",
        gated(
          Effect.gen(function*() {
            const params = yield* queryParams;
            const caller = yield* callerFromActor;
            return yield* respond(
              queryControlPlaneLogs(deps, caller, {
                since: params.get("since") ?? undefined,
                level: params.get("level") ?? undefined,
                search: params.get("search") ?? undefined,
                traceId: params.get("traceId") ?? undefined,
                limit: parseLimit(params.get("limit")),
              }),
            );
          }),
        ),
      );

      yield* router.add(
        "GET",
        "/telemetry/control-plane/errors",
        gated(
          Effect.gen(function*() {
            const params = yield* queryParams;
            const caller = yield* callerFromActor;
            return yield* respond(
              queryControlPlaneErrors(deps, caller, {
                since: params.get("since") ?? undefined,
                limit: parseLimit(params.get("limit")),
              }),
            );
          }),
        ),
      );

      yield* router.add(
        "POST",
        "/telemetry/apps/:app/rotate-token",
        gated(
          Effect.gen(function*() {
            const { app } = yield* HttpRouter.params;
            const caller = yield* callerFromActor;
            return yield* respond(rotateAppTelemetryToken(deps, caller, app ?? ""));
          }),
        ),
      );
    }),
  );
