import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { afterEach, describe, expect, it } from "vitest";
import { startControlPlane } from "../server.ts";
import { previewNameForPr } from "./webhook.ts";

const tempDb = () => mkdtempSync(join(tmpdir(), `vv-previews-${randomUUID()}-`));
const SECRET = "test-github-webhook-secret";

const signGitHub = (secret: string, body: string): string =>
  `sha256=${createHmac("sha256", secret).update(body, "utf8").digest("hex")}`;

describe("opt-in automatic PR preview deploys", () => {
  const originalSecret = process.env.GITHUB_PREVIEW_WEBHOOK_SECRET;

  afterEach(() => {
    if (originalSecret === undefined) delete process.env.GITHUB_PREVIEW_WEBHOOK_SECRET;
    else process.env.GITHUB_PREVIEW_WEBHOOK_SECRET = originalSecret;
  });

  it("builds DNS-label-safe preview names within 63 characters", () => {
    expect(previewNameForPr("test14", 1)).toBe("test14-pr-1");
    const longApp = "a".repeat(60);
    const preview = previewNameForPr(longApp, 12345);
    expect(preview.length).toBeLessThanOrEqual(63);
    expect(preview).toMatch(/^[a-z0-9][a-z0-9-]*-pr-12345$/);
  });

  it("returns 503 when GITHUB_PREVIEW_WEBHOOK_SECRET is not configured (webhook is optional)", async () => {
    delete process.env.GITHUB_PREVIEW_WEBHOOK_SECRET;
    const scope = await Effect.runPromise(Scope.make());
    try {
      const cp = await Effect.runPromise(
        startControlPlane({
          port: 0,
          databasePath: tempDb(),
          events: { maxAttempts: 3, retryScheduleMs: [10], pollMs: 60_000 },
        }).pipe(
          Effect.provideService(Scope.Scope, scope),
        ),
      );
      const res = await fetch(`${cp.url}/webhooks/github`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-github-event": "ping" },
        body: "{}",
      });
      expect(res.status).toBe(503);
      const body = await res.json() as { error: string };
      expect(body.error).toBe("webhook_not_configured");
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("respects per-app autoPreviewDeploys toggle and enqueues deploy/teardown jobs on PR webhooks", async () => {
    process.env.GITHUB_PREVIEW_WEBHOOK_SECRET = SECRET;
    const scope = await Effect.runPromise(Scope.make());
    try {
      const cp = await Effect.runPromise(
        startControlPlane({
          port: 0,
          databasePath: tempDb(),
          events: { maxAttempts: 3, retryScheduleMs: [10], pollMs: 60_000 },
        }).pipe(
          Effect.provideService(Scope.Scope, scope),
        ),
      );

      // Register an app — autoPreviewDeploys defaults to off.
      const reg = await fetch(`${cp.url}/apps`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "demo-app", url: "https://demo-app.vibevarium.test/mcp" }),
      });
      expect(reg.status).toBe(201);

      const prOpenedBody = JSON.stringify({
        action: "opened",
        number: 7,
        pull_request: {
          number: 7,
          draft: false,
          head: { sha: "abc123def456", ref: "feat/cool" },
        },
        repository: { name: "demo-app", full_name: "vibevarium-sandbox/demo-app" },
      });

      // Invalid signature is rejected.
      const badSig = await fetch(`${cp.url}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-hub-signature-256": "sha256=deadbeef",
        },
        body: prOpenedBody,
      });
      expect(badSig.status).toBe(401);

      // With autoPreviewDeploys off (default), PR webhook is ignored.
      const ignoredOff = await fetch(`${cp.url}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-hub-signature-256": signGitHub(SECRET, prOpenedBody),
        },
        body: prOpenedBody,
      });
      expect(ignoredOff.status).toBe(200);
      expect(await ignoredOff.json()).toEqual({ ok: true, ignored: "auto_preview_deploys_disabled" });

      // Enable autoPreviewDeploys via PATCH /apps/:name/settings.
      const patch = await fetch(`${cp.url}/apps/demo-app/settings`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoPreviewDeploys: true }),
      });
      expect(patch.status).toBe(200);
      expect(await patch.json()).toEqual({ name: "demo-app", settings: { autoPreviewDeploys: true } });

      const getSettings = await fetch(`${cp.url}/apps/demo-app/settings`);
      expect(getSettings.status).toBe(200);
      expect(await getSettings.json()).toEqual({ name: "demo-app", settings: { autoPreviewDeploys: true } });

      const me = await fetch(`${cp.url}/auth/me`);
      expect(await me.json()).toMatchObject({ actor: null, auth: "off" });
      const access = await fetch(`${cp.url}/apps/demo-app/acl`);
      expect(await access.json()).toMatchObject({ caller: { isAdmin: true } });

      // Draft PRs are skipped even when enabled.
      const draftBody = JSON.stringify({
        action: "opened",
        number: 8,
        pull_request: { number: 8, draft: true, head: { sha: "draftsha", ref: "wip" } },
        repository: { name: "demo-app", full_name: "vibevarium-sandbox/demo-app" },
      });
      const ignoredDraft = await fetch(`${cp.url}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-hub-signature-256": signGitHub(SECRET, draftBody),
        },
        body: draftBody,
      });
      expect(ignoredDraft.status).toBe(200);
      expect(await ignoredDraft.json()).toEqual({ ok: true, ignored: "draft_pr" });

      // Non-draft PR opened → enqueues deploy_preview job.
      const deployRes = await fetch(`${cp.url}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-hub-signature-256": signGitHub(SECRET, prOpenedBody),
        },
        body: prOpenedBody,
      });
      expect(deployRes.status).toBe(202);
      const deployJson = await deployRes.json() as { ok: boolean; action: string; previewName: string; jobId: string };
      expect(deployJson.ok).toBe(true);
      expect(deployJson.action).toBe("deploy_preview");
      expect(deployJson.previewName).toBe("demo-app-pr-7");
      expect(deployJson.jobId.length).toBeGreaterThan(0);

      // GET /previews immediately surfaces the in-flight preview job (status: "deploying").
      const previewsWhileDeploying = await fetch(`${cp.url}/previews?app=demo-app`);
      expect(previewsWhileDeploying.status).toBe(200);
      const previewsDeployingJson = await previewsWhileDeploying.json() as {
        previews: Array<{ name: string; previewOf: string; previewPr: string | null; status: string; jobId?: string }>;
      };
      expect(previewsDeployingJson.previews).toEqual([
        expect.objectContaining({
          name: "demo-app-pr-7",
          previewOf: "demo-app",
          previewPr: "7",
          status: "deploying",
          jobId: deployJson.jobId,
        }),
      ]);

      // PR closed → enqueues teardown_preview job.
      const closedBody = JSON.stringify({
        action: "closed",
        number: 7,
        pull_request: { number: 7, draft: false, head: { sha: "abc123def456", ref: "feat/cool" } },
        repository: { name: "demo-app", full_name: "vibevarium-sandbox/demo-app" },
      });
      const teardownRes = await fetch(`${cp.url}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-hub-signature-256": signGitHub(SECRET, closedBody),
        },
        body: closedBody,
      });
      expect(teardownRes.status).toBe(202);
      const teardownJson = await teardownRes.json() as { ok: boolean; action: string; previewName: string; jobId: string };
      expect(teardownJson.ok).toBe(true);
      expect(teardownJson.action).toBe("teardown_preview");
      expect(teardownJson.previewName).toBe("demo-app-pr-7");
      expect(teardownJson.jobId.length).toBeGreaterThan(0);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  it("auto-deploys on push to default branch by default, shows in-progress job in deploy history, and respects opt-out", async () => {
    process.env.GITHUB_PREVIEW_WEBHOOK_SECRET = SECRET;
    const scope = await Effect.runPromise(Scope.make());
    try {
      const cp = await Effect.runPromise(
        startControlPlane({
          port: 0,
          databasePath: tempDb(),
          events: { maxAttempts: 3, retryScheduleMs: [10], pollMs: 60_000 },
        }).pipe(
          Effect.provideService(Scope.Scope, scope),
        ),
      );

      // Register an app with default settings (autoPushDeploys is ON by default).
      const reg = await fetch(`${cp.url}/apps`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "prod-app", url: "https://prod-app.vibevarium.test/mcp" }),
      });
      expect(reg.status).toBe(201);

      // Push to non-default branch is ignored.
      const featurePushBody = JSON.stringify({
        ref: "refs/heads/feat/branch",
        after: "1111111111111111111111111111111111111111",
        repository: { name: "prod-app", full_name: "vibevarium-sandbox/prod-app", default_branch: "main" },
      });
      const featureRes = await fetch(`${cp.url}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-hub-signature-256": signGitHub(SECRET, featurePushBody),
        },
        body: featurePushBody,
      });
      expect(featureRes.status).toBe(200);
      expect(await featureRes.json()).toEqual({ ok: true, ignored: "non_default_branch" });

      // Branch deletion is ignored.
      const deletePushBody = JSON.stringify({
        ref: "refs/heads/main",
        deleted: true,
        after: "0000000000000000000000000000000000000000",
        repository: { name: "prod-app", full_name: "vibevarium-sandbox/prod-app", default_branch: "main" },
      });
      const deleteRes = await fetch(`${cp.url}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-hub-signature-256": signGitHub(SECRET, deletePushBody),
        },
        body: deletePushBody,
      });
      expect(deleteRes.status).toBe(200);
      expect(await deleteRes.json()).toEqual({ ok: true, ignored: "branch_deleted" });

      // Push to default branch (main) enqueues deploy_app BY DEFAULT.
      const mainPushBody = JSON.stringify({
        ref: "refs/heads/main",
        after: "abcdef1234567890abcdef1234567890abcdef12",
        head_commit: { id: "abcdef1234567890abcdef1234567890abcdef12", message: "feat: ship meta oauth\n\ndetails" },
        pusher: { name: "aidansunbury" },
        repository: { name: "prod-app", full_name: "vibevarium-sandbox/prod-app", default_branch: "main" },
      });
      const pushRes = await fetch(`${cp.url}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-hub-signature-256": signGitHub(SECRET, mainPushBody),
        },
        body: mainPushBody,
      });
      expect(pushRes.status).toBe(202);
      const pushJson = await pushRes.json() as { ok: boolean; action: string; appName: string; headSha: string; jobId: string };
      expect(pushJson).toMatchObject({
        ok: true,
        action: "deploy_app",
        appName: "prod-app",
        headSha: "abcdef1234567890abcdef1234567890abcdef12",
      });
      expect(pushJson.jobId.length).toBeGreaterThan(0);

      // GET /apps/:name/history immediately surfaces the in-progress deploy job with steps.
      const historyRes = await fetch(`${cp.url}/apps/prod-app/history`);
      expect(historyRes.status).toBe(200);
      const historyJson = await historyRes.json() as {
        history: Array<{
          jobId: string;
          kind: string;
          status: string;
          spec: Record<string, unknown>;
          steps: Array<{ id: string; label: string; state: string }>;
        }>;
      };
      expect(historyJson.history).toHaveLength(1);
      expect(historyJson.history[0]).toMatchObject({
        jobId: pushJson.jobId,
        kind: "deploy_app",
        status: "pending",
        spec: {
          appName: "prod-app",
          headSha: "abcdef1234567890abcdef1234567890abcdef12",
          ref: "refs/heads/main",
          commitMessage: "feat: ship meta oauth",
          pusher: "aidansunbury",
        },
      });
      expect(historyJson.history[0]?.steps.map((s) => s.id)).toEqual(["checkout", "deploy", "discover"]);

      // Opt out via PATCH /apps/:name/settings { autoPushDeploys: false }.
      const optOut = await fetch(`${cp.url}/apps/prod-app/settings`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ autoPushDeploys: false }),
      });
      expect(optOut.status).toBe(200);
      expect(await optOut.json()).toEqual({ name: "prod-app", settings: { autoPushDeploys: false } });

      // Subsequent push to main is ignored.
      const ignoredPush = await fetch(`${cp.url}/webhooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "push",
          "x-hub-signature-256": signGitHub(SECRET, mainPushBody),
        },
        body: mainPushBody,
      });
      expect(ignoredPush.status).toBe(200);
      expect(await ignoredPush.json()).toEqual({ ok: true, ignored: "auto_push_deploys_disabled" });
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});
