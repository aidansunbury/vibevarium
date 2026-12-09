/**
 * JobRunner proof (docs/internal/jobs.md): the unified durable-async engine.
 *
 * - enqueue writes a jobs row + its planned job_steps rows.
 * - drainOnce runs the registered handler and marks the job succeeded.
 * - a retry outcome reschedules; past maxAttempts it dead-letters.
 * - a stale `running` job (its fiber died with the last process) is reset and
 *   resumes — the property that makes a provision survive a redeploy.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import { eq } from "drizzle-orm";
import { Database } from "./store/database.ts";
import { jobs } from "./store/schema.ts";
import { Handlers, JobRunner, type JobHandler, type Outcome, type RunnerConfig } from "./jobs/index.ts";
import { teardownAppHandler, teardownStepPlan } from "./jobs/handlers.ts";
import { Scaffold, type TeardownStepId } from "./scaffold/index.ts";
import { ScaffoldError } from "./scaffold/errors.ts";
import { startControlPlane } from "./server.ts";

const tempDb = () => mkdtempSync(join(tmpdir(), `vv-jobs-${randomUUID()}-`));

const defaultConfig: RunnerConfig = { maxAttempts: 3, retryScheduleMs: [10], pollMs: 10_000, staleMs: 0 };

/** Run `program` against a fresh Database + Handlers + JobRunner stack. */
const run = <A, E>(
  handlers: Readonly<Record<string, JobHandler>>,
  program: Effect.Effect<A, E, JobRunner | Database>,
  runnerConfig: RunnerConfig = defaultConfig,
) => {
  const dbLayer = Database.pgliteLayer(tempDb());
  const handlersLayer = Layer.succeed(Handlers, Handlers.of({ resolve: handlers }));
  const runnerLayer = JobRunner.layer(runnerConfig).pipe(Layer.provide(handlersLayer), Layer.provide(dbLayer));
  const env = Layer.mergeAll(runnerLayer, dbLayer);
  return Effect.runPromise(Effect.scoped(
    Effect.gen(function*() {
      const context = yield* Layer.build(env);
      const runner = context.pipe(Context.get(JobRunner));
      const database = context.pipe(Context.get(Database));
      return yield* program.pipe(
        Effect.provideService(JobRunner, runner),
        Effect.provideService(Database, database),
      );
    }),
  ));
};

