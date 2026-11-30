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
import { describe, expect, it, vi } from "vitest";
import { Registry } from "../registry/index.ts";
import { controlPlaneServer } from "../server.ts";
import { Database } from "../store/database.ts";
import { connections } from "../store/schema.ts";
import { normalizeScopes } from "./oauth.ts";
import { checkReadOnlyProxyRequest, isReadOnlyGraphqlDocument } from "./read-only.ts";

describe("read-only proxy enforcement", () => {
  const enc = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj));

  it("allows GET, HEAD, and QUERY methods on REST paths", () => {
    expect(checkReadOnlyProxyRequest("GET", "user", new Uint8Array()).allowed).toBe(true);
    expect(checkReadOnlyProxyRequest("HEAD", "user", new Uint8Array()).allowed).toBe(true);
    expect(checkReadOnlyProxyRequest("QUERY", "search", enc({ q: "test" })).allowed).toBe(true);
  });

  it("blocks mutating HTTP methods on REST paths", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const result = checkReadOnlyProxyRequest(method, "repos/org/repo/issues", enc({ title: "hi" }));
      expect(result.allowed).toBe(false);
    }
  });

  it("allows read-only GraphQL queries and fragments, even with mutation in strings/comments", () => {
    expect(isReadOnlyGraphqlDocument("{ viewer { id name } }")).toBe(true);
    expect(isReadOnlyGraphqlDocument("query Viewer($x: String) { viewer { id } }")).toBe(true);
    expect(isReadOnlyGraphqlDocument(`
      # mutation { deleteAll }
      query GetViewer {
        viewer { id name }
        search(q: "mutation { bad }") { id }
      }
      fragment F on User { id }
    `)).toBe(true);
    expect(checkReadOnlyProxyRequest("POST", "graphql", enc({ query: "{ viewer { id } }" })).allowed).toBe(true);
  });

  it("blocks GraphQL mutations, subscriptions, mixed documents, and invalid bodies", () => {
    expect(isReadOnlyGraphqlDocument("mutation { issueCreate { success } }")).toBe(false);
    expect(isReadOnlyGraphqlDocument("subscription { issueUpdated { id } }")).toBe(false);
    expect(isReadOnlyGraphqlDocument("query A { viewer { id } } mutation B { x }")).toBe(false);
    expect(isReadOnlyGraphqlDocument("")).toBe(false);
    expect(checkReadOnlyProxyRequest("POST", "graphql", enc({ query: "mutation { x }" })).allowed).toBe(false);
    expect(checkReadOnlyProxyRequest("POST", "graphql", new TextEncoder().encode("not json")).allowed).toBe(false);
  });

  it("normalizes comma- and space-separated OAuth scopes", () => {
    expect(normalizeScopes("read:user,user:email")).toBe("read:user user:email");
    expect(normalizeScopes("read, write  read")).toBe("read write");
  });
});

