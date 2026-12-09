/**
 * The JobRunner's built-in handlers (docs/internal/jobs.md).
 *
 * - `provision` — the multi-step app-creation saga. Steps are planned at
 *   enqueue time (repo → oidc → deploy → router → directory, plus optional
 *   database/r2). It reuses the Scaffold.create pipeline and checkpoints each
 *   coarse step so a redeploy resumes at the first non-done step. Because
 *   Scaffold.create runs as one pipeline, resume re-enters it and it re-runs
 *   idempotently up to the failed step — the checkpoint is what the wizard's
 *   stepper + the reaper read, not a partial-execution boundary.
 * - `deliver_webhook` — a single-step job: POST the envelope (in payload) to
 *   the app's /hooks/platform, signed with the app's delivery secret, with the
 *   PR-8 failure classification (transient → backoff, terminal 4xx → dead,
 *   429 → honor Retry-After).
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { createHmac } from "node:crypto";
import { apps, eventSubscriptions } from "../store/schema.ts";
import { eq } from "drizzle-orm";
import { Database } from "../store/database.ts";
import { SecretsProvider } from "../integrations/secrets.ts";
import { ConnectionsConfigService } from "../config/connections-schema.ts";
import { Scaffold, type TeardownStepId } from "../scaffold/index.ts";
import { GitProvider } from "../scaffold/git-provider.ts";
import { asScaffoldError } from "../scaffold/errors.ts";
import { AccessSync } from "../access-sync/index.ts";
import { notifyPreviewLive, notifyPreviewTornDown, waitForPreviewReady } from "../previews/pr-comment.ts";
import type { DeployAppPayload, DeployPreviewPayload, TeardownPreviewPayload } from "../previews/webhook.ts";
import type { JobHandler, Outcome } from "./index.ts";

// ---------------------------------------------------------------------------
// Shared payload shapes (the `jobs.payload` contract per kind)
// ---------------------------------------------------------------------------

export interface ProvisionPayload {
  readonly name: string;
  readonly target: string;
  readonly database: string;
  readonly features: ReadonlyArray<string>;
  readonly previewOf?: string;
  readonly previewPr?: string;
  readonly actorSub?: string;
}

export interface DeliverWebhookPayload {
  readonly subscriptionId: string;
  /** The wrapped envelope delivered to the app (platform metadata + raw payload). */
  readonly envelope: Record<string, unknown>;
  /** Provider's event id (dedupe key) when available. */
  readonly eventId: string | null;
  readonly source: string;
  readonly eventType: string;
}

export interface SyncAppAccessPayload {
  readonly app: string;
  readonly revokeGithubUsernames?: ReadonlyArray<string> | undefined;
}

export interface TeardownAppPayload {
  readonly name: string;
  readonly deleteRepo: boolean;
  readonly isPreview: boolean;
  readonly previewOf?: string | undefined;
}

// ---------------------------------------------------------------------------
// provision
// ---------------------------------------------------------------------------

/** The coarse step plan a provision checkpoints (mirrors the old wizard stepper). */
export const provisionStepPlan = (spec: {
  readonly target: string;
  readonly database: string;
  readonly features: ReadonlyArray<string>;
}): ReadonlyArray<{ readonly stepId: string; readonly label: string }> => {
  const steps: Array<{ stepId: string; label: string }> = [
    { stepId: "repo", label: "Create repository" },
    { stepId: "oidc", label: "Register app credentials" },
    { stepId: "deploy", label: `Deploy (${spec.target})` },
    { stepId: "router", label: "Configure app routing" },
    { stepId: "directory", label: "Register + discover tools" },
  ];
  if (spec.database === "planetscale-hyperdrive") {
    steps.splice(3, 0, { stepId: "database", label: "Attach PlanetScale Hyperdrive" });
  }
  if (spec.features.includes("r2")) {
    steps.splice(steps.length - 1, 0, { stepId: "r2", label: "Create R2 bucket" });
  }
  return steps;
};

