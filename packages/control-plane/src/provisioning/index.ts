/**
 * Job-based async app provisioning (docs/internal/provisioning.md §3).
 *
 * `POST /provisioning` validates the spec against the platform's *capability
 * report* (only options that are enabled AND credential-backed are accepted),
 * inserts a durable `provisioning_jobs` row, and returns `{ jobId }`
 * immediately. The steps — repo → OIDC client → deploy → router → directory →
 * discovery — then run in a background fiber, persisting each step's state as
 * it goes. `GET /provisioning/:jobId` serves the wizard's live stepper and
 * survives restarts (rows are in Postgres/PGlite).
 *
 * Cloudflare is the real deploy path; the AWS target is validated and
 * selectable but its deploy step fails *honestly* ("not yet implemented")
 * rather than silently pretending — that is the concrete next chunk
 * (docs/internal/provisioning.md §6).
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Database } from "../store/database.ts";
import { apps, jobs, type JobRow, type JobStepRow } from "../store/schema.ts";
import { and, desc, eq as dEq, inArray, isNotNull } from "drizzle-orm";
import { PlatformConfigService, validateCapabilities, type CapabilityReport } from "../config/index.ts";
import { Scaffold, type ScaffoldRemoveOptions } from "../scaffold/index.ts";
import { ScaffoldError } from "../scaffold/errors.ts";
import { SecretsProvider } from "../integrations/secrets.ts";
import { JobRunner } from "../jobs/index.ts";
import {
  provisionStepPlan,
  teardownStepPlan,
  type ProvisionPayload,
  type TeardownAppPayload,
} from "../jobs/handlers.ts";
import { Acl } from "../acl/index.ts";
import { CurrentActor } from "@vibevarium/auth";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import { isReservedAppName, RESERVED_APP_NAME } from "../reserved.ts";

// The gate factory's exact requirement shape is the caller's business — it
// matches server.ts's `gated` (GUI session OR bearer, providing CurrentActor).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Gated = <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, any>;

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** `control` is the platform's reserved control-surface alias — never an app name. */
const notReserved = Schema.makeFilter((name: string) =>
  isReservedAppName(name)
    ? `"${RESERVED_APP_NAME}" is reserved for the platform control surface and cannot be an app name`
    : undefined
);

export const ProvisionSpec = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(dnsLabel), notReserved),
  target: Schema.optional(Schema.Literals(["cloudflare", "aws"])),
  database: Schema.optional(Schema.Literals(["cf-d1", "planetscale-hyperdrive"])),
  features: Schema.optional(Schema.Array(Schema.Literals(["r2", "hyperdrive"]))),
  /** Preview lineage (docs/previews-and-acl.md): this app is a PR preview of the named parent. */
  previewOf: Schema.optional(Schema.String.check(Schema.isPattern(dnsLabel))),
  previewPr: Schema.optional(Schema.String),
});
export type ProvisionSpec = typeof ProvisionSpec.Type;

export interface ProvisionStart {
  readonly jobId: string;
}

export interface TeardownStart {
  readonly jobId: string;
  readonly name: string;
  readonly status: "pending" | "running";
}

export interface ProvisionStep {
  readonly id: string;
  readonly label: string;
  readonly state: "pending" | "running" | "done" | "failed" | "skipped";
  readonly detail?: string | undefined;
}

export interface ProvisionStatus {
  readonly jobId: string;
  readonly kind: string;
  readonly name: string;
  readonly status: "pending" | "running" | "succeeded" | "failed" | "dead";
  readonly steps: ReadonlyArray<ProvisionStep>;
  readonly result?: Record<string, unknown> | undefined;
  readonly error?: string | undefined;
  readonly spec: Record<string, unknown>;
  readonly createdAt: string;
}

/** Map the jobs/job_steps engine rows to the wizard's ProvisionStatus view. */
const toStatus = (job: JobRow, steps: ReadonlyArray<JobStepRow>): ProvisionStatus => ({
  jobId: job.id,
  kind: job.kind,
  name: job.name,
  status: job.status,
  steps: steps.map((step) => ({
    id: step.stepId,
    label: step.label,
    state: step.state,
    ...(step.detail === null ? {} : { detail: step.detail }),
  })),
  ...(job.result !== null ? { result: job.result } : {}),
  ...(job.error !== null ? { error: job.error } : {}),
  spec: job.payload,
  createdAt: job.createdAt,
});

