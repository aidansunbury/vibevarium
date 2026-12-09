/**
 * Minimal app API client.
 *
 * Authentication and ACL enforcement happen at the Vibevarium Edge Dispatch
 * Worker before the SPA ever loads — the browser never handles OAuth flows or
 * tokens. `/whoami` simply reflects the verified actor injected by the edge.
 */

export interface WhoamiResponse {
  readonly actor: {
    readonly sub: string;
    readonly name?: string;
    readonly type?: "user" | "service";
    readonly appRole?: "admin" | "member";
    readonly roles?: ReadonlyArray<string>;
  } | null;
  readonly auth: "edge" | "local";
}

export const api = {
  whoami: (): Promise<WhoamiResponse> =>
    fetch("/whoami", { credentials: "same-origin" }).then(async (response) => {
      if (!response.ok) throw new Error(`GET /whoami failed with ${response.status}`);
      return response.json();
    }),
};

/** Hard navigation to platform logout; handled by the Edge Dispatch Worker. */
export const redirectToLogout = () => {
  window.location.assign("/auth/logout");
};
