/**
 * External access sync (GitHub repository collaborators + Cloudflare granular Worker IAM).
 *
 * Role matrix:
 * - App `member`: GitHub repo write (`push`), NO Cloudflare access.
 * - App `admin`:  GitHub repo maintain (`maintain`), Cloudflare `Individual Workers Editor`
 *                 scoped to the app's Worker (+ inherited Durable Objects).
 * - Removed:      GitHub collaborator revoked, removed from the app's Cloudflare User Group.
 *
 * Best-effort by design:
 * - Never blocks or rolls back Vibevarium ACL writes.
 * - Cleanly skips unconfigured providers (e.g. local dev) or users without a GitHub handle.
 * - Validates GitHub handles against org membership before granting repo access so a typo
 *   can never invite an external GitHub account.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Acl } from "../acl/index.ts";
import { Registry } from "../registry/index.ts";
import { GitProvider } from "../scaffold/git-provider.ts";
import { CloudflareIamClient, CloudflareIamError } from "./cloudflare-iam.ts";

export interface SyncAppAccessInput {
  readonly app: string;
  /** GitHub handles to explicitly revoke (e.g. removed member or old handle after rename). */
  readonly revokeGithubUsernames?: ReadonlyArray<string> | undefined;
}

export interface SyncAppAccessResult {
  readonly app: string;
  readonly github: {
    readonly enabled: boolean;
    readonly granted: ReadonlyArray<{ readonly username: string; readonly permission: "push" | "maintain" }>;
    readonly revoked: ReadonlyArray<string>;
    readonly skippedMissingHandle: ReadonlyArray<string>;
    readonly warnings: ReadonlyArray<string>;
  };
  readonly cloudflare: {
    readonly enabled: boolean;
    readonly syncedEmails: ReadonlyArray<string>;
    readonly invitedEmails: ReadonlyArray<string>;
    readonly skippedMissingEmail: ReadonlyArray<string>;
    readonly warnings: ReadonlyArray<string>;
  };
}

