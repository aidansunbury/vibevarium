/**
 * GitHub Actions OIDC JWT verification using `jose`.
 *
 * GitHub Actions natively mints OIDC tokens from
 * `https://token.actions.githubusercontent.com` when a workflow grants
 * `permissions: { id-token: write }`. We verify the signature against GitHub's
 * JWKS, enforce `issuer`, `audience`, `repository_owner`, and critically pin
 * `job_workflow_ref` to the trusted reusable workflow so PR branches cannot
 * tamper with `.github/workflows/*` to exfiltrate deploy credentials.
 */
import * as Effect from "effect/Effect";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";

export const DEFAULT_GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const DEFAULT_GITHUB_OIDC_JWKS_URI = "https://token.actions.githubusercontent.com/.well-known/jwks";
export const DEFAULT_ALLOWED_WORKFLOW_REF = "aidansunbury/vibevarium/.github/workflows/deploy-app.yml@refs/heads/main";

export interface GitHubOidcConfig {
  /** Expected JWT audience (typically the control plane base URL, e.g. https://api.vibevarium.com). */
  readonly audience: string;
  /** Expected GitHub org/owner (e.g. terrarium-sandbox). */
  readonly repositoryOwner: string;
  /** Trusted reusable workflow ref pinned in `job_workflow_ref` (exact match). */
  readonly allowedWorkflowRef: string;
  /** Override issuer / JWKS URL for tests. */
  readonly issuer?: string | undefined;
  readonly jwksUri?: string | undefined;
}

export interface VerifiedGitHubOidcClaims {
  readonly repositoryOwner: string;
  readonly repository: string;
  readonly repoName: string;
  readonly ref: string;
  readonly sha: string;
  readonly eventName: string;
  readonly runId: string;
  readonly runAttempt: string;
  readonly runUrl: string;
  readonly jobWorkflowRef: string;
  readonly actor: string;
}

export class GitHubOidcError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "GitHubOidcError";
    this.status = status;
    this.code = code;
  }
}

const stringClaim = (payload: JWTPayload, key: string): string | undefined => {
  const value = payload[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
};

export const makeGitHubOidcVerifier = (config: GitHubOidcConfig) => {
  const issuer = (config.issuer ?? DEFAULT_GITHUB_OIDC_ISSUER).replace(/\/+$/, "");
  const jwks = createRemoteJWKSet(new URL(config.jwksUri ?? DEFAULT_GITHUB_OIDC_JWKS_URI));

  return (token: string): Effect.Effect<VerifiedGitHubOidcClaims, GitHubOidcError> =>
    Effect.tryPromise({
      try: async () => {
        const { payload } = await jwtVerify(token, jwks, {
          issuer,
          audience: config.audience,
          requiredClaims: ["sub", "exp", "iat"],
        });

        const repositoryOwner = stringClaim(payload, "repository_owner");
        const repository = stringClaim(payload, "repository");
        const ref = stringClaim(payload, "ref");
        const sha = stringClaim(payload, "sha");
        const eventName = stringClaim(payload, "event_name") ?? "";
        const runId = stringClaim(payload, "run_id") ?? "";
        const runAttempt = stringClaim(payload, "run_attempt") ?? "";
        const jobWorkflowRef = stringClaim(payload, "job_workflow_ref");
        const actor = stringClaim(payload, "actor") ?? "";

        if (!repositoryOwner || !repository || !ref || !sha || !/^\d+$/.test(runId) || !/^\d+$/.test(runAttempt)) {
          throw new GitHubOidcError(401, "invalid_oidc_claims", "GitHub OIDC token is missing required repository/ref/sha claims");
        }
        if (repositoryOwner.toLowerCase() !== config.repositoryOwner.toLowerCase()) {
          throw new GitHubOidcError(
            403,
            "repository_owner_mismatch",
            `OIDC token owner "${repositoryOwner}" is not allowed (expected "${config.repositoryOwner}")`,
          );
        }
        if (!jobWorkflowRef || jobWorkflowRef !== config.allowedWorkflowRef) {
          throw new GitHubOidcError(
            403,
            "untrusted_workflow",
            `OIDC job_workflow_ref "${jobWorkflowRef ?? ""}" does not match allowed reusable workflow "${config.allowedWorkflowRef}"`,
          );
        }

        const repoName = repository.split("/")[1];
        if (!repoName || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(repoName) ||
          repository.toLowerCase() !== `${repositoryOwner}/${repoName}`.toLowerCase()) {
          throw new GitHubOidcError(401, "invalid_oidc_claims", "Invalid app repository");
        }
        const runUrl = `https://github.com/${repository}/actions/runs/${runId}`;

        return {
          repositoryOwner,
          repository,
          repoName,
          ref,
          sha,
          eventName,
          runId,
          runAttempt,
          runUrl,
          jobWorkflowRef,
          actor,
        } satisfies VerifiedGitHubOidcClaims;
      },
      catch: (cause) =>
        cause instanceof GitHubOidcError
          ? cause
          : new GitHubOidcError(401, "invalid_oidc_token", cause instanceof Error ? cause.message : "OIDC verification failed"),
    });
};
