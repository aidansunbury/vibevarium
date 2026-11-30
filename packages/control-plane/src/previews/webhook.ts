/**
 * Optional GitHub PR preview webhook + per-app settings routes.
 *
 * - `GET /apps/:name/settings` / `PATCH /apps/:name/settings`: per-app settings
 *   stored in `registry_apps.settings` JSONB (e.g. `autoPreviewDeploys: true`).
 *   Opt-in per app (defaults to `false`).
 * - `POST /webhooks/github`: optional GitHub webhook ingress verified with
 *   `GITHUB_PREVIEW_WEBHOOK_SECRET` (HMAC-SHA256 `x-hub-signature-256`). Kept
 *   separate from `/events/*` fan-out secrets (`GITHUB_WEBHOOK_SECRET`). If
 *   unset, returns 503 `webhook_not_configured` — configuring the webhook is
 *   never required for the control plane to run.
 *
 * Security model: individual app repos never receive Cloudflare or Casdoor
 * credentials. The control plane receives the GitHub webhook, verifies the
 * HMAC signature, checks the app's opt-in `autoPreviewDeploys` setting, and
 * enforces that repo `<app>` can only deploy/teardown `<app>-pr-<n>`.
 */
import { eq } from "drizzle-orm";
import { Database } from "../store/database.ts";
import { appDeployState } from "../store/schema.ts";
import { CurrentActor } from "@vibevarium/auth";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Acl } from "../acl/index.ts";
import { SecretsProvider } from "../integrations/secrets.ts";
import { JobRunner } from "../jobs/index.ts";
import { Registry } from "../registry/index.ts";
import type { AppSettings } from "../store/schema.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Gated = <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, any>;

const WEBHOOK_SECRET_REF = "GITHUB_PREVIEW_WEBHOOK_SECRET";

const AppSettingsPatch = Schema.Struct({
  autoPreviewDeploys: Schema.optional(Schema.Boolean),
  autoPushDeploys: Schema.optional(Schema.Boolean),
});

export interface DeployPreviewPayload {
  readonly parentApp: string;
  readonly previewName: string;
  readonly prNumber: number;
  readonly headSha: string;
  readonly headRef: string;
  readonly repoFullName: string;
}

export interface TeardownPreviewPayload {
  readonly parentApp: string;
  readonly previewName: string;
  readonly prNumber: number;
}

export interface DeployAppPayload {
  readonly appName: string;
  readonly headSha: string;
  readonly ref: string;
  readonly repoFullName: string;
  readonly commitMessage?: string;
  readonly pusher?: string;
}

export const deployAppStepPlan = (): ReadonlyArray<{ readonly stepId: string; readonly label: string }> => [
  { stepId: "checkout", label: "Checkout commit" },
  { stepId: "deploy", label: "Deploy (cloudflare)" },
  { stepId: "discover", label: "Discover MCP tools" },
];

/** Deterministic DNS-label-safe preview app name (`<app>-pr-<n>`, <= 63 chars). */
export const previewNameForPr = (parentApp: string, prNumber: number): string => {
  const suffix = `-pr-${prNumber}`;
  const maxPrefix = Math.max(1, 63 - suffix.length);
  const prefix = parentApp.slice(0, maxPrefix).replace(/-+$/, "");
  return `${prefix}${suffix}`;
};

const safeEqual = (a: string, b: string): boolean => {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
};

export const verifyGitHubSignature = (
  secret: string,
  signatureHeader: string | undefined,
  rawBody: string,
): boolean => {
  if (signatureHeader === undefined || !signatureHeader.startsWith("sha256=")) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return safeEqual(signatureHeader.slice("sha256=".length), expected);
};

interface PullRequestWebhook {
  readonly action?: string;
  readonly number?: number;
  readonly pull_request?: {
    readonly number?: number;
    readonly draft?: boolean;
    readonly head?: {
      readonly sha?: string;
      readonly ref?: string;
    };
  };
  readonly repository?: {
    readonly name?: string;
    readonly full_name?: string;
  };
}

interface PushWebhook {
  readonly ref?: string;
  readonly after?: string;
  readonly deleted?: boolean;
  readonly head_commit?: {
    readonly id?: string;
    readonly message?: string;
  };
  readonly pusher?: {
    readonly name?: string;
  };
  readonly repository?: {
    readonly name?: string;
    readonly full_name?: string;
    readonly default_branch?: string;
  };
}

const ZERO_SHA = "0000000000000000000000000000000000000000";

const DEPLOY_ACTIONS = new Set(["opened", "reopened", "synchronize", "ready_for_review"]);

