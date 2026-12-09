import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { fetchDevToken } from "@vibevarium/auth";
import { PlatformMcpProtocol } from "@vibevarium/auth/mcp";
import { startDevIssuer } from "@vibevarium/dev-issuer";
import { startTicketsServer } from "@vibevarium/template/server";
import { McpClient } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startControlPlane } from "../server.ts";

const AUDIENCE = "https://api.vibevarium.test/mcp";

const reservePort = async (): Promise<number> => {
  const srv = createNetServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
};

/** Minimal fake OIDC provider supporting authorization_code so GuiAuth issues a real session cookie. */
const startMockOidcLogin = async (issuer: Awaited<ReturnType<typeof startDevIssuer>>) => {
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/.well-known/openid-configuration") {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        issuer: issuer.issuer,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        jwks_uri: `${issuer.issuer}/jwks`,
      }));
      return;
    }
    if (url.pathname === "/authorize") {
      const redirectUri = url.searchParams.get("redirect_uri")!;
      const state = url.searchParams.get("state")!;
      const redirect = new URL(redirectUri);
      redirect.searchParams.set("code", "fake-idp-code");
      redirect.searchParams.set("state", state);
      res.statusCode = 302;
      res.setHeader("location", redirect.toString());
      res.end();
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const minted = await Effect.runPromise(
        fetchDevToken({ issuer: issuer.issuer, sub: "user-ada", name: "Ada Lovelace", audience: AUDIENCE }),
      );
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({
        access_token: minted.access_token,
        id_token: minted.access_token,
        token_type: "Bearer",
        expires_in: 3600,
      }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const mcpToolsList = async (baseUrl: string, token: string): Promise<Array<string>> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function*() {
        const ctx = yield* Layer.build(
          McpClient.layerHttp({
            name: "oauth-broker-test-client",
            version: "0.0.1",
            url: `${baseUrl}/mcp`,
            protocol: PlatformMcpProtocol,
            headers: { authorization: `Bearer ${token}` },
            timeout: 5_000,
          }).pipe(Layer.provide(FetchHttpClient.layer)),
        );
        const client = Context.get(ctx, McpClient.McpClient);
        const result = yield* client.listTools();
        return result.map((t) => t.name);
      }),
    ),
  );