export const provisionHandler = Effect.gen(function*() {
  const scaffold = yield* Scaffold;
  const accessSyncOption = yield* Effect.serviceOption(AccessSync);

  const handler: JobHandler = ({ job, steps, markStep }) =>
    Effect.gen(function*() {
      const spec = job.payload as unknown as ProvisionPayload;

      // Honest stub: the AWS target is validated + selectable but not implemented.
      if (spec.target === "aws") {
        yield* markStep("repo", "failed", "AWS deployer not yet implemented");
        return {
          kind: "dead",
          error: "AWS deployment target is validated but not yet implemented — see docs/internal/provisioning.md §6",
        } satisfies Outcome;
      }

      const done = new Set(steps.filter((step) => step.state === "done").map((step) => step.stepId));
      let activeStepId = steps.find((step) => step.state !== "done")?.stepId;
      let latestDetail: string | undefined;
      const markPhase = (stepId: "repo" | "oidc" | "deploy" | "router" | "directory", detail?: string) =>
        Effect.gen(function*() {
          const currentIndex = steps.findIndex((step) => step.stepId === stepId);
          if (currentIndex > 0) {
            const previous = steps[currentIndex - 1];
            if (previous !== undefined && previous.state !== "done" && !done.has(previous.stepId)) {
              yield* markStep(previous.stepId, "done");
              done.add(previous.stepId);
            }
          }
          yield* markStep(stepId, "done", detail);
          done.add(stepId);
          latestDetail = detail;
          const nextStep = steps[currentIndex + 1];
          if (nextStep !== undefined && !done.has(nextStep.stepId)) {
            yield* markStep(nextStep.stepId, "running");
            activeStepId = nextStep.stepId;
          } else {
            activeStepId = undefined;
          }
        });
      const next = steps.find((step) => step.state !== "done");
      if (next !== undefined) yield* markStep(next.stepId, "running");

      // The work reuses the Scaffold.create pipeline (repo → OIDC → deploy →
      // router → directory → discovery); we checkpoint coarse step progress
      // around it. On resume after a redeploy the pipeline re-runs
      // idempotently, so a completed run is never double-provisioned.
      const result = yield* scaffold.createTracked(
        spec.name,
        spec.previewOf === undefined ? undefined : { previewOf: spec.previewOf, previewPr: spec.previewPr ?? "" },
        spec.actorSub,
        markPhase,
        spec.features,
      ).pipe(
        Effect.tap(() =>
          spec.database === "planetscale-hyperdrive" ? markStep("database", "done", "Hyperdrive bound (config)") : Effect.void
        ),
        Effect.tap(({ deployment }) =>
          deployment?.r2BucketName === undefined
            ? Effect.void
            : markStep("r2", "done", `R2 bucket: ${deployment.r2BucketName}`)
        ),
        Effect.tap(() =>
          Option.isSome(accessSyncOption) && spec.previewOf === undefined
            ? accessSyncOption.value.syncApp({ app: spec.name }).pipe(
                Effect.tapError((cause) => Effect.logWarning(`Initial access sync failed for ${spec.name}: ${String(cause)}`)),
                Effect.ignore,
              )
            : Effect.void
        ),
        Effect.map((value) =>
          ({
            kind: "done",
            result: {
              name: value.name,
              url: value.url,
              repoUrl: value.repoUrl,
              ...(value.hostname === undefined ? {} : { hostname: value.hostname }),
            },
          }) satisfies Outcome
        ),
        Effect.catch((error) => {
          const e = asScaffoldError(error);
          const detail = latestDetail === undefined ? e.message : `${e.message} (after ${latestDetail})`;
          return (activeStepId === undefined ? Effect.void : markStep(activeStepId, "failed", detail)).pipe(
            Effect.as({ kind: "dead", error: detail } satisfies Outcome),
          );
        }),
      );
      return result;
    });

  return handler;
});

// ---------------------------------------------------------------------------
// deliver_webhook
// ---------------------------------------------------------------------------

const sign = (secret: string, body: string): string =>
  createHmac("sha256", secret).update(body, "utf8").digest("hex");

/** Standard-Webhooks-style signature headers for a delivery. */
const signatureHeaders = (secret: string, deliveryId: string, timestampSec: number, body: string) => {
  const signedContent = `${deliveryId}.${timestampSec}.${body}`;
  return {
    "webhook-id": deliveryId,
    "webhook-timestamp": String(timestampSec),
    "webhook-signature": `v1,${sign(secret, signedContent)}`,
  };
};

