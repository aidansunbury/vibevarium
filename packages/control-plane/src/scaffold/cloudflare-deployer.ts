import { execFile, type ExecFileException } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { actionsStage } from "../deploys/local-state.ts";
import { telemetryEnvForApp } from "../telemetry/tokens.ts";
import { attempt, ScaffoldError } from "./errors.ts";
import {
  teardownCloudflareResources,
  type CloudflareTeardownResult,
  type CloudflareTeardownStepHooks,
} from "./cloudflare-teardown.ts";
import { r2BucketName } from "./template.ts";

const execFileAsync = promisify(execFile);
const alchemyCli = createRequire(import.meta.url).resolve("alchemy/bin/alchemy.js");
const defaultTemplateRoot = fileURLToPath(new URL("../../../../templates/app", import.meta.url));

export interface CloudflareDeployerOptions {
  readonly accountId: string;
  readonly alchemyHome: string;
  readonly workersSubdomain: string;
  /** Base domain app hostnames hang off of, e.g. `vibevarium.com`. */
  readonly domain: string;
  /** Cloudflare zone ID for custom domain attachments (when not using WfP). */
  readonly zoneId?: string | undefined;
  /** Workers for Platforms Dispatch Namespace for user Workers (e.g. `vibevarium-apps`). */
  readonly dispatchNamespace?: string | undefined;
  readonly templateRoot?: string | undefined;
  readonly packageManager?: "pnpm" | "symlink" | undefined;
  readonly telemetry?: {
    readonly baseUrl: string;
    readonly signingSecret: string;
  } | undefined;
}

export interface CloudflareDeployment {
  readonly name: string;
  readonly directory: string;
  readonly workerName: string;
  readonly workerUrl: string;
  readonly hostname: string;
  readonly databaseName: string;
  readonly r2BucketName?: string;
}

interface AppIdentity {
  readonly oidc: { readonly clientId: string; readonly clientSecret: string };
  readonly m2m: { readonly clientId: string; readonly clientSecret: string };
  readonly issuer: string;
  readonly platformAudience: string;
}

export class CloudflareDeployer {
  readonly #options: CloudflareDeployerOptions;

  constructor(options: CloudflareDeployerOptions) {
    this.#options = options;
  }

