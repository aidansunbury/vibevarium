/**
 * Self-update command (`vibevarium upgrade`).
 *
 * Resolves the latest `cli-v*` GitHub Release (via public HTTPS API, with `gh`
 * CLI fallback for private forks), downloads the matching OS/arch binary and
 * its `.sha256` file, verifies the digest, and atomically replaces the running
 * executable.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { cliReleaseRepo } from "./config.ts";
import { jsonFlag, printJson } from "./format.ts";
import { cliName } from "./name.ts";
import { cliVersion } from "./version.ts";

const execFileAsync = promisify(execFile);

const userError = (message: string, cause: unknown = message) =>
  new CliError.UserError({ cause, userMessage: message });

interface GitHubRelease {
  readonly tag_name: string;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly html_url?: string;
}

const parseSemver = (version: string): readonly [number, number, number] | undefined => {
  const match = version.replace(/^v/, "").match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};

export const compareSemver = (a: string, b: string): number => {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
};

const detectTarget = (): { readonly os: string; readonly arch: string } => {
  let os: string;
  switch (process.platform) {
    case "linux":
      os = "linux";
      break;
    case "darwin":
      os = "darwin";
      break;
    default:
      throw new Error(`Unsupported OS for self-upgrade: ${process.platform}`);
  }
  let arch: string;
  switch (process.arch) {
    case "x64":
      arch = "x64";
      break;
    case "arm64":
      arch = "arm64";
      break;
    default:
      throw new Error(`Unsupported architecture for self-upgrade: ${process.arch}`);
  }
  return { os, arch };
};

const fetchReleasesViaHttps = async (repo: string): Promise<ReadonlyArray<GitHubRelease> | undefined> => {
  const response = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=20`, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": `${cliName}-cli/${cliVersion}`,
    },
  });
  if (response.status === 404 || response.status === 403) return undefined;
  if (!response.ok) {
    throw new Error(`GitHub Releases API returned HTTP ${response.status}`);
  }
  return (await response.json()) as ReadonlyArray<GitHubRelease>;
};

const fetchReleasesViaGh = async (repo: string): Promise<ReadonlyArray<GitHubRelease>> => {
  const { stdout } = await execFileAsync(
    "gh",
    ["api", `repos/${repo}/releases?per_page=20`],
    { encoding: "utf8" },
  );
  return JSON.parse(stdout) as ReadonlyArray<GitHubRelease>;
};

const resolveLatestCliRelease = async (repo: string): Promise<{ readonly version: string; readonly tag: string }> => {
  let releases = await fetchReleasesViaHttps(repo);
  if (releases === undefined) {
    try {
      releases = await fetchReleasesViaGh(repo);
    } catch (error) {
      throw new Error(
        `Could not query releases for ${repo} (if private, install \`gh\` and run \`gh auth login\`): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
  const candidates = releases
    .filter((release) => release.draft !== true && release.tag_name.startsWith("cli-v"))
    .map((release) => ({
      tag: release.tag_name,
      version: release.tag_name.slice("cli-v".length),
    }))
    .toSorted((a, b) => compareSemver(b.version, a.version));

  const latest = candidates[0];
  if (latest === undefined) {
    throw new Error(`No cli-v* releases found in ${repo}`);
  }
  return latest;
};

const downloadBufferViaHttps = async (url: string): Promise<Buffer | undefined> => {
  const response = await fetch(url, {
    headers: { "user-agent": `${cliName}-cli/${cliVersion}` },
    redirect: "follow",
  });
  if (response.status === 404 || response.status === 403) return undefined;
  if (!response.ok) {
    throw new Error(`Download failed (HTTP ${response.status}) for ${url}`);
  }
  return Buffer.from(await response.arrayBuffer());
};

const downloadReleaseAssets = async (
  repo: string,
  tag: string,
  artifact: string,
): Promise<{ readonly binary: Buffer; readonly expectedSha256: string | undefined }> => {
  const baseUrl = `https://github.com/${repo}/releases/download/${tag}`;
  const binary = await downloadBufferViaHttps(`${baseUrl}/${artifact}`);
  if (binary !== undefined) {
    const shaBuf = await downloadBufferViaHttps(`${baseUrl}/${artifact}.sha256`);
    const expectedSha256 = shaBuf?.toString("utf8").trim().split(/\s+/)[0];
    return { binary, expectedSha256 };
  }

  // Fallback to `gh release download` for private forks.
  const tmpDir = await mkdtemp(join(dirname(process.execPath), `.${cliName}-dl-`));
  try {
    await execFileAsync("gh", [
      "release",
      "download",
      tag,
      "--repo",
      repo,
      "--pattern",
      artifact,
      "--pattern",
      `${artifact}.sha256`,
      "--dir",
      tmpDir,
      "--clobber",
    ]);
    const downloadedBinary = await readFile(join(tmpDir, artifact));
    let expectedSha256: string | undefined;
    try {
      const shaText = await readFile(join(tmpDir, `${artifact}.sha256`), "utf8");
      expectedSha256 = shaText.trim().split(/\s+/)[0];
    } catch {
      expectedSha256 = undefined;
    }
    return { binary: downloadedBinary, expectedSha256 };
  } catch (error) {
    throw new Error(
      `Could not download ${artifact} (${tag}) from ${repo}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
};

const isRunningAsNodeScript = (): boolean => {
  const execBase = basename(process.execPath).toLowerCase();
  return execBase === "node" || execBase === "node.exe" || execBase === "bun" || execBase === "bun.exe";
};

export const upgradeCommand = Command.make(
  "upgrade",
  {
    check: Flag.Boolean("check").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Check whether a newer version is available without installing"),
    ),
    version: Flag.optional(
      Flag.String("version").pipe(Flag.withDescription("Install a specific version (e.g. 0.0.3)")),
    ),
    repo: Flag.optional(
      Flag.String("repo").pipe(Flag.withDescription(`GitHub repository serving releases (default ${cliReleaseRepo})`)),
    ),
    json: jsonFlag,
  },
  ({ check, version: requestedVersion, repo: repoOption, json }) =>
    Effect.gen(function* () {
      const repo = Option.getOrElse(repoOption, () => cliReleaseRepo);
      const targetRelease = yield* Effect.tryPromise({
        try: async () => {
          if (Option.isSome(requestedVersion)) {
            const clean = requestedVersion.value.replace(/^cli-v/, "").replace(/^v/, "");
            return { version: clean, tag: `cli-v${clean}` };
          }
          return await resolveLatestCliRelease(repo);
        },
        catch: (cause) =>
          userError(`Failed to resolve latest CLI release: ${cause instanceof Error ? cause.message : String(cause)}`, cause),
      });

      const cmp = compareSemver(targetRelease.version, cliVersion);
      const updateAvailable = cmp > 0;

      if (check || (Option.isNone(requestedVersion) && cmp <= 0)) {
        const result = {
          currentVersion: cliVersion,
          latestVersion: targetRelease.version,
          tag: targetRelease.tag,
          repo,
          updateAvailable,
          upgraded: false,
        };
        if (json) {
          yield* printJson(result);
          return;
        }
        if (updateAvailable) {
          yield* Console.log(
            `Update available: ${cliName} v${cliVersion} → v${targetRelease.version}. Run \`${cliName} upgrade\` to install.`,
          );
        } else {
          yield* Console.log(`${cliName} v${cliVersion} is already up to date (latest: v${targetRelease.version}).`);
        }
        return;
      }

      if (isRunningAsNodeScript()) {
        return yield* userError(
          `Refusing to overwrite ${process.execPath} (running from source). Install a compiled release binary first.`,
        );
      }

      const upgraded = yield* Effect.tryPromise({
        try: async () => {
          const { os, arch } = detectTarget();
          const artifact = `${cliName}-${os}-${arch}`;
          const { binary, expectedSha256 } = await downloadReleaseAssets(repo, targetRelease.tag, artifact);
          const actualSha256 = createHash("sha256").update(binary).digest("hex");
          if (expectedSha256 !== undefined && expectedSha256.toLowerCase() !== actualSha256.toLowerCase()) {
            throw new Error(`Checksum mismatch for ${artifact}: expected ${expectedSha256}, got ${actualSha256}`);
          }

          const targetPath = await realpath(process.execPath);
          const stagingPath = join(dirname(targetPath), `.${basename(targetPath)}.upgrade-${process.pid}`);
          try {
            await writeFile(stagingPath, binary, { mode: 0o755 });
            await chmod(stagingPath, 0o755);
            await rename(stagingPath, targetPath);
          } catch (error) {
            await rm(stagingPath, { force: true }).catch(() => undefined);
            throw error;
          }
          return { targetPath, artifact, sha256: actualSha256 };
        },
        catch: (cause) =>
          userError(`Upgrade failed: ${cause instanceof Error ? cause.message : String(cause)}`, cause),
      });

      const result = {
        currentVersion: cliVersion,
        latestVersion: targetRelease.version,
        tag: targetRelease.tag,
        repo,
        path: upgraded.targetPath,
        sha256: upgraded.sha256,
        upgraded: true,
      };
      if (json) {
        yield* printJson(result);
        return;
      }
      yield* Console.log(
        `Upgraded ${cliName} from v${cliVersion} to v${targetRelease.version} at ${upgraded.targetPath}.`,
      );
    }),
).pipe(Command.withDescription("Upgrade the CLI binary to the latest release"));
