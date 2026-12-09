/** Deploy lifecycle for the trusted GitHub Actions reusable workflow. */
import { randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Discovery } from "../discovery/index.ts";
import { SecretsProvider } from "../integrations/secrets.ts";
import { r2BucketName } from "../scaffold/template.ts";
import { previewNameForPr } from "../previews/webhook.ts";
import { notifyPreviewLive, notifyPreviewTornDown } from "../previews/pr-comment.ts";
import { Registry } from "../registry/index.ts";
import { GitProvider } from "../scaffold/git-provider.ts";
import {
  createM2mClient,
  createOidcClient,
  deleteM2mClient,
  deleteOidcClient,
  type CasdoorAdminOptions,
} from "../scaffold/casdoor.ts";
import { Database } from "../store/database.ts";
import { jobs, jobSteps } from "../store/schema.ts";
import { telemetryEnvForApp } from "../telemetry/tokens.ts";
import {
  GitHubOidcError,
  makeGitHubOidcVerifier,
  type GitHubOidcConfig,
  type VerifiedGitHubOidcClaims,
} from "./github-oidc.ts";
import { deployTokenBroker } from "./cloudflare-token.ts";
import { decodeAlchemyState } from "./local-state.ts";
import { makeDeployStateStore } from "./state-store.ts";

export interface DeployRoutesOptions {
  readonly oidc: GitHubOidcConfig;
  readonly cloudflare?: {
    readonly accountId: string;
    readonly domain: string;
    readonly zoneId?: string | undefined;
    readonly dispatchNamespace?: string | undefined;
  } | undefined;
  readonly casdoor?: (CasdoorAdminOptions & {
    readonly platformAudience: string;
  }) | undefined;
  readonly telemetry?: {
    readonly baseUrl: string;
    readonly signingSecret: string;
  } | undefined;
  /** Public GUI origin (e.g. `https://platform.vibevarium.com`) used for links in PR preview comments. */
  readonly dashboardBaseUrl?: string | undefined;
}

const BeginDeployBody = Schema.Struct({
  mode: Schema.Literals(["push", "preview", "teardown"]),
  prNumber: Schema.optional(Schema.Number),
  commitMessage: Schema.optional(Schema.String),
  pusher: Schema.optional(Schema.String),
});

const CompleteDeployBody = Schema.Struct({
  deployId: Schema.String,
  mode: Schema.Literals(["push", "preview", "teardown"]),
  targetName: Schema.String,
  prNumber: Schema.optional(Schema.Number),
  status: Schema.Literals(["succeeded", "failed"]),
  error: Schema.optional(Schema.String),
  alchemyState: Schema.optional(Schema.String),
});

const newJobId = () => randomBytes(9).toString("base64url");

const resolveTargetName = (
  claims: VerifiedGitHubOidcClaims,
  mode: "push" | "preview" | "teardown",
  prNumber: number | undefined,
): string | undefined => {
  if (mode === "push") {
    return claims.eventName === "push" && claims.ref === "refs/heads/main" ? claims.repoName : undefined;
  }
  if (claims.eventName !== "pull_request" || prNumber === undefined || !Number.isSafeInteger(prNumber) || prNumber <= 0) return undefined;
  const prRef = `refs/pull/${prNumber}/merge`;
  if (claims.ref !== prRef && (mode !== "teardown" || claims.ref !== "refs/heads/main")) return undefined;
  return previewNameForPr(claims.repoName, prNumber);
};

