import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "octokit";
import * as Layer from "effect/Layer";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { attempt, ScaffoldError } from "./errors.ts";
import { GitProvider, type GitProviderShape } from "./git-provider.ts";

const execFileAsync = promisify(execFile);

export interface GitHubAppProviderOptions {
  readonly appId: string;
  /** Path to a PEM file on disk (env mode). */
  readonly privateKeyPath?: string | undefined;
  /** Inline PEM contents (secrets mode). Exactly one of the two is set. */
  readonly privateKey?: string | undefined;
  readonly installationId: number;
  readonly org: string;
  readonly appsRoot: string;
}

const asError = (cause: unknown, status = 502) => new ScaffoldError(
  status,
  cause instanceof Error ? cause.message : String(cause),
  { cause },
);

/** Real repositories owned by the Vibevarium GitHub App installation. */
export const GitHubAppProvider = {
  layer: (options: GitHubAppProviderOptions) =>
    Layer.unwrap(attempt(async () => {
      const privateKey = options.privateKey !== undefined
        ? options.privateKey
        : await readFile(resolve(options.privateKeyPath!), "utf8");
      const octokit = new Octokit({
        authStrategy: createAppAuth,
        auth: {
          appId: options.appId,
          privateKey,
          installationId: options.installationId,
        },
      });
      const shape: GitProviderShape = {
        repoExists: (name) => attempt(async () => {
          try {
            const { data } = await octokit.rest.repos.get({ owner: options.org, repo: name });
            // GitHub follows a rename redirect even when the old name is available.
            return data.full_name.toLowerCase() === `${options.org}/${name}`.toLowerCase();
          } catch (cause) {
            if ((cause as { status?: number }).status === 404) return false;
            throw asError(cause);
          }
        }),
        resumeRepo: (name, files) => attempt(async () => {
          const directory = join(options.appsRoot, name);
          await rm(directory, { recursive: true, force: true });
          await mkdir(directory, { recursive: true });
          for (const [filePath, content] of Object.entries(files)) {
            const destination = resolve(directory, filePath);
            if (!destination.startsWith(`${directory}${sep}`)) {
              throw new ScaffoldError(500, `Unsafe generated file path: ${filePath}`);
            }
            await mkdir(dirname(destination), { recursive: true });
            await writeFile(destination, content, "utf8");
          }
          return { name, directory, repoUrl: `https://github.com/${options.org}/${name}` };
        }),
        createRepo: (name, files, description) => attempt(async () => {
          const directory = join(options.appsRoot, name);
          await mkdir(directory, { recursive: true });
          const cleanDescription = description?.replace(/\s+/g, " ").trim();
          const created = await octokit.rest.repos.createInOrg({
            org: options.org,
            name,
            private: true,
            auto_init: false,
            description: cleanDescription && cleanDescription.length > 0
              ? cleanDescription
              : "A Vibevarium Cloudflare Workers app",
          }).catch((cause: { status?: number }) => {
            throw asError(cause, cause.status === 422 ? 409 : 502);
          });
          try {
            // GitHub rejects the Git Data API while a repository has no refs.
            // Bootstrap one ref, then replace it with the single root commit below.
            await octokit.rest.repos.createOrUpdateFileContents({
              owner: options.org,
              repo: name,
              path: ".gitignore",
              message: "Initial scaffold",
              content: Buffer.from(files[".gitignore"] ?? "node_modules/\n").toString("base64"),
            });
            const tree = [];
            for (const [filePath, content] of Object.entries(files)) {
              const destination = resolve(directory, filePath);
              if (!destination.startsWith(`${directory}${sep}`)) {
                throw new ScaffoldError(500, `Unsafe generated file path: ${filePath}`);
              }
              await mkdir(dirname(destination), { recursive: true });
              await writeFile(destination, content, "utf8");
              const blob = await octokit.rest.git.createBlob({
                owner: options.org,
                repo: name,
                content: Buffer.from(content).toString("base64"),
                encoding: "base64",
              });
              tree.push({
                path: filePath,
                mode: "100644" as const,
                type: "blob" as const,
                sha: blob.data.sha,
              });
            }
            const rootTree = await octokit.rest.git.createTree({
              owner: options.org,
              repo: name,
              tree,
            });
            const commit = await octokit.rest.git.createCommit({
              owner: options.org,
              repo: name,
              message: "Initial scaffold",
              tree: rootTree.data.sha,
              parents: [],
            });
            await octokit.rest.git.updateRef({
              owner: options.org,
              repo: name,
              ref: "heads/main",
              sha: commit.data.sha,
              force: true,
            });
          } catch (cause) {
            await octokit.rest.repos.delete({ owner: options.org, repo: name }).catch(() => {});
            throw asError(cause);
          }
          return { name, directory, repoUrl: created.data.html_url };
        }),
        checkoutRef: (repoName, targetName, ref) => attempt(async () => {
          const directory = join(options.appsRoot, targetName);
          const tarballPath = join(options.appsRoot, `.${targetName}.tar.gz`);
          const response = await octokit.rest.repos.downloadTarballArchive({
            owner: options.org,
            repo: repoName,
            ref,
          }).catch((cause) => {
            throw asError(cause, 502);
          });
          await rm(directory, { recursive: true, force: true });
          await mkdir(directory, { recursive: true });
          try {
            const bytes = response.data instanceof ArrayBuffer
              ? Buffer.from(response.data)
              : Buffer.from(response.data as Uint8Array);
            await writeFile(tarballPath, bytes);
            await execFileAsync("tar", ["-xzf", tarballPath, "-C", directory, "--strip-components=1"]);
          } finally {
            await rm(tarballPath, { force: true }).catch(() => {});
          }
          return { name: targetName, directory, repoUrl: `https://github.com/${options.org}/${repoName}` };
        }, 502),
        deleteRepo: (name) => attempt(async () => {
          await octokit.rest.repos.delete({ owner: options.org, repo: name }).catch(
            (cause: { status?: number }) => {
              if (cause.status !== 404) throw cause;
            },
          );
        }, 502),
        isOrgMember: (username) => attempt(async () => {
          try {
            await octokit.rest.orgs.checkMembershipForUser({ org: options.org, username });
            return true;
          } catch (cause) {
            const status = (cause as { status?: number }).status;
            if (status === 404 || status === 302) return false;
            throw asError(cause);
          }
        }, 502),
        addCollaborator: (repo, username, permission) => attempt(async () => {
          await octokit.rest.repos.addCollaborator({
            owner: options.org,
            repo,
            username,
            permission,
          });
        }, 502),
        removeCollaborator: (repo, username) => attempt(async () => {
          await octokit.rest.repos.removeCollaborator({
            owner: options.org,
            repo,
            username,
          }).catch((cause: { status?: number }) => {
            if (cause.status !== 404) throw cause;
          });
        }, 502),
        upsertPrComment: ({ repo, prNumber, marker, body, updateOnly }) => attempt(async () => {
          const comments = await octokit.paginate(octokit.rest.issues.listComments, {
            owner: options.org,
            repo,
            issue_number: prNumber,
            per_page: 100,
          });
          const existing = comments.find((comment) => comment.body?.includes(marker));
          if (existing !== undefined) {
            await octokit.rest.issues.updateComment({
              owner: options.org,
              repo,
              comment_id: existing.id,
              body,
            });
            return { commentId: existing.id, action: "updated" as const };
          }
          if (updateOnly) return undefined;
          const created = await octokit.rest.issues.createComment({
            owner: options.org,
            repo,
            issue_number: prNumber,
            body,
          });
          return { commentId: created.data.id, action: "created" as const };
        }, 502),
      };
      return Layer.succeed(GitProvider, GitProvider.of(shape));
    })),
} as const;