const classify = (status: number, retryAfterMs: number | null): Outcome => {
  if (status >= 200 && status < 300) return { kind: "done", result: { status } };
  if (status === 429) return { kind: "retry", error: "rate_limited", ...(retryAfterMs === null ? {} : { retryAfterMs }) };
  if (status === 408) return { kind: "retry", error: "request_timeout" };
  if (status >= 500) return { kind: "retry", error: `upstream_${status}` };
  // Other 4xx are terminal: the endpoint won't heal by retrying.
  return { kind: "dead", error: `terminal_${status}` };
};

export const deliverWebhookHandler = Effect.gen(function*() {
  const { db } = yield* Database;
  const secrets = yield* SecretsProvider;
  const connectionsConfig = yield* ConnectionsConfigService;

  const handler: JobHandler = ({ job }) =>
    Effect.gen(function*() {
      const payload = job.payload as unknown as DeliverWebhookPayload;

      // Resolve the subscription + app URL + signing secret.
      const subRows = yield* Effect.promise(() =>
        db.select().from(eventSubscriptions).where(eq(eventSubscriptions.id, payload.subscriptionId)).limit(1)
      );
      const sub = subRows[0];
      const appRows = yield* Effect.promise(() =>
        db.select().from(apps).where(eq(apps.name, sub?.app ?? "")).limit(1)
      );
      const app = appRows[0];

      if (sub === undefined || app === undefined) {
        return { kind: "dead", error: "subscription_or_app_missing" } satisfies Outcome;
      }
      if (!Object.hasOwn(connectionsConfig.config.webhooks, sub.source)) {
        return { kind: "dead", error: "webhook_source_not_configured" } satisfies Outcome;
      }
      const deliveryRef = connectionsConfig.webhookDeliverySecretRef(sub.app);
      const secret = deliveryRef === undefined ? Option.none<string>() : yield* secrets.resolve(deliveryRef);
      if (Option.isNone(secret)) {
        return { kind: "dead", error: "delivery_secret_unavailable" } satisfies Outcome;
      }

      const body = JSON.stringify(payload.envelope);
      const timestampSec = Math.floor(Date.now() / 1000);
      const target = `${app.url.replace(/\/+$/, "")}/hooks/platform`;

      const response = yield* Effect.tryPromise({
        try: async () => {
          const res = await fetch(target, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...signatureHeaders(secret.value, job.id, timestampSec, body),
            },
            body,
            redirect: "manual",
            signal: AbortSignal.timeout(10_000),
          });
          const retryAfter = res.headers.get("retry-after");
          const retryAfterMs = retryAfter === null
            ? null
            : /^\d+$/.test(retryAfter)
              ? Number.parseInt(retryAfter, 10) * 1_000
              : null;
          return { status: res.status, retryAfterMs };
        },
        catch: (error) => error,
      }).pipe(
        Effect.catch((error) => Effect.succeed({ status: -1, retryAfterMs: null, transportError: String(error) })),
      );

      if ("transportError" in response) {
        return { kind: "retry", error: `transport: ${response.transportError}` } satisfies Outcome;
      }
      return classify(response.status, response.retryAfterMs);
    });

  return handler;
});

// ---------------------------------------------------------------------------
// deploy_preview / teardown_preview (GitHub PR webhook jobs)
// ---------------------------------------------------------------------------

export const deployPreviewHandler = (options: { readonly dashboardBaseUrl?: string | undefined } = {}) =>
  Effect.gen(function*() {
    const scaffold = yield* Scaffold;
    const git = Option.getOrUndefined(yield* Effect.serviceOption(GitProvider));
    const dashboardBaseUrl = options.dashboardBaseUrl?.replace(/\/+$/, "");

    const handler: JobHandler = ({ job }) =>
      Effect.gen(function*() {
        const payload = job.payload as unknown as DeployPreviewPayload;
        return yield* scaffold.deployPreview({
          parentApp: payload.parentApp,
          previewName: payload.previewName,
          prNumber: payload.prNumber,
          headSha: payload.headSha,
        }).pipe(
          Effect.tap((value) =>
            Effect.gen(function*() {
              if (git?.upsertPrComment === undefined) return;
              yield* Effect.promise(() => waitForPreviewReady(value.url));
              yield* notifyPreviewLive({
                repo: payload.parentApp,
                prNumber: payload.prNumber,
                previewName: payload.previewName,
                parentApp: payload.parentApp,
                url: value.url,
                headSha: payload.headSha,
                dashboardUrl: dashboardBaseUrl === undefined ? undefined : `${dashboardBaseUrl}/apps/${payload.parentApp}`,
              }, git);
            })
          ),
          Effect.map((value) =>
            ({
              kind: "done",
              result: {
                name: value.name,
                url: value.url,
                repoUrl: value.repoUrl,
                headSha: payload.headSha,
              },
            }) satisfies Outcome
          ),
          Effect.catch((error) => {
            const e = asScaffoldError(error);
            return Effect.succeed({
              kind: e.status >= 500 ? "retry" : "dead",
              error: e.message,
            } satisfies Outcome);
          }),
        );
      });

    return handler;
  });

