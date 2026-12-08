/**
 * Resolves the auth mode and cookie-backed actor before the app mounts. A 401
 * starts a full-page login navigation and never resolves, so no logged-out UI
 * is rendered. The Worker owns tokens and the session cookie.
 */
import { Effect } from "effect";
import { api, isForbidden, isUnauthenticated, redirectToLogin } from "./client";

export interface Session {
  readonly authEnabled: boolean;
  readonly actor: { readonly sub: string; readonly name?: string } | null;
  readonly forbidden?: boolean | undefined;
}

export const loadSession = async (): Promise<Session> => {
  let enabled = false;
  try {
    enabled = (await api.auth.status()).enabled;
  } catch {
    enabled = false;
  }
  if (!enabled) return { authEnabled: false, actor: null };
  try {
    const me = await api.auth.me();
    return { authEnabled: true, actor: me.actor };
  } catch (error) {
    if (isUnauthenticated(error)) {
      redirectToLogin();
      await new Promise<never>(() => {});
    }
    if (isForbidden(error)) {
      return { authEnabled: true, actor: error.actor, forbidden: true };
    }
    throw error;
  }
};

export const loadSessionEffect = Effect.tryPromise({
  try: loadSession,
  catch: (error) => error,
});