export const deployRoutes = (options: DeployRoutesOptions) =>
  HttpRouter.use((router) =>
    Effect.gen(function*() {
      const { db } = yield* Database;
      const registry = yield* Registry;
      const discovery = yield* Discovery;
      const secrets = yield* SecretsProvider;
      const git = Option.getOrUndefined(yield* Effect.serviceOption(GitProvider));
      const dashboardBaseUrl = options.dashboardBaseUrl?.replace(/\/+$/, "");
      const getTokenBroker = deployTokenBroker(options.cloudflare).pipe(Effect.provideService(SecretsProvider, secrets));
      const verifyOidc = makeGitHubOidcVerifier(options.oidc);

      const encryptionKey = yield* secrets.resolve("SESSION_ENCRYPTION_KEY").pipe(
        Effect.flatMap((key) => Option.isSome(key) ? Effect.succeed(key) : secrets.resolve("CONNECTIONS_TOKEN_ENCRYPTION_KEY")),
        Effect.map(Option.getOrUndefined),
      );
      const stateStore = makeDeployStateStore(db, encryptionKey);

      const requireOidc = Effect.gen(function*() {
        const request = yield* HttpServerRequest;
        const match = request.headers.authorization?.match(/^Bearer\s+(\S+)$/i);
        if (!match) {
          return yield* Effect.fail(new GitHubOidcError(401, "missing_oidc_token", "Expected Authorization: Bearer <github-oidc-jwt>"));
        }
        return yield* verifyOidc(match[1]!);
      });

      const getCasdoorProvisioner = Effect.gen(function*() {
        const [id, secret] = yield* Effect.all([
          secrets.resolve("CASDOOR_PROVISIONER_CLIENT_ID"),
          secrets.resolve("CASDOOR_PROVISIONER_CLIENT_SECRET"),
        ], { concurrency: "unbounded" });
        if (Option.isNone(id) || Option.isNone(secret) || !id.value || !secret.value) {
          return undefined;
        }
        return { clientId: id.value, clientSecret: secret.value };
      });

      const handleError = (error: unknown) =>
        error instanceof GitHubOidcError
          ? HttpServerResponse.json({ error: error.code, error_description: error.message }, { status: error.status }).pipe(
            Effect.orElseSucceed(() => HttpServerResponse.text("Internal error", { status: 500 })),
          )
          : Effect.succeed(HttpServerResponse.text("Internal error", { status: 500 }));

      yield* router.add(
        "POST",
        "/deploys/begin",
        Effect.gen(function*() {
          const claims = yield* requireOidc;
          const request = yield* HttpServerRequest;
          const rawBody = yield* request.json.pipe(Effect.catch(() => Effect.succeed(null)));
          const decoded = Schema.decodeUnknownResult(BeginDeployBody)(rawBody);
          if (Result.isFailure(decoded)) {
            return yield* HttpServerResponse.json(
              { error: "invalid_body", error_description: decoded.failure.message },
              { status: 400 },
            );
          }
          const body = decoded.success;
          const targetName = resolveTargetName(claims, body.mode, body.prNumber);
          if (targetName === undefined) {
            return yield* HttpServerResponse.json(
              { error: "deploy_event_mismatch" },
              { status: 403 },
            );
          }

          const parentOpt = yield* registry.get(claims.repoName);
          if (Option.isNone(parentOpt) || parentOpt.value.previewOf !== null ||
            parentOpt.value.repoUrl?.toLowerCase() !== `https://github.com/${claims.repository}`.toLowerCase()) {
            return yield* HttpServerResponse.json({ skip: true, reason: "unknown_app" }, { status: 200 });
          }
          const parentApp = parentOpt.value;

          const parentState = yield* stateStore.read(parentApp.name);
          if (parentState === undefined) {
            return yield* HttpServerResponse.json({ skip: true, reason: "legacy_app" });
          }
          if (body.mode === "push") {
            if (parentApp.settings?.autoPushDeploys === false) {
              return yield* HttpServerResponse.json({ skip: true, reason: "auto_push_deploys_disabled" }, { status: 200 });
            }
          } else if (body.mode === "preview") {
            if (parentApp.settings?.autoPreviewDeploys !== true) {
              return yield* HttpServerResponse.json({ skip: true, reason: "auto_preview_deploys_disabled" }, { status: 200 });
            }
          } else if (body.mode === "teardown") {
            const previewOpt = yield* registry.get(targetName);
            if (Option.isNone(previewOpt) || previewOpt.value.previewOf !== claims.repoName) {
              return yield* HttpServerResponse.json({ skip: true, reason: "preview_not_found" }, { status: 200 });
            }
          }

          const broker = yield* getTokenBroker;
          if (options.cloudflare === undefined || !broker || !encryptionKey) {
            return yield* Effect.fail(new GitHubOidcError(503, "deploys_not_configured", "Deploy token or state encryption is unavailable"));
          }

          const cloudflare = options.cloudflare;
          const appUrl = `https://${targetName}.${cloudflare.domain}`;
          // Record an in-progress job row so Deploy History / Previews immediately
          // show the live GitHub Actions deploy with a link to its logs.
          const deployId = newJobId();
          const now = new Date().toISOString();
          const jobKind = body.mode === "push"
            ? "deploy_app"
            : body.mode === "preview"
              ? "deploy_preview"
              : "teardown_preview";
          const payload: Record<string, unknown> = {
            appName: claims.repoName,
            ...(body.mode !== "push" ? { parentApp: claims.repoName, previewName: targetName, prNumber: body.prNumber } : {}),
            headSha: claims.sha,
            ref: claims.ref,
            repoFullName: claims.repository,
            runId: claims.runId,
            runAttempt: claims.runAttempt,
            mode: body.mode,
            runUrl: claims.runUrl,
            ...(body.commitMessage ? { commitMessage: body.commitMessage.split(/\r?\n/, 1)[0]?.trim() } : {}),
            ...(body.pusher || claims.actor ? { pusher: body.pusher ?? claims.actor } : {}),
            source: "github_actions_oidc",
          };
          const [lease] = yield* Effect.promise(() =>
            db.insert(jobs).values({
              id: deployId,
              kind: jobKind,
              name: targetName,
              payload,
              status: "running",
              attempts: "1",
              nextAttemptAt: now,
              createdAt: now,
              updatedAt: now,
            }).onConflictDoNothing().returning({ id: jobs.id })
          );
          if (!lease) {
            return yield* Effect.fail(new GitHubOidcError(409, "deploy_in_progress", "This target already has a deploy in progress"));
          }
          return yield* Effect.gen(function*() {
            const existingTarget = yield* registry.get(targetName);
            if (body.mode !== "push" && Option.isSome(existingTarget) &&
              (existingTarget.value.previewOf !== parentApp.name || existingTarget.value.previewPr !== String(body.prNumber))) {
              return yield* Effect.fail(new GitHubOidcError(409, "preview_name_collision", "Preview name is already in use"));
            }
            if (body.mode === "push" && Option.isNone(existingTarget)) {
              return yield* Effect.fail(new GitHubOidcError(409, "target_removed", "Deploy target was removed"));
            }
            const deployState = yield* stateStore.read(targetName);
            if (Option.isSome(existingTarget) && deployState === undefined) {
              return yield* Effect.fail(new GitHubOidcError(409, "missing_deploy_state", "This target has no GitHub Actions deployment state"));
            }
            if (body.mode === "push" && deployState?.alchemyState === undefined) {
              return yield* Effect.fail(new GitHubOidcError(409, "missing_alchemy_state", "Existing app requires an Alchemy snapshot"));
            }
            let oidcClientId = Option.isSome(existingTarget) ? existingTarget.value.oidcClientId ?? undefined : undefined;
            let m2mClientId = Option.isSome(existingTarget) ? existingTarget.value.m2mClientId ?? undefined : undefined;
            let oidcClientSecret = deployState?.oidcClientSecret;
            let m2mClientSecret = deployState?.m2mClientSecret;

            // First deploy of a PR preview: register its own Casdoor OIDC + M2M
            // clients on the backend so the runner never sees Casdoor provisioner creds.
            if (body.mode === "preview" && Option.isNone(existingTarget)) {
              if (options.casdoor === undefined) {
                return yield* Effect.fail(new GitHubOidcError(503, "casdoor_not_configured", "Casdoor is required for previews"));
              }
              const provisioner = yield* getCasdoorProvisioner;
              if (provisioner === undefined) {
                return yield* Effect.fail(new GitHubOidcError(503, "casdoor_not_configured", "Casdoor provisioner is required for previews"));
              }
              const oidc = yield* createOidcClient(options.casdoor, {
                name: `${targetName}.vibevarium`,
                callbackUrl: `${appUrl}/auth/callback`,
                logoutUrl: `${appUrl}/`,
              }).pipe(Effect.mapError((err) => new GitHubOidcError(502, "casdoor_error", err.message)));
              const m2m = yield* createM2mClient(options.casdoor, provisioner).pipe(
                Effect.tapError(() => deleteOidcClient(options.casdoor!, oidc.clientId, oidc.registrationAccessToken).pipe(Effect.ignore)),
                Effect.mapError((err) => new GitHubOidcError(502, "casdoor_error", err.message)),
              );
              oidcClientId = oidc.clientId;
              oidcClientSecret = oidc.clientSecret;
              m2mClientId = m2m.clientId;
              m2mClientSecret = m2m.clientSecret;

              // Register the preview row early so app_deploy_state & app_oidc_registrations FKs exist.
              yield* registry.register({
                name: targetName,
                url: `${appUrl}/mcp`,
                oidcClientId: oidc.clientId,
                previewOf: claims.repoName,
                previewPr: String(body.prNumber),
                repoUrl: parentApp.repoUrl ?? undefined,
              }, {
                m2mClientId: m2m.clientId,
                oidcRegistrationToken: oidc.registrationAccessToken,
              });
              yield* stateStore.upsert(targetName, {
                oidcClientSecret: oidc.clientSecret,
                m2mClientSecret: m2m.clientSecret,
                r2Enabled: parentState.r2Enabled,
              });
            }

            const token = yield* broker.mint(`vibevarium-${targetName}-${deployId}`);
            yield* Effect.promise(() => db.update(jobs).set({
              payload: { ...payload, cfTokenId: token.id },
              updatedAt: new Date().toISOString(),
            }).where(eq(jobs.id, deployId)));
            if (body.mode === "push") {
              yield* Effect.promise(() =>
                db.insert(jobSteps).values([
                  { jobId: deployId, stepId: "build", label: "Build in GitHub Actions", ordinal: "0", state: "done", updatedAt: now },
                  { jobId: deployId, stepId: "deploy", label: "Deploy (Cloudflare)", ordinal: "1", state: "running", updatedAt: now },
                  { jobId: deployId, stepId: "discover", label: "Discover MCP tools", ordinal: "2", state: "pending", updatedAt: now },
                ])
              );
            }

            const keyVersion = Option.isSome(existingTarget) ? existingTarget.value.telemetryKeyVersion : 1;
            const telemetryEnv = options.telemetry === undefined
              ? {}
              : telemetryEnvForApp({
                controlPlaneBaseUrl: options.telemetry.baseUrl,
                signingSecret: options.telemetry.signingSecret,
                app: targetName,
                keyVersion,
              });
            const env: Record<string, string> = {
              CLOUDFLARE_API_TOKEN: token.value,
              ...((deployState?.r2Enabled ?? parentState.r2Enabled) ? { R2_BUCKET_NAME: r2BucketName(targetName) } : {}),
              CLOUDFLARE_ACCOUNT_ID: cloudflare.accountId,
              ...(cloudflare.zoneId ? { CLOUDFLARE_ZONE_ID: cloudflare.zoneId } : {}),
              ...(cloudflare.dispatchNamespace
                ? {
                    CLOUDFLARE_DISPATCH_NAMESPACE: cloudflare.dispatchNamespace,
                    VIBEVARIUM_EDGE_MODE: "on",
                    TERRARIUM_EDGE_MODE: "on",
                  }
                : {}),
              STACK_NAME: `vibevarium-${targetName}`,
              WORKER_NAME: targetName,
              D1_DATABASE_NAME: `${targetName}-data`,
              APP_HOSTNAME: `${targetName}.${cloudflare.domain}`,
              VIBEVARIUM_AUDIENCE: `${targetName}.${cloudflare.domain}`,
              VIBEVARIUM_PLATFORM_AUDIENCE: options.casdoor?.platformAudience ?? `https://api.${cloudflare.domain}/mcp`,
              ...(options.casdoor ? { VIBEVARIUM_ISSUER: options.casdoor.issuer } : {}),
              ...(oidcClientId ? { VIBEVARIUM_CLIENT_ID: oidcClientId } : {}),
              ...(oidcClientSecret ? { VIBEVARIUM_CLIENT_SECRET: oidcClientSecret } : {}),
              ...(m2mClientId ? { VIBEVARIUM_M2M_CLIENT_ID: m2mClientId } : {}),
              ...(m2mClientSecret ? { VIBEVARIUM_M2M_CLIENT_SECRET: m2mClientSecret } : {}),
              // Legacy TERRARIUM_* transition aliases for previously provisioned app repos.
              TERRARIUM_AUDIENCE: `${targetName}.${cloudflare.domain}`,
              TERRARIUM_PLATFORM_AUDIENCE: options.casdoor?.platformAudience ?? `https://api.${cloudflare.domain}/mcp`,
              ...(options.casdoor ? { TERRARIUM_ISSUER: options.casdoor.issuer } : {}),
              ...(oidcClientId ? { TERRARIUM_CLIENT_ID: oidcClientId } : {}),
              ...(oidcClientSecret ? { TERRARIUM_CLIENT_SECRET: oidcClientSecret } : {}),
              ...(m2mClientId ? { TERRARIUM_M2M_CLIENT_ID: m2mClientId } : {}),
              ...(m2mClientSecret ? { TERRARIUM_M2M_CLIENT_SECRET: m2mClientSecret } : {}),
              ...telemetryEnv,
            };

            return yield* HttpServerResponse.json({
              skip: false,
              deployId,
              targetName,
              appUrl,
              runUrl: claims.runUrl,
              env,
              alchemyState: deployState?.alchemyState ?? null,
            }, { headers: { "cache-control": "no-store" } });
          }).pipe(Effect.onExit((exit) => Exit.isFailure(exit)
            ? Effect.promise(() => db.update(jobs).set({
              status: "failed",
              error: "GitHub Actions could not start deployment. See GitHub Actions logs.",
              updatedAt: new Date().toISOString(),
            }).where(eq(jobs.id, deployId))).pipe(Effect.asVoid)
            : Effect.void));
        }).pipe(Effect.catch(handleError)),
      );

      yield* router.add(
        "POST",
        "/deploys/complete",
        Effect.gen(function*() {
          const claims = yield* requireOidc;
          const request = yield* HttpServerRequest;
          const rawBody = yield* request.json.pipe(Effect.catch(() => Effect.succeed(null)));
          const decoded = Schema.decodeUnknownResult(CompleteDeployBody)(rawBody);
          if (Result.isFailure(decoded)) {
            return yield* HttpServerResponse.json(
              { error: "invalid_body", error_description: decoded.failure.message },
              { status: 400 },
            );
          }
          const body = decoded.success;
          const expectedTarget = resolveTargetName(claims, body.mode, body.prNumber);
          if (expectedTarget === undefined || expectedTarget !== body.targetName) {
            return yield* HttpServerResponse.json(
              { error: "target_mismatch", error_description: "targetName does not match the OIDC token repository" },
              { status: 403 },
            );
          }

          const [job] = yield* Effect.promise(() => db.select().from(jobs).where(and(
            eq(jobs.id, body.deployId), eq(jobs.name, body.targetName),
          )));
          if (job?.payload.source !== "github_actions_oidc" ||
            job.payload.repoFullName !== claims.repository || job.payload.runId !== claims.runId ||
            job.payload.runAttempt !== claims.runAttempt || job.payload.headSha !== claims.sha ||
            job.payload.mode !== body.mode || job.payload.prNumber !== body.prNumber) {
            return yield* Effect.fail(new GitHubOidcError(403, "deploy_job_mismatch", "Deploy job does not belong to this run"));
          }
          if (job.status !== "running") {
            return yield* HttpServerResponse.json({ ok: true, status: job.status, targetName: body.targetName });
          }

          if (body.alchemyState !== undefined) {
            yield* Effect.try({
              try: () => {
                if (body.alchemyState!.length > 4_000_000) throw new Error("Snapshot exceeds size limit");
                if (Object.keys(decodeAlchemyState(body.alchemyState!)).length === 0) throw new Error("Empty snapshot");
              },
              catch: () => new GitHubOidcError(400, "invalid_alchemy_state", "Invalid deploy state snapshot"),
            });
            if (body.mode !== "teardown" || body.status === "failed") {
              yield* stateStore.upsert(body.targetName, { alchemyState: body.alchemyState });
            }
          } else if (body.status === "succeeded" && body.mode !== "teardown") {
            return yield* Effect.fail(new GitHubOidcError(400, "missing_alchemy_state", "Successful deploy requires an Alchemy snapshot"));
          }

          const broker = yield* getTokenBroker;
          if (broker && typeof job.payload.cfTokenId === "string") {
            yield* broker.revoke(job.payload.cfTokenId).pipe(
              Effect.tapError(() => Effect.logWarning(`Deploy token revocation failed for ${job.id}; token expires automatically`)),
              Effect.ignore,
            );
          }
          const now = new Date().toISOString();

          if (body.status === "failed") {
            yield* Effect.promise(() =>
              db.update(jobs)
                .set({ status: "failed", error: body.error ?? "GitHub Actions deploy failed", updatedAt: now })
                .where(eq(jobs.id, body.deployId))
            );
            yield* Effect.promise(() =>
              db.update(jobSteps)
                .set({ state: "failed", detail: body.error ?? "Deploy failed", updatedAt: now })
                .where(and(eq(jobSteps.jobId, body.deployId), eq(jobSteps.state, "running")))
            );
            return yield* HttpServerResponse.json({ ok: true, status: "failed", targetName: body.targetName });
          }

          if (body.mode === "teardown") {
            const existing = yield* registry.get(body.targetName);
            if (Option.isSome(existing) && existing.value.previewOf === claims.repoName) {
              if (options.casdoor !== undefined) {
                const { oidcClientId, m2mClientId } = existing.value;
                if (m2mClientId !== null) {
                  const provisioner = yield* getCasdoorProvisioner;
                  if (provisioner === undefined) {
                    return yield* Effect.fail(new GitHubOidcError(503, "casdoor_not_configured", "Casdoor provisioner is required for teardown"));
                  }
                  yield* deleteM2mClient(options.casdoor, provisioner, m2mClientId).pipe(
                    Effect.mapError((err) => new GitHubOidcError(502, "casdoor_error", err.message)),
                  );
                  yield* registry.clearM2mClient(body.targetName, m2mClientId);
                }
                const regToken = yield* registry.oidcRegistrationToken(body.targetName);
                if (oidcClientId !== null && regToken !== undefined) {
                  yield* deleteOidcClient(options.casdoor, oidcClientId, regToken).pipe(Effect.mapError((err) => new GitHubOidcError(502, "casdoor_error", err.message)));
                }
              }
              yield* registry.remove(body.targetName);
            }
            yield* Effect.promise(() =>
              db.update(jobs)
                .set({ status: "succeeded", result: { previewName: body.targetName, deleted: true }, updatedAt: now })
                .where(eq(jobs.id, body.deployId))
            );
            if (body.prNumber !== undefined) {
              yield* notifyPreviewTornDown({
                repo: claims.repoName,
                prNumber: body.prNumber,
                previewName: body.targetName,
                parentApp: claims.repoName,
                dashboardUrl: dashboardBaseUrl === undefined ? undefined : `${dashboardBaseUrl}/apps/${claims.repoName}`,
              }, git);
            }
            return yield* HttpServerResponse.json({ ok: true, status: "succeeded", targetName: body.targetName, deleted: true });
          }

          const domain = options.cloudflare?.domain ?? "vibevarium.local";
          const appUrl = `https://${body.targetName}.${domain}`;
          const registered = yield* registry.get(body.targetName);
          if (Option.isNone(registered)) {
            return yield* Effect.fail(new GitHubOidcError(409, "target_removed", "Deploy target was removed"));
          }
          yield* discovery.discoverApp(registered.value).pipe(Effect.ignore);

          yield* Effect.promise(() =>
            db.update(jobSteps)
              .set({ state: "done", updatedAt: now })
              .where(eq(jobSteps.jobId, body.deployId))
          );
          yield* Effect.promise(() =>
            db.update(jobs)
              .set({
                status: "succeeded",
                result: { name: body.targetName, url: appUrl, headSha: claims.sha, runUrl: claims.runUrl },
                updatedAt: now,
              })
              .where(eq(jobs.id, body.deployId))
          );

          if (body.mode === "preview" && body.prNumber !== undefined) {
            yield* notifyPreviewLive({
              repo: claims.repoName,
              prNumber: body.prNumber,
              previewName: body.targetName,
              parentApp: claims.repoName,
              url: appUrl,
              headSha: claims.sha,
              dashboardUrl: dashboardBaseUrl === undefined ? undefined : `${dashboardBaseUrl}/apps/${claims.repoName}`,
              runUrl: claims.runUrl,
            }, git);
          }

          return yield* HttpServerResponse.json({ ok: true, status: "succeeded", targetName: body.targetName, url: appUrl });
        }).pipe(Effect.catch(handleError)),
      );
    }),
  );