export const deployAppHandler = Effect.gen(function*() {
  const scaffold = yield* Scaffold;

  const handler: JobHandler = ({ job, steps, markStep }) =>
    Effect.gen(function*() {
      const payload = job.payload as unknown as DeployAppPayload;
      let activeStepId = steps.find((step) => step.state !== "done")?.stepId;
      if (activeStepId !== undefined) {
        yield* markStep(activeStepId, "running");
      }
      const markPhase = (phase: "checkout" | "deploy" | "discover", detail?: string) =>
        Effect.gen(function*() {
          yield* markStep(phase, "done", detail);
          const idx = steps.findIndex((step) => step.stepId === phase);
          const next = idx >= 0 ? steps[idx + 1] : undefined;
          if (next !== undefined) {
            yield* markStep(next.stepId, "running");
            activeStepId = next.stepId;
          } else {
            activeStepId = undefined;
          }
        });

      return yield* scaffold.deployApp({
        appName: payload.appName,
        headSha: payload.headSha,
        onPhase: markPhase,
      }).pipe(
        Effect.map((value) =>
          ({
            kind: "done",
            result: {
              name: value.name,
              url: value.url,
              repoUrl: value.repoUrl,
              headSha: payload.headSha,
            },
          }) satisfies Outcome
        ),
        Effect.catch((error) => {
          const e = asScaffoldError(error);
          return (activeStepId === undefined ? Effect.void : markStep(activeStepId, "failed", e.message)).pipe(
            Effect.as({
              kind: e.status >= 500 ? "retry" : "dead",
              error: e.message,
            } satisfies Outcome),
          );
        }),
      );
    });

  return handler;
});

export const teardownPreviewHandler = (options: { readonly dashboardBaseUrl?: string | undefined } = {}) =>
  Effect.gen(function*() {
    const scaffold = yield* Scaffold;
    const git = Option.getOrUndefined(yield* Effect.serviceOption(GitProvider));
    const dashboardBaseUrl = options.dashboardBaseUrl?.replace(/\/+$/, "");

    const handler: JobHandler = ({ job }) =>
      Effect.gen(function*() {
        const payload = job.payload as unknown as TeardownPreviewPayload;
        const notifyTeardown = () =>
          notifyPreviewTornDown({
            repo: payload.parentApp,
            prNumber: payload.prNumber,
            previewName: payload.previewName,
            parentApp: payload.parentApp,
            dashboardUrl: dashboardBaseUrl === undefined ? undefined : `${dashboardBaseUrl}/apps/${payload.parentApp}`,
          }, git);

        return yield* scaffold.remove(payload.previewName, { deleteRepo: false }).pipe(
          Effect.tap(() => notifyTeardown()),
          Effect.map((removed) =>
            ({
              kind: "done",
              result: {
                previewName: payload.previewName,
                deleted: true,
                workerDeleted: removed.workerDeleted,
                d1Deleted: removed.d1Deleted,
                r2Deleted: removed.r2Deleted,
                customDomainsDeleted: removed.customDomainsDeleted,
                ...(removed.warnings === undefined ? {} : { warnings: removed.warnings }),
              },
            }) satisfies Outcome
          ),
          Effect.catch((error): Effect.Effect<Outcome> => {
            const e = asScaffoldError(error);
            // Already torn down → treat as done so retries don't loop.
            if (e.status === 404) {
              return notifyTeardown().pipe(
                Effect.as({ kind: "done", result: { previewName: payload.previewName, deleted: false } } satisfies Outcome),
              );
            }
            return Effect.succeed({
              kind: e.status >= 500 ? "retry" : "dead",
              error: e.message,
            });
          }),
        );
      });

    return handler;
  });

