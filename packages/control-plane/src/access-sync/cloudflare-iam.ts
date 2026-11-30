/**
 * Cloudflare IAM client for per-app granular Worker permissions.
 *
 * Uses Cloudflare's Developer Platform IAM model (Resource Groups + User Groups):
 * - One Resource Group per app scoped to its individual Worker script tag:
 *     `scope: { key: "com.cloudflare.edge.worker.script.<tag>", objects: [{ key: "*" }] }`
 *   (Durable Objects automatically inherit the Worker's permissions.)
 * - One User Group per app (`vibevarium-app-<name>-admins`) bound to that
 *   Resource Group with the `Individual Workers Editor` role (`granular_workers_editor`),
 *   which grants deploy/edit/logs/bindings access without allowing Worker deletion.
 * - Membership is reconciled via a single idempotent `PUT /iam/user_groups/{id}/members`
 *   with `[{ id: accountMemberId }]`.
 *
 * Note: Per-resource IAM scoping for D1 databases and R2 buckets is not yet
 * exposed on Cloudflare's `iam/permission_groups` (those are currently
 * `com.cloudflare.api.account` account-wide only). We still look up and persist
 * `d1DatabaseId` / `r2BucketName` on `registry_apps` so adding them to the same
 * per-app Resource Group later requires no schema changes.
 */

export interface CloudflareIamOptions {
  readonly accountId: string;
  readonly apiToken: string;
  readonly fetch?: typeof globalThis.fetch | undefined;
}

export class CloudflareIamError extends Error {
  readonly status: number;
  readonly transient: boolean;

  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CloudflareIamError";
    this.status = status;
    this.transient = status === 429 || status >= 500 || status === 0;
  }
}

interface CloudflareEnvelope<T> {
  readonly success?: boolean;
  readonly errors?: ReadonlyArray<{ readonly code?: number; readonly message?: string }>;
  readonly result?: T;
  readonly result_info?: { readonly page?: number; readonly total_pages?: number };
}

interface PermissionGroup {
  readonly id: string;
  readonly name: string;
  readonly meta?: { readonly label?: string; readonly scopes?: string };
}

interface ResourceGroup {
  readonly id: string;
  readonly name: string;
}

interface UserGroup {
  readonly id: string;
  readonly name: string;
}

interface AccountMember {
  readonly id: string;
  readonly user?: { readonly email?: string };
}

interface WorkerScript {
  readonly id: string;
  readonly tag?: string;
}

interface D1DatabaseSummary {
  readonly uuid?: string;
  readonly name?: string;
}

export interface EnsureAppGroupsResult {
  readonly resourceGroupId: string;
  readonly userGroupId: string;
}

export interface SyncMembersResult {
  readonly syncedEmails: ReadonlyArray<string>;
  readonly invitedEmails: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

const API_BASE = "https://api.cloudflare.com/client/v4";
const GRANULAR_WORKERS_EDITOR_LABEL = "granular_workers_editor";
const GRANULAR_WORKERS_EDITOR_NAME = "Individual Workers Editor";

export class CloudflareIamClient {
  readonly #accountId: string;
  readonly #apiToken: string;
  readonly #fetch: typeof globalThis.fetch;
  #workerEditorPermGroupId: string | null = null;

