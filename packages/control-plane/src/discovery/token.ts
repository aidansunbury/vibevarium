import * as Effect from "effect/Effect";
import { fetchDiscovery } from "../auth-flow.ts";

export const mintDiscoveryToken = (options: {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly resource: string;
  readonly scope: string;
}) => Effect.tryPromise({
  try: async () => {
    const issuer = options.issuer.replace(/\/+$/, "");
    const metadata = await fetchDiscovery(issuer);
    const endpoint = new URL(metadata.token_endpoint);
    if (metadata.issuer !== issuer || endpoint.origin !== new URL(issuer).origin) {
      throw new Error("Invalid OIDC token endpoint metadata");
    }
    const response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: options.clientId,
        client_secret: options.clientSecret,
        resource: options.resource,
        ...(options.scope === "" ? {} : { scope: options.scope }),
      }),
    });
    if (!response.ok) throw new Error(`OIDC token endpoint returned HTTP ${response.status}`);
    const data = await response.json().catch(() => null) as { access_token?: unknown } | null;
    const token = data?.access_token;
    if (typeof token !== "string" || token.trim().length === 0) {
      throw new Error("OIDC token endpoint returned no access token");
    }
    return token;
  },
  catch: (cause) => new Error(cause instanceof Error ? cause.message : "OIDC token request failed"),
});
