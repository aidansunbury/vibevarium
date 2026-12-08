/**
 * Sticky GitHub PR comments + readiness check for app preview deploys.
 *
 * Comments are posted only after a preview is live (and updated in-place on
 * subsequent commits or teardown via an embedded HTML marker). All GitHub API
 * calls are best-effort so missing permissions or transient GitHub outages
 * never fail a deploy.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { GitProvider, type GitProviderShape } from "../scaffold/git-provider.ts";

export interface LivePreviewCommentInput {
  readonly previewName: string;
  readonly parentApp: string;
  readonly url: string;
  readonly headSha: string;
  readonly dashboardUrl?: string | undefined;
  readonly runUrl?: string | undefined;
}

export interface TornDownPreviewCommentInput {
  readonly previewName: string;
  readonly parentApp: string;
  readonly dashboardUrl?: string | undefined;
}

export interface NotifyPreviewLiveInput extends LivePreviewCommentInput {
  readonly repo: string;
  readonly prNumber: number;
}

export interface NotifyPreviewTornDownInput extends TornDownPreviewCommentInput {
  readonly repo: string;
  readonly prNumber: number;
}

export const previewCommentMarker = (previewName: string): string =>
  `<!-- vibevarium-preview:${previewName} -->`;

const shortSha = (sha: string): string => sha.slice(0, 7);

export const formatLivePreviewComment = (input: LivePreviewCommentInput): string => {
  const rows: Array<readonly [string, string]> = [
    ["**Preview**", input.url],
    ["**Commit**", `\`${shortSha(input.headSha)}\``],
  ];
  if (input.dashboardUrl !== undefined) {
    rows.push(["**Dashboard**", `[${input.parentApp}](${input.dashboardUrl})`]);
  }
  if (input.runUrl !== undefined) {
    rows.push(["**Deploy logs**", `[GitHub Actions](${input.runUrl})`]);
  }
  return [
    previewCommentMarker(input.previewName),
    `### Preview live`,
    "",
    "| | |",
    "| --- | --- |",
    ...rows.map(([label, value]) => `| ${label} | ${value} |`),
    "",
  ].join("\n");
};

export const formatTornDownPreviewComment = (input: TornDownPreviewCommentInput): string => {
  const lines = [
    previewCommentMarker(input.previewName),
    `### Preview torn down`,
    "",
    `The preview environment \`${input.previewName}\` has been deleted.`,
  ];
  if (input.dashboardUrl !== undefined) {
    lines.push("", `View app in [Vibevarium](${input.dashboardUrl}).`);
  }
  lines.push("");
  return lines.join("\n");
};

export interface WaitForPreviewReadyOptions {
  readonly timeoutMs?: number | undefined;
  readonly intervalMs?: number | undefined;
  readonly requestTimeoutMs?: number | undefined;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

/**
 * Poll `<appUrl>/health` until it responds HTTP 200 (covering Cloudflare Custom
 * Domain DNS + edge TLS propagation on brand-new preview subdomains).
 * Returns `true` when reachable, `false` if the deadline elapsed.
 */
export const waitForPreviewReady = async (
  appUrl: string,
  options: WaitForPreviewReadyOptions = {},
): Promise<boolean> => {
  const timeoutMs = options.timeoutMs ?? 90_000;
  const intervalMs = options.intervalMs ?? 2_000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const healthUrl = `${appUrl.replace(/\/+$/, "")}/health`;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    try {
      const res = await fetchImpl(healthUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(Math.min(requestTimeoutMs, Math.max(1_000, deadline - Date.now()))),
      });
      if (res.status === 200) return true;
    } catch {
      // DNS/TLS propagation or transient edge error — keep polling until deadline.
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
  }
  return false;
};

/** Best-effort: upsert the sticky PR comment once a preview is live. */
export const notifyPreviewLive = (input: NotifyPreviewLiveInput, gitOverride?: GitProviderShape) =>
  Effect.gen(function*() {
    const git = gitOverride ?? Option.getOrUndefined(yield* Effect.serviceOption(GitProvider));
    if (git?.upsertPrComment === undefined) {
      return undefined;
    }
    return yield* git.upsertPrComment({
      repo: input.repo,
      prNumber: input.prNumber,
      marker: previewCommentMarker(input.previewName),
      body: formatLivePreviewComment(input),
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning(
          `[previews] Failed to post PR #${input.prNumber} comment for ${input.previewName} (check GitHub App Pull requests: Read & write permission): ${cause.message}`,
        )
      ),
      Effect.catch(() => Effect.succeed(undefined)),
    );
  });

/** Best-effort: update an existing sticky PR comment when a preview is torn down. */
export const notifyPreviewTornDown = (input: NotifyPreviewTornDownInput, gitOverride?: GitProviderShape) =>
  Effect.gen(function*() {
    const git = gitOverride ?? Option.getOrUndefined(yield* Effect.serviceOption(GitProvider));
    if (git?.upsertPrComment === undefined) {
      return undefined;
    }
    return yield* git.upsertPrComment({
      repo: input.repo,
      prNumber: input.prNumber,
      marker: previewCommentMarker(input.previewName),
      body: formatTornDownPreviewComment(input),
      updateOnly: true,
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logWarning(
          `[previews] Failed to update PR #${input.prNumber} teardown comment for ${input.previewName}: ${cause.message}`,
        )
      ),
      Effect.catch(() => Effect.succeed(undefined)),
    );
  });
