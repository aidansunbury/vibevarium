import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ALLOWED_WORKFLOW_REF } from "../deploys/github-oidc.ts";
import { deployRoutes } from "../deploys/routes.ts";
import { makeDeployStateStore } from "../deploys/state-store.ts";
import { Directory, Discovery } from "../discovery/index.ts";
import { SecretsProvider } from "../integrations/secrets.ts";
import { Registry } from "../registry/index.ts";
import { ScaffoldError } from "../scaffold/errors.ts";
import { GitProvider, type UpsertPrCommentInput } from "../scaffold/git-provider.ts";
import { Database } from "../store/database.ts";
import { apps } from "../store/schema.ts";
import {
  formatLivePreviewComment,
  formatTornDownPreviewComment,
  notifyPreviewLive,
  notifyPreviewTornDown,
  previewCommentMarker,
  waitForPreviewReady,
} from "./pr-comment.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const requestUrl = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

const readBegin = async (res: Response): Promise<{ deployId: string; targetName: string }> => {
  const parsed: unknown = await res.json();
  if (typeof parsed !== "object" || parsed === null || !("deployId" in parsed) || !("targetName" in parsed)) {
    throw new Error("Unexpected begin response");
  }
  return { deployId: String(parsed.deployId), targetName: String(parsed.targetName) };
};

const makeMemoryCommentProvider = () => {
  const comments: Array<{ id: number; repo: string; prNumber: number; body: string }> = [];
  const calls: Array<UpsertPrCommentInput> = [];
  const layer = Layer.succeed(GitProvider, GitProvider.of({
    createRepo: () => Effect.fail(new ScaffoldError(500, "unused")),
    upsertPrComment: (input) => Effect.sync(() => {
      calls.push(input);
      const existing = comments.find(
        (comment) => comment.repo === input.repo && comment.prNumber === input.prNumber && comment.body.includes(input.marker),
      );
      if (existing !== undefined) {
        existing.body = input.body;
        return { commentId: existing.id, action: "updated" as const };
      }
      if (input.updateOnly) return undefined;
      const id = comments.length + 1;
      comments.push({ id, repo: input.repo, prNumber: input.prNumber, body: input.body });
      return { commentId: id, action: "created" as const };
    }),
  }));
  return { comments, calls, layer };
};

