import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { execFile } from "node:child_process";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { attempt, ScaffoldError } from "./errors.ts";

const execFileAsync = promisify(execFile);

export interface GitRepo {
  readonly name: string;
  readonly directory: string;
  readonly repoUrl: string;
}

export interface UpsertPrCommentInput {
  readonly repo: string;
  readonly prNumber: number;
  /** Unique HTML marker embedded in the comment body so repeat updates edit in-place. */
  readonly marker: string;
  readonly body: string;
  /** When true, only update an existing comment matching `marker`; never create a new one. */
  readonly updateOnly?: boolean | undefined;
}

export interface UpsertPrCommentResult {
  readonly commentId: number;
  readonly action: "created" | "updated";
}

export interface GitProviderShape {
  /** Whether this provider already owns a repository with this app name. */
  readonly repoExists?: (name: string) => Effect.Effect<boolean, ScaffoldError>;
  readonly createRepo: (
    name: string,
    files: Readonly<Record<string, string>>,
    description?: string,
  ) => Effect.Effect<GitRepo, ScaffoldError>;
  /** Materialize an already-created repository for a resumed provision job. */
  readonly resumeRepo?: (
    name: string,
    files: Readonly<Record<string, string>>,
  ) => Effect.Effect<GitRepo, ScaffoldError>;
  /** Check out an existing repository at a specific git ref (branch/SHA) into a target directory. */
  readonly checkoutRef?: (
    repoName: string,
    targetName: string,
    ref: string,
  ) => Effect.Effect<GitRepo, ScaffoldError>;
  readonly deleteRepo?: (name: string) => Effect.Effect<void, ScaffoldError>;
  /** Check whether a GitHub username belongs to the configured organization. */
  readonly isOrgMember?: (username: string) => Effect.Effect<boolean, ScaffoldError>;
  /** Grant or update a collaborator's permission on an app repository. */
  readonly addCollaborator?: (
    repo: string,
    username: string,
    permission: "push" | "maintain",
  ) => Effect.Effect<void, ScaffoldError>;
  /** Revoke a collaborator from an app repository (idempotent if already absent). */
  readonly removeCollaborator?: (repo: string, username: string) => Effect.Effect<void, ScaffoldError>;
  /** Create or update a sticky PR comment identified by `marker`. */
  readonly upsertPrComment?: (
    input: UpsertPrCommentInput,
  ) => Effect.Effect<UpsertPrCommentResult | undefined, ScaffoldError>;
}

export class GitProvider extends Context.Service<GitProvider, GitProviderShape>()(
  "@vibevarium/control-plane/scaffold/GitProvider",
) {}

/** Spike provider: one independent local repository per generated app. */
export const LocalGitProvider = {
  layer: (appsRoot: string) =>
    Layer.succeed(GitProvider, GitProvider.of({
      createRepo: (name, files) =>
        attempt(async () => {
          const directory = join(appsRoot, name);
          if (await exists(directory)) {
            throw new ScaffoldError(409, `App repository already exists: ${directory}`);
          }
          for (const [relativePath, contents] of Object.entries(files)) {
            const destination = resolve(directory, relativePath);
            if (!destination.startsWith(`${resolve(directory)}${sep}`)) {
              throw new ScaffoldError(500, `Unsafe generated file path: ${relativePath}`);
            }
            await mkdir(dirname(destination), { recursive: true });
            await writeFile(destination, contents, "utf8");
          }
          await execFileAsync("git", ["init", "--quiet", directory]);
          await execFileAsync("git", ["-C", directory, "add", "."]);
          await execFileAsync("git", [
            "-C",
            directory,
            "-c",
            "user.name=Vibevarium Scaffold",
            "-c",
            "user.email=scaffold@vibevarium.local",
            "commit",
            "--quiet",
            "-m",
            "Initial scaffold",
          ]);
          return { name, directory, repoUrl: pathToFileURL(directory).href };
        }),
    })),
} as const;

const exists = async (path: string) => stat(path).then(() => true, () => false);