describe("JobRunner", () => {
  it("enqueues a job with its planned steps and drains it to succeeded", async () => {
    const seen: Array<string> = [];
    await run({
      test_kind: ({ markStep }) =>
        Effect.gen(function*() {
          yield* markStep("one", "running");
          seen.push("one");
          yield* markStep("one", "done", "ok");
          return { kind: "done", result: { value: 42 } } satisfies Outcome;
        }),
    }, Effect.gen(function*() {
      const r = yield* JobRunner;
      const { jobId } = yield* r.enqueue({
        kind: "test_kind",
        name: "demo",
        payload: { hello: "world" },
        steps: [{ stepId: "one", label: "First step" }],
      });

      const before = yield* r.get(jobId);
      expect(before?.job.status).toBe("pending");
      expect(before?.steps.map((s) => s.stepId)).toEqual(["one"]);

      yield* r.drainOnce();

      const after = yield* r.get(jobId);
      expect(after?.job.status).toBe("succeeded");
      expect(after?.job.result).toEqual({ value: 42 });
      expect(after?.steps[0]?.state).toBe("done");
      expect(after?.steps[0]?.detail).toBe("ok");
      expect(seen).toEqual(["one"]);
    }));
  });

  it("retries a retry outcome, then fails past maxAttempts", async () => {
    let calls = 0;
    await run({
      flaky: () => {
        calls += 1;
        return Effect.succeed({ kind: "retry", error: "boom" } satisfies Outcome);
      },
    }, Effect.gen(function*() {
      const r = yield* JobRunner;
      const { db } = yield* Database;
      const { jobId } = yield* r.enqueue({ kind: "flaky", name: "x", payload: {} });
      for (let i = 0; i < 3; i++) {
        yield* Effect.promise(() => db.update(jobs).set({ nextAttemptAt: new Date(0).toISOString() }).where(eq(jobs.id, jobId)));
        yield* r.drainOnce();
      }
      const after = yield* r.get(jobId);
      expect(calls).toBe(3);
      expect(after?.job.status).toBe("failed");
      expect(after?.job.error).toBe("boom");
    }));
  });

  it("resumes a stale running job (fiber died with the last process)", async () => {
    await run({
      noop: () => Effect.succeed({ kind: "done" } satisfies Outcome),
    }, Effect.gen(function*() {
      const r = yield* JobRunner;
      const { db } = yield* Database;
      const { jobId } = yield* r.enqueue({ kind: "noop", name: "orphan", payload: {} });
      // Simulate a job orphaned mid-run (running with an expired updatedAt).
      const expired = new Date(Date.now() - 10_000).toISOString();
      yield* Effect.promise(() =>
        db.update(jobs).set({ status: "running", updatedAt: expired, nextAttemptAt: new Date(0).toISOString() })
          .where(eq(jobs.id, jobId))
      );
      const reaped = yield* r.reapStale();
      expect(reaped).toBe(1);
      yield* r.drainOnce();
      const after = yield* r.get(jobId);
      expect(after?.job.status).toBe("succeeded");
    }), { maxAttempts: 3, retryScheduleMs: [10], pollMs: 10_000, staleMs: 1_000 });
  });

  it("heartbeats an actively running job so a concurrent reaper never reaps it", async () => {
    let executions = 0;
    let reapedWhileRunning = 0;
    await run({
      slow_provision: () =>
        Effect.gen(function*() {
          executions += 1;
          yield* Effect.sleep("260 millis");
          return { kind: "done" } satisfies Outcome;
        }),
    }, Effect.gen(function*() {
      const r = yield* JobRunner;
      const { db } = yield* Database;
      const { jobId } = yield* r.enqueue({ kind: "slow_provision", name: "test12", payload: {} });
      // Age the pending row past staleMs to verify claim refreshes updatedAt too.
      const old = new Date(Date.now() - 5_000).toISOString();
      yield* Effect.promise(() =>
        db.update(jobs).set({ updatedAt: old }).where(eq(jobs.id, jobId))
      );

      // Start draining in the background, and repeatedly run reapStale() + drainOnce()
      // (simulating a second ECS task during a rolling deploy) while the job runs
      // longer than staleMs (120ms).
      const fiber = yield* Effect.forkChild(r.drainOnce());
      for (let i = 0; i < 4; i++) {
        yield* Effect.sleep("60 millis");
        reapedWhileRunning += yield* r.reapStale();
        yield* r.drainOnce();
      }
      yield* Fiber.await(fiber);

      const after = yield* r.get(jobId);
      expect(reapedWhileRunning).toBe(0);
      expect(executions).toBe(1);
      expect(after?.job.status).toBe("succeeded");
    }), { maxAttempts: 3, retryScheduleMs: [10], pollMs: 10_000, staleMs: 120, heartbeatMs: 30 });
  });

  it("resumes teardown_app from the first incomplete resource step after a transient failure", async () => {
    const executed: Array<TeardownStepId> = [];
    let failD1Once = true;

    const fakeScaffold = Scaffold.of({
      requirements: () => Effect.die("unused"),
      create: () => Effect.die("unused"),
      createTracked: () => Effect.die("unused"),
      deployPreview: () => Effect.die("unused"),
      deployApp: () => Effect.die("unused"),
      prepareRemove: (name, opts) => Effect.succeed({
        name,
        isPreview: false,
        previewOf: null,
        deleteRepo: opts?.deleteRepo === true,
      }),
      remove: () => Effect.die("unused"),
      removeTracked: (name, opts, checkpoint) =>
        Effect.gen(function*() {
          const allSteps: ReadonlyArray<TeardownStepId> = opts?.deleteRepo
            ? ["previews", "casdoor", "worker", "d1", "r2", "github", "registry"]
            : ["previews", "casdoor", "worker", "d1", "r2", "registry"];
          for (const step of allSteps) {
            if (checkpoint?.isDone(step)) continue;
            if (checkpoint !== undefined) yield* checkpoint.onStart(step);
            executed.push(step);
            if (step === "d1" && failD1Once) {
              failD1Once = false;
              return yield* Effect.fail(new ScaffoldError(502, "Cloudflare D1 temporary outage"));
            }
            if (checkpoint !== undefined) yield* checkpoint.onDone(step, `${step} ok`);
          }
          return {
            name,
            deleted: true as const,
            workerDeleted: true,
            d1Deleted: true,
            r2Deleted: false,
            repoDeleted: opts?.deleteRepo === true,
          };
        }),
    });

    const handler = await Effect.runPromise(
      teardownAppHandler.pipe(Effect.provideService(Scaffold, fakeScaffold)),
    );

    await run({ teardown_app: handler }, Effect.gen(function*() {
      const r = yield* JobRunner;
      const { db } = yield* Database;
      const { jobId } = yield* r.enqueue({
        kind: "teardown_app",
        name: "billing",
        payload: { name: "billing", deleteRepo: true, isPreview: false },
        steps: teardownStepPlan({ isPreview: false, deleteRepo: true }),
      });

      // Attempt 1: completes previews, casdoor, worker, then fails transiently on d1.
      yield* r.drainOnce();
      const mid = yield* r.get(jobId);
      expect(mid?.job.status).toBe("pending");
      expect(mid?.job.error).toContain("Cloudflare D1 temporary outage");
      expect(mid?.steps.find((s) => s.stepId === "worker")?.state).toBe("done");
      expect(mid?.steps.find((s) => s.stepId === "d1")?.state).toBe("failed");

      // Make the retry immediately due and resume.
      yield* Effect.promise(() =>
        db.update(jobs).set({ nextAttemptAt: new Date(0).toISOString() }).where(eq(jobs.id, jobId))
      );
      yield* r.drainOnce();

      const done = yield* r.get(jobId);
      expect(done?.job.status).toBe("succeeded");
      expect(done?.steps.every((s) => s.state === "done")).toBe(true);
      // previews/casdoor/worker ran only once; d1 retried and remaining steps finished.
      expect(executed).toEqual([
        "previews", "casdoor", "worker", "d1",
        "d1", "r2", "github", "registry",
      ]);
    }));
  });

  it("removes legacy POST /scaffold and runs DELETE /apps/:name asynchronously via JobRunner", async () => {
    const dbPath = tempDb();
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const server = yield* startControlPlane({
        port: 0,
        databasePath: dbPath,
        discoveryIntervalMs: 0,
        events: { pollMs: 50, maxAttempts: 3, retryScheduleMs: [50] },
      });

      // Legacy synchronous POST /scaffold is removed.
      const legacyScaffold = yield* Effect.promise(() =>
        fetch(`${server.url}/scaffold`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "legacy-app" }),
        })
      );
      expect(legacyScaffold.status).toBe(404);

      // Register a synthetic app directly so we can exercise durable DELETE /apps/:name.
      const registerRes = yield* Effect.promise(() =>
        fetch(`${server.url}/apps`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "demo-delete", url: "http://127.0.0.1:9/mcp" }),
        })
      );
      expect(registerRes.status).toBe(201);

      const delRes = yield* Effect.promise(() =>
        fetch(`${server.url}/apps/demo-delete`, { method: "DELETE" })
      );
      expect(delRes.status).toBe(202);
      const started = yield* Effect.promise(() => delRes.json() as Promise<{ jobId: string; name: string; status: string }>);
      expect(started.name).toBe("demo-delete");
      expect(started.jobId.length).toBeGreaterThan(0);

      // Poll GET /jobs/:jobId until the durable teardown completes.
      let finalJob: { status: string; kind: string; steps: ReadonlyArray<{ id: string; state: string }> } | undefined;
      for (let i = 0; i < 60; i++) {
        const res = yield* Effect.promise(() => fetch(`${server.url}/jobs/${encodeURIComponent(started.jobId)}`));
        expect(res.status).toBe(200);
        finalJob = yield* Effect.promise(() => res.json() as Promise<typeof finalJob>);
        if (finalJob?.status === "succeeded" || finalJob?.status === "failed" || finalJob?.status === "dead") break;
        yield* Effect.sleep("50 millis");
      }
      expect(finalJob?.kind).toBe("teardown_app");
      expect(finalJob?.status).toBe("succeeded");
      expect(finalJob?.steps.find((s) => s.id === "registry")?.state).toBe("done");

      // App is gone from registry.
      const appsRes = yield* Effect.promise(() => fetch(`${server.url}/apps`));
      const appsBody = yield* Effect.promise(() => appsRes.json() as Promise<{ apps: ReadonlyArray<{ name: string }> }>);
      expect(appsBody.apps.some((app) => app.name === "demo-delete")).toBe(false);
    })));
  });
});
