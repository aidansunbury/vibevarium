/**
 * Cookie-first session bootstrap. Run this Effect before BrowserHost.mount;
 * the root App receives its result as the `session` prop.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { ControlPlaneApi, Me } from "./api";

export const Session = Schema.Struct({
  authOn: Schema.Boolean,
  actor: Schema.NullOr(Schema.Struct({ sub: Schema.String, name: Schema.optional(Schema.String) })),
  isSuperadmin: Schema.Boolean,
});

/** Keep this TypeScript shape for the root App's `{ route, session }` props. */
export type Session = typeof Session.Type;

const anonymous: Session = { authOn: true, actor: null, isSuperadmin: false };

const sessionFromMe = (me: typeof Me.Type): Session => {
  const authOn = me.auth === "on";
  return {
    authOn,
    actor: me.actor,
    isSuperadmin: authOn ? Boolean(me.isSuperadmin) : true,
  };
};

/** A 401 is an anonymous session, not a bootstrap failure or a view-render redirect. */
export const loadSessionEffect = Effect.flatMap(ControlPlaneApi, (api) => api.me).pipe(
  Effect.map(sessionFromMe),
  Effect.catchTag("UnauthenticatedError", () => Effect.succeed(anonymous)),
);