export const previewWebhookRoutes = (gated: Gated) =>
  HttpRouter.use((router) =>
    Effect.gen(function*() {
      const registry = yield* Registry;
      const acl = yield* Acl;
      const secrets = yield* SecretsProvider;
      const runner = yield* JobRunner;
      const { db } = yield* Database;
      const usesGitHubActions = (name: string) => Effect.promise(async () =>
        (await db.select({ app: appDeployState.app }).from(appDeployState).where(eq(appDeployState.app, name))).length > 0
      );

      yield* router.add(
        "GET",
        "/apps/:name/settings",
        gated(Effect.gen(function*() {
          const { name } = yield* HttpRouter.params;
          if (name === undefined) {
            return yield* HttpServerResponse.json({ error: "Missing app name" }, { status: 400 });
          }
          const actor = yield* Effect.serviceOption(CurrentActor);
          if (Option.isSome(actor)) {
            const allowed = yield* acl.canAccess(name, actor.value.sub);
            if (!allowed) {
              return yield* HttpServerResponse.json({ error: `You do not have access to ${name}` }, { status: 403 });
            }
          }
          const found = yield* registry.get(name);
          if (Option.isNone(found)) {
            return yield* HttpServerResponse.json({ error: `App ${name} not found` }, { status: 404 });
          }
          return yield* HttpServerResponse.json({
            name: found.value.name,
            settings: found.value.settings ?? {},
          });
        })),
      );

      yield* router.add(
        "PATCH",
        "/apps/:name/settings",
        gated(Effect.gen(function*() {
          const { name } = yield* HttpRouter.params;
          if (name === undefined) {
            return yield* HttpServerResponse.json({ error: "Missing app name" }, { status: 400 });
          }
          const actor = yield* Effect.serviceOption(CurrentActor);
          if (Option.isSome(actor)) {
            const admin = yield* acl.isAdmin(name, actor.value.sub);
            if (!admin) {
              return yield* HttpServerResponse.json(
                { error: `Admin access required to update settings for ${name}` },
                { status: 403 },
              );
            }
          }
          const request = yield* HttpServerRequest;
          const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(null)));
          const decoded = Schema.decodeUnknownResult(AppSettingsPatch)(body);
          if (Result.isFailure(decoded)) {
            return yield* HttpServerResponse.json(
              { error: "invalid_settings", details: decoded.failure.message },
              { status: 400 },
            );
          }
          const patch: Partial<AppSettings> = {
            ...(decoded.success.autoPreviewDeploys === undefined
              ? {}
              : { autoPreviewDeploys: decoded.success.autoPreviewDeploys }),
            ...(decoded.success.autoPushDeploys === undefined
              ? {}
              : { autoPushDeploys: decoded.success.autoPushDeploys }),
          };
          const updated = yield* registry.updateSettings(name, patch);
          if (Option.isNone(updated)) {
            return yield* HttpServerResponse.json({ error: `App ${name} not found` }, { status: 404 });
          }
          return yield* HttpServerResponse.json({
            name: updated.value.name,
            settings: updated.value.settings ?? {},
          });
        })),
      );

      // Public webhook ingress — authenticated via GITHUB_PREVIEW_WEBHOOK_SECRET HMAC.
      // Optional: if GITHUB_PREVIEW_WEBHOOK_SECRET is unset, returns 503 without affecting
      // the rest of the control plane.
      yield* router.add(
        "POST",
        "/webhooks/github",
        Effect.gen(function*() {
          const secret = yield* secrets.resolve(WEBHOOK_SECRET_REF);
          if (Option.isNone(secret)) {
            return yield* HttpServerResponse.json(
              { error: "webhook_not_configured", message: `${WEBHOOK_SECRET_REF} is not configured` },
              { status: 503 },
            );
          }
          const request = yield* HttpServerRequest;
          const rawBody = yield* request.text.pipe(Effect.catch(() => Effect.succeed("")));
          const signature = request.headers["x-hub-signature-256"];
          if (!verifyGitHubSignature(secret.value, signature, rawBody)) {
            return yield* HttpServerResponse.json({ error: "invalid_signature" }, { status: 401 });
          }

          const event = request.headers["x-github-event"] ?? "";
          if (event === "ping") {
            return yield* HttpServerResponse.json({ ok: true, action: "pong" });
          }

          if (event === "push") {
            let push: PushWebhook;
            try {
              push = JSON.parse(rawBody) as PushWebhook;
            } catch {
              return yield* HttpServerResponse.json({ error: "invalid_json" }, { status: 400 });
            }
            if (push.deleted === true || push.after === ZERO_SHA) {
              return yield* HttpServerResponse.json({ ok: true, ignored: "branch_deleted" });
            }
            const repoName = push.repository?.name;
            const repoFullName = push.repository?.full_name;
            const headSha = push.after ?? push.head_commit?.id;
            const defaultBranch = push.repository?.default_branch ?? "main";
            const expectedRef = `refs/heads/${defaultBranch}`;
            if (!repoName || !repoFullName || !headSha || !push.ref) {
              return yield* HttpServerResponse.json({ ok: true, ignored: "incomplete_payload" });
            }
            if (push.ref !== expectedRef) {
              return yield* HttpServerResponse.json({ ok: true, ignored: "non_default_branch" });
            }
            const found = yield* registry.get(repoName);
            if (Option.isNone(found) || found.value.previewOf !== null) {
              return yield* HttpServerResponse.json({ ok: true, ignored: "unknown_app" });
            }
            const app = found.value;
            if (yield* usesGitHubActions(app.name)) {
              return yield* HttpServerResponse.json({ ok: true, ignored: "github_actions_managed" });
            }
            // Push auto-deploys are ON by default; only skip when explicitly disabled.
            if (app.settings?.autoPushDeploys === false) {
              return yield* HttpServerResponse.json({ ok: true, ignored: "auto_push_deploys_disabled" });
            }
            const commitMessage = push.head_commit?.message?.split(/\r?\n/, 1)[0]?.trim();
            const jobPayload: DeployAppPayload = {
              appName: app.name,
              headSha,
              ref: push.ref,
              repoFullName,
              ...(commitMessage ? { commitMessage } : {}),
              ...(push.pusher?.name ? { pusher: push.pusher.name } : {}),
            };
            const { jobId } = yield* runner.enqueue({
              kind: "deploy_app",
              name: app.name,
              payload: jobPayload as unknown as Record<string, unknown>,
              steps: deployAppStepPlan(),
            });
            return yield* HttpServerResponse.json(
              { ok: true, action: "deploy_app", appName: app.name, headSha, jobId },
              { status: 202 },
            );
          }

          if (event !== "pull_request") {
            return yield* HttpServerResponse.json({ ok: true, ignored: "unsupported_event" });
          }

          let payload: PullRequestWebhook;
          try {
            payload = JSON.parse(rawBody) as PullRequestWebhook;
          } catch {
            return yield* HttpServerResponse.json({ error: "invalid_json" }, { status: 400 });
          }

          const action = payload.action ?? "";
          const repoName = payload.repository?.name;
          const repoFullName = payload.repository?.full_name;
          const prNumber = payload.pull_request?.number ?? payload.number;
          if (!repoName || !repoFullName || typeof prNumber !== "number") {
            return yield* HttpServerResponse.json({ ok: true, ignored: "incomplete_payload" });
          }

          const found = yield* registry.get(repoName);
          if (Option.isNone(found) || found.value.previewOf !== null) {
            return yield* HttpServerResponse.json({ ok: true, ignored: "unknown_app" });
          }

          const app = found.value;
          if (yield* usesGitHubActions(app.name)) {
            return yield* HttpServerResponse.json({ ok: true, ignored: "github_actions_managed" });
          }
          if (app.settings?.autoPreviewDeploys !== true) {
            return yield* HttpServerResponse.json({ ok: true, ignored: "auto_preview_deploys_disabled" });
          }

          const previewName = previewNameForPr(app.name, prNumber);

          if (action === "closed") {
            const jobPayload: TeardownPreviewPayload = {
              parentApp: app.name,
              previewName,
              prNumber,
            };
            const { jobId } = yield* runner.enqueue({
              kind: "teardown_preview",
              name: previewName,
              payload: jobPayload as unknown as Record<string, unknown>,
            });
            return yield* HttpServerResponse.json({ ok: true, action: "teardown_preview", previewName, jobId }, { status: 202 });
          }

          if (DEPLOY_ACTIONS.has(action)) {
            if (payload.pull_request?.draft === true) {
              return yield* HttpServerResponse.json({ ok: true, ignored: "draft_pr" });
            }
            const headSha = payload.pull_request?.head?.sha;
            const headRef = payload.pull_request?.head?.ref ?? "";
            if (!headSha) {
              return yield* HttpServerResponse.json({ ok: true, ignored: "missing_head_sha" });
            }
            const jobPayload: DeployPreviewPayload = {
              parentApp: app.name,
              previewName,
              prNumber,
              headSha,
              headRef,
              repoFullName,
            };
            const { jobId } = yield* runner.enqueue({
              kind: "deploy_preview",
              name: previewName,
              payload: jobPayload as unknown as Record<string, unknown>,
            });
            return yield* HttpServerResponse.json({ ok: true, action: "deploy_preview", previewName, jobId }, { status: 202 });
          }

          return yield* HttpServerResponse.json({ ok: true, ignored: "unhandled_pr_action" });
        }),
      );
    }),
  );