// ---------------------------------------------------------------------------
// teardown_app (durable, resumable DELETE /apps/:name across all resources)
// ---------------------------------------------------------------------------

export const teardownStepPlan = (spec: {
  readonly isPreview: boolean;
  readonly deleteRepo: boolean;
}): ReadonlyArray<{ readonly stepId: TeardownStepId; readonly label: string }> => {
  const steps: Array<{ stepId: TeardownStepId; label: string }> = [];
  if (!spec.isPreview) {
    steps.push({ stepId: "previews", label: "Tear down child previews" });
  }
  steps.push(
    { stepId: "casdoor", label: "Delete Casdoor credentials" },
    { stepId: "worker", label: "Delete Worker & domains" },
    { stepId: "d1", label: "Delete D1 database" },
    { stepId: "r2", label: "Delete R2 bucket" },
  );
  if (!spec.isPreview && spec.deleteRepo) {
    steps.push({ stepId: "github", label: "Delete GitHub repository" });
  }
  steps.push({ stepId: "registry", label: "Remove from registry" });
  return steps;
};

export const teardownAppHandler = Effect.gen(function*() {
  const scaffold = yield* Scaffold;

  const handler: JobHandler = ({ job, steps, markStep }) =>
    Effect.gen(function*() {
      const payload = job.payload as unknown as TeardownAppPayload;
      const done = new Set(
        steps
          .filter((step) => step.state === "done" || step.state === "skipped")
          .map((step) => step.stepId),
      );
      let activeStepId: TeardownStepId | undefined;

      const checkpoint = {
        isDone: (stepId: TeardownStepId) => done.has(stepId),
        onStart: (stepId: TeardownStepId) =>
          Effect.gen(function*() {
            activeStepId = stepId;
            yield* markStep(stepId, "running");
          }),
        onDone: (stepId: TeardownStepId, detail?: string) =>
          Effect.gen(function*() {
            yield* markStep(stepId, "done", detail);
            done.add(stepId);
            if (activeStepId === stepId) activeStepId = undefined;
          }),
        onSkip: (stepId: TeardownStepId, detail?: string) =>
          Effect.gen(function*() {
            yield* markStep(stepId, "skipped", detail);
            done.add(stepId);
            if (activeStepId === stepId) activeStepId = undefined;
          }),
      };

      return yield* scaffold.removeTracked(
        payload.name,
        { deleteRepo: payload.deleteRepo },
        checkpoint,
      ).pipe(
        Effect.map((removed) =>
          ({
            kind: "done",
            result: removed as unknown as Record<string, unknown>,
          }) satisfies Outcome
        ),
        Effect.catch((error): Effect.Effect<Outcome> => {
          const e = asScaffoldError(error);
          // Already removed on an earlier attempt → idempotent success.
          if (e.status === 404) {
            return Effect.forEach(
              steps.filter((step) => !done.has(step.stepId)),
              (step) => markStep(step.stepId, "skipped", "Already removed"),
              { discard: true },
            ).pipe(
              Effect.as({
                kind: "done",
                result: { name: payload.name, deleted: true, repoDeleted: false },
              } satisfies Outcome),
            );
          }
          const outcome: Outcome = e.status >= 500
            ? { kind: "retry", error: e.message }
            : { kind: "dead", error: e.message };
          return (activeStepId === undefined ? Effect.void : markStep(activeStepId, "failed", e.message)).pipe(
            Effect.as(outcome),
          );
        }),
      );
    });

  return handler;
});

// ---------------------------------------------------------------------------
// sync_app_access (best-effort GitHub repo + Cloudflare granular Worker IAM)
// ---------------------------------------------------------------------------

export const syncAppAccessHandler = Effect.gen(function*() {
  const accessSync = yield* AccessSync;

  const handler: JobHandler = ({ job }) =>
    Effect.gen(function*() {
      const payload = job.payload as unknown as SyncAppAccessPayload;
      const result = yield* accessSync.syncApp({
        app: payload.app,
        revokeGithubUsernames: payload.revokeGithubUsernames,
      });
      return {
        kind: "done",
        result: result as unknown as Record<string, unknown>,
      } satisfies Outcome;
    });

  return handler;
});
