/**
 * Loads the edge-verified actor from `/whoami` before the app mounts.
 * Unauthenticated or unauthorized browsers are blocked at the Edge Dispatch
 * Worker before this SPA is ever served.
 */
import { Effect } from "effect";
import { api } from "./client";

export interface Session {
  readonly authEnabled: boolean;
  readonly actor: { readonly sub: string; readonly name?: string } | null;
}

export const loadSession = async (): Promise<Session> => {
  try {
    const res = await api.whoami();
    return {
      authEnabled: res.auth === "edge",
      actor: res.actor === null ? null : { sub: res.actor.sub, ...(res.actor.name ? { name: res.actor.name } : {}) },
    };
  } catch {
    return { authEnabled: false, actor: null };
  }
};

export const loadSessionEffect = Effect.tryPromise({
  try: loadSession,
  catch: (error) => error,
});
