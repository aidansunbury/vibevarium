import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpServer from "effect/http/HttpServer";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, expect, it, vi } from "vitest";
import { controlPlaneServer } from "../server.ts";
import { Database } from "../store/database.ts";
import { apps } from "../store/schema.ts";
import { DEFAULT_ALLOWED_WORKFLOW_REF } from "./github-oidc.ts";
import { makeDeployStateStore } from "./state-store.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("authorizes the matching GitHub run to deploy and update its app exactly once", async () => {
  const origin = "https://api.example.com";
  const jwksUri = "https://oidc.example.com/jwks";
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  const nativeFetch = globalThis.fetch;
  const cloudflareMethods: string[] = [];
  let rejectMint = false;
  const casdoorRequests: string[] = [];

  vi.stubEnv("CASDOOR_PROVISIONER_CLIENT_ID", "provisioner-id");
  vi.stubEnv("CASDOOR_PROVISIONER_CLIENT_SECRET", "provisioner-secret");
  vi.stubEnv("SESSION_ENCRYPTION_KEY", "test-state-key");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "platform-deploy-token");
  vi.stubEnv("GITHUB_DEPLOY_CLOUDFLARE_POLICIES", undefined);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === jwksUri) return Response.json({ keys: [{ ...jwk, alg: "RS256", kid: "test" }] });
    if (url.startsWith("https://api.cloudflare.com/")) {
      cloudflareMethods.push(init?.method ?? "");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer platform-deploy-token");
      if (init?.method === "POST") {
        const { policies, expires_on } = JSON.parse(String(init.body)) as { policies: unknown[]; expires_on: string };
        expect(expires_on).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
        expect(policies).toEqual([
          {
            effect: "allow",
            resources: { "com.cloudflare.api.account.account": "*" },
            permission_groups: [
              { id: "e086da7e2179491d91ee5f35b3ca210a" },
              { id: "09b2857d1c31407795e75e3fed8617a1" },
              { id: "bf7481a1826f439697cb59a20b22293e" },
            ],
          },
          {
            effect: "allow",
            resources: { "com.cloudflare.api.account.zone.zone": "*" },
            permission_groups: [{ id: "28f4b596e7d643029c524985477ae49a" }],
          },
        ]);
      }
      if (rejectMint && init?.method === "POST") {
        return Response.json({ success: false, errors: [{ code: 1001, message: "private upstream detail" }] }, { status: 400 });
      }
      return Response.json({ success: true, result: { id: "issued-token-id", value: "ephemeral-token" } });
    }
    if (url.startsWith("https://casdoor.example.com/")) {
      const path = new URL(url).pathname;
      casdoorRequests.push(path);
      if (path === "/api/oauth/register") {
        const registration = JSON.parse(String(init?.body)) as { redirect_uris: string[] };
        expect(registration.redirect_uris).toEqual(["https://sample-pr-7.example.com/auth/callback"]);
        return Response.json({
          client_id: "preview-oidc-id",
          client_secret: "preview-oidc-secret",
          registration_access_token: "preview-registration-token",
        });
      }
      if (init?.method === "DELETE") return new Response(null, { status: 204 });
      return Response.json({ status: "ok" });
    }
    if (url.endsWith(".example.com/mcp") || url.startsWith("https://example.com/")) return new Response(null, { status: 503 });
    return nativeFetch(input, init);
  });

  const jwt = (overrides: Record<string, string> = {}) => new SignJWT({
    repository: "terrarium-sandbox/sample",
    repository_owner: "terrarium-sandbox",
    event_name: "push",
    ref: "refs/heads/main",
    sha: "a".repeat(40),
    job_workflow_ref: DEFAULT_ALLOWED_WORKFLOW_REF,
    run_id: "100",
    run_attempt: "1",
    ...overrides,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setSubject("repo:terrarium-sandbox/sample:ref:refs/heads/main")
    .setIssuer("https://token.actions.githubusercontent.com")
    .setAudience(origin)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);

  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const context = yield* Layer.build(controlPlaneServer({
      port: 0,
      githubOidc: {
        audience: origin,
        repositoryOwner: "terrarium-sandbox",
        allowedWorkflowRef: DEFAULT_ALLOWED_WORKFLOW_REF,
        jwksUri,
      },
      scaffold: {
        casdoor: { issuer: "https://casdoor.example.com", organization: "test", platformAudience: origin },
        cloudflare: { accountId: "account", domain: "example.com", workersSubdomain: "workers", zoneId: "zone", alchemyHome: "/tmp" },
      },
    }));
    const { db } = Context.get(context, Database);
    const url = HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address).replace(/\/$/, "");
    const call = async (path: string, body: unknown, token: string) => nativeFetch(`${url}/deploys/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    yield* Effect.promise(() => db.insert(apps).values({
      name: "sample",
      repoUrl: "https://github.com/terrarium-sandbox/sample",
      url: "https://example.com/mcp",
      settings: { autoPreviewDeploys: true },
    }));
    const store = makeDeployStateStore(db, "test-state-key");
    yield* store.upsert("sample", {
      oidcClientSecret: "app-oidc",
      m2mClientSecret: "app-m2m",
      alchemyState: '{"AppWorker.json":"{}"}',
    });

    yield* Effect.promise(async () => {
      const token = await jwt();
      expect((await call("begin", { mode: "push" }, await jwt({ job_workflow_ref: "other" }))).status).toBe(403);
      expect((await call("begin", { mode: "push" }, await jwt({ ref: "refs/heads/other" }))).status).toBe(403);
      rejectMint = true;
      const rejected = await call("begin", { mode: "push" }, token);
      expect(rejected.status).toBe(502);
      expect(await rejected.json()).toEqual({
        error: "cloudflare_token_error",
        error_description: "Cloudflare could not mint the deploy token (HTTP 400; Cloudflare codes 1001)",
      });
      rejectMint = false;
      cloudflareMethods.length = 0;
      const begin = await call("begin", { mode: "push" }, token);
      expect(begin.status).toBe(200);
      const response = await begin.json() as { deployId: string; alchemyState: string; env: Record<string, string> };
      expect(response.alchemyState).toBe('{"AppWorker.json":"{}"}');
      expect(response.env.CLOUDFLARE_API_TOKEN).toBe("ephemeral-token");
      expect(response.env.TERRARIUM_M2M_CLIENT_SECRET).toBe("app-m2m");
      expect(response.env.TERRARIUM_CONTROL_PLANE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(begin.headers.get("cache-control")).toBe("no-store");
      expect((await call("begin", { mode: "push" }, token)).status).toBe(409);

      const complete = {
        mode: "push",
        targetName: "sample",
        deployId: response.deployId,
        status: "succeeded",
        alchemyState: '{"AppWorker.json":"{\\"updated\\":true}"}',
      };
      expect((await call("complete", complete, await jwt({ run_attempt: "2" }))).status).toBe(403);
      expect((await call("complete", { ...complete, alchemyState: '{"../test.json":"{}"}' }, token)).status).toBe(400);
      expect((await call("complete", complete, token)).status).toBe(200);
      expect((await call("complete", complete, token)).status).toBe(200);
      expect(cloudflareMethods).toEqual(["POST", "DELETE"]);

      const previewJWT = await jwt({ event_name: "pull_request", ref: "refs/pull/7/merge", run_id: "101" });
      expect((await call("begin", { mode: "preview", prNumber: 8 }, previewJWT)).status).toBe(403);
      const preview = await call("begin", { mode: "preview", prNumber: 7 }, previewJWT);
      expect(preview.status).toBe(200);
      const previewDeploy = await preview.json() as { deployId: string; targetName: string; env: Record<string, string> };
      expect(previewDeploy.targetName).toBe("sample-pr-7");
      expect(previewDeploy.env.TERRARIUM_CLIENT_SECRET).toBe("preview-oidc-secret");
      expect(previewDeploy.env.TERRARIUM_M2M_CLIENT_SECRET).not.toBe("app-m2m");
      expect(Object.values(previewDeploy.env)).not.toContain("provisioner-secret");
      expect((await call("complete", {
        ...complete,
        mode: "preview",
        prNumber: 7,
        deployId: previewDeploy.deployId,
        targetName: previewDeploy.targetName,
      }, previewJWT)).status).toBe(200);

      const closedJWT = await jwt({ event_name: "pull_request", run_id: "102" });
      const teardown = await call("begin", { mode: "teardown", prNumber: 7 }, closedJWT);
      expect(teardown.status).toBe(200);
      const teardownDeploy = await teardown.json() as { deployId: string; targetName: string };
      expect((await call("complete", {
        mode: "teardown",
        status: "succeeded",
        prNumber: 7,
        deployId: teardownDeploy.deployId,
        targetName: teardownDeploy.targetName,
      }, closedJWT)).status).toBe(200);
      expect(casdoorRequests).toEqual([
        "/api/oauth/register", "/api/add-application", "/api/delete-application", "/api/oauth/register/preview-oidc-id",
      ]);
    });
    expect(yield* store.read("sample-pr-7")).toBeUndefined();
    expect((yield* store.read("sample"))?.alchemyState).toBe('{"AppWorker.json":"{\\"updated\\":true}"}');
  })));
});
