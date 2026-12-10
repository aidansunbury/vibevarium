export type PlatformUserCredential =
  | string
  | {
      readonly accessToken?: string | undefined;
      readonly cookie?: string | undefined;
    };

/**
 * Server-side credentials for platform integration calls. Pass the signed-in
 * user's platform access token (CLI/MCP) or forwarded `vibevarium_session`
 * cookie (browser) when proxying a per-user OAuth connection.
 */
export const platformCredentialHeaders = async (
  env: Record<string, unknown>,
  userCredential?: PlatformUserCredential,
): Promise<Headers> => {
  const issuer = env.VIBEVARIUM_ISSUER;
  const audience = env.VIBEVARIUM_PLATFORM_AUDIENCE;
  const clientId = env.VIBEVARIUM_M2M_CLIENT_ID;
  const clientSecret = env.VIBEVARIUM_M2M_CLIENT_SECRET;
  if (typeof issuer !== "string" || typeof audience !== "string" ||
      typeof clientId !== "string" || typeof clientSecret !== "string" ||
      !issuer || !audience || !clientId || !clientSecret) {
    throw new Error("Platform app credentials are not configured");
  }

  const issuerUrl = issuer.replace(/\/+$/, "");
  const discovery = await fetch(`${issuerUrl}/.well-known/openid-configuration`);
  if (!discovery.ok) throw new Error(`OIDC discovery failed (HTTP ${discovery.status})`);
  const metadata = await discovery.json() as { issuer?: string; token_endpoint?: string };
  if (metadata.issuer !== issuerUrl || typeof metadata.token_endpoint !== "string" ||
      new URL(metadata.token_endpoint).origin !== new URL(issuerUrl).origin) {
    throw new Error("Invalid OIDC token endpoint");
  }

  const response = await fetch(metadata.token_endpoint, {
    method: "POST",
    // Reject redirects through the status check below, including on older Workers.
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      resource: `${audience.replace(/\/$/, "")}/app`,
    }),
  });
  if (!response.ok) throw new Error(`App token request failed (HTTP ${response.status})`);
  const { access_token: accessToken } = await response.json() as { access_token?: string };
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    throw new Error("OIDC token endpoint returned no app access token");
  }
  const headers = new Headers({ authorization: `Bearer ${accessToken}` });
  if (typeof userCredential === "string") {
    headers.set("x-vibevarium-user-authorization", `Bearer ${userCredential}`);
  } else if (userCredential !== undefined) {
    if (userCredential.accessToken !== undefined && userCredential.accessToken.length > 0) {
      headers.set("x-vibevarium-user-authorization", `Bearer ${userCredential.accessToken}`);
    } else if (userCredential.cookie !== undefined && userCredential.cookie.length > 0) {
      headers.set("cookie", userCredential.cookie);
    }
  }
  return headers;
};
