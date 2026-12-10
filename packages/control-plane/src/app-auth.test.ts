import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as HttpServer from "effect/http/HttpServer";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, it, vi } from "vitest";
import { GuiAuth } from "./auth-flow.ts";
import { SecretsProvider } from "./integrations/secrets.ts";
import { Registry } from "./registry/index.ts";
import { controlPlaneServer } from "./server.ts";
import { Database } from "./store/database.ts";
import { connectionGrants, connections } from "./store/schema.ts";

it("derives the app from a signed token and checks the OAuth grant for the verified user", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "fixture" };
  let issuer: string;
  const upstream = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/.well-known/openid-configuration") {
      response.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }));
    } else if (request.url === "/jwks") {
      response.end(JSON.stringify({ keys: [jwk] }));
    } else {
      response.end(JSON.stringify({
        authorization: request.headers.authorization,
        delegatedTokenForwarded: "x-vibevarium-user-authorization" in request.headers,
        cookieForwarded: "cookie" in request.headers,
      }));
    }
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const address = upstream.address();
  if (address === null || typeof address === "string") throw new Error("Missing upstream port");
  issuer = `http://127.0.0.1:${address.port}`;

  const scope = await Effect.runPromise(Scope.make());
  vi.stubEnv("TEST_SHARED_PROXY_TOKEN", "shared-upstream");
  vi.stubEnv("SESSION_ENCRYPTION_KEY", "test-session-encryption-key-for-app-auth");
  try {
    const audience = "https://api.example.test/mcp";
    const context = await Effect.runPromise(Effect.provideService(Layer.build(controlPlaneServer({
      discoveryIntervalMs: 0,
      oidc: { issuer, audience },
      guiAuth: {
        issuer,
        clientId: "gui-client",
        clientSecret: "gui-secret",
        baseUrl: "http://127.0.0.1",
        resource: audience,
      },
      appSecrets: { tickets: "legacy-secret" },
      connectionsConfig: {
        secrets: {
          shared: { ref: "TEST_SHARED_PROXY_TOKEN" },
          provider: { ref: "TEST_PROVIDER_SECRET" },
          encryption: { ref: "TEST_OAUTH_ENCRYPTION_KEY" },
        },
        oauthTokenEncryption: "encryption",
        proxiedSecrets: {
          shared: { displayName: "Shared", baseUrl: issuer, secret: "shared", authHeader: "authorization_bearer" },
        },
        oauthProviders: {
          oauth: {
            displayName: "OAuth",
            authorizeUrl: `${issuer}/authorize`,
            tokenUrl: `${issuer}/token`,
            userinfoUrl: `${issuer}/userinfo`,
            apiBaseUrl: issuer,
            clientIdRef: "TEST_PROVIDER_CLIENT",
            clientSecret: "provider",
            defaultScopes: ["read"],
          },
        },
        webhooks: {},
        webhookDeliverySecrets: {},
      },
    })), Scope.Scope, scope));
    const base = HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address).replace(/\/$/, "");
    const database = Context.get(context, Database);
    const clientId = "tickets-client";
    const appSubject = `admin/vibevarium-m2m-${clientId}`;
    const mint = (sub: string, aud: string, azp?: string) =>
      new SignJWT({ azp, tokenType: "access-token" }).setProtectedHeader({ alg: "RS256", kid: "fixture" })
        .setIssuer(issuer).setAudience(aud).setSubject(sub).setExpirationTime("1h").sign(privateKey);
    const bearer = `Bearer ${await mint(appSubject, `${audience}/app`, clientId)}`;
    const alice = `Bearer ${await mint("alice", audience)}`;
    const bob = `Bearer ${await mint("bob", audience)}`;
    const request = (path: string, authorization: string, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, { headers: { authorization, ...headers } });

    const registryEffect = <A>(run: (registry: Registry["Service"]) => Effect.Effect<A>) =>
      Effect.runPromise(Effect.flatMap(Registry, run).pipe(
        Effect.provide(Registry.layer),
        Effect.provideService(Database, database),
      ));

    expect((await request("/proxy/shared/status", bearer)).status).toBe(401);
    await registryEffect((registry) => registry.register(
      { name: "tickets", url: `${issuer}/mcp` },
      { m2mClientId: clientId, oidcRegistrationToken: "private-registration-token" },
      "alice",
    ));
    expect((await request("/proxy/shared/status", bearer)).status).toBe(403);
    expect((await request("/proxy/shared/status", alice, {
      "x-vibevarium-app": "tickets",
      "x-vibevarium-app-secret": "legacy-secret",
      "x-vibevarium-on-behalf-of-app": "tickets",
    })).status).toBe(401);
    expect((await request("/whoami", `Bearer ${await mint(appSubject, audience, clientId)}`)).status).toBe(401);

    const grant = await fetch(`${base}/integrations/shared/grants`, {
      method: "POST",
      headers: { authorization: alice, "content-type": "application/json" },
      body: JSON.stringify({ app: "tickets" }),
    });
    const memberGrant = await fetch(`${base}/integrations/shared/grants`, {
      method: "POST",
      headers: { authorization: bob, "content-type": "application/json" },
      body: JSON.stringify({ app: "tickets" }),
    });
    expect(memberGrant.status).toBe(403);
    expect(grant.status).toBe(201);
    const shared = await request("/proxy/shared/status", bearer, { "x-vibevarium-app": "some-other-app" });
    expect(shared.status).toBe(200);
    expect(await shared.json()).toEqual({
      authorization: "Bearer shared-upstream",
      delegatedTokenForwarded: false,
      cookieForwarded: false,
    });

    const connectionId = randomUUID();
    await database.db.insert(connections).values({
      id: connectionId,
      userSub: "alice",
      provider: "oauth",
      providerAccountSub: "alice-upstream",
      providerAccountLabel: "Alice",
      accessToken: "alice-upstream",
      grantedScopes: "read",
    });
    await database.db.insert(connectionGrants).values({
      id: randomUUID(),
      appId: "tickets",
      provider: "oauth",
      connectionId,
      ownerSub: "alice",
      scopes: "read",
      status: "approved",
    });
    expect((await request("/proxy/oauth/status", bearer)).status).toBe(401);
    expect((await request("/proxy/oauth/status", bearer, { "x-vibevarium-user-authorization": bob })).status).toBe(403);
    const oauth = await request("/proxy/oauth/status", bearer, { "x-vibevarium-user-authorization": alice });
    expect(oauth.status).toBe(200);
    expect(await oauth.json()).toEqual({
      authorization: "Bearer alice-upstream",
      delegatedTokenForwarded: false,
      cookieForwarded: false,
    });

    // Browser-authenticated WfP apps forward the signed vibevarium_session cookie instead of an OIDC JWT.
    const secrets = Context.get(context, SecretsProvider);
    const aliceCookie = await Effect.runPromise(
      Effect.flatMap(GuiAuth, (guiAuth) =>
        guiAuth.createSession({
          sub: "alice",
          name: "Alice",
          accessToken: "alice-session-token",
          idToken: "alice-id-token",
          accessTokenExpiresAt: Date.now() + 60_000,
          sessionExpiresAt: Date.now() + 3_600_000,
        })
      ).pipe(
        Effect.provide(GuiAuth.layer({
          issuer,
          clientId: "gui-client",
          clientSecret: "gui-secret",
          baseUrl: "http://127.0.0.1",
          resource: audience,
        })),
        Effect.provideService(Database, database),
        Effect.provideService(SecretsProvider, secrets),
      ),
    );
    const oauthViaCookie = await request("/proxy/oauth/status", bearer, {
      cookie: `vibevarium_session=${aliceCookie}`,
    });
    expect(oauthViaCookie.status).toBe(200);
    expect(await oauthViaCookie.json()).toEqual({
      authorization: "Bearer alice-upstream",
      delegatedTokenForwarded: false,
      cookieForwarded: false,
    });
    // An invalid explicit x-vibevarium-user-authorization header must not fall back to the cookie.
    expect((await request("/proxy/oauth/status", bearer, {
      "x-vibevarium-user-authorization": "Bearer invalid-jwt",
      cookie: `vibevarium_session=${aliceCookie}`,
    })).status).toBe(401);

    // Raw token vending (/vend) is intentionally removed — credentials stay inside the proxy.
    const vend = await fetch(`${base}/vend`, {
      method: "POST",
      headers: {
        authorization: bearer,
        "content-type": "application/json",
        "x-vibevarium-user-authorization": alice,
      },
      body: JSON.stringify({ provider: "oauth" }),
    });
    expect(vend.status).toBe(404);

    await registryEffect((registry) => registry.remove("tickets"));
    expect((await request("/proxy/shared/status", bearer)).status).toBe(401);
  } finally {
    vi.unstubAllEnvs();
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
  }
}, 30_000);