  constructor(options: CloudflareIamOptions) {
    this.#accountId = options.accountId;
    this.#apiToken = options.apiToken;
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<CloudflareEnvelope<T>> {
    let res: Response;
    try {
      res = await this.#fetch(`${API_BASE}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${this.#apiToken}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (cause) {
      throw new CloudflareIamError(0, `Cloudflare IAM network error on ${method} ${path}: ${String(cause)}`, { cause });
    }
    const data = (await res.json().catch(() => ({}))) as CloudflareEnvelope<T>;
    if (!res.ok || data.success === false) {
      const detail = data.errors?.map((e) => e.message ?? String(e.code)).filter(Boolean).join("; ") || res.statusText;
      throw new CloudflareIamError(res.status, `Cloudflare IAM ${method} ${path} failed (${res.status}): ${detail}`);
    }
    return data;
  }

  /** Look up a Worker script's immutable `tag` (used in `com.cloudflare.edge.worker.script.<tag>`). */
  async getWorkerTag(workerName: string): Promise<string | null> {
    const res = await this.request<ReadonlyArray<WorkerScript>>(
      "GET",
      `/accounts/${this.#accountId}/workers/scripts`,
    );
    const script = res.result?.find((s) => s.id === workerName);
    return script?.tag ?? null;
  }

  /** Look up a D1 database UUID by name (e.g. `<app>-data`). */
  async getD1DatabaseId(databaseName: string): Promise<string | null> {
    const res = await this.request<ReadonlyArray<D1DatabaseSummary>>(
      "GET",
      `/accounts/${this.#accountId}/d1/database?name=${encodeURIComponent(databaseName)}`,
    );
    const db = res.result?.find((d) => d.name === databaseName);
    return db?.uuid ?? null;
  }

  /** Resolve and cache the account's `Individual Workers Editor` permission group ID. */
  async getWorkerEditorPermissionGroupId(): Promise<string> {
    if (this.#workerEditorPermGroupId !== null) return this.#workerEditorPermGroupId;
    let page = 1;
    let totalPages = 1;
    while (page <= Math.min(totalPages, 10)) {
      const res = await this.request<ReadonlyArray<PermissionGroup>>(
        "GET",
        `/accounts/${this.#accountId}/iam/permission_groups?per_page=100&page=${page}`,
      );
      totalPages = res.result_info?.total_pages ?? 1;
      const match = res.result?.find(
        (g) => g.meta?.label === GRANULAR_WORKERS_EDITOR_LABEL || g.name === GRANULAR_WORKERS_EDITOR_NAME,
      );
      if (match !== undefined) {
        this.#workerEditorPermGroupId = match.id;
        return match.id;
      }
      page++;
    }
    throw new CloudflareIamError(
      404,
      `Cloudflare account does not expose the "${GRANULAR_WORKERS_EDITOR_NAME}" (${GRANULAR_WORKERS_EDITOR_LABEL}) permission group`,
    );
  }

  /**
   * Ensure the app's per-Worker Resource Group and admin User Group exist.
   * Reuses persisted IDs or existing groups with the canonical Vibevarium name.
   */
  async ensureAppGroups(input: {
    readonly appName: string;
    readonly workerTag: string;
    readonly resourceGroupId: string | null;
    readonly userGroupId: string | null;
  }): Promise<EnsureAppGroupsResult> {
    const rgName = `vibevarium-app-${input.appName}`;
    const ugName = `vibevarium-app-${input.appName}-admins`;

    let resourceGroupId = input.resourceGroupId;
    if (resourceGroupId === null) {
      const existingRgs = await this.request<ReadonlyArray<ResourceGroup>>(
        "GET",
        `/accounts/${this.#accountId}/iam/resource_groups?name=${encodeURIComponent(rgName)}`,
      );
      const found = existingRgs.result?.find((g) => g.name === rgName);
      if (found !== undefined) {
        resourceGroupId = found.id;
      } else {
        const created = await this.request<ResourceGroup>(
          "POST",
          `/accounts/${this.#accountId}/iam/resource_groups`,
          {
            name: rgName,
            scope: {
              key: `com.cloudflare.edge.worker.script.${input.workerTag}`,
              objects: [{ key: "*" }],
            },
          },
        );
        if (created.result?.id === undefined) {
          throw new CloudflareIamError(502, `Cloudflare did not return an ID for resource group ${rgName}`);
        }
        resourceGroupId = created.result.id;
      }
    }

    let userGroupId = input.userGroupId;
    if (userGroupId === null) {
      const existingUgs = await this.request<ReadonlyArray<UserGroup>>(
        "GET",
        `/accounts/${this.#accountId}/iam/user_groups?name=${encodeURIComponent(ugName)}`,
      );
      const found = existingUgs.result?.find((g) => g.name === ugName);
      if (found !== undefined) {
        userGroupId = found.id;
      } else {
        const editorPermId = await this.getWorkerEditorPermissionGroupId();
        const created = await this.request<UserGroup>(
          "POST",
          `/accounts/${this.#accountId}/iam/user_groups`,
          {
            name: ugName,
            policies: [
              {
                access: "allow",
                permission_groups: [{ id: editorPermId }],
                resource_groups: [{ id: resourceGroupId }],
              },
            ],
          },
        );
        if (created.result?.id === undefined) {
          throw new CloudflareIamError(502, `Cloudflare did not return an ID for user group ${ugName}`);
        }
        userGroupId = created.result.id;
      }
    }

    return { resourceGroupId, userGroupId };
  }

  /**
   * Reconcile the User Group's membership list to match `desiredEmails`.
   * Resolves existing account members by email; invites missing emails with no
   * direct policies so their access is scoped solely to their User Groups.
   */
  async syncUserGroupMembers(
    userGroupId: string,
    desiredEmails: ReadonlyArray<string>,
  ): Promise<SyncMembersResult> {
    const normalized = Array.from(
      new Set(desiredEmails.map((e) => e.trim().toLowerCase()).filter((e) => e.length > 0)),
    );

    const byEmail = new Map<string, string>();
    let page = 1;
    let totalPages = 1;
    while (page <= Math.min(totalPages, 10)) {
      const res = await this.request<ReadonlyArray<AccountMember>>(
        "GET",
        `/accounts/${this.#accountId}/members?per_page=100&page=${page}`,
      );
      totalPages = res.result_info?.total_pages ?? 1;
      for (const member of res.result ?? []) {
        const email = member.user?.email?.trim().toLowerCase();
        if (email !== undefined && email.length > 0) {
          byEmail.set(email, member.id);
        }
      }
      page++;
    }

    const memberIds: Array<{ readonly id: string }> = [];
    const syncedEmails: Array<string> = [];
    const invitedEmails: Array<string> = [];
    const warnings: Array<string> = [];

    for (const email of normalized) {
      let memberId = byEmail.get(email);
      if (memberId === undefined) {
        try {
          const invited = await this.request<AccountMember>(
            "POST",
            `/accounts/${this.#accountId}/members`,
            { email, policies: [] },
          );
          if (invited.result?.id !== undefined) {
            memberId = invited.result.id;
            byEmail.set(email, memberId);
            invitedEmails.push(email);
          } else {
            warnings.push(`Cloudflare invite for ${email} did not return a member ID`);
          }
        } catch (cause) {
          warnings.push(
            `Could not invite ${email} to Cloudflare account: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
          continue;
        }
      }
      if (memberId !== undefined) {
        memberIds.push({ id: memberId });
        syncedEmails.push(email);
      }
    }

    await this.request(
      "PUT",
      `/accounts/${this.#accountId}/iam/user_groups/${userGroupId}/members`,
      memberIds,
    );

    return { syncedEmails, invitedEmails, warnings };
  }

  /** Delete an app's User Group and Resource Group (ignores 404). */
  async deleteAppGroups(input: {
    readonly userGroupId: string | null;
    readonly resourceGroupId: string | null;
  }): Promise<void> {
    if (input.userGroupId !== null) {
      await this.request(
        "DELETE",
        `/accounts/${this.#accountId}/iam/user_groups/${input.userGroupId}`,
      ).catch((cause: unknown) => {
        if (cause instanceof CloudflareIamError && cause.status === 404) return;
        throw cause;
      });
    }
    if (input.resourceGroupId !== null) {
      await this.request(
        "DELETE",
        `/accounts/${this.#accountId}/iam/resource_groups/${input.resourceGroupId}`,
      ).catch((cause: unknown) => {
        if (cause instanceof CloudflareIamError && cause.status === 404) return;
        throw cause;
      });
    }
  }
}
