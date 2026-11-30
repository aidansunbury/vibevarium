/**
 * The app's auth & API client.
 *
 * When auth is on, the browser never holds a token — the Worker's auth-code +
 * PKCE flow (/auth/login → /auth/callback) stores encrypted tokens in D1 and
 * sets a compact httpOnly session ID cookie. Any 401 means the session is
 * missing or expired, and the router bounces to /auth/login.
 */

/** The request was rejected as unauthenticated; the router bounces to /auth/login. */
export class UnauthenticatedError extends Error {
  readonly _tag = "UnauthenticatedError";
}

export const isUnauthenticated = (error: unknown): error is UnauthenticatedError =>
  error instanceof UnauthenticatedError ||
  (typeof error === "object" && error !== null && (error as { _tag?: string })._tag === "UnauthenticatedError");

export const api = {
  auth: {
    status: (): Promise<{ enabled: boolean; issuer?: string }> =>
      fetch("/auth/status", { credentials: "same-origin" }).then((response) => response.json()),

    me: (): Promise<{ actor: { sub: string; name?: string } | null; auth: "on" | "off" }> =>
      fetch("/auth/me", { credentials: "same-origin" }).then(async (response) => {
        if (response.status === 401) throw new UnauthenticatedError("no session");
        if (!response.ok) throw new Error(`GET /auth/me failed with ${response.status}`);
        return response.json();
      }),
  },
};

/** Hard navigation to the login flow; the Worker 302s to the hosted sign-in. */
export const redirectToLogin = () => {
  window.location.assign("/auth/login");
};

/** Hard navigation to logout; the Worker deletes the D1 session and ends the provider session. */
export const redirectToLogout = () => {
  window.location.assign("/auth/logout");
};