  private env(name: string, identity?: AppIdentity, features: ReadonlyArray<string> = [], telemetryKeyVersion = 1) {
    const telemetryEnv = this.#options.telemetry === undefined
      ? {}
      : telemetryEnvForApp({
          controlPlaneBaseUrl: this.#options.telemetry.baseUrl,
          signingSecret: this.#options.telemetry.signingSecret,
          app: name,
          keyVersion: telemetryKeyVersion,
        });
    return {
      ...process.env,
      CASDOOR_PROVISIONER_CLIENT_ID: undefined,
      CASDOOR_PROVISIONER_CLIENT_SECRET: undefined,
      // The control plane runs inside an Alchemy-deployed ECS service, which
      // injects ALCHEMY_PHASE=runtime and ALCHEMY_STACK_NAME. Child alchemy
      // CLI invocations must run in plan phase so Worker bindings receive
      // their deploy-time planServices (including WorkerEnvironment).
      ALCHEMY_PHASE: "plan",
      ALCHEMY_STACK_NAME: undefined,
      // Containers have no interactive alchemy profile; CI=1 makes alchemy
      // resolve credentials from environment variables (CLOUDFLARE_API_TOKEN).
      CI: "1",
      ALCHEMY_HOME: this.#options.alchemyHome,
      CLOUDFLARE_ACCOUNT_ID: this.#options.accountId,
      ...(this.#options.zoneId === undefined ? {} : { CLOUDFLARE_ZONE_ID: this.#options.zoneId }),
      STACK_NAME: `vibevarium-${name}`,
      WORKER_NAME: name,
      D1_DATABASE_NAME: `${name}-data`,
      APP_HOSTNAME: `${name}.${this.#options.domain}`,
      ...(this.#options.dispatchNamespace === undefined
        ? {}
        : {
            CLOUDFLARE_DISPATCH_NAMESPACE: this.#options.dispatchNamespace,
            VIBEVARIUM_EDGE_MODE: "on",
            TERRARIUM_EDGE_MODE: "on",
          }),
      R2_BUCKET_NAME: features.includes("r2") ? r2BucketName(name) : undefined,
      // Option B′: the app's own audience + the platform audience it also accepts.
      // Emit VIBEVARIUM_* alongside legacy TERRARIUM_* aliases during transition.
      VIBEVARIUM_AUDIENCE: `${name}.${this.#options.domain}`,
      VIBEVARIUM_PLATFORM_AUDIENCE: `https://mcp.${this.#options.domain}`,
      TERRARIUM_AUDIENCE: `${name}.${this.#options.domain}`,
      TERRARIUM_PLATFORM_AUDIENCE: `https://mcp.${this.#options.domain}`,
      ...(identity === undefined ? {} : {
        VIBEVARIUM_ISSUER: identity.issuer,
        VIBEVARIUM_PLATFORM_AUDIENCE: identity.platformAudience,
        VIBEVARIUM_CLIENT_ID: identity.oidc.clientId,
        VIBEVARIUM_CLIENT_SECRET: identity.oidc.clientSecret,
        VIBEVARIUM_M2M_CLIENT_ID: identity.m2m.clientId,
        VIBEVARIUM_M2M_CLIENT_SECRET: identity.m2m.clientSecret,
        TERRARIUM_ISSUER: identity.issuer,
        TERRARIUM_PLATFORM_AUDIENCE: identity.platformAudience,
        TERRARIUM_CLIENT_ID: identity.oidc.clientId,
        TERRARIUM_CLIENT_SECRET: identity.oidc.clientSecret,
        TERRARIUM_M2M_CLIENT_ID: identity.m2m.clientId,
        TERRARIUM_M2M_CLIENT_SECRET: identity.m2m.clientSecret,
      }),
      ...telemetryEnv,
    };
  }

  private async alchemy(
    command: "deploy" | "destroy",
    deployment: CloudflareDeployment,
    identity?: AppIdentity,
    features: ReadonlyArray<string> = [],
    githubActions = false,
    telemetryKeyVersion = 1,
    usePrebuiltAssets = false,
  ) {
    const templateRoot = this.#options.templateRoot ?? defaultTemplateRoot;
    const deployEnv = this.env(deployment.name, identity, features, telemetryKeyVersion);
    const templateNodeModules = join(templateRoot, "node_modules");
    if (this.#options.packageManager === "pnpm" || !existsSync(templateNodeModules)) {
      await execFileAsync("pnpm", ["install", "--ignore-workspace", "--frozen-lockfile=false"], {
        cwd: deployment.directory,
        env: deployEnv,
        timeout: 3 * 60_000,
        maxBuffer: 4 * 1024 * 1024,
      });
    } else if (!existsSync(join(deployment.directory, "node_modules"))) {
      await symlink(templateNodeModules, join(deployment.directory, "node_modules"), "dir");
    }

    // Generated app repos do not commit dist/. For initial scaffold deploys,
    // copy the template's pre-built SPA assets into the temp deploy dir when
    // available; for webhook/preview redeploys (or when pre-built assets are
    // absent), build the app's own frontend with Vite before running Alchemy.
    if (command === "deploy") {
      const targetDist = join(deployment.directory, "dist", "web");
      const legacyDist = join(deployment.directory, "web", "dist");
      if (!existsSync(targetDist) && !existsSync(legacyDist)) {
        const prebuiltDist = join(templateRoot, "dist", "web");
        if (usePrebuiltAssets && existsSync(prebuiltDist)) {
          await mkdir(join(deployment.directory, "dist"), { recursive: true });
          await cp(prebuiltDist, targetDist, { recursive: true });
        } else {
          await execFileAsync("pnpm", ["run", "build"], {
            cwd: deployment.directory,
            env: deployEnv,
            timeout: 3 * 60_000,
            maxBuffer: 4 * 1024 * 1024,
          });
        }
      }
    }

    let lastOutput = "";
    for (let retryIndex = 0; retryIndex < (command === "deploy" ? 3 : 1); retryIndex++) {
      try {
        return await execFileAsync(process.execPath, [alchemyCli, command, "--no-input", "--yes", ...(githubActions ? ["--stage", actionsStage] : [])], {
          cwd: deployment.directory,
          env: deployEnv,
          timeout: 5 * 60_000,
          maxBuffer: 4 * 1024 * 1024,
        });
      } catch (cause) {
        const error = cause as ExecFileException & { stdout?: string; stderr?: string };
        const termination = error.signal
          ? `Alchemy process terminated by ${error.signal}.`
          : error.code === undefined ? "" : `Alchemy process failed (${error.code}).`;
        const output = `${error.stdout ?? ""}\n${error.stderr ?? ""}`.trim();
        lastOutput = [termination, output].filter(Boolean).join("\n");
        if (error.signal || !output.includes("InstanceNotFound")) break;
        console.warn(`Alchemy ${command}: transient Workflow InstanceNotFound; retrying (${retryIndex + 1}/3)`);
      }
    }
    throw new ScaffoldError(502, `Alchemy ${command} failed for ${deployment.name}:\n${lastOutput}`);
  }

  async deploy(
    name: string,
    directory: string,
    identity?: AppIdentity,
    features: ReadonlyArray<string> = [],
    githubActions = false,
    telemetryKeyVersion = 1,
    usePrebuiltAssets = false,
  ): Promise<CloudflareDeployment> {
    const deployment = {
      name,
      directory,
      workerName: name,
      workerUrl: `https://${name}.${this.#options.workersSubdomain}.workers.dev`,
      hostname: `${name}.${this.#options.domain}`,
      databaseName: `${name}-data`,
      ...(features.includes("r2") ? { r2BucketName: r2BucketName(name) } : {}),
    };
    await this.alchemy("deploy", deployment, identity, features, githubActions, telemetryKeyVersion, usePrebuiltAssets);
    return deployment;
  }

  async destroy(
    name: string,
    directory?: string,
    hooks?: CloudflareTeardownStepHooks,
  ): Promise<CloudflareTeardownResult> {
    return await teardownCloudflareResources(
      {
        accountId: this.#options.accountId,
        domain: this.#options.domain,
        dispatchNamespace: this.#options.dispatchNamespace,
        alchemyHome: this.#options.alchemyHome,
      },
      {
        name,
        ...(directory === undefined ? {} : { directory }),
      },
      hooks,
    );
  }
}

export const deployCloudflare = (
  options: CloudflareDeployerOptions,
  name: string,
  directory: string,
  features: ReadonlyArray<string> = [],
) => attempt(() => new CloudflareDeployer(options).deploy(name, directory, undefined, features), 502);

export const destroyCloudflare = (
  options: CloudflareDeployerOptions,
  name: string,
  directory?: string,
) => attempt(() => new CloudflareDeployer(options).destroy(name, directory), 502);
