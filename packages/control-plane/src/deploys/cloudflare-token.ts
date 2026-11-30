import * as Effect from "effect/Effect";
import { GitHubOidcError } from "./github-oidc.ts";

export const deployTokenTtlMs = 20 * 60_000;

export const cloudflareDeployTokens = (accountId: string, minter: string, policies: ReadonlyArray<unknown>) => {
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/tokens`;
  const call = (url: string, method: string, body?: unknown) => Effect.tryPromise({
    try: async () => {
      const response = await fetch(url, {
        method,
        redirect: "error",
        headers: { authorization: `Bearer ${minter}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = await response.json() as { success?: boolean; result?: { id?: string; value?: string } };
      if (!response.ok || data.success !== true) throw new Error("Cloudflare rejected token request");
      return data.result;
    },
    catch: () => new GitHubOidcError(502, "cloudflare_token_error", "Cloudflare deploy token operation failed"),
  });

  return {
    mint: (name: string) => call(endpoint, "POST", {
      name,
      policies,
      expires_on: new Date(Date.now() + deployTokenTtlMs).toISOString(),
    }).pipe(Effect.flatMap((token) =>
      token?.id && token.value
        ? Effect.succeed({ id: token.id, value: token.value })
        : Effect.fail(new GitHubOidcError(502, "cloudflare_token_error", "Cloudflare returned an incomplete token"))
    )),
    revoke: (id: string) => call(`${endpoint}/${encodeURIComponent(id)}`, "DELETE").pipe(Effect.asVoid),
  };
};