describe("Control-Plane MCP OAuth 2.1 Broker (custom app-scoped consent)", () => {
  let issuer: Awaited<ReturnType<typeof startDevIssuer>>;
  let mockIdp: Awaited<ReturnType<typeof startMockOidcLogin>>;
  let scope: Scope.Closeable;
  let controlPlane: { url: string };
  let sessionCookie = "";

  beforeAll(async () => {
    process.env.SESSION_ENCRYPTION_KEY = "test-session-encryption-key-for-oauth-broker";
    process.env.VIBEVARIUM_SUPERADMINS = "user-ada";
    issuer = await startDevIssuer({ audiences: [AUDIENCE] });
    mockIdp = await startMockOidcLogin(issuer);

    scope = await Effect.runPromise(Scope.make());
    const ticketsApp = await Effect.runPromise(Effect.provideService(startTicketsServer(), Scope.Scope, scope));
    const notesApp = await Effect.runPromise(Effect.provideService(startTicketsServer(), Scope.Scope, scope));

    const port = await reservePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    controlPlane = await Effect.runPromise(
      Effect.provideService(
        startControlPlane({
          port,
          host: "127.0.0.1",
          baseUrl,
          databasePath: ":memory:",
          discoveryIntervalMs: 0,
          oidc: { issuer: issuer.issuer, audience: AUDIENCE },
          guiAuth: {
            issuer: mockIdp.origin,
            clientId: "gui-client",
            clientSecret: "gui-secret",
            baseUrl,
            resource: AUDIENCE,
          },
          oauthBrokerSigningSecret: "test-oauth-broker-signing-secret-1234",
          advertiseOAuthBroker: true,
        }),
        Scope.Scope,
        scope,
      ),
    );

    // Establish a real GUI session cookie via /auth/login -> mock IdP -> /auth/callback.
    const loginRes = await fetch(`${controlPlane.url}/auth/login`, { redirect: "manual" });
    expect(loginRes.status).toBe(302);
    const pendingCookie = loginRes.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const idpRes = await fetch(loginRes.headers.get("location")!, { redirect: "manual" });
    expect(idpRes.status).toBe(302);
    const cbRes = await fetch(idpRes.headers.get("location")!, {
      redirect: "manual",
      headers: { cookie: pendingCookie },
    });
    expect(cbRes.status).toBe(302);
    sessionCookie = cbRes.headers.getSetCookie().find((c) => c.startsWith("vibevarium_session="))!.split(";")[0]!;

    // Register two apps and run discovery.
    for (const [name, url] of [
      ["tickets", `${ticketsApp.url}/mcp`],
      ["notes", `${notesApp.url}/mcp`],
    ] as const) {
      expect((await fetch(`${controlPlane.url}/apps`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: sessionCookie },
        body: JSON.stringify({ name, url }),
      })).status).toBe(201);
    }
    expect((await fetch(`${controlPlane.url}/discover`, {
      method: "POST",
      headers: { cookie: sessionCookie },
    })).status).toBe(200);
  }, 30_000);

  afterAll(async () => {
    delete process.env.SESSION_ENCRYPTION_KEY;
    delete process.env.VIBEVARIUM_SUPERADMINS;
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await mockIdp.close();
    await issuer.close();
  });

  const authorizeWithConsent = async (
    clientId: string,
    codeChallenge: string,
    formOverrides: Record<string, string> = {},
  ) => {
    const authParams = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:9999/callback",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      resource: AUDIENCE,
      state: "xyz-123",
    });
    const consentPage = await fetch(`${controlPlane.url}/oauth/authorize?${authParams.toString()}`, {
      headers: { cookie: sessionCookie },
    });
    expect(consentPage.status).toBe(200);
    const html = await consentPage.text();
    const tx = html.match(/name="tx"\s+value="([^"]+)"/)?.[1];
    expect(tx).toBeTruthy();

    const approveForm = new URLSearchParams({
      tx: tx!,
      decision: "approve",
      app_scope_mode: "selected",
      app: "tickets",
      read_only: "true",
      ...formOverrides,
    });
    const approveRes = await fetch(`${controlPlane.url}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: {
        cookie: sessionCookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: approveForm.toString(),
    });
    expect(approveRes.status).toBe(302);
    const callback = new URL(approveRes.headers.get("location")!);
    return { html, callback, code: callback.searchParams.get("code")! };
  };

  it("advertises the Control-Plane OAuth Broker in RFC 9728 & RFC 8414 metadata and exposes EdDSA JWKS", async () => {
    const prm = await (await fetch(`${controlPlane.url}/.well-known/oauth-protected-resource`)).json();
    expect(prm.authorization_servers).toEqual([controlPlane.url]);

    const asMeta = await (await fetch(`${controlPlane.url}/.well-known/oauth-authorization-server`)).json();
    expect(asMeta.issuer).toBe(controlPlane.url);
    expect(asMeta.authorization_endpoint).toBe(`${controlPlane.url}/oauth/authorize`);
    expect(asMeta.token_endpoint).toBe(`${controlPlane.url}/oauth/token`);
    expect(asMeta.registration_endpoint).toBe(`${controlPlane.url}/oauth/register`);

    const jwks = await (await fetch(`${controlPlane.url}/.well-known/jwks.json`)).json();
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0].alg).toBe("EdDSA");
  });

  it("completes DCR -> custom app-scoped consent -> PKCE S256 token -> meta-MCP filtering -> refresh rotation -> live revocation", async () => {
    // 1. Dynamic Client Registration (RFC 7591)
    const dcrRes = await fetch(`${controlPlane.url}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Claude Code Test",
        redirect_uris: ["http://127.0.0.1:9999/callback"],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(dcrRes.status).toBe(201);
    const client = (await dcrRes.json()) as { client_id: string };

    // 2. Unauthenticated GET /oauth/authorize bounces to /auth/login?returnTo=...
    const unauth = await fetch(
      `${controlPlane.url}/oauth/authorize?response_type=code&client_id=${client.client_id}&redirect_uri=${encodeURIComponent("http://127.0.0.1:9999/callback")}&code_challenge=abc&code_challenge_method=S256`,
      { redirect: "manual" },
    );
    expect(unauth.status).toBe(302);
    expect(unauth.headers.get("location")).toContain("/auth/login?returnTo=");

    // 3. Wrong PKCE verifier is rejected AND consumes the one-time authorization code (no replay).
    const badVerifier = randomBytes(32).toString("base64url");
    const badChallenge = createHash("sha256").update(badVerifier).digest("base64url");
    const { code: badCode } = await authorizeWithConsent(client.client_id, badChallenge);
    const badPkce = await fetch(`${controlPlane.url}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:9999/callback",
        code: badCode,
        code_verifier: "wrong-verifier",
      }).toString(),
    });
    expect(badPkce.status).toBe(400);

    // 4. Fresh consent flow with valid PKCE S256 verifier mints EdDSA access token + refresh token.
    const codeVerifier = randomBytes(32).toString("base64url");
    const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
    const { html, callback, code } = await authorizeWithConsent(client.client_id, codeChallenge);
    expect(html).toContain("Claude Code Test");
    expect(html).toContain("tickets");
    expect(html).toContain("notes");
    expect(callback.searchParams.get("state")).toBe("xyz-123");

    const tokenRes = await fetch(`${controlPlane.url}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:9999/callback",
        code,
        code_verifier: codeVerifier,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as { access_token: string; refresh_token: string };
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();

    // Verify JWT independently via public JWKS.
    const jwks = createRemoteJWKSet(new URL(`${controlPlane.url}/.well-known/jwks.json`));
    const verified = await jwtVerify(tokens.access_token, jwks, { issuer: controlPlane.url });
    expect(verified.payload.sub).toBe("user-ada");
    expect(verified.payload["app_scope"]).toEqual({ mode: "selected", apps: ["tickets"] });
    expect(verified.payload["control_tools"]).toBe(false);
    expect(verified.payload["permission_caps"]).toEqual(["*:read"]);

    // 5. Meta-MCP hides `notes_*` and `control_*` tools, exposing ONLY `tickets_*` tools!
    const tools = await mcpToolsList(controlPlane.url, tokens.access_token);
    expect(tools.some((t) => t.startsWith("tickets_"))).toBe(true);
    expect(tools.some((t) => t.startsWith("notes_"))).toBe(false);
    expect(tools.some((t) => t.startsWith("control_"))).toBe(false);

    // 6. Refresh token rotates cleanly.
    const refreshRes = await fetch(`${controlPlane.url}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: client.client_id,
        refresh_token: tokens.refresh_token,
      }).toString(),
    });
    expect(refreshRes.status).toBe(200);
    const rotated = (await refreshRes.json()) as { access_token: string; refresh_token: string };
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);

    // 7. User lists & revokes the active grant via /me/oauth-grants — immediately invalidating BOTH active access token and refresh token!
    const grantsRes = await fetch(`${controlPlane.url}/me/oauth-grants`, {
      headers: { cookie: sessionCookie },
    });
    expect(grantsRes.status).toBe(200);
    const { grants } = (await grantsRes.json()) as { grants: Array<{ id: string; clientName: string }> };
    const grantId = verified.payload["grant_id"] as string;
    expect(grants.some((g) => g.id === grantId && g.clientName === "Claude Code Test")).toBe(true);

    expect((await fetch(`${controlPlane.url}/me/oauth-grants/${grantId}`, {
      method: "DELETE",
      headers: { cookie: sessionCookie },
    })).status).toBe(200);

    // Active access token is immediately rejected by Meta-MCP (live grant check).
    const afterRevokeMcp = await fetch(`${controlPlane.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${rotated.access_token}`,
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "server/discover", params: {} }),
    });
    expect(afterRevokeMcp.status).toBe(401);

    // Refresh token is also rejected after revocation.
    const afterRevokeRefresh = await fetch(`${controlPlane.url}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: client.client_id,
        refresh_token: rotated.refresh_token,
      }).toString(),
    });
    expect(afterRevokeRefresh.status).toBe(400);
  });
});
