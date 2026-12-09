import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import { CurrentActor, isEdgeMode, requireAuth } from "./platform/auth.ts";
import { platformHookRoute } from "./platform/hooks.ts";

export interface AppRouteDeps<RMcp = never> {
  readonly database: Cloudflare.D1.QueryDatabaseClient;
  readonly env: Record<string, unknown>;
  readonly eventsSecret: string | undefined;
  readonly mcp: Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, RMcp>;
}

/** Add your app's HTTP routes here. */
export const makeAppRoutes = <RMcp>({ database, env, eventsSecret, mcp }: AppRouteDeps<RMcp>) => {
  const protect = <E, R, EX = never>(
    surface: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R | EX>,
  ): Effect.Effect<HttpServerResponse.HttpServerResponse, E, Exclude<R, CurrentActor> | EX> =>
    requireAuth(surface, env) as Effect.Effect<
      HttpServerResponse.HttpServerResponse,
      E,
      Exclude<R, CurrentActor> | EX
    >;

  const whoami = Effect.gen(function*() {
    const actor = yield* Effect.serviceOption(CurrentActor);
    return yield* HttpServerResponse.json({
      actor: Option.getOrNull(actor),
      auth: isEdgeMode(env) ? "edge" : "local",
    });
  });

  return Effect.gen(function*() {
    const request = yield* HttpServerRequest;
    const path = new URL(request.url, "http://app.local").pathname;

    if (path === "/health") return HttpServerResponse.text("ok");
    if (path === "/hooks/platform") {
      return yield* platformHookRoute(eventsSecret, (_envelope) => Effect.void).pipe(Effect.orDie);
    }
    if (path === "/d1-health") {
      const row = yield* database
        .prepare("SELECT value FROM app_metadata WHERE key = 'surface'")
        .all<{ value: string }>();
      return yield* HttpServerResponse.json({ d1: "bound", rows: row.results }).pipe(Effect.orDie);
    }

    if (path === "/whoami") return yield* protect(Effect.orDie(whoami));
    if (path.startsWith("/mcp")) return yield* protect(Effect.orDie(mcp));
    return HttpServerResponse.text("Not found", { status: 404 });
  });
};