describe("preview PR comments", () => {
  it("formats live and torn-down preview comments with a deterministic marker", () => {
    const marker = previewCommentMarker("demo-pr-12");
    const live = formatLivePreviewComment({
      previewName: "demo-pr-12",
      parentApp: "demo",
      url: "https://demo-pr-12.vibevarium.com",
      headSha: "abcdef1234567890",
      dashboardUrl: "https://platform.vibevarium.com/apps/demo",
      runUrl: "https://github.com/org/demo/actions/runs/99",
    });
    expect(live).toContain(marker);
    expect(live).toContain("https://demo-pr-12.vibevarium.com");
    expect(live).toContain("`abcdef1`");
    expect(live).toContain("[demo](https://platform.vibevarium.com/apps/demo)");
    expect(live).toContain("[GitHub Actions](https://github.com/org/demo/actions/runs/99)");

    const tornDown = formatTornDownPreviewComment({
      previewName: "demo-pr-12",
      parentApp: "demo",
      dashboardUrl: "https://platform.vibevarium.com/apps/demo",
    });
    expect(tornDown).toContain(marker);
    expect(tornDown).toContain("Preview torn down");
    expect(tornDown).toContain("`demo-pr-12`");
  });

  it("polls /health until 200 and returns false when deadline elapses", async () => {
    let attempts = 0;
    const ready = await waitForPreviewReady("https://demo-pr-3.example.com/", {
      timeoutMs: 1_000,
      intervalMs: 10,
      fetch: async (input) => {
        expect(requestUrl(input)).toBe("https://demo-pr-3.example.com/health");
        attempts++;
        if (attempts === 1) throw new Error("TLS handshake failed");
        if (attempts === 2) return new Response("pending", { status: 525 });
        return new Response("ok", { status: 200 });
      },
    });
    expect(ready).toBe(true);
    expect(attempts).toBe(3);

    const timedOut = await waitForPreviewReady("https://never-ready.example.com", {
      timeoutMs: 40,
      intervalMs: 15,
      fetch: async () => new Response("nope", { status: 503 }),
    });
    expect(timedOut).toBe(false);
  });

  it("upserts a single sticky comment, updates on teardown only if present, and stays best-effort on errors", async () => {
    const provider = makeMemoryCommentProvider();

    // Teardown before any live comment was posted stays quiet.
    const silentTeardown = await Effect.runPromise(
      notifyPreviewTornDown({
        repo: "demo",
        prNumber: 7,
        previewName: "demo-pr-7",
        parentApp: "demo",
      }).pipe(Effect.provide(provider.layer)),
    );
    expect(silentTeardown).toBeUndefined();
    expect(provider.comments).toHaveLength(0);

    // First live deploy creates the comment.
    const created = await Effect.runPromise(
      notifyPreviewLive({
        repo: "demo",
        prNumber: 7,
        previewName: "demo-pr-7",
        parentApp: "demo",
        url: "https://demo-pr-7.example.com",
        headSha: "1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      }).pipe(Effect.provide(provider.layer)),
    );
    expect(created).toEqual({ commentId: 1, action: "created" });
    expect(provider.comments).toHaveLength(1);
    expect(provider.comments[0]?.body).toContain("`1111111`");

    // Second push updates the same comment in place.
    const updated = await Effect.runPromise(
      notifyPreviewLive({
        repo: "demo",
        prNumber: 7,
        previewName: "demo-pr-7",
        parentApp: "demo",
        url: "https://demo-pr-7.example.com",
        headSha: "2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      }).pipe(Effect.provide(provider.layer)),
    );
    expect(updated).toEqual({ commentId: 1, action: "updated" });
    expect(provider.comments).toHaveLength(1);
    expect(provider.comments[0]?.body).toContain("`2222222`");

    // Teardown updates the existing comment.
    const tornDown = await Effect.runPromise(
      notifyPreviewTornDown({
        repo: "demo",
        prNumber: 7,
        previewName: "demo-pr-7",
        parentApp: "demo",
      }).pipe(Effect.provide(provider.layer)),
    );
    expect(tornDown).toEqual({ commentId: 1, action: "updated" });
    expect(provider.comments[0]?.body).toContain("Preview torn down");

    // GitHub permission error (403) is swallowed rather than failing the deploy.
    const failingLayer = Layer.succeed(GitProvider, GitProvider.of({
      createRepo: () => Effect.fail(new ScaffoldError(500, "unused")),
      upsertPrComment: () => Effect.fail(new ScaffoldError(502, "Resource not accessible by integration")),
    }));
    const swallowed = await Effect.runPromise(
      notifyPreviewLive({
        repo: "demo",
        prNumber: 7,
        previewName: "demo-pr-7",
        parentApp: "demo",
        url: "https://demo-pr-7.example.com",
        headSha: "3333333ccccccccccccccccccccccccccccccccc",
      }).pipe(Effect.provide(failingLayer)),
    );
    expect(swallowed).toBeUndefined();

    // Missing GitProvider is a clean no-op.
    const noProvider = await Effect.runPromise(
      notifyPreviewLive({
        repo: "demo",
        prNumber: 7,
        previewName: "demo-pr-7",
        parentApp: "demo",
        url: "https://demo-pr-7.example.com",
        headSha: "3333333ccccccccccccccccccccccccccccccccc",
      }),
    );
    expect(noProvider).toBeUndefined();
  });

  it("posts the PR comment on /deploys/complete only when a preview succeeds and updates it on teardown", async () => {
    const origin = "https://api.example.com";
    const jwksUri = "https://oidc.example.com/jwks";
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = await exportJWK(publicKey);
    const nativeFetch = globalThis.fetch;
    const provider = makeMemoryCommentProvider();

    vi.stubEnv("CASDOOR_PROVISIONER_CLIENT_ID", "provisioner-id");
    vi.stubEnv("CASDOOR_PROVISIONER_CLIENT_SECRET", "provisioner-secret");
    vi.stubEnv("SESSION_ENCRYPTION_KEY", "test-state-key");
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "platform-deploy-token");
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input);
      if (url === jwksUri) return Response.json({ keys: [{ ...jwk, alg: "RS256", kid: "test" }] });
      if (url.startsWith("https://api.cloudflare.com/")) {
        return Response.json({ success: true, result: { id: "tok-1", value: "ephemeral-token" } });
      }
      if (url.startsWith("https://casdoor.example.com/")) {
        const path = new URL(url).pathname;
        if (path === "/api/oauth/register") {
          return Response.json({
            client_id: "preview-oidc-id",
            client_secret: "preview-oidc-secret",
            registration_access_token: "preview-reg-token",
          });
        }
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        return Response.json({ status: "ok" });
      }
      return nativeFetch(input, init);
    });

    const jwt = (overrides: Record<string, string> = {}) => new SignJWT({
      repository: "vibevarium-sandbox/sample",
      repository_owner: "vibevarium-sandbox",
      event_name: "pull_request",
      ref: "refs/pull/9/merge",
      sha: "abcdef1234567890abcdef1234567890abcdef12",
      job_workflow_ref: DEFAULT_ALLOWED_WORKFLOW_REF,
      run_id: "501",
      run_attempt: "1",
      ...overrides,
    })
      .setProtectedHeader({ alg: "RS256", kid: "test" })
      .setSubject("repo:vibevarium-sandbox/sample:pull_request")
      .setIssuer("https://token.actions.githubusercontent.com")
      .setAudience(origin)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

    const dbLayer = Database.layerFromEnv({});
    const secretsLayer = Layer.unwrap(Effect.sync(SecretsProvider.layerFromEnv));
    const storeLayer = Layer.mergeAll(Registry.layer, Directory.layer).pipe(Layer.provideMerge(dbLayer));
    const discoveryLayer = Layer.succeed(Discovery, Discovery.of({
      discoverApp: (app) => Effect.succeed({ name: app.name, status: "up", toolCount: 1, discoveredAt: new Date().toISOString() }),
      discoverAll: () => Effect.succeed([]),
    }));

    const routesLayer = deployRoutes({
      oidc: {
        audience: origin,
        repositoryOwner: "vibevarium-sandbox",
        allowedWorkflowRef: DEFAULT_ALLOWED_WORKFLOW_REF,
        jwksUri,
      },
      cloudflare: { accountId: "account", domain: "example.com", zoneId: "zone" },
      casdoor: { issuer: "https://casdoor.example.com", organization: "test", platformAudience: origin },
      dashboardBaseUrl: "https://platform.example.com",
    }).pipe(
      Layer.provide(storeLayer),
      Layer.provide(discoveryLayer),
      Layer.provide(secretsLayer),
      Layer.provide(provider.layer),
    );

    const serverLayer = Layer.unwrap(
      Effect.map(HttpRouter.toHttpEffect(routesLayer), (app) => HttpServer.serve()(app)),
    ).pipe(
      Layer.provideMerge(dbLayer),
      Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
    );

    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const context = yield* Layer.build(serverLayer);
      const { db } = Context.get(context, Database);
      const baseUrl = HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address).replace(/\/$/, "");

      yield* Effect.promise(() => db.insert(apps).values({
        name: "sample",
        repoUrl: "https://github.com/vibevarium-sandbox/sample",
        url: "https://sample.example.com/mcp",
        settings: { autoPreviewDeploys: true },
      }));
      const stateStore = makeDeployStateStore(db, "test-state-key");
      yield* stateStore.upsert("sample", {
        oidcClientSecret: "app-oidc",
        m2mClientSecret: "app-m2m",
        alchemyState: '{"AppWorker.json":"{}"}',
      });

      const call = (path: string, body: unknown, token: string) => nativeFetch(`${baseUrl}/deploys/${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      yield* Effect.promise(async () => {
        // 1. Failed preview deploy must NOT post a comment.
        const failJwt = await jwt({ run_id: "500" });
        const failBegin = await readBegin(await call("begin", { mode: "preview", prNumber: 9 }, failJwt));
        const failComplete = await call("complete", {
          mode: "preview",
          prNumber: 9,
          deployId: failBegin.deployId,
          targetName: failBegin.targetName,
          status: "failed",
          error: "boom",
        }, failJwt);
        expect(failComplete.status).toBe(200);
        expect(provider.comments).toHaveLength(0);

        // 2. Successful preview deploy posts the sticky comment with URL + dashboard + run links.
        const okJwt = await jwt({ run_id: "501" });
        const okBegin = await readBegin(await call("begin", { mode: "preview", prNumber: 9 }, okJwt));
        const okComplete = await call("complete", {
          mode: "preview",
          prNumber: 9,
          deployId: okBegin.deployId,
          targetName: okBegin.targetName,
          status: "succeeded",
          alchemyState: '{"AppWorker.json":"{}"}',
        }, okJwt);
        expect(okComplete.status).toBe(200);
        expect(provider.comments).toHaveLength(1);
        expect(provider.comments[0]).toMatchObject({ repo: "sample", prNumber: 9 });
        expect(provider.comments[0]?.body).toContain("https://sample-pr-9.example.com");
        expect(provider.comments[0]?.body).toContain("https://platform.example.com/apps/sample");
        expect(provider.comments[0]?.body).toContain("https://github.com/vibevarium-sandbox/sample/actions/runs/501");

        // 3. Teardown updates the same sticky comment in-place.
        const tdJwt = await jwt({ run_id: "502", ref: "refs/heads/main" });
        const tdBegin = await readBegin(await call("begin", { mode: "teardown", prNumber: 9 }, tdJwt));
        const tdComplete = await call("complete", {
          mode: "teardown",
          prNumber: 9,
          deployId: tdBegin.deployId,
          targetName: tdBegin.targetName,
          status: "succeeded",
        }, tdJwt);
        expect(tdComplete.status).toBe(200);
        expect(provider.comments).toHaveLength(1);
        expect(provider.comments[0]?.body).toContain("Preview torn down");
      });
    })));
  });
});