describe("multi-provider meta OAuth consent and credential proxy", () => {
  it("grants github + linear in a single consent operation, enforces read-only, and isolates users", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = { ...await exportJWK(publicKey), kid: "fixture" };
    let issuer = "";
    const upstream = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/.well-known/openid-configuration") {
        res.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }));
        return;
      }
      if (req.url === "/jwks") {
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      const chunks: Array<Buffer> = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        res.end(JSON.stringify({
          method: req.method,
          url: req.url,
          authorization: req.headers.authorization,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
      });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    if (address === null || typeof address === "string") throw new Error("Missing upstream port");
    issuer = `http://127.0.0.1:${address.port}`;

    const scope = await Effect.runPromise(Scope.make());
    vi.stubEnv("TEST_GH_ID", "gh-id");
    vi.stubEnv("TEST_GH_SECRET", "gh-secret");
    vi.stubEnv("TEST_LIN_ID", "lin-id");
    vi.stubEnv("TEST_LIN_SECRET", "lin-secret");
    vi.stubEnv("TEST_ENC_KEY", "test-encryption-key-32-bytes-long");

    try {
      const audience = "https://api.example.test/mcp";
      const context = await Effect.runPromise(Effect.provideService(Layer.build(controlPlaneServer({
        discoveryIntervalMs: 0,
        oidc: { issuer, audience },
        connectionsConfig: {
          secrets: {
            gh: { ref: "TEST_GH_SECRET" },
            lin: { ref: "TEST_LIN_SECRET" },
            enc: { ref: "TEST_ENC_KEY" },
          },
          oauthTokenEncryption: "enc",
          proxiedSecrets: {},
          oauthProviders: {
            github: {
              displayName: "GitHub",
              authorizeUrl: `${issuer}/gh/authorize`,
              tokenUrl: `${issuer}/gh/token`,
              userinfoUrl: `${issuer}/gh/user`,
              apiBaseUrl: `${issuer}/gh-api`,
              clientIdRef: "TEST_GH_ID",
              clientSecret: "gh",
              defaultScopes: ["read:user", "user:email"],
            },
            linear: {
              displayName: "Linear",
              authorizeUrl: `${issuer}/lin/authorize`,
              tokenUrl: `${issuer}/lin/token`,
              userinfoUrl: `${issuer}/lin/graphql`,
              apiBaseUrl: `${issuer}/lin-api`,
              clientIdRef: "TEST_LIN_ID",
              clientSecret: "lin",
              defaultScopes: ["read", "write"],
              scopeSeparator: ",",
            },
          },
          webhooks: {},
          webhookDeliverySecrets: {},
        },
      })), Scope.Scope, scope));

      const base = HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address).replace(/\/$/, "");
      const database = Context.get(context, Database);
      const clientId = "test-17-client";
      const appSubject = `admin/vibevarium-m2m-${clientId}`;
      const mint = (sub: string, aud: string, azp?: string, name?: string) =>
        new SignJWT({ azp, tokenType: "access-token", ...(name ? { name } : {}) })
          .setProtectedHeader({ alg: "RS256", kid: "fixture" })
          .setIssuer(issuer).setAudience(aud).setSubject(sub).setExpirationTime("1h").sign(privateKey);

      const appBearer = `Bearer ${await mint(appSubject, `${audience}/app`, clientId)}`;
      const alice = `Bearer ${await mint("alice", audience, undefined, "Alice")}`;
      const bob = `Bearer ${await mint("bob", audience, undefined, "Bob")}`;

      await Effect.runPromise(Effect.flatMap(Registry, (registry) =>
        registry.register(
          { name: "test-17", url: "https://test-17.vibevarium.com/mcp" },
          { m2mClientId: clientId, oidcRegistrationToken: "reg-token" },
        )
      ).pipe(Effect.provide(Registry.layer), Effect.provideService(Database, database)));

      // Reject mismatched redirect_uri origin
      const badRedirect = await fetch(`${base}/grants/request`, {
        method: "POST",
        headers: { authorization: appBearer, "content-type": "application/json" },
        body: JSON.stringify({
          providers: [{ provider: "github", access: "read-only" }],
          redirect_uri: "https://evil.example.com/callback",
        }),
      });
      expect(badRedirect.status).toBe(400);

      // Request a bundled GitHub + Linear read-only grant in one operation
      const grantReqRes = await fetch(`${base}/grants/request`, {
        method: "POST",
        headers: { authorization: appBearer, "content-type": "application/json" },
        body: JSON.stringify({
          providers: [
            { provider: "github", access: "read-only" },
            { provider: "linear", access: "read-only" },
          ],
          redirect_uri: "https://test-17.vibevarium.com/connections/callback",
          state: "xyz123",
        }),
      });
      expect(grantReqRes.status).toBe(201);
      const grantReq = await grantReqRes.json() as { request_id: string; consent_url: string };
      expect(grantReq.consent_url).toContain(`/grants/consent?request=${grantReq.request_id}`);

      // Before Alice connects, consent page shows both providers as not connected and Approve is disabled
      const consentBeforeRes = await fetch(`${base}/grants/consent?request=${grantReq.request_id}`, {
        headers: { authorization: alice },
      });
      expect(consentBeforeRes.status).toBe(200);
      const consentBeforeHtml = await consentBeforeRes.text();
      expect(consentBeforeHtml).toContain("GitHub");
      expect(consentBeforeHtml).toContain("Linear");
      expect(consentBeforeHtml).toContain('data-provider="github" data-connected="false"');
      expect(consentBeforeHtml).toContain('data-provider="linear" data-connected="false"');
      expect(consentBeforeHtml).toMatch(/value="approve"\s+disabled/);

      // Seed active connections for Alice (including GitHub comma-separated scopes) and Bob
      await database.db.insert(connections).values([
        {
          id: randomUUID(),
          userSub: "alice",
          provider: "github",
          providerAccountSub: "gh-alice",
          providerAccountLabel: "alice-gh",
          accessToken: "gh-alice-token",
          grantedScopes: "read:user,user:email",
        },
        {
          id: randomUUID(),
          userSub: "alice",
          provider: "linear",
          providerAccountSub: "lin-alice",
          providerAccountLabel: "alice@linear.test",
          accessToken: "lin-alice-token",
          grantedScopes: "read write",
        },
        {
          id: randomUUID(),
          userSub: "bob",
          provider: "github",
          providerAccountSub: "gh-bob",
          providerAccountLabel: "bob-gh",
          accessToken: "gh-bob-token",
          grantedScopes: "read:user user:email",
        },
        {
          id: randomUUID(),
          userSub: "bob",
          provider: "linear",
          providerAccountSub: "lin-bob",
          providerAccountLabel: "bob@linear.test",
          accessToken: "lin-bob-token",
          grantedScopes: "read write",
        },
      ]);

      // Consent page now shows both connected, underlying scopes, and enabled Approve all (2)
      const consentReadyRes = await fetch(`${base}/grants/consent?request=${grantReq.request_id}`, {
        headers: { authorization: alice },
      });
      expect(consentReadyRes.status).toBe(200);
      const consentReadyHtml = await consentReadyRes.text();
      expect(consentReadyHtml).toContain("alice-gh");
      expect(consentReadyHtml).toContain("alice@linear.test");
      expect(consentReadyHtml).toContain("read:user");
      expect(consentReadyHtml).toContain("user:email");
      expect(consentReadyHtml).toContain("Approve all (2)");
      const csrfMatch = consentReadyHtml.match(/name="csrf"\s+value="([^"]+)"/);
      expect(csrfMatch).not.toBeNull();
      const csrf = csrfMatch![1]!;

      // Reject bad CSRF token
      const badCsrf = await fetch(`${base}/grants/decision`, {
        method: "POST",
        headers: { authorization: alice, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ request: grantReq.request_id, decision: "approve", csrf: "wrong" }),
      });
      expect(badCsrf.status).toBe(403);

      // Approve both providers in ONE operation -> 303 redirect back to test-17 with state
      const approveRes = await fetch(`${base}/grants/decision`, {
        method: "POST",
        redirect: "manual",
        headers: { authorization: alice, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ request: grantReq.request_id, decision: "approve", csrf }),
      });
      expect(approveRes.status).toBe(303);
      expect(approveRes.headers.get("location")).toBe(
        `https://test-17.vibevarium.com/connections/callback?status=approved&request_id=${grantReq.request_id}&state=xyz123`,
      );

      // Proxy GitHub GET succeeds
      const ghGet = await fetch(`${base}/proxy/github/user`, {
        headers: { authorization: appBearer, "x-vibevarium-user-authorization": alice },
      });
      expect(ghGet.status).toBe(200);
      expect(ghGet.headers.get("x-vibevarium-grant-access")).toBe("read-only");
      expect(await ghGet.json()).toMatchObject({ authorization: "Bearer gh-alice-token", url: "/gh-api/user" });

      // Proxy GitHub POST is blocked by read-only
      const ghPost = await fetch(`${base}/proxy/github/repos`, {
        method: "POST",
        headers: {
          authorization: appBearer,
          "x-vibevarium-user-authorization": alice,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "nope" }),
      });
      expect(ghPost.status).toBe(403);

      // Proxy Linear GraphQL query succeeds
      const linQuery = await fetch(`${base}/proxy/linear/graphql`, {
        method: "POST",
        headers: {
          authorization: appBearer,
          "x-vibevarium-user-authorization": alice,
          "content-type": "application/json",
        },
        body: JSON.stringify({ query: "{ viewer { id name } }" }),
      });
      expect(linQuery.status).toBe(200);
      expect(await linQuery.json()).toMatchObject({ authorization: "Bearer lin-alice-token" });

      // Proxy Linear GraphQL mutation is blocked by read-only
      const linMutation = await fetch(`${base}/proxy/linear/graphql`, {
        method: "POST",
        headers: {
          authorization: appBearer,
          "x-vibevarium-user-authorization": alice,
          "content-type": "application/json",
        },
        body: JSON.stringify({ query: "mutation { issueCreate { success } }" }),
      });
      expect(linMutation.status).toBe(403);

      // Multi-user isolation: Bob approving a new request must NOT revoke Alice's grants
      const bobReq = await (await fetch(`${base}/grants/request`, {
        method: "POST",
        headers: { authorization: appBearer, "content-type": "application/json" },
        body: JSON.stringify({
          providers: [
            { provider: "github", access: "full" },
            { provider: "linear", access: "full" },
          ],
        }),
      })).json() as { request_id: string };
      const bobHtml = await (await fetch(`${base}/grants/consent?request=${bobReq.request_id}`, {
        headers: { authorization: bob },
      })).text();
      const bobCsrf = bobHtml.match(/name="csrf"\s+value="([^"]+)"/)![1]!;
      const bobApprove = await fetch(`${base}/grants/decision`, {
        method: "POST",
        headers: { authorization: bob, "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ request: bobReq.request_id, decision: "approve", csrf: bobCsrf }),
      });
      expect(bobApprove.status).toBe(200);

      // Alice's GitHub proxy call STILL works after Bob approved!
      const aliceStillWorks = await fetch(`${base}/proxy/github/user`, {
        headers: { authorization: appBearer, "x-vibevarium-user-authorization": alice },
      });
      expect(aliceStillWorks.status).toBe(200);
      expect(await aliceStillWorks.json()).toMatchObject({ authorization: "Bearer gh-alice-token" });

      // Bob's full grant allows POST /proxy/github/repos
      const bobFullPost = await fetch(`${base}/proxy/github/repos`, {
        method: "POST",
        headers: {
          authorization: appBearer,
          "x-vibevarium-user-authorization": bob,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "ok" }),
      });
      expect(bobFullPost.status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await new Promise<void>((resolve, reject) => upstream.close((err) => err ? reject(err) : resolve()));
    }
  }, 30_000);
});
