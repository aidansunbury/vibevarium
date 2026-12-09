import * as Schema from "effect/Schema";

/** Verified platform actor injected by the Vibevarium Edge Dispatch Worker. */
export const Actor = Schema.Struct({
  sub: Schema.String,
  name: Schema.optional(Schema.String),
  type: Schema.Literals(["user", "service"]),
  isSuperadmin: Schema.Boolean,
  appRole: Schema.optional(Schema.Literals(["admin", "member"])),
  roles: Schema.Array(Schema.String),
  permissions: Schema.Array(Schema.String),
  tokenScopes: Schema.optional(Schema.Array(Schema.String)),
});
export type Actor = typeof Actor.Type;

export const WhoamiResponse = Schema.Struct({
  actor: Schema.NullOr(Actor),
  auth: Schema.Literals(["edge", "local"]),
});
export type WhoamiResponse = typeof WhoamiResponse.Type;

export const Session = Schema.Struct({
  authEnabled: Schema.Boolean,
  actor: Schema.NullOr(
    Schema.Struct({
      sub: Schema.String,
      name: Schema.optional(Schema.String),
    }),
  ),
});
export type Session = typeof Session.Type;
