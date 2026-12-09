import { Schema } from "effect";
import { Route } from "effect/ui";

export const Actor = Schema.Struct({
  sub: Schema.String,
  name: Schema.optional(Schema.String),
});

export const Session = Schema.Struct({
  authOn: Schema.Boolean,
  actor: Schema.NullOr(Actor),
  isSuperadmin: Schema.Boolean,
});
export type Session = typeof Session.Type;

const appTab = Schema.Union([
  Schema.Literal("tools"),
  Schema.Literal("logs"),
  Schema.Literal("previews"),
  Schema.Literal("history"),
  Schema.Literal("access"),
  Schema.Literal("infrastructure"),
]);

/** The browser-visible control-plane route contract. */
export const AppRoute = Route.union({
  Apps: Route.make("/"),
  App: Route.make("/apps/:name", {
    params: { name: Schema.String },
    search: {
      tab: Schema.optional(appTab),
    },
  }),
  Scaffold: Route.make("/scaffold", {
    search: { job: Schema.optional(Schema.String) },
  }),
  Connections: Route.make("/connections"),
  Profile: Route.make("/profile"),
  Admin: Route.make("/admin"),
  NotFound: Route.make("/*"),
});

export type AppRoute = typeof AppRoute.Type;
export type AppTab = typeof appTab.Type;
