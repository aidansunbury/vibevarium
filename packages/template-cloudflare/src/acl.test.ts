import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  aclConfigFromEnv,
  AclUnavailableError,
  AppAcl,
  type AclDatabase,
  type AclPreparedStatement,
  type RuntimeAclPolicy,
} from "./acl.ts";
import { Auth, CurrentActor, requireAuth } from "./auth.ts";
import { AuthFlow, callbackRoute, meRoute, PENDING_COOKIE, SESSION_COOKIE, type SessionDatabase } from "./auth-flow.ts";

/** Minimal in-memory fake D1 supporting both _vibevarium_sessions and _vibevarium_acl_policy. */
const makeFakeD1 = (): {
  db: AclDatabase<never> & SessionDatabase<never>;
  aclRows: Map<string, { policy_json: string; fetched_at: number }>;
  sessionRows: Map<string, Record<string, unknown>>;
} => {
  const aclRows = new Map<string, { policy_json: string; fetched_at: number }>();
  const sessionRows = new Map<string, Record<string, unknown>>();

  const makeStmt = (sql: string, binds: ReadonlyArray<unknown> = []): AclPreparedStatement<never> => ({
    bind: (...values) => makeStmt(sql, values),
    first: <T = unknown>() =>
      Effect.sync(() => {
        if (sql.includes("_vibevarium_acl_policy") && sql.includes("SELECT")) {
          return (aclRows.get(String(binds[0])) as T | undefined) ?? null;
        }
        if (sql.includes("_vibevarium_sessions") && sql.includes("SELECT")) {
          return (sessionRows.get(String(binds[0])) as T | undefined) ?? null;
        }
        return null;
      }),
    run: () =>
      Effect.sync(() => {
        if (sql.includes("CREATE TABLE")) return {};
        if (sql.includes("_vibevarium_acl_policy") && sql.includes("INSERT INTO")) {
          const [id, policy_json, fetched_at] = binds;
          aclRows.set(String(id), { policy_json: String(policy_json), fetched_at: Number(fetched_at) });
          return {};
        }
        if (sql.includes("_vibevarium_acl_policy") && sql.includes("DELETE FROM")) {
          aclRows.delete(String(binds[0]));
          return {};
        }
        if (sql.includes("_vibevarium_sessions") && sql.includes("INSERT INTO")) {
          const [id, sub, name, ciphertext, expires_at, created_at] = binds;
          sessionRows.set(String(id), { id, sub, name, ciphertext, expires_at, created_at });
          return {};
        }
        if (sql.includes("_vibevarium_sessions") && sql.includes("DELETE FROM") && sql.includes("WHERE id = ?")) {
          sessionRows.delete(String(binds[0]));
          return {};
        }
        return {};
      }),
  });

  return { db: { prepare: (sql) => makeStmt(sql) }, aclRows, sessionRows };
};

const makeRequest = (url: string, headers: Record<string, string> = {}) =>
  HttpServerRequest.fromWeb(new Request(url, { headers }));