export class AccessSync extends Context.Service<AccessSync, {
  readonly syncApp: (input: SyncAppAccessInput) => Effect.Effect<SyncAppAccessResult>;
  readonly cleanupApp: (app: string) => Effect.Effect<void>;
}>()("@vibevarium/control-plane/access-sync/AccessSync") {
  static readonly layer = (options: {
    readonly cloudflare?: {
      readonly accountId: string;
      readonly apiToken: string;
      readonly fetch?: typeof globalThis.fetch | undefined;
    } | undefined;
  } = {}) =>
    Layer.effect(AccessSync)(Effect.gen(function*() {
      const acl = yield* Acl;
      const registry = yield* Registry;
      const gitOption = yield* Effect.serviceOption(GitProvider);
      const cfClient = options.cloudflare === undefined
        ? null
        : new CloudflareIamClient(options.cloudflare);

      const syncApp = Effect.fnUntraced(function*(input: SyncAppAccessInput) {
        const appOption = yield* registry.get(input.app);
        const result: {
          github: {
            enabled: boolean;
            granted: Array<{ username: string; permission: "push" | "maintain" }>;
            revoked: Array<string>;
            skippedMissingHandle: Array<string>;
            warnings: Array<string>;
          };
          cloudflare: {
            enabled: boolean;
            syncedEmails: Array<string>;
            invitedEmails: Array<string>;
            skippedMissingEmail: Array<string>;
            warnings: Array<string>;
          };
        } = {
          github: {
            enabled: false,
            granted: [],
            revoked: [],
            skippedMissingHandle: [],
            warnings: [],
          },
          cloudflare: {
            enabled: false,
            syncedEmails: [],
            invitedEmails: [],
            skippedMissingEmail: [],
            warnings: [],
          },
        };

        if (Option.isNone(appOption)) {
          return { app: input.app, ...result } satisfies SyncAppAccessResult;
        }
        const appRow = appOption.value;
        // Preview apps are ephemeral and share the parent app's repo; don't sync external IAM for them.
        if (appRow.previewOf !== null) {
          return { app: input.app, ...result } satisfies SyncAppAccessResult;
        }

        const members = yield* acl.listMembers(input.app);

        // --- 1. GitHub repository collaborator sync (members -> push, admins -> maintain) ---
        const git = Option.getOrUndefined(gitOption);
        if (git?.addCollaborator !== undefined && git?.removeCollaborator !== undefined) {
          result.github.enabled = true;
          const activeHandles = new Set<string>();

          for (const member of members) {
            const handle = member.githubUsername?.trim();
            if (!handle) {
              result.github.skippedMissingHandle.push(member.userSub);
              continue;
            }
            activeHandles.add(handle.toLowerCase());
            const permission = member.role === "admin" ? "maintain" : "push";

            if (git.isOrgMember !== undefined) {
              const isMemberResult = yield* git.isOrgMember(handle).pipe(Effect.result);
              if (isMemberResult._tag === "Failure") {
                result.github.warnings.push(
                  `GitHub org membership check failed for @${handle}: ${isMemberResult.failure.message}`,
                );
                continue;
              }
              if (!isMemberResult.success) {
                result.github.warnings.push(
                  `Skipped @${handle}: not a member of the configured GitHub organization`,
                );
                continue;
              }
            }

            const grantResult = yield* git.addCollaborator(input.app, handle, permission).pipe(Effect.result);
            if (grantResult._tag === "Failure") {
              result.github.warnings.push(
                `Failed to grant @${handle} (${permission}) on ${input.app}: ${grantResult.failure.message}`,
              );
            } else {
              result.github.granted.push({ username: handle, permission });
            }
          }

          for (const revokeHandle of input.revokeGithubUsernames ?? []) {
            const trimmed = revokeHandle.trim();
            if (!trimmed || activeHandles.has(trimmed.toLowerCase())) continue;
            const revokeResult = yield* git.removeCollaborator(input.app, trimmed).pipe(Effect.result);
            if (revokeResult._tag === "Failure") {
              result.github.warnings.push(
                `Failed to revoke @${trimmed} on ${input.app}: ${revokeResult.failure.message}`,
              );
            } else {
              result.github.revoked.push(trimmed);
            }
          }
        }

        // --- 2. Cloudflare granular Worker IAM sync (admins only -> Individual Workers Editor) ---
        if (cfClient !== null) {
          result.cloudflare.enabled = true;
          const adminMembers = members.filter((m) => m.role === "admin");
          const desiredEmails: Array<string> = [];
          for (const admin of adminMembers) {
            const email = (admin.cloudflareEmail ?? admin.userEmail)?.trim();
            if (!email) {
              result.cloudflare.skippedMissingEmail.push(admin.userSub);
              continue;
            }
            desiredEmails.push(email);
          }

          try {
            let workerTag = appRow.cfWorkerTag;
            if (workerTag === null) {
              workerTag = yield* Effect.promise(() => cfClient.getWorkerTag(input.app));
              if (workerTag !== null) {
                yield* registry.updateCloudflareResources(input.app, { cfWorkerTag: workerTag });
              }
            }

            // Best-effort backfill of D1 database UUID for future per-DB IAM scoping.
            if (appRow.d1DatabaseId === null) {
              const d1Id = yield* Effect.promise(() => cfClient.getD1DatabaseId(`${input.app}-data`)).pipe(
                Effect.catch(() => Effect.succeed(null)),
              );
              if (d1Id !== null) {
                yield* registry.updateCloudflareResources(input.app, { d1DatabaseId: d1Id });
              }
            }

            if (workerTag === null) {
              result.cloudflare.warnings.push(
                `Worker "${input.app}" not found in Cloudflare account yet; skipped IAM sync`,
              );
            } else {
              const groups = yield* Effect.promise(() =>
                cfClient.ensureAppGroups({
                  appName: input.app,
                  workerTag: workerTag!,
                  resourceGroupId: appRow.cfResourceGroupId,
                  userGroupId: appRow.cfUserGroupId,
                })
              );
              if (
                groups.resourceGroupId !== appRow.cfResourceGroupId ||
                groups.userGroupId !== appRow.cfUserGroupId
              ) {
                yield* registry.updateCloudflareResources(input.app, {
                  cfResourceGroupId: groups.resourceGroupId,
                  cfUserGroupId: groups.userGroupId,
                });
              }

              const synced = yield* Effect.promise(() =>
                cfClient.syncUserGroupMembers(groups.userGroupId, desiredEmails)
              );
              result.cloudflare.syncedEmails.push(...synced.syncedEmails);
              result.cloudflare.invitedEmails.push(...synced.invitedEmails);
              result.cloudflare.warnings.push(...synced.warnings);
            }
          } catch (cause) {
            const message = cause instanceof CloudflareIamError || cause instanceof Error
              ? cause.message
              : String(cause);
            result.cloudflare.warnings.push(message);
          }
        }

        return { app: input.app, ...result } satisfies SyncAppAccessResult;
      });

      const cleanupApp = Effect.fnUntraced(function*(app: string) {
        if (cfClient === null) return;
        const appOption = yield* registry.get(app);
        if (Option.isNone(appOption)) return;
        const { cfUserGroupId, cfResourceGroupId } = appOption.value;
        if (cfUserGroupId === null && cfResourceGroupId === null) return;
        yield* Effect.promise(() =>
          cfClient.deleteAppGroups({ userGroupId: cfUserGroupId, resourceGroupId: cfResourceGroupId })
        ).pipe(
          Effect.tapError((cause) => Effect.logWarning(`Failed to clean up Cloudflare IAM groups for ${app}: ${String(cause)}`)),
          Effect.ignore,
        );
      });

      return AccessSync.of({ syncApp, cleanupApp });
    }));
}
