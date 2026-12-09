import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { SecretsProvider } from "../integrations/secrets.ts";
import { GitHubOidcError } from "./github-oidc.ts";

export const deployTokenTtlMs = 20 * 60_000;

interface DeployAccount {
  readonly accountId: string;
  readonly zoneId?: string | undefined;
  /** When set, apps deploy into a Workers for Platforms dispatch namespace (no per-app zone routes). */
  readonly dispatchNamespace?: string | undefined;
}

// Cloudflare permission group IDs, scoped to the deployment account and zone.
const defaultPolicies = ({ accountId, zoneId, dispatchNamespace }: DeployAccount) => [
  {
    effect: "allow",
    resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
    permission_groups: [
      { id: "e086da7e2179491d91ee5f35b3ca210a" }, // Workers Scripts Write (includes Dispatch Namespace scripts)
      { id: "09b2857d1c31407795e75e3fed8617a1" }, // D1 Write
      { id: "bf7481a1826f439697cb59a20b22293e" }, // Workers R2 Storage Write
    ],
  },
  ...(zoneId && dispatchNamespace === undefined ? [{
    effect: "allow",
    resources: { [`com.cloudflare.api.account.zone.${zoneId}`]: "*" },
    permission_groups: [
      { id: "28f4b596e7d643029c524985477ae49a" }, // Workers Routes Write
    ],
  }] : []),
];

export const deployTokenBroker = (account: DeployAccount | undefined) => Effect.gen(function*() {
  if (!account) return undefined;
  const secrets = yield* SecretsProvider;
  const token = yield* secrets.resolve("CLOUDFLARE_API_TOKEN");
  if (Option.isNone(token) || !token.value.trim()) return undefined;
  const override = process.env.GITHUB_DEPLOY_CLOUDFLARE_POLICIES;
  const policies: unknown = override === undefined ? defaultPolicies(account) : yield* Effect.try({
    try: () => JSON.parse(override) as unknown,
    catch: () => new GitHubOidcError(503, "invalid_deploy_policy", "Invalid Cloudflare deploy token policies"),
  });
  if (!Array.isArray(policies) || policies.length === 0) {
    return yield* Effect.fail(new GitHubOidcError(503, "invalid_deploy_policy", "Cloudflare deploy token policies are empty"));
  }
  return cloudflareDeployTokens(account.accountId, token.value, policies);
});

const cloudflareDeployTokens = (accountId: string, minter: string, policies: ReadonlyArray<unknown>) => {
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/tokens`;
  const call = (url: string, method: "POST" | "DELETE", body?: unknown) => {
    const operation = method === "POST" ? "mint" : "revoke";
    return Effect.tryPromise({
      try: async () => {
        const response = await fetch(url, {
          method,
          redirect: "error",
          headers: { authorization: `Bearer ${minter}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(15_000),
        });
        const data = await response.json().catch(() => undefined) as {
          success?: boolean;
          result?: { id?: string; value?: string };
          errors?: Array<{ code?: number }>;
        } | undefined;
        if (!response.ok || data?.success !== true) {
          const codes = Array.isArray(data?.errors)
            ? data.errors.flatMap((error) => Number.isInteger(error?.code) ? [error.code] : [])
            : [];
          const code = response.status === 401 || response.status === 403
            ? "cloudflare_token_permission_denied"
            : "cloudflare_token_error";
          const detail = codes.length === 0 ? "" : `; Cloudflare codes ${codes.join(", ")}`;
          throw new GitHubOidcError(502, code, `Cloudflare could not ${operation} the deploy token (HTTP ${response.status}${detail})`);
        }
        return data.result;
      },
      catch: (cause) => cause instanceof GitHubOidcError
        ? cause
        : new GitHubOidcError(502, "cloudflare_token_error", `Could not reach Cloudflare to ${operation} the deploy token`),
    });
  };

  return {
    mint: (name: string) => call(endpoint, "POST", {
      name,
      policies,
      // Cloudflare accepts UTC timestamps at whole-second precision.
      expires_on: new Date(Date.now() + deployTokenTtlMs).toISOString().replace(/\.\d{3}Z$/, "Z"),
    }).pipe(Effect.flatMap((token) =>
      token?.id && token.value
        ? Effect.succeed({ id: token.id, value: token.value })
        : Effect.fail(new GitHubOidcError(502, "cloudflare_token_error", "Cloudflare returned an incomplete token"))
    )),
    revoke: (id: string) => call(`${endpoint}/${encodeURIComponent(id)}`, "DELETE").pipe(Effect.asVoid),
  };
};
