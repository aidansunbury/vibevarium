import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { McpServer } from "effect/ai";
import { mkdir, rm, symlink } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AccessSync } from "../access-sync/index.ts";
import { deployTokenBroker } from "../deploys/cloudflare-token.ts";
import { readAlchemyState, restoreAlchemyState } from "../deploys/local-state.ts";
import { makeDeployStateStore } from "../deploys/state-store.ts";
import { Database } from "../store/database.ts";
import { Directory, Discovery, type DirectoryTool } from "../discovery/index.ts";
import { AppProxy } from "../gateway/proxy.ts";
import { syncGatewayTools } from "../gateway/tools.ts";
import { SecretsProvider } from "../integrations/secrets.ts";
import { Registry, type AppRegistration } from "../registry/index.ts";
import { attempt, asScaffoldError, ScaffoldError } from "./errors.ts";
import { createM2mClient, createOidcClient, deleteM2mClient, deleteOidcClient } from "./casdoor.ts";
import { GitProvider, LocalGitProvider, type GitRepo } from "./git-provider.ts";
import { GitHubAppProvider } from "./github-app-provider.ts";
import { CloudflareDeployer, type CloudflareDeployment } from "./cloudflare-deployer.ts";
import { materializeCloudflareTemplate } from "./template.ts";
import { allocatePort, AppProcesses, waitForHealth } from "./processes.ts";
import { isReservedAppName, RESERVED_APP_NAME } from "../reserved.ts";
import { telemetryEnvForApp } from "../telemetry/tokens.ts";

export interface ScaffoldRemoveOptions {
  /** When true (and the app is not a PR preview), also delete its source repository. Defaults to false. */
  readonly deleteRepo?: boolean | undefined;
}

export type TeardownStepId =
  | "previews"
  | "casdoor"
  | "worker"
  | "d1"
  | "r2"
  | "github"
  | "registry";

export interface TeardownCheckpoint {
  readonly isDone: (step: TeardownStepId) => boolean;
  readonly onStart: (step: TeardownStepId) => Effect.Effect<void>;
  readonly onDone: (step: TeardownStepId, detail?: string) => Effect.Effect<void>;
  readonly onSkip?: (step: TeardownStepId, detail?: string) => Effect.Effect<void>;
}

export interface ScaffoldRemovePlan {
  readonly name: string;
  readonly isPreview: boolean;
  readonly previewOf: string | null;
  readonly deleteRepo: boolean;
}

export interface ScaffoldRemoveResult {
  readonly name: string;
  readonly deleted: true;
  readonly repoDeleted: boolean;
  readonly repoKept?: string | undefined;
  readonly workerDeleted?: boolean | undefined;
  readonly d1Deleted?: boolean | undefined;
  readonly r2Deleted?: boolean | undefined;
  readonly customDomainsDeleted?: number | undefined;
  readonly previewsDeleted?: ReadonlyArray<string> | undefined;
  readonly warnings?: ReadonlyArray<string> | undefined;
}

const repoNameFromUrl = (repoUrl: string | null | undefined, fallback: string): string => {
  if (!repoUrl) return fallback;
  try {
    const parsed = new URL(repoUrl);
    const segments = parsed.pathname.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter(Boolean);
    const last = segments.at(-1);
    return last && last.length > 0 ? last : fallback;
  } catch {
    return fallback;
  }
};
const defaultWorkspaceRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** `control` is the platform's reserved control-surface alias — never an app name. */
const notReserved = Schema.makeFilter((name: string) =>
  isReservedAppName(name)
    ? `"${RESERVED_APP_NAME}" is reserved for the platform control surface and cannot be an app name`
    : undefined
);

export const ScaffoldInput = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(dnsLabel), notReserved),
  /**
   * Preview lineage (docs/previews-and-acl.md): when set, this app is a PR
   * preview of the named parent app — its own Worker/D1/hostname/OIDC client,
   * torn down wholesale on PR close. Cloudflare-only for now.
   */
  previewOf: Schema.optional(Schema.String.check(Schema.isPattern(dnsLabel))),
  previewPr: Schema.optional(Schema.String),
});

export interface ScaffoldOptions {
  readonly issuer?: string | undefined;
  readonly appsRoot?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly startupTimeoutMs?: number | undefined;
  readonly mode?: "local" | "cloudflare" | undefined;
  readonly cloudflare?: {
    readonly accountId: string;
    readonly alchemyHome: string;
    readonly workersSubdomain: string;
    /** Base domain app hostnames hang off of, e.g. `vibevarium.com`. */
    readonly domain: string;
    /** Workers for Platforms Dispatch Namespace for user Workers (e.g. `vibevarium-apps`). */
    readonly dispatchNamespace?: string | undefined;
    readonly zoneId: string;
  } | undefined;
  /** Casdoor DCR config for auto-registering each app's OIDC client. */
  readonly casdoor?: {
    readonly issuer: string;
    /** Organization dynamically-registered clients land in (default `vibevarium`). */
    readonly organization: string;
    /** The platform audience every app also accepts (Option B′). */
    readonly platformAudience: string;
  } | undefined;
  readonly githubActions?: { readonly workflowRef: string; readonly audience: string };
  readonly telemetry?: {
    readonly baseUrl: string;
    readonly signingSecret: string;
  } | undefined;
  readonly github?: {
    readonly appId: string;
    /** Path to a PEM file on disk (env mode). */
    readonly privateKeyPath?: string | undefined;
    /** Inline PEM contents (secrets mode). Exactly one of the two is set. */
    readonly privateKey?: string | undefined;
    readonly installationId: number;
    readonly org: string;
  } | undefined;
}