const makeJwt = (payload: Record<string, unknown>) => {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig`;
};

void describe("template-cloudflare runtime ACL enforcement (AppAcl + requireAuth + auth-flow)", () => {
  const baseConfig = {
    controlPlaneUrl: "https://api.vibevarium.test",
    issuer: "https://auth.vibevarium.test/orgs/vibevarium",
    platformAudience: "https://api.vibevarium.test/mcp",
    m2mClientId: "app-m2m-id",
    m2mClientSecret: "app-m2m-secret",
    cacheTtlMs: 30_000,
    staleMaxMs: 300_000,
  };

  void it("parses env config and stays disabled when required vars are unset", () => {
    assert.equal(aclConfigFromEnv({}), undefined);
    assert.equal(aclConfigFromEnv({ TERRARIUM_CONTROL_PLANE_URL: "https://api.vibevarium.test" }), undefined);

    const parsed = aclConfigFromEnv({
      TERRARIUM_CONTROL_PLANE_URL: "https://api.vibevarium.test/",
      TERRARIUM_ISSUER: "https://auth.vibevarium.test/orgs/vibevarium/",
      TERRARIUM_PLATFORM_AUDIENCE: "https://api.vibevarium.test/mcp/",
      TERRARIUM_M2M_CLIENT_ID: "cid",
      TERRARIUM_M2M_CLIENT_SECRET: "csec",
      TERRARIUM_ACL_CACHE_TTL_MS: "15000",
      TERRARIUM_ACL_STALE_MAX_MS: "120000",
    });
    assert.deepEqual(parsed, {
      controlPlaneUrl: "https://api.vibevarium.test",
      issuer: "https://auth.vibevarium.test/orgs/vibevarium",
      platformAudience: "https://api.vibevarium.test/mcp",
      m2mClientId: "cid",
      m2mClientSecret: "csec",
      cacheTtlMs: 15_000,
      staleMaxMs: 120_000,
    });
  });

  void it("caches M2M token + policy in memory, deduplicates concurrent fetches, and falls back to D1 within staleMaxMs before failing closed", async () => {
    const { db, aclRows } = makeFakeD1();
    let clock = 1_000_000;
    let discoveryCalls = 0;
    let tokenCalls = 0;
    let policyCalls = 0;
    let controlPlaneDown = false;
    let currentPolicy: RuntimeAclPolicy = {
      app: "secret-app",
      policyApp: "secret-app",
      visibility: "restricted",
      allowedSubs: ["alice", "superadmin"],
      systemSubs: ["admin/vibevarium-discovery"],
      updatedAt: "2026-01-01T00:00:00.000Z",
    };

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === `${baseConfig.issuer}/.well-known/openid-configuration`) {
        discoveryCalls++;
        return new Response(JSON.stringify({
          issuer: baseConfig.issuer,
          token_endpoint: `${baseConfig.issuer}/oauth/token`,
        }), { status: 200 });
      }
      if (url === `${baseConfig.issuer}/oauth/token`) {
        tokenCalls++;
        return new Response(JSON.stringify({
          access_token: `m2m-token-${tokenCalls}`,
          expires_in: 3600,
        }), { status: 200 });
      }
      if (url === `${baseConfig.controlPlaneUrl}/internal/authz/policy`) {
        policyCalls++;
        assert.equal(new Headers(init?.headers).get("authorization"), `Bearer m2m-token-${tokenCalls}`);
        if (controlPlaneDown) {
          return new Response(JSON.stringify({ error: "unavailable" }), { status: 503 });
        }
        return new Response(JSON.stringify(currentPolicy), { status: 200 });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const acl = AppAcl.make(baseConfig, db, { fetch: fakeFetch, now: () => clock });

    // Concurrent checks share one in-flight fetch.
    const [aliceOk, bobOk, discoveryOk] = await Promise.all([
      Effect.runPromise(acl.checkAccess("alice") as Effect.Effect<boolean, AclUnavailableError, never>),
      Effect.runPromise(acl.checkAccess("bob") as Effect.Effect<boolean, AclUnavailableError, never>),
      Effect.runPromise(acl.checkAccess("admin/vibevarium-discovery") as Effect.Effect<boolean, AclUnavailableError, never>),
    ]);
    assert.equal(aliceOk, true);
    assert.equal(bobOk, false);
    assert.equal(discoveryOk, true);
    assert.equal(discoveryCalls, 1);
    assert.equal(tokenCalls, 1);
    assert.equal(policyCalls, 1);
    assert.equal(aclRows.size, 1);

    // Within cacheTtlMs (30s), subsequent checks hit isolate memory cache.
    clock += 10_000;
    assert.equal(
      await Effect.runPromise(acl.checkAccess("alice") as Effect.Effect<boolean, AclUnavailableError, never>),
      true,
    );
    assert.equal(policyCalls, 1);

    // After cacheTtlMs, refreshes policy (reusing cached M2M token) and picks up new members.
    clock += 25_000;
    currentPolicy = { ...currentPolicy, allowedSubs: ["alice", "bob", "superadmin"] };
    assert.equal(
      await Effect.runPromise(acl.checkAccess("bob") as Effect.Effect<boolean, AclUnavailableError, never>),
      true,
    );
    assert.equal(policyCalls, 2);
    assert.equal(tokenCalls, 1);

    // Simulate cold isolate with control plane down: falls back to D1 snapshot within staleMaxMs.
    controlPlaneDown = true;
    clock += 60_000;
    const coldAcl = AppAcl.make(baseConfig, db, { fetch: fakeFetch, now: () => clock });
    assert.equal(
      await Effect.runPromise(coldAcl.checkAccess("bob") as Effect.Effect<boolean, AclUnavailableError, never>),
      true,
    );

    // Past staleMaxMs with control plane still down -> fails CLOSED (AclUnavailableError).
    clock += 300_000;
    await assert.rejects(
      () => Effect.runPromise(coldAcl.checkAccess("alice") as Effect.Effect<boolean, AclUnavailableError, never>),
      (error: unknown) => error instanceof AclUnavailableError,
    );

    // Invalidate clears memory + D1 cache.
    controlPlaneDown = false;
    await Effect.runPromise(acl.invalidate() as Effect.Effect<void, never, never>);
    assert.equal(aclRows.size, 0);
  });

  void it("enforces restricted ACLs in requireAuth for Bearer and session cookies, and fails closed when unavailable", async () => {
    const { db } = makeFakeD1();
    const flow = AuthFlow.make({
      issuer: baseConfig.issuer,
      clientId: "app-oidc-id",
      clientSecret: "app-oidc-secret",
      resource: baseConfig.platformAudience,
      appOrigin: "https://secret-app.vibevarium.test",
    }, db);

    const authStub = Auth.of({
      issuer: baseConfig.issuer,
      audience: [baseConfig.platformAudience],
      verify: (token) => {
        if (token === "alice-jwt") return Effect.succeed({ sub: "alice", name: "Alice" });
        if (token === "bob-jwt") return Effect.succeed({ sub: "bob", name: "Bob" });
        return Effect.fail({ _tag: "AuthError", message: "bad token" } as never);
      },
    });

    const restrictedAcl = AppAcl.of({
      getPolicy: () => Effect.succeed({
        app: "secret-app",
        policyApp: "secret-app",
        visibility: "restricted",
        allowedSubs: ["alice"],
        systemSubs: ["admin/vibevarium-discovery"],
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
      checkAccess: (sub) => Effect.succeed(sub === "alice"),
      invalidate: () => Effect.void,
    });

    const downAcl = AppAcl.of({
      getPolicy: () => Effect.fail(new AclUnavailableError({ message: "down", cause: undefined })),
      checkAccess: () => Effect.fail(new AclUnavailableError({ message: "down", cause: undefined })),
      invalidate: () => Effect.void,
    });

    const handler = Effect.gen(function*() {
      const actor = yield* CurrentActor;
      return HttpServerResponse.jsonUnsafe({ ok: true, sub: actor.sub });
    });

    const runWith = (req: HttpServerRequest.HttpServerRequest, acl: typeof AppAcl.Service) =>
      Effect.runPromise(
        requireAuth(handler).pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, req),
          Effect.provideService(Auth, authStub),
          Effect.provideService(AuthFlow, flow),
          Effect.provideService(AppAcl, acl),
        ) as Effect.Effect<HttpServerResponse.HttpServerResponse, never, never>,
      );

    // Bearer: member passes (200), non-member blocked (403 JSON).
    const allowedRes = await runWith(
      makeRequest("https://secret-app.vibevarium.test/mcp", { authorization: "Bearer alice-jwt" }),
      restrictedAcl,
    );
    assert.equal(allowedRes.status, 200);

    const deniedRes = await runWith(
      makeRequest("https://secret-app.vibevarium.test/mcp", { authorization: "Bearer bob-jwt" }),
      restrictedAcl,
    );
    assert.equal(deniedRes.status, 403);

    // Browser HTML request by non-member gets 403 HTML (no redirect loop).
    const deniedHtmlRes = await runWith(
      makeRequest("https://secret-app.vibevarium.test/whoami", {
        authorization: "Bearer bob-jwt",
        accept: "text/html",
      }),
      restrictedAcl,
    );
    assert.equal(deniedHtmlRes.status, 403);

    // Session cookie for revoked user gets 403 on requireAuth AND on /auth/me.
    const bobCookie = await Effect.runPromise(
      flow.createSession({
        sub: "bob",
        name: "Bob",
        accessToken: "bob-jwt",
        expiresAt: Date.now() + 3600_000,
      }) as Effect.Effect<string, Error, never>,
    );
    const cookieDeniedRes = await runWith(
      makeRequest("https://secret-app.vibevarium.test/whoami", { cookie: `${SESSION_COOKIE}=${bobCookie}` }),
      restrictedAcl,
    );
    assert.equal(cookieDeniedRes.status, 403);

    const meDeniedRes = await Effect.runPromise(
      meRoute.pipe(
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          makeRequest("https://secret-app.vibevarium.test/auth/me", { cookie: `${SESSION_COOKIE}=${bobCookie}` }),
        ),
        Effect.provideService(AuthFlow, flow),
        Effect.provideService(AppAcl, restrictedAcl),
      ) as Effect.Effect<HttpServerResponse.HttpServerResponse, never, never>,
    );
    assert.equal(meDeniedRes.status, 403);

    // Unavailable ACL policy fails closed with 503.
    const unavailableRes = await runWith(
      makeRequest("https://secret-app.vibevarium.test/mcp", { authorization: "Bearer alice-jwt" }),
      downAcl,
    );
    assert.equal(unavailableRes.status, 503);
  });

  void it("blocks non-members in /auth/callback before creating a D1 session", async () => {
    const { db, sessionRows } = makeFakeD1();
    const flow = AuthFlow.make({
      issuer: baseConfig.issuer,
      clientId: "app-oidc-id",
      clientSecret: "app-oidc-secret",
      resource: baseConfig.platformAudience,
      appOrigin: "https://secret-app.vibevarium.test",
    }, db);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/.well-known/openid-configuration")) {
        return new Response(JSON.stringify({
          authorization_endpoint: `${baseConfig.issuer}/oauth/authorize`,
          token_endpoint: `${baseConfig.issuer}/oauth/token`,
        }), { status: 200 });
      }
      if (url.endsWith("/oauth/token")) {
        return new Response(JSON.stringify({
          access_token: "bob-access",
          id_token: makeJwt({ sub: "bob", name: "Bob <script>" }),
          expires_in: 3600,
        }), { status: 200 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof globalThis.fetch;

    try {
      const pending = await flow.seal({
        verifier: "pkce-verifier",
        state: "state-123",
        expiresAt: Date.now() + 60_000,
      });

      const restrictedAcl = AppAcl.of({
        getPolicy: () => Effect.succeed({
          app: "secret-app",
          policyApp: "secret-app",
          visibility: "restricted",
          allowedSubs: ["alice"],
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
        checkAccess: (sub) => Effect.succeed(sub === "alice"),
        invalidate: () => Effect.void,
      });

      const response = await Effect.runPromise(
        callbackRoute.pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            makeRequest("https://secret-app.vibevarium.test/auth/callback?code=abc&state=state-123", {
              cookie: `${PENDING_COOKIE}=${pending}`,
            }),
          ),
          Effect.provideService(AuthFlow, flow),
          Effect.provideService(AppAcl, restrictedAcl),
        ) as Effect.Effect<HttpServerResponse.HttpServerResponse, never, never>,
      );

      assert.equal(response.status, 403);
      // Must NOT persist any D1 session row for the denied user.
      assert.equal(sessionRows.size, 0);
      const setCookie = response.headers["set-cookie"] ?? "";
      assert.ok(!setCookie.includes(`${SESSION_COOKIE}=`));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
