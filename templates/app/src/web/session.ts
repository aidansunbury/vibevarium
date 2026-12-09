/**
 * Loads the edge-verified actor from `/whoami` before the app mounts.
 *
 * Authentication and ACL enforcement happen at the Vibevarium Edge Dispatch
 * Worker before the SPA ever loads — the browser never handles OAuth flows or
 * tokens. `/whoami` simply reflects the verified actor injected by the edge.
 */
import { Effect } from "effect";
import type { Session, WhoamiResponse } from "../shared/session.ts";

export type { Session, WhoamiResponse };

export const fetchWhoami = (): Promise<WhoamiResponse> =>
  fetch("/whoami", { credentials: "same-origin" }).then(async (response) => {
    if (!response.ok) throw new Error(`GET /whoami failed with ${response.status}`);
    return response.json() as Promise<WhoamiResponse>;
  });

export const loadSession = async (): Promise<Session> => {
  try {
    const res = await fetchWhoami();
    return {
      authEnabled: res.auth === "edge",
      actor: res.actor === null
        ? null
        : { sub: res.actor.sub, ...(res.actor.name === undefined ? {} : { name: res.actor.name }) },
    };
  } catch {
    return { authEnabled: false, actor: null };
  }
};

export const loadSessionEffect = Effect.tryPromise({
  try: loadSession,
  catch: (error) => error,
});

/** Hard navigation to platform logout; handled by the Edge Dispatch Worker. */
export const redirectToLogout = () => {
  window.location.assign("/auth/logout");
};