export interface ScaffoldResult {
  readonly name: string;
  readonly url: string;
  readonly audience: string;
  readonly repoUrl: string;
  readonly processId: number;
  readonly hostname?: string | undefined;
  readonly deployment?: CloudflareDeployment | undefined;
  readonly directoryEntry: {
    readonly app: AppRegistration;
    readonly tools: ReadonlyArray<DirectoryTool>;
  };
}

export interface ScaffoldRequirement {
  readonly id: "registry" | "repository" | "domain";
  readonly label: string;
  readonly available: boolean;
  readonly detail: string;
}

export interface ScaffoldRequirements {
  readonly available: boolean;
  readonly checks: ReadonlyArray<ScaffoldRequirement>;
}

const generatedFiles = (name: string, description?: string): Readonly<Record<string, string>> => ({
  "package.json": `${JSON.stringify({
    name: `@vibevarium-app/${name}`,
    ...(description ? { description } : {}),
    version: "0.0.1",
    private: true,
    type: "module",
    scripts: { start: "tsx src/main.ts" },
    dependencies: { "@vibevarium/template": "workspace:*" },
    devDependencies: { tsx: "^4.23.15" },
  }, null, 2)}\n`,
  "src/main.ts": `import { runTicketsServer } from "@vibevarium/template/server";\n\nrunTicketsServer();\n`,
  "README.md": `# ${name}\n\n${description ? `${description}\n\n` : ""}Generated by the Vibevarium scaffold spike. This wrapper intentionally shares the workspace template rather than forking it.\n`,
  ".gitignore": "node_modules/\napp.log\napp.pid\n",
});

const linkWorkspaceTemplate = (workspaceRoot: string, repo: GitRepo) =>
  attempt(async () => {
    const link = join(repo.directory, "node_modules", "@vibevarium", "template");
    await mkdir(dirname(link), { recursive: true });
    await symlink(relative(dirname(link), join(workspaceRoot, "packages", "template")), link, "dir");
  });