export class Provisioning extends Context.Service<Provisioning, {
  readonly start: (spec: ProvisionSpec, actorSub?: string) => Effect.Effect<ProvisionStart, ScaffoldError>;
  readonly startTeardown: (name: string, options?: ScaffoldRemoveOptions) => Effect.Effect<TeardownStart, ScaffoldError>;
  readonly get: (jobId: string) => Effect.Effect<ProvisionStatus, ScaffoldError>;
  readonly getJob: (jobId: string) => Effect.Effect<ProvisionStatus, ScaffoldError>;
  readonly options: () => Effect.Effect<CapabilityReport>;
  readonly requirements: (name: string) => Effect.Effect<import("../scaffold/index.ts").ScaffoldRequirements, ScaffoldError>;
  /** Deploy history: all provision, deploy, and teardown jobs for an app, newest first. */
  readonly history: (appName: string) => Effect.Effect<ReadonlyArray<ProvisionStatus>>;
  /** Every preview app of a parent (or all previews when parent is undefined), including in-flight/failed preview jobs. */
  readonly previews: (parentApp?: string) => Effect.Effect<ReadonlyArray<{
    readonly name: string;
    readonly previewOf: string;
    readonly previewPr: string | null;
    readonly url: string | null;
    readonly status: "deploying" | "tearing_down" | "failed" | "unknown" | "up" | "down";
    readonly jobId?: string;
    readonly runUrl?: string;
    readonly error?: string | null;
  }>>;
}>()("@vibevarium/control-plane/provisioning/Provisioning") {
  static readonly layer = Layer.effect(Provisioning)(
    Effect.gen(function*() {
      const { db } = yield* Database;
      const config = yield* PlatformConfigService;
      const secrets = yield* SecretsProvider;
      const runner = yield* JobRunner;
      const scaffold = yield* Scaffold;

      const start = Effect.fnUntraced(function*(rawSpec: ProvisionSpec, actorSub?: string) {
        const target = rawSpec.target ?? config.defaultDeployTarget;
        const database = rawSpec.database ?? config.database;
        const features = rawSpec.features ?? [];
        const spec = { ...rawSpec, target, database, features };

        const requirements = yield* scaffold.requirements(spec.name);
        if (!requirements.available) {
          return yield* Effect.fail(new ScaffoldError(
            409,
            requirements.checks.filter((check) => !check.available).map((check) => check.detail).join("; "),
          ));
        }

        // Re-validate against the capability report — the wizard only offers
        // backed options, but the route re-checks so a hand-rolled request
        // can't provision an unbacked option.
        const report = yield* validateCapabilities(config, secrets);
        const targetCap = report.deployTargets[target];
        if (!targetCap.enabled) {
          return yield* Effect.fail(new ScaffoldError(400, `Deploy target "${target}" is not enabled`));
        }
        if (!targetCap.credentialsValid) {
          return yield* Effect.fail(new ScaffoldError(
            503,
            `Deploy target "${target}" is missing credentials: ${targetCap.missing.join(", ")}`,
          ));
        }
        // D1 is created by the Cloudflare deploy itself, so it needs no
        // separate credential check (the Cloudflare target check above already
        // covers it). Only external databases (PlanetScale Hyperdrive) carry
        // their own credentials to validate, regardless of target.
        if (database === "planetscale-hyperdrive") {
          const dbCap = report.database[database];
          if (!dbCap.enabled || !dbCap.credentialsValid) {
            return yield* Effect.fail(new ScaffoldError(
              503,
              dbCap.enabled
                ? `Database "${database}" is missing credentials: ${dbCap.missing.join(", ")}`
                : `Database "${database}" is not enabled`,
            ));
          }
        }
        for (const feature of features) {
          const cap = report.features[feature];
          if (!cap.enabled || !cap.credentialsValid) {
            return yield* Effect.fail(new ScaffoldError(
              503,
              cap.enabled
                ? `Feature "${feature}" is missing credentials: ${cap.missing.join(", ")}`
                : `Feature "${feature}" is not enabled`,
            ));
          }
        }

        // Enqueue the durable provision job. The JobRunner runs it with the
        // provision handler (jobs/handlers.ts), checkpointing each step so a
        // redeploy resumes instead of dying. The creator sub travels in the
        // payload (CurrentActor is request-scoped; the runner doesn't inherit it).
        const payload: ProvisionPayload = {
          name: spec.name,
          target,
          database,
          features,
          ...(spec.previewOf === undefined ? {} : { previewOf: spec.previewOf, previewPr: spec.previewPr ?? "" }),
          ...(actorSub === undefined ? {} : { actorSub }),
        };
        const { jobId } = yield* runner.enqueue({
          kind: "provision",
          name: spec.name,
          payload: payload as unknown as Record<string, unknown>,
          steps: provisionStepPlan(spec),
        });
        return { jobId } satisfies ProvisionStart;
      });

      const startTeardown = Effect.fnUntraced(function*(name: string, options?: ScaffoldRemoveOptions) {
        const plan = yield* scaffold.prepareRemove(name, options);
        // Reuse an already in-flight teardown job for the same app so duplicate
        // DELETE /apps/:name requests stay idempotent.
        const existingJobs = yield* runner.history(plan.name, "teardown_app");
        const inFlight = existingJobs.find(({ job }) => job.status === "pending" || job.status === "running");
        if (inFlight !== undefined) {
          return {
            jobId: inFlight.job.id,
            name: plan.name,
            status: inFlight.job.status as "pending" | "running",
          } satisfies TeardownStart;
        }
        const payload: TeardownAppPayload = {
          name: plan.name,
          deleteRepo: plan.deleteRepo,
          isPreview: plan.isPreview,
          ...(plan.previewOf === null ? {} : { previewOf: plan.previewOf }),
        };
        const { jobId } = yield* runner.enqueue({
          kind: "teardown_app",
          name: plan.name,
          payload: payload as unknown as Record<string, unknown>,
          steps: teardownStepPlan({ isPreview: plan.isPreview, deleteRepo: plan.deleteRepo }),
        });
        return { jobId, name: plan.name, status: "pending" } satisfies TeardownStart;
      });

      const get = Effect.fnUntraced(function*(jobId: string) {
        const found = yield* runner.get(jobId);
        if (found === undefined || found.job.kind !== "provision") {
          return yield* Effect.fail(new ScaffoldError(404, `Provisioning job ${jobId} not found`));
        }
        return toStatus(found.job, found.steps);
      });

      const getJob = Effect.fnUntraced(function*(jobId: string) {
        const found = yield* runner.get(jobId);
        if (found === undefined) {
          return yield* Effect.fail(new ScaffoldError(404, `Job ${jobId} not found`));
        }
        return toStatus(found.job, found.steps);
      });

      const options = () => validateCapabilities(config, secrets);

      const history = Effect.fnUntraced(function*(appName: string) {
        const [provisions, deploys, teardowns] = yield* Effect.all([
          runner.history(appName, "provision"),
          runner.history(appName, "deploy_app"),
          runner.history(appName, "teardown_app"),
        ]);
        return [...provisions, ...deploys, ...teardowns]
          .sort((a, b) => b.job.createdAt.localeCompare(a.job.createdAt))
          .map(({ job, steps }) => toStatus(job, steps));
      });

      const previews = Effect.fnUntraced(function*(parentApp?: string) {
        const where = parentApp === undefined
          ? isNotNull(apps.previewOf)
          : and(isNotNull(apps.previewOf), dEq(apps.previewOf, parentApp));
        const rows = yield* Effect.promise(() => db.select().from(apps).where(where));
        const byName = new Map<string, {
          readonly name: string;
          readonly previewOf: string;
          readonly previewPr: string | null;
          readonly url: string | null;
          readonly status: "deploying" | "tearing_down" | "failed" | "unknown" | "up" | "down";
          readonly jobId?: string;
          readonly runUrl?: string;
          readonly error?: string | null;
        }>();
        for (const row of rows) {
          byName.set(row.name, {
            name: row.name,
            previewOf: row.previewOf ?? "",
            previewPr: row.previewPr,
            url: row.url.replace(/\/mcp$/, ""),
            status: row.status,
          });
        }

        // Overlay in-flight (pending/running) and failed preview jobs so the UI
        // shows previews immediately while Cloudflare/Casdoor provisioning runs.
        const previewJobs = yield* Effect.promise(() =>
          db.select().from(jobs)
            .where(inArray(jobs.kind, ["provision", "deploy_preview", "teardown_preview", "teardown_app"]))
            .orderBy(desc(jobs.createdAt))
            .limit(100)
        );
        const seenJobForName = new Set<string>();
        for (const job of previewJobs) {
          const payload = (job.payload ?? {}) as Record<string, unknown>;
          const previewOf = typeof payload.previewOf === "string"
            ? payload.previewOf
            : typeof payload.parentApp === "string"
              ? payload.parentApp
              : undefined;
          if (previewOf === undefined) continue;
          if (parentApp !== undefined && previewOf !== parentApp) continue;

          const previewName = typeof payload.previewName === "string" ? payload.previewName : job.name;
          if (seenJobForName.has(previewName)) continue;
          seenJobForName.add(previewName);

          const previewPr = typeof payload.previewPr === "string"
            ? payload.previewPr
            : typeof payload.prNumber === "number" || typeof payload.prNumber === "string"
              ? String(payload.prNumber)
              : null;

          const existing = byName.get(previewName);
          const runLink = typeof payload.runUrl === "string" ? { runUrl: payload.runUrl } : {};
          if (job.status === "pending" || job.status === "running") {
            byName.set(previewName, {
              name: previewName,
              previewOf,
              previewPr: existing?.previewPr ?? previewPr,
              url: existing?.url ?? null,
              status: job.kind === "teardown_preview" || job.kind === "teardown_app" ? "tearing_down" : "deploying",
              jobId: job.id,
              ...runLink,
            });
          } else if (job.status === "failed" || job.status === "dead") {
            byName.set(previewName, {
              name: previewName,
              previewOf,
              previewPr,
              url: existing?.url ?? null,
              status: "failed",
              jobId: job.id,
              error: job.error,
              ...runLink,
            });
          } else if (existing !== undefined) {
            byName.set(previewName, { ...existing, ...runLink });
          }
        }

        return [...byName.values()];
      });

      return Provisioning.of({ start, startTeardown, get, getJob, options, requirements: scaffold.requirements, history, previews });
    }),
  );

  static readonly routes = (gated: Gated) =>
    HttpRouter.use((router) =>
      Effect.gen(function*() {
        const provisioning = yield* Provisioning;
        const config = yield* PlatformConfigService;
        const acl = yield* Acl;

        yield* router.add("GET", "/provisioning/options", gated(Effect.gen(function*() {
          const report = yield* provisioning.options();
          return yield* HttpServerResponse.json({
            defaultTarget: config.defaultDeployTarget,
            defaultDatabase: config.database,
            authProvider: config.authProvider,
            ...report,
          });
        })));

        yield* router.add("GET", "/provisioning/requirements/:name", gated(Effect.gen(function*() {
          const params = yield* HttpRouter.params;
          const name = params.name;
          if (name === undefined) return yield* HttpServerResponse.json({ error: "Missing app name" }, { status: 400 });
          const result = yield* provisioning.requirements(name).pipe(Effect.result);
          return Result.isFailure(result)
            ? yield* HttpServerResponse.json({ error: result.failure.message }, { status: result.failure.status })
            : yield* HttpServerResponse.json(result.success);
        })));

        yield* router.add("POST", "/provisioning", gated(Effect.gen(function*() {
          const request = yield* HttpServerRequest;
          const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
          const decoded = yield* Schema.decodeUnknownEffect(ProvisionSpec)(body).pipe(Effect.result);
          if (Result.isFailure(decoded)) {
            return yield* HttpServerResponse.json(
              { error: "Invalid provision spec", details: decoded.failure.message },
              { status: 400 },
            );
          }
          const actor = yield* Effect.serviceOption(CurrentActor);
          const actorSub = Option.isSome(actor) ? actor.value.sub : undefined;
          const started = yield* provisioning.start(decoded.success, actorSub).pipe(Effect.result);
          return Result.isFailure(started)
            ? yield* HttpServerResponse.json(
                { error: started.failure.message },
                { status: started.failure.status },
              )
            : yield* HttpServerResponse.json(started.success, { status: 202 });
        })));

        yield* router.add("GET", "/provisioning/:jobId", gated(Effect.gen(function*() {
          const params = yield* HttpRouter.params;
          const jobId = params.jobId;
          if (jobId === undefined) {
            return yield* HttpServerResponse.json({ error: "Missing job id" }, { status: 400 });
          }
          const status = yield* provisioning.get(jobId).pipe(Effect.result);
          return Result.isFailure(status)
            ? yield* HttpServerResponse.json(
                { error: status.failure.message },
                { status: status.failure.status },
              )
            : yield* HttpServerResponse.json(status.success);
        })));

        yield* router.add("GET", "/jobs/:jobId", gated(Effect.gen(function*() {
          const params = yield* HttpRouter.params;
          const jobId = params.jobId;
          if (jobId === undefined) {
            return yield* HttpServerResponse.json({ error: "Missing job id" }, { status: 400 });
          }
          const status = yield* provisioning.getJob(jobId).pipe(Effect.result);
          if (Result.isSuccess(status)) {
            const actor = yield* Effect.serviceOption(CurrentActor);
            if (Option.isSome(actor)) {
              const superadmin = yield* acl.isSuperadmin(actor.value.sub);
              const app = yield* acl.getAcl(status.success.name);
              if (Option.isNone(app) && !superadmin) {
                return yield* HttpServerResponse.json({ error: "Job app not found or access denied" }, { status: 403 });
              }
              if (!(yield* acl.canAccess(status.success.name, actor.value.sub))) {
                return yield* HttpServerResponse.json({ error: "You do not have access to this job" }, { status: 403 });
              }
            }
          }
          return Result.isFailure(status)
            ? yield* HttpServerResponse.json(
                { error: status.failure.message },
                { status: status.failure.status },
              )
            : yield* HttpServerResponse.json(status.success);
        })));

        // Durable, resumable app teardown via JobRunner across previews, Casdoor,
        // Cloudflare (Worker, D1, R2), optional GitHub repo, and registry.
        yield* router.add("DELETE", "/apps/:name", gated(Effect.gen(function*() {
          const params = yield* HttpRouter.params;
          const name = params.name;
          if (name === undefined || !dnsLabel.test(name)) {
            return yield* HttpServerResponse.json({ error: "Invalid app name" }, { status: 400 });
          }
          const request = yield* HttpServerRequest;
          const url = new URL(request.url, "http://localhost");
          const queryDeleteRepo = url.searchParams.get("deleteRepo");
          const deleteRepo = queryDeleteRepo === "true" || queryDeleteRepo === "1";
          const actor = yield* Effect.serviceOption(CurrentActor);
          if (Option.isSome(actor) && !(yield* acl.isAdmin(name, actor.value.sub))) {
            return yield* HttpServerResponse.json({ error: `Admin access required to delete ${name}` }, { status: 403 });
          }
          const started = yield* provisioning.startTeardown(name, { deleteRepo }).pipe(Effect.result);
          return Result.isFailure(started)
            ? yield* HttpServerResponse.json(
                { error: started.failure.message },
                { status: started.failure.status },
              )
            : yield* HttpServerResponse.json(started.success, { status: 202 });
        })));

        // Preview deploys (docs/previews-and-acl.md): a PR-scoped preview is a
        // provision with preview lineage; Cloudflare-only for now.
        yield* router.add("POST", "/apps/:name/previews", gated(Effect.gen(function*() {
          const params = yield* HttpRouter.params;
          const parent = params.name;
          if (parent === undefined || !dnsLabel.test(parent)) {
            return yield* HttpServerResponse.json({ error: "Invalid app name" }, { status: 400 });
          }
          const request = yield* HttpServerRequest;
          const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed({} as unknown)));
          const rawPr = (body as { pr?: unknown }).pr;
          const pr = typeof rawPr === "string" ? rawPr : typeof rawPr === "number" ? String(rawPr) : undefined;
          if (pr === undefined || pr === "") {
            return yield* HttpServerResponse.json({ error: "Expected { pr } (number or string)" }, { status: 400 });
          }
          const actor = yield* Effect.serviceOption(CurrentActor);
          const actorSub = Option.isSome(actor) ? actor.value.sub : undefined;
          const started = yield* provisioning.start({
            name: `${parent}-pr-${pr}`,
            target: "cloudflare",
            previewOf: parent,
            previewPr: pr,
          }, actorSub).pipe(Effect.result);
          return Result.isFailure(started)
            ? yield* HttpServerResponse.json(
                { error: started.failure.message },
                { status: started.failure.status },
              )
            : yield* HttpServerResponse.json(started.success, { status: 202 });
        })));

        // Previews: every preview app (or one parent's previews via ?app=).
        yield* router.add("GET", "/previews", gated(Effect.gen(function*() {
          const request = yield* HttpServerRequest;
          const url = new URL(request.url, "http://localhost");
          const parent = url.searchParams.get("app") ?? undefined;
          const list = yield* provisioning.previews(parent);
          const actor = yield* Effect.serviceOption(CurrentActor);
          const previews = Option.isSome(actor)
            ? yield* Effect.filter(list, (preview) => acl.canAccess(preview.previewOf, actor.value.sub))
            : list;
          return yield* HttpServerResponse.json({ previews });
        })));

        // Deploy history: every provision job for an app, newest first.
        yield* router.add("GET", "/apps/:name/history", gated(Effect.gen(function*() {
          const params = yield* HttpRouter.params;
          const name = params.name;
          if (name === undefined) {
            return yield* HttpServerResponse.json({ error: "Missing app name" }, { status: 400 });
          }
          const actor = yield* Effect.serviceOption(CurrentActor);
          if (Option.isSome(actor) && !(yield* acl.canAccess(name, actor.value.sub))) {
            return yield* HttpServerResponse.json({ error: `You do not have access to ${name}` }, { status: 403 });
          }
          const jobs = yield* provisioning.history(name);
          return yield* HttpServerResponse.json({ history: jobs });
        })));
      }),
    );
}