export class Scaffold extends Context.Service<Scaffold, {
  /** Verify names before a job is accepted; performs no writes. */
  readonly requirements: (name: string) => Effect.Effect<ScaffoldRequirements, ScaffoldError>;
  readonly create: (
    name: string,
    preview?: { readonly previewOf: string; readonly previewPr: string },
    /** The creator's sub (from CurrentActor at the gated route) — seeded as the app's ACL admin. */
    actorSub?: string,
  ) => Effect.Effect<ScaffoldResult, ScaffoldError>;
  /**
   * Provision with phase callbacks. The job runner uses this to persist honest
   * progress and to resume after a process restart or a partially-created repo.
   */
  readonly createTracked: (
    name: string,
    preview: { readonly previewOf: string; readonly previewPr: string } | undefined,
    actorSub: string | undefined,
    phase: (stepId: "repo" | "oidc" | "deploy" | "router" | "directory", detail?: string) => Effect.Effect<void>,
    features?: ReadonlyArray<string>,
    description?: string,
  ) => Effect.Effect<ScaffoldResult, ScaffoldError>;
  /** Deploy or update a PR preview directly from the parent app's GitHub ref. */
  readonly deployPreview: (input: {
    readonly parentApp: string;
    readonly previewName: string;
    readonly prNumber: number;
    readonly headSha: string;
  }) => Effect.Effect<ScaffoldResult, ScaffoldError>;
  /** Redeploy an existing registered app from a specific git commit SHA (push auto-deploy). */
  readonly deployApp: (input: {
    readonly appName: string;
    readonly headSha: string;
    readonly onPhase?: (phase: "checkout" | "deploy" | "discover", detail?: string) => Effect.Effect<void>;
  }) => Effect.Effect<ScaffoldResult, ScaffoldError>;
  /** Validate a teardown request before enqueueing a durable teardown job. */
  readonly prepareRemove: (
    name: string,
    options?: ScaffoldRemoveOptions,
  ) => Effect.Effect<ScaffoldRemovePlan, ScaffoldError>;
  /**
   * Tear down an app with per-resource checkpoints so a restarted JobRunner
   * resumes from the first incomplete resource across previews, Casdoor,
   * Cloudflare (Worker, D1, R2), GitHub, and the registry.
   */
  readonly removeTracked: (
    name: string,
    options?: ScaffoldRemoveOptions,
    checkpoint?: TeardownCheckpoint,
  ) => Effect.Effect<ScaffoldRemoveResult, ScaffoldError>;
  readonly remove: (
    name: string,
    options?: ScaffoldRemoveOptions,
  ) => Effect.Effect<ScaffoldRemoveResult, ScaffoldError>;
}>()("@vibevarium/control-plane/scaffold/Scaffold") {
  static readonly layer = (options: ScaffoldOptions = {}) =>
    Layer.effect(Scaffold)(Effect.gen(function*() {
      const registry = yield* Registry;
      const directory = yield* Directory;
      const discovery = yield* Discovery;
      const proxy = yield* AppProxy;
      const mcpServer = yield* McpServer.McpServer;
      const git = yield* GitProvider;
      const secrets = yield* SecretsProvider;
      const databaseOpt = yield* Effect.serviceOption(Database);
      const deployEncKey = yield* secrets.resolve("SESSION_ENCRYPTION_KEY").pipe(
        Effect.flatMap((key) => Option.isSome(key) ? Effect.succeed(key) : secrets.resolve("CONNECTIONS_TOKEN_ENCRYPTION_KEY")),
        Effect.map(Option.getOrUndefined),
      );
      const deployStateStore = Option.isSome(databaseOpt)
        ? makeDeployStateStore(databaseOpt.value.db, deployEncKey)
        : undefined;
      const getProvisioner = Effect.gen(function*() {
        const [id, secret] = yield* Effect.all([
          secrets.resolve("CASDOOR_PROVISIONER_CLIENT_ID"),
          secrets.resolve("CASDOOR_PROVISIONER_CLIENT_SECRET"),
        ], { concurrency: "unbounded" });
        if (Option.isNone(id) || Option.isNone(secret) || !id.value || !secret.value) {
          return yield* Effect.fail(new ScaffoldError(503, "Casdoor provisioning credentials are missing. Run the Casdoor bootstrap script."));
        }
        return { clientId: id.value, clientSecret: secret.value };
      });
      const processes = yield* Effect.acquireRelease(
        Effect.sync(() => new AppProcesses()),
        (apps) => Effect.promise(() => apps.stopAll()),
      );
      const workspaceRoot = options.workspaceRoot ?? defaultWorkspaceRoot;
      const appsRoot = options.appsRoot ?? join(workspaceRoot, "apps");
      const startupTimeoutMs = options.startupTimeoutMs ?? 20_000;
      const mode = options.mode ?? (options.cloudflare === undefined ? "local" : "cloudflare");
      const templateRoot = join(workspaceRoot, "templates", "app");
      const deployer = options.cloudflare === undefined
        ? undefined
        : new CloudflareDeployer({
            ...options.cloudflare,
            templateRoot,
            telemetry: options.telemetry,
          });

      const reservedSubdomains = new Set(["api", "auth", "platform", "www", "router", "registry", "control"]);

      const requirements = Effect.fnUntraced(function*(name: string) {
        if (!dnsLabel.test(name)) {
          return yield* Effect.fail(new ScaffoldError(400, "Invalid DNS-label-safe app name"));
        }
        const registered = Option.isSome(yield* registry.get(name));
        const repositoryExists = git.repoExists === undefined ? false : yield* git.repoExists(name);
        const hostname = options.cloudflare === undefined ? undefined : `${name}.${options.cloudflare.domain}`;
        const usesWildcardEdge = options.cloudflare?.dispatchNamespace !== undefined;
        const reserved = reservedSubdomains.has(name);
        const domainExists = hostname === undefined || usesWildcardEdge
          ? false
          : yield* Effect.tryPromise({
              try: async () => {
                const response = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=A`, {
                  headers: { accept: "application/dns-json" },
                  signal: AbortSignal.timeout(5_000),
                });
                if (!response.ok) throw new Error(`DNS lookup returned HTTP ${response.status}`);
                const body = await response.json() as { Answer?: ReadonlyArray<unknown> };
                return (body.Answer?.length ?? 0) > 0;
              },
              catch: (cause) => new ScaffoldError(502, `Could not verify ${hostname}: ${String(cause)}`),
            });
        const domainAvailable = !reserved && !domainExists;
        const checks: ReadonlyArray<ScaffoldRequirement> = [
          {
            id: "registry",
            label: "App name",
            available: !registered,
            detail: registered ? `App “${name}” is already registered` : `App name “${name}” is available`,
          },
          {
            id: "repository",
            label: "Repository",
            available: !repositoryExists,
            detail: repositoryExists
              ? `Repository already exists: https://github.com/${options.github?.org ?? ""}/${name}`
              : `Repository name “${name}” is available`,
          },
          {
            id: "domain",
            label: "Domain",
            available: domainAvailable,
            detail: hostname === undefined
              ? "Custom domain is not used by this target"
              : reserved
              ? `Reserved platform hostname: ${hostname}`
              : usesWildcardEdge
              ? `Routed via Edge Gateway: ${hostname}`
              : domainExists ? `Domain already resolves: ${hostname}` : `Domain is available: ${hostname}`,
          },
        ];
        return { available: checks.every((check) => check.available), checks } satisfies ScaffoldRequirements;
      });

      const register = Effect.fnUntraced(function*(
        name: string,
        url: string,
        oidcClientId?: string,
        preview?: { readonly previewOf: string; readonly previewPr: string },
        actorSub?: string,
        identity?: { readonly m2mClientId: string; readonly oidcRegistrationToken: string },
        repoUrl?: string,
        cloudflareResources?: { readonly d1DatabaseId?: string | undefined; readonly r2BucketName?: string | undefined },
        description?: string,
      ) {
        const app = yield* registry.register({
          name,
          url,
          ...(oidcClientId === undefined ? {} : { oidcClientId }),
          ...(preview === undefined
            ? {}
            : { previewOf: preview.previewOf, previewPr: preview.previewPr }),
          ...(repoUrl === undefined ? {} : { repoUrl }),
          ...(description === undefined ? {} : { description }),
          ...(cloudflareResources?.d1DatabaseId === undefined ? {} : { d1DatabaseId: cloudflareResources.d1DatabaseId }),
          ...(cloudflareResources?.r2BucketName === undefined ? {} : { r2BucketName: cloudflareResources.r2BucketName }),
        }, identity, actorSub);
        const discovered = yield* discovery.discoverApp(app);
        yield* syncGatewayTools.pipe(
          Effect.provideService(McpServer.McpServer, mcpServer),
          Effect.provideService(Directory, directory),
          Effect.provideService(AppProxy, proxy),
        );
        const current = yield* registry.get(name);
        const tools = (yield* directory.list()).filter((tool) => tool.appName === name);
        return {
          app: Option.getOrElse(current, () => app),
          tools,
          discoveryWarning: discovered.status === "down"
            ? `${discovered.error._tag}: ${discovered.error.message}`
            : undefined,
        };
      });

      const createLocal = Effect.fnUntraced(function*(
        name: string,
        preview?: { readonly previewOf: string; readonly previewPr: string },
        actorSub?: string,
        description?: string,
      ) {
        if (options.issuer === undefined || options.issuer.length === 0) {
          return yield* Effect.fail(new ScaffoldError(
            503,
            "Local scaffolding requires VIBEVARIUM_ISSUER so the generated app can verify OIDC tokens",
          ));
        }
        const audience = `${name}.vibevarium.local`;
        const port = yield* attempt(() => allocatePort());
        const repo = yield* git.createRepo(name, generatedFiles(name, description), description);
        yield* linkWorkspaceTemplate(workspaceRoot, repo);
        const localTelemetryEnv = options.telemetry === undefined
          ? {}
          : telemetryEnvForApp({
              controlPlaneBaseUrl: options.telemetry.baseUrl,
              signingSecret: options.telemetry.signingSecret,
              app: name,
              keyVersion: 1,
            });
        const running = yield* Effect.try({
          try: () => processes.start(name, repo.directory, port, {
            ...process.env,
            APP_NAME: name,
            PORT: String(port),
            VIBEVARIUM_AUTH: "on",
            VIBEVARIUM_ISSUER: options.issuer!,
            VIBEVARIUM_AUDIENCE: audience,
            ...localTelemetryEnv,
          }),
          catch: (cause) => asScaffoldError(cause),
        });
        yield* attempt(() => processes.writePidFile(running));
        yield* attempt(() => waitForHealth(running, startupTimeoutMs)).pipe(
          Effect.tapError(() => attempt(() => processes.stop(name))),
        );
        const directoryEntry = yield* register(name, `${running.url}/mcp`, undefined, preview, actorSub, undefined, repo.repoUrl, undefined, description);
        if (directoryEntry.discoveryWarning !== undefined) {
          return yield* Effect.fail(new ScaffoldError(
            502,
            `${name} booted but MCP discovery failed: ${directoryEntry.discoveryWarning}. Check DISCOVERY_TOKEN.`,
          ));
        }
        return {
          name,
          url: running.url,
          audience,
          repoUrl: repo.repoUrl,
          processId: running.pid,
          directoryEntry,
        } satisfies ScaffoldResult;
      });

      const createCloudflare = Effect.fnUntraced(function*(
        name: string,
        preview?: { readonly previewOf: string; readonly previewPr: string },
        actorSub?: string,
        phase?: (stepId: "repo" | "oidc" | "deploy" | "router" | "directory", detail?: string) => Effect.Effect<void>,
        features: ReadonlyArray<string> = [],
        description?: string,
      ) {
        if (deployer === undefined) {
          return yield* Effect.fail(new ScaffoldError(503, "Cloudflare deployment is not configured"));
        }
        const appUrl = `https://${name}.${options.cloudflare!.domain}`;
        const casdoor = options.casdoor;
        const provisioner = casdoor === undefined ? undefined : yield* getProvisioner;
        const actions = yield* Effect.gen(function*() {
          if (preview !== undefined || options.github === undefined || options.githubActions === undefined ||
            !deployEncKey || !deployStateStore || !provisioner || !casdoor) {
            return undefined;
          }
          const broker = yield* deployTokenBroker(options.cloudflare).pipe(Effect.provideService(SecretsProvider, secrets));
          if (broker === undefined) return undefined;
          // Check the actual runner policy before committing the workflow and
          // selecting GitHub Actions for this app.
          const probe = yield* broker.mint(`vibevarium-${name}-provision-check`).pipe(
            Effect.catch((error) => error.code === "cloudflare_token_permission_denied"
              ? Effect.logWarning("Cloudflare token cannot mint deploy tokens; using webhook deploys").pipe(Effect.as(undefined))
              : Effect.fail(error)),
          );
          if (probe === undefined) return undefined;
          yield* broker.revoke(probe.id);
          return options.githubActions;
        }).pipe(Effect.mapError((error) => new ScaffoldError(error.status, error.message)));
        const files = yield* attempt(() =>
          materializeCloudflareTemplate(templateRoot, name, features, actions !== undefined, undefined, description)
        );
        if (actions !== undefined) {
          const workflowRef = actions.workflowRef.replace("@refs/heads/", "@").replace("@refs/tags/", "@");
          files[".github/workflows/deploy.yml"] = [
            "name: Deploy app",
            "on:",
            "  push:",
            "    branches: [main]",
            "  pull_request:",
            "    types: [opened, synchronize, reopened, ready_for_review, closed]",
            "permissions:",
            "  contents: read",
            "  id-token: write",
            "jobs:",
            "  deploy:",
            `    uses: ${JSON.stringify(workflowRef)}`,
            "    with:",
            `      control-plane-url: ${JSON.stringify(actions.audience)}`,
            "",
          ].join("\n");
        }
        const repo = yield* git.createRepo(name, files, description).pipe(
          Effect.catch((error) =>
            error.status === 409 && git.resumeRepo !== undefined
              ? git.resumeRepo(name, files)
              : Effect.fail(error)
          ),
        );
        if (phase !== undefined) yield* phase("repo", repo.repoUrl);
        const oidc = yield* Effect.acquireRelease(
          casdoor === undefined
            ? Effect.succeed(undefined)
            : createOidcClient(casdoor, {
              name: `${name}.vibevarium`,
              callbackUrl: `${appUrl}/auth/callback`,
              logoutUrl: `${appUrl}/`,
            }),
          (client) => Effect.gen(function*() {
            if (casdoor === undefined || client === undefined) return;
            const current = yield* registry.get(name);
            if (Option.isSome(current) && current.value.oidcClientId === client.clientId) return;
            yield* deleteOidcClient(casdoor, client.clientId, client.registrationAccessToken).pipe(
              Effect.tapError(() => Effect.logWarning(`Failed to clean up OIDC client for ${name}`)),
              Effect.ignore,
            );
          }),
        );
        const m2m = yield* Effect.acquireRelease(
          casdoor === undefined || provisioner === undefined
            ? Effect.succeed(undefined)
            : createM2mClient(casdoor, provisioner),
          (client) => Effect.gen(function*() {
            if (casdoor === undefined || provisioner === undefined || client === undefined) return;
            const current = yield* registry.get(name);
            if (Option.isSome(current) && current.value.m2mClientId === client.clientId) return;
            yield* deleteM2mClient(casdoor, provisioner, client.clientId).pipe(
              Effect.tapError(() => Effect.logWarning(`Failed to clean up M2M client for ${name}`)),
              Effect.ignore,
            );
          }),
        );
        if (phase !== undefined) yield* phase("oidc", oidc?.clientId ?? "OIDC registration not configured");
        const identity = oidc === undefined || m2m === undefined || casdoor === undefined
          ? undefined
          : { oidc, m2m, platformAudience: casdoor.platformAudience, issuer: casdoor.issuer };
        const deployment = yield* attempt(() => deployer.deploy(name, repo.directory, identity, features, actions !== undefined, 1, true, description));
        if (phase !== undefined) yield* phase("deploy", deployment.hostname);
        if (phase !== undefined) yield* phase("router", appUrl);
        const alchemyState = actions === undefined
          ? undefined
          : yield* attempt(() => readAlchemyState(repo.directory, name));
        const directoryEntry = yield* register(name, `${appUrl}/mcp`, oidc?.clientId, preview, actorSub,
          identity === undefined ? undefined : {
            m2mClientId: identity.m2m.clientId,
            oidcRegistrationToken: identity.oidc.registrationAccessToken,
          },
          repo.repoUrl,
          { r2BucketName: deployment.r2BucketName },
          description,
        );
        if (actions !== undefined && deployStateStore !== undefined && identity !== undefined) {
          yield* deployStateStore.upsert(name, {
            oidcClientSecret: identity.oidc.clientSecret,
            m2mClientSecret: identity.m2m.clientSecret,
            alchemyState,
            r2Enabled: features.includes("r2"),
          });
        }
        if (phase !== undefined) yield* phase("directory");
        return {
          name,
          url: appUrl,
          audience: "unauthenticated-real-spike",
          repoUrl: repo.repoUrl,
          processId: 0,
          hostname: deployment.hostname,
          deployment,
          directoryEntry,
        } satisfies ScaffoldResult;
      }, Effect.scoped);

      const create = Effect.fnUntraced(function*(
        name: string,
        preview?: { readonly previewOf: string; readonly previewPr: string },
        actorSub?: string,
      ) {
        if (!dnsLabel.test(name)) {
          return yield* Effect.fail(new ScaffoldError(400, "Invalid DNS-label-safe app name"));
        }
        const existing = yield* registry.get(name);
        if (Option.isSome(existing)) {
          return yield* Effect.fail(new ScaffoldError(409, `App ${name} is already registered`));
        }
        if (preview !== undefined) {
          // Previews are Cloudflare-only for now (docs/previews-and-acl.md):
          // cheap, instant, total teardown. The parent app must exist.
          if (mode !== "cloudflare") {
            return yield* Effect.fail(new ScaffoldError(400, "Preview deploys require the Cloudflare target"));
          }
          const parent = yield* registry.get(preview.previewOf);
          if (Option.isNone(parent)) {
            return yield* Effect.fail(new ScaffoldError(404, `Parent app ${preview.previewOf} is not registered`));
          }
        }
        return yield* (mode === "cloudflare" ? createCloudflare(name, preview, actorSub) : createLocal(name, preview, actorSub));
      });

      const createTracked = Effect.fnUntraced(function*(
        name: string,
        preview: { readonly previewOf: string; readonly previewPr: string } | undefined,
        actorSub: string | undefined,
        phase: (stepId: "repo" | "oidc" | "deploy" | "router" | "directory", detail?: string) => Effect.Effect<void>,
        features: ReadonlyArray<string> = [],
        description?: string,
      ) {
        if (!dnsLabel.test(name)) {
          return yield* Effect.fail(new ScaffoldError(400, "Invalid DNS-label-safe app name"));
        }
        const existing = yield* registry.get(name);
        if (Option.isSome(existing)) {
          return yield* Effect.fail(new ScaffoldError(409, `App ${name} is already registered`));
        }
        if (preview !== undefined) {
          if (mode !== "cloudflare") {
            return yield* Effect.fail(new ScaffoldError(400, "Preview deploys require the Cloudflare target"));
          }
          const parent = yield* registry.get(preview.previewOf);
          if (Option.isNone(parent)) {
            return yield* Effect.fail(new ScaffoldError(404, `Parent app ${preview.previewOf} is not registered`));
          }
        }
        return yield* (mode === "cloudflare"
          ? createCloudflare(name, preview, actorSub, phase, features, description)
          : createLocal(name, preview, actorSub, description));
      });

      const resyncGateway = () =>
        syncGatewayTools.pipe(
          Effect.provideService(McpServer.McpServer, mcpServer),
          Effect.provideService(Directory, directory),
          Effect.provideService(AppProxy, proxy),
        );

      const runStep = <A>(
        checkpoint: TeardownCheckpoint | undefined,
        step: TeardownStepId,
        work: Effect.Effect<{ readonly value: A; readonly detail?: string | undefined }, ScaffoldError>,
        skippedValue: A,
      ): Effect.Effect<A, ScaffoldError> =>
        Effect.gen(function*() {
          if (checkpoint?.isDone(step)) return skippedValue;
          if (checkpoint !== undefined) yield* checkpoint.onStart(step);
          const { value, detail } = yield* work;
          if (checkpoint !== undefined) yield* checkpoint.onDone(step, detail);
          return value;
        });

      const removeLocal = Effect.fnUntraced(function*(
        name: string,
        existing: AppRegistration,
        removeOptions?: ScaffoldRemoveOptions,
        checkpoint?: TeardownCheckpoint,
      ): Effect.fn.Return<ScaffoldRemoveResult, ScaffoldError> {
        const appDirectory = join(appsRoot, name);
        const isPreview = existing.previewOf !== null;
        const shouldDeleteRepo = !isPreview && removeOptions?.deleteRepo === true;
        if (!isPreview && checkpoint !== undefined && !checkpoint.isDone("previews")) {
          yield* (checkpoint.onSkip?.("previews", "No previews in local mode") ?? checkpoint.onDone("previews", "No previews"));
        }
        if (checkpoint !== undefined && !checkpoint.isDone("casdoor")) {
          yield* (checkpoint.onSkip?.("casdoor", "No Casdoor client in local mode") ?? checkpoint.onDone("casdoor", "Skipped"));
        }
        yield* runStep(checkpoint, "worker", attempt(() => processes.stop(name)).pipe(
          Effect.as({ value: undefined, detail: `Stopped local process for ${name}` }),
        ), undefined);
        if (checkpoint !== undefined && !checkpoint.isDone("d1")) {
          yield* (checkpoint.onSkip?.("d1", "No D1 database in local mode") ?? checkpoint.onDone("d1", "Skipped"));
        }
        if (checkpoint !== undefined && !checkpoint.isDone("r2")) {
          yield* (checkpoint.onSkip?.("r2", "No R2 bucket in local mode") ?? checkpoint.onDone("r2", "Skipped"));
        }
        if (shouldDeleteRepo) {
          yield* runStep(checkpoint, "github", attempt(() => rm(appDirectory, { recursive: true, force: true })).pipe(
            Effect.as({ value: undefined, detail: `Removed local repo ${appDirectory}` }),
          ), undefined);
        }
        yield* runStep(checkpoint, "registry", Effect.gen(function*() {
          yield* registry.remove(name);
          yield* resyncGateway();
          return { value: undefined, detail: `Removed ${name} from registry` };
        }), undefined);
        return {
          name,
          deleted: true,
          repoDeleted: shouldDeleteRepo,
          ...(shouldDeleteRepo ? {} : { repoKept: pathToFileURL(appDirectory).href }),
        };
      });

      const removeSingleCloudflare = Effect.fnUntraced(function*(
        name: string,
        existing: AppRegistration,
        removeOptions?: ScaffoldRemoveOptions,
        allowGhActionsPreview = false,
        checkpoint?: TeardownCheckpoint,
      ): Effect.fn.Return<ScaffoldRemoveResult, ScaffoldError> {
        if (deployer === undefined) {
          return yield* Effect.fail(new ScaffoldError(503, "Cloudflare deployment is not configured"));
        }
        const appDirectory = join(appsRoot, name);
        const state = yield* (deployStateStore?.read(name) ?? Effect.succeed(undefined));
        if (!allowGhActionsPreview && state !== undefined && existing.previewOf !== null) {
          return yield* Effect.fail(new ScaffoldError(409, "Close the pull request to delete this GitHub Actions preview"));
        }
        yield* runStep(checkpoint, "casdoor", Effect.gen(function*() {
          if (options.casdoor === undefined) {
            return { value: undefined, detail: "Casdoor not configured" };
          }
          const { oidcClientId, m2mClientId } = existing;
          let deletedCount = 0;
          if (m2mClientId !== null) {
            const provisioner = yield* getProvisioner;
            yield* deleteM2mClient(options.casdoor, provisioner, m2mClientId);
            yield* registry.clearM2mClient(name, m2mClientId);
            deletedCount += 1;
          }
          const token = yield* registry.oidcRegistrationToken(name);
          if (oidcClientId !== null && token !== undefined) {
            yield* deleteOidcClient(options.casdoor, oidcClientId, token);
            deletedCount += 1;
          }
          return {
            value: undefined,
            detail: deletedCount > 0 ? `Deleted ${deletedCount} Casdoor credential(s)` : "No Casdoor credentials to remove",
          };
        }), undefined);

        const cfHooks = checkpoint === undefined
          ? undefined
          : {
              isDone: (step: "worker" | "d1" | "r2") => checkpoint.isDone(step),
              onStart: (step: "worker" | "d1" | "r2") => Effect.runPromise(checkpoint.onStart(step)),
              onDone: (step: "worker" | "d1" | "r2", detail: string) => Effect.runPromise(checkpoint.onDone(step, detail)),
            };
        const teardown = yield* attempt(() => deployer.destroy(name, appDirectory, cfHooks));

        const isPreview = existing.previewOf !== null;
        const shouldDeleteRepo = !isPreview && removeOptions?.deleteRepo === true && git.deleteRepo !== undefined;
        if (shouldDeleteRepo) {
          const repoName = repoNameFromUrl(existing.repoUrl, name);
          yield* runStep(checkpoint, "github", git.deleteRepo!(repoName).pipe(
            Effect.as({ value: undefined, detail: `Deleted repository ${repoName}` }),
          ), undefined);
        }
        const repoKept = !shouldDeleteRepo && !isPreview
          ? existing.repoUrl ?? (options.github === undefined ? undefined : `https://github.com/${options.github.org}/${name}`)
          : undefined;
        yield* runStep(checkpoint, "registry", Effect.gen(function*() {
          const accessSyncOption = yield* Effect.serviceOption(AccessSync);
          if (Option.isSome(accessSyncOption)) {
            yield* accessSyncOption.value.cleanupApp(name);
          }
          yield* registry.remove(name);
          yield* resyncGateway();
          return { value: undefined, detail: `Removed ${name} from registry` };
        }), undefined);
        return {
          name,
          deleted: true,
          workerDeleted: teardown.workerDeleted,
          d1Deleted: teardown.d1Deleted,
          r2Deleted: teardown.r2Deleted,
          customDomainsDeleted: teardown.customDomainsDeleted,
          repoDeleted: shouldDeleteRepo,
          ...(repoKept === undefined ? {} : { repoKept }),
          ...(teardown.warnings.length === 0 ? {} : { warnings: teardown.warnings }),
        };
      });

      const removeCloudflare = Effect.fnUntraced(function*(
        name: string,
        existing: AppRegistration,
        removeOptions?: ScaffoldRemoveOptions,
        checkpoint?: TeardownCheckpoint,
      ): Effect.fn.Return<ScaffoldRemoveResult, ScaffoldError> {
        const previewsDeleted: Array<string> = [];
        const warnings: Array<string> = [];
        // When deleting a parent app, tear down its active previews first so
        // preview Workers/D1s/OIDC clients are never left orphaned.
        if (existing.previewOf === null) {
          yield* runStep(checkpoint, "previews", Effect.gen(function*() {
            const allApps = yield* registry.list();
            const children = allApps.filter((candidate) => candidate.previewOf === name);
            for (const child of children) {
              const childResult = yield* removeSingleCloudflare(child.name, child, { deleteRepo: false }, true);
              previewsDeleted.push(child.name);
              if (childResult.warnings !== undefined) warnings.push(...childResult.warnings);
            }
            return {
              value: undefined,
              detail: previewsDeleted.length === 0
                ? "No active previews"
                : `Deleted ${previewsDeleted.length} preview(s): ${previewsDeleted.join(", ")}`,
            };
          }), undefined);
        }
        const result = yield* removeSingleCloudflare(name, existing, removeOptions, false, checkpoint);
        const allWarnings = [...warnings, ...(result.warnings ?? [])];
        return {
          ...result,
          ...(previewsDeleted.length === 0 ? {} : { previewsDeleted }),
          ...(allWarnings.length === 0 ? {} : { warnings: allWarnings }),
        };
      });

      const deployPreview = Effect.fnUntraced(function*(input: {
        readonly parentApp: string;
        readonly previewName: string;
        readonly prNumber: number;
        readonly headSha: string;
      }) {
        if (mode !== "cloudflare" || deployer === undefined || options.cloudflare === undefined) {
          return yield* Effect.fail(new ScaffoldError(503, "Cloudflare deployment is not configured"));
        }
        if (git.checkoutRef === undefined) {
          return yield* Effect.fail(new ScaffoldError(503, "GitHub checkout is not configured for preview deploys"));
        }
        if (!dnsLabel.test(input.previewName)) {
          return yield* Effect.fail(new ScaffoldError(400, "Invalid DNS-label-safe preview name"));
        }
        const parent = yield* registry.get(input.parentApp);
        if (Option.isNone(parent)) {
          return yield* Effect.fail(new ScaffoldError(404, `Parent app ${input.parentApp} is not registered`));
        }

        const repo = yield* git.checkoutRef(input.parentApp, input.previewName, input.headSha);
        const appUrl = `https://${input.previewName}.${options.cloudflare.domain}`;
        const existing = yield* registry.get(input.previewName);

        // Existing preview (PR synchronize): redeploy updated code to the existing
        // Worker without recreating its Casdoor OIDC client or registry row.
        if (Option.isSome(existing)) {
          const deployment = yield* attempt(() =>
            deployer.deploy(input.previewName, repo.directory, undefined, [], false, existing.value.telemetryKeyVersion)
          );
          const directoryEntry = yield* register(
            input.previewName,
            `${appUrl}/mcp`,
            existing.value.oidcClientId ?? undefined,
            { previewOf: input.parentApp, previewPr: String(input.prNumber) },
          );
          return {
            name: input.previewName,
            url: appUrl,
            audience: "unauthenticated-real-spike",
            repoUrl: repo.repoUrl,
            processId: 0,
            hostname: deployment.hostname,
            deployment,
            directoryEntry,
          } satisfies ScaffoldResult;
        }

        // First deploy for this PR: register per-preview Casdoor credentials + Worker.
        const casdoor = options.casdoor;
        const provisioner = casdoor === undefined ? undefined : yield* getProvisioner;
        const oidc = yield* Effect.acquireRelease(
          casdoor === undefined
            ? Effect.succeed(undefined)
            : createOidcClient(casdoor, {
              name: `${input.previewName}.vibevarium`,
              callbackUrl: `${appUrl}/auth/callback`,
              logoutUrl: `${appUrl}/`,
            }),
          (client) => Effect.gen(function*() {
            if (casdoor === undefined || client === undefined) return;
            const current = yield* registry.get(input.previewName);
            if (Option.isSome(current) && current.value.oidcClientId === client.clientId) return;
            yield* deleteOidcClient(casdoor, client.clientId, client.registrationAccessToken).pipe(
              Effect.tapError(() => Effect.logWarning(`Failed to clean up OIDC client for ${input.previewName}`)),
              Effect.ignore,
            );
          }),
        );
        const m2m = yield* Effect.acquireRelease(
          casdoor === undefined || provisioner === undefined
            ? Effect.succeed(undefined)
            : createM2mClient(casdoor, provisioner),
          (client) => Effect.gen(function*() {
            if (casdoor === undefined || provisioner === undefined || client === undefined) return;
            const current = yield* registry.get(input.previewName);
            if (Option.isSome(current) && current.value.m2mClientId === client.clientId) return;
            yield* deleteM2mClient(casdoor, provisioner, client.clientId).pipe(
              Effect.tapError(() => Effect.logWarning(`Failed to clean up M2M client for ${input.previewName}`)),
              Effect.ignore,
            );
          }),
        );
        const identity = oidc === undefined || m2m === undefined || casdoor === undefined
          ? undefined
          : { oidc, m2m, platformAudience: casdoor.platformAudience, issuer: casdoor.issuer };
        const deployment = yield* attempt(() => deployer.deploy(input.previewName, repo.directory, identity));
        const directoryEntry = yield* register(
          input.previewName,
          `${appUrl}/mcp`,
          oidc?.clientId,
          { previewOf: input.parentApp, previewPr: String(input.prNumber) },
          undefined,
          identity === undefined ? undefined : {
            m2mClientId: identity.m2m.clientId,
            oidcRegistrationToken: identity.oidc.registrationAccessToken,
          },
        );
        return {
          name: input.previewName,
          url: appUrl,
          audience: "unauthenticated-real-spike",
          repoUrl: repo.repoUrl,
          processId: 0,
          hostname: deployment.hostname,
          deployment,
          directoryEntry,
        } satisfies ScaffoldResult;
      }, Effect.scoped);

      const deployApp = Effect.fnUntraced(function*(input: {
        readonly appName: string;
        readonly headSha: string;
        readonly onPhase?: (phase: "checkout" | "deploy" | "discover", detail?: string) => Effect.Effect<void>;
      }) {
        if (mode !== "cloudflare" || deployer === undefined || options.cloudflare === undefined) {
          return yield* Effect.fail(new ScaffoldError(503, "Cloudflare deployment is not configured"));
        }
        if (git.checkoutRef === undefined) {
          return yield* Effect.fail(new ScaffoldError(503, "GitHub checkout is not configured for push deploys"));
        }
        if (!dnsLabel.test(input.appName)) {
          return yield* Effect.fail(new ScaffoldError(400, "Invalid DNS-label-safe app name"));
        }
        const existing = yield* registry.get(input.appName);
        if (Option.isNone(existing) || existing.value.previewOf !== null) {
          return yield* Effect.fail(new ScaffoldError(404, `App ${input.appName} is not registered`));
        }

        const repo = yield* git.checkoutRef(input.appName, input.appName, input.headSha);
        if (input.onPhase !== undefined) {
          yield* input.onPhase("checkout", `Checked out ${input.headSha.slice(0, 7)}`);
        }
        const appUrl = `https://${input.appName}.${options.cloudflare.domain}`;
        const deployment = yield* attempt(() =>
          deployer.deploy(input.appName, repo.directory, undefined, [], false, existing.value.telemetryKeyVersion)
        );
        if (input.onPhase !== undefined) {
          yield* input.onPhase("deploy", `Deployed ${deployment.hostname}`);
        }
        const directoryEntry = yield* register(
          input.appName,
          `${appUrl}/mcp`,
          existing.value.oidcClientId ?? undefined,
          undefined,
          undefined,
          undefined,
          repo.repoUrl,
        );
        if (input.onPhase !== undefined) {
          yield* input.onPhase("discover", `Discovered ${directoryEntry.tools.length} tool(s)`);
        }
        return {
          name: input.appName,
          url: appUrl,
          audience: "unauthenticated-real-spike",
          repoUrl: repo.repoUrl,
          processId: 0,
          hostname: deployment.hostname,
          deployment,
          directoryEntry,
        } satisfies ScaffoldResult;
      });

      const prepareRemove = Effect.fnUntraced(function*(name: string, removeOptions?: ScaffoldRemoveOptions) {
        if (!dnsLabel.test(name)) {
          return yield* Effect.fail(new ScaffoldError(400, "Invalid app name"));
        }
        const existing = yield* registry.get(name);
        if (Option.isNone(existing)) {
          return yield* Effect.fail(new ScaffoldError(404, `App ${name} is not registered`));
        }
        const isPreview = existing.value.previewOf !== null;
        if (mode === "cloudflare" && isPreview) {
          const state = yield* (deployStateStore?.read(name) ?? Effect.succeed(undefined));
          if (state !== undefined) {
            return yield* Effect.fail(new ScaffoldError(409, "Close the pull request to delete this GitHub Actions preview"));
          }
        }
        return {
          name,
          isPreview,
          previewOf: existing.value.previewOf,
          deleteRepo: !isPreview && removeOptions?.deleteRepo === true,
        } satisfies ScaffoldRemovePlan;
      });

      const removeTracked = Effect.fnUntraced(function*(
        name: string,
        removeOptions?: ScaffoldRemoveOptions,
        checkpoint?: TeardownCheckpoint,
      ) {
        const existing = yield* registry.get(name);
        if (Option.isNone(existing)) {
          return yield* Effect.fail(new ScaffoldError(404, `App ${name} is not registered`));
        }
        return yield* (mode === "cloudflare"
          ? removeCloudflare(name, existing.value, removeOptions, checkpoint)
          : removeLocal(name, existing.value, removeOptions, checkpoint));
      });

      const remove = Effect.fnUntraced(function*(name: string, removeOptions?: ScaffoldRemoveOptions) {
        return yield* removeTracked(name, removeOptions);
      });

      return Scaffold.of({ requirements, create, createTracked, deployPreview, deployApp, prepareRemove, removeTracked, remove });
    })).pipe(
      Layer.provide(options.github === undefined
        ? LocalGitProvider.layer(options.appsRoot ?? join(options.workspaceRoot ?? defaultWorkspaceRoot, "apps"))
        : GitHubAppProvider.layer({
            ...options.github,
            appsRoot: options.appsRoot ?? join(options.workspaceRoot ?? defaultWorkspaceRoot, "apps"),
          })),
    );
}

export { GitProvider, LocalGitProvider } from "./git-provider.ts";
export { GitHubAppProvider } from "./github-app-provider.ts";
export type { GitRepo } from "./git-provider.ts";
export {
  teardownCloudflareResources,
  type CloudflareTeardownOptions,
  type CloudflareTeardownResult,
  type CloudflareTeardownTarget,
} from "./cloudflare-teardown.ts";
