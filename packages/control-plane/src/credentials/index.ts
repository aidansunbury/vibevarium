/**
 * Unified Service Accounts (`svc:<slug>`) and API Keys (`vv_sk_*` + `vv_pat_*`).
 *
 * Design:
 * - One unified `service_accounts` model:
 *   - `ownerApp !== null`: created/managed by that app's admins; auto-granted
 *     membership on `ownerApp`; cascades on app delete.
 *   - `ownerApp === null`: platform/cross-app service account managed by
 *     superadmins; explicitly granted membership on whichever apps it needs.
 * - Service accounts are ALWAYS deny-by-default across all apps (even internal
 *   ones) — they must have an explicit `app_acl_members` row for an app.
 * - API keys store only `sha256(rawToken)` in Postgres; raw tokens are returned
 *   once at creation.
 *   - `vv_sk_*`: service account API key
 *   - `vv_pat_*`: human Personal Access Token (attenuated: user's ACL ∩ token scope)
 */
import { createHash, randomBytes } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Acl, SERVICE_SUB_PREFIX } from "../acl/index.ts";
import { Database } from "../store/database.ts";
import {
  apiKeys,
  appAclMembers,
  appRoleAssignments,
  platformUsers,
  serviceAccounts,
  type AclRole,
  type ApiKeyPrincipalType,
  type AppScopeMode,
} from "../store/schema.ts";

export class CredentialsError extends Error {
  readonly status: number;

  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CredentialsError";
    this.status = status;
  }
}

export const SERVICE_KEY_PREFIX = "vv_sk_";
export const PAT_KEY_PREFIX = "vv_pat_";

export const isApiKeyToken = (token: string): boolean =>
  token.startsWith(SERVICE_KEY_PREFIX) || token.startsWith(PAT_KEY_PREFIX);

export const hashApiKey = (rawToken: string): string =>
  createHash("sha256").update(rawToken).digest("hex");

const slugPattern = /^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;

const slugify = (name: string): string => {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
  const suffix = randomBytes(3).toString("hex");
  return base.length > 0 ? `${base}-${suffix}` : `bot-${suffix}`;
};

export interface ServiceAccountView {
  readonly id: string;
  readonly slug: string;
  readonly sub: string;
  readonly name: string;
  readonly ownerApp: string | null;
  readonly createdBy: string | null;
  readonly disabledAt: string | null;
  readonly createdAt: string;
  readonly apps: ReadonlyArray<{
    readonly app: string;
    readonly role: AclRole;
    readonly appRoles: ReadonlyArray<string>;
  }>;
  readonly activeKeyCount: number;
}

export interface ApiKeyView {
  readonly id: string;
  readonly principalType: ApiKeyPrincipalType;
  readonly principalSub: string;
  readonly name: string;
  readonly prefix: string;
  readonly appScopeMode: AppScopeMode;
  readonly allowedApps: ReadonlyArray<string>;
  readonly permissionCaps: ReadonlyArray<string> | null;
  readonly appPermissionCaps: Readonly<Record<string, ReadonlyArray<string>>> | null;
  readonly allowControlPlane: boolean;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly lastUsedAt: string | null;
  readonly createdAt: string;
}

export type KeyIntrospectionResult =
  | { readonly active: false }
  | {
      readonly active: true;
      readonly keyId: string;
      readonly principalType: ApiKeyPrincipalType;
      readonly sub: string;
      readonly name: string | null;
      readonly ownerApp: string | null;
      readonly appScopeMode: AppScopeMode;
      readonly allowedApps: ReadonlyArray<string>;
      readonly permissionCaps: ReadonlyArray<string> | null;
      readonly appPermissionCaps: Readonly<Record<string, ReadonlyArray<string>>> | null;
      readonly allowControlPlane: boolean;
    };

export interface CreateServiceAccountInput {
  readonly name: string;
  readonly slug?: string | undefined;
  readonly ownerApp?: string | null | undefined;
  readonly createdBy?: string | undefined;
  readonly initialRole?: AclRole | undefined;
  readonly appRoles?: ReadonlyArray<string> | undefined;
}

export interface CreateApiKeyInput {
  readonly principalType: ApiKeyPrincipalType;
  readonly principalSub: string;
  readonly name: string;
  readonly appScopeMode?: AppScopeMode | undefined;
  readonly allowedApps?: ReadonlyArray<string> | undefined;
  readonly permissionCaps?: ReadonlyArray<string> | null | undefined;
  readonly appPermissionCaps?: Readonly<Record<string, ReadonlyArray<string>>> | null | undefined;
  readonly allowControlPlane?: boolean | undefined;
  readonly expiresAt?: string | null | undefined;
}

export class Credentials extends Context.Service<Credentials, {
  readonly createServiceAccount: (
    input: CreateServiceAccountInput,
  ) => Effect.Effect<ServiceAccountView, CredentialsError>;
  readonly listServiceAccounts: (
    filter?: { readonly ownerApp?: string | null | undefined },
  ) => Effect.Effect<ReadonlyArray<ServiceAccountView>>;
  readonly getServiceAccount: (id: string) => Effect.Effect<ServiceAccountView | undefined>;
  readonly deleteServiceAccount: (id: string) => Effect.Effect<void, CredentialsError>;
  readonly createApiKey: (
    input: CreateApiKeyInput,
  ) => Effect.Effect<{ readonly key: ApiKeyView; readonly rawToken: string }, CredentialsError>;
  readonly listApiKeys: (
    filter: { readonly principalType: ApiKeyPrincipalType; readonly principalSub: string },
  ) => Effect.Effect<ReadonlyArray<ApiKeyView>>;
  readonly getApiKey: (id: string) => Effect.Effect<ApiKeyView | undefined>;
  readonly revokeApiKey: (id: string) => Effect.Effect<void, CredentialsError>;
  readonly introspectKeyHash: (keyHash: string) => Effect.Effect<KeyIntrospectionResult>;
  readonly introspectRawKey: (rawToken: string) => Effect.Effect<KeyIntrospectionResult>;
}>()("@vibevarium/control-plane/credentials/Credentials") {
  static readonly layer = Layer.effect(Credentials)(Effect.gen(function*() {
    const { db } = yield* Database;
    const acl = yield* Acl;
    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

    const hydrateServiceAccounts = Effect.fnUntraced(function*(
      rows: ReadonlyArray<typeof serviceAccounts.$inferSelect>,
    ) {
      if (rows.length === 0) return [] as ReadonlyArray<ServiceAccountView>;
      const subs = rows.map((row) => `${SERVICE_SUB_PREFIX}${row.slug}`);
      const [memberRows, roleRows, keyRows] = yield* Effect.promise(() =>
        Promise.all([
          db.select().from(appAclMembers).where(inArray(appAclMembers.userSub, subs)),
          db.select().from(appRoleAssignments).where(inArray(appRoleAssignments.principalSub, subs)),
          db.select({
            principalSub: apiKeys.principalSub,
            revokedAt: apiKeys.revokedAt,
            expiresAt: apiKeys.expiresAt,
          }).from(apiKeys).where(
            and(eq(apiKeys.principalType, "service"), inArray(apiKeys.principalSub, subs)),
          ),
        ])
      );

      const rolesByKey = new Map<string, Array<string>>();
      for (const r of roleRows) {
        const k = `${r.app}\0${r.principalSub}`;
        const list = rolesByKey.get(k) ?? [];
        list.push(r.role);
        rolesByKey.set(k, list);
      }
      const membersBySub = new Map<string, Array<{ app: string; role: AclRole; appRoles: ReadonlyArray<string> }>>();
      for (const m of memberRows) {
        const list = membersBySub.get(m.userSub) ?? [];
        const customRoles = Array.from(new Set(rolesByKey.get(`${m.app}\0${m.userSub}`) ?? [])).sort();
        list.push({ app: m.app, role: m.role, appRoles: customRoles });
        membersBySub.set(m.userSub, list);
      }
      const nowMs = Date.now();
      const activeKeysBySub = new Map<string, number>();
      for (const k of keyRows) {
        if (k.revokedAt !== null) continue;
        if (k.expiresAt !== null) {
          const expMs = Date.parse(k.expiresAt);
          if (Number.isNaN(expMs) || expMs <= nowMs) continue;
        }
        activeKeysBySub.set(k.principalSub, (activeKeysBySub.get(k.principalSub) ?? 0) + 1);
      }

      return rows.map((row): ServiceAccountView => {
        const sub = `${SERVICE_SUB_PREFIX}${row.slug}`;
        return {
          id: row.id,
          slug: row.slug,
          sub,
          name: row.name,
          ownerApp: row.ownerApp,
          createdBy: row.createdBy,
          disabledAt: row.disabledAt,
          createdAt: row.createdAt,
          apps: (membersBySub.get(sub) ?? []).sort((a, b) => a.app.localeCompare(b.app)),
          activeKeyCount: activeKeysBySub.get(sub) ?? 0,
        };
      });
    });

    const createServiceAccount = Effect.fnUntraced(function*(input: CreateServiceAccountInput) {
      const name = input.name.trim();
      if (name.length === 0 || name.length > 100) {
        return yield* Effect.fail(new CredentialsError(400, "Service account name must be 1–100 characters"));
      }
      const ownerApp = input.ownerApp === undefined || input.ownerApp === null ? null : input.ownerApp.trim();
      if (ownerApp !== null) {
        const policy = yield* acl.policyApp(ownerApp);
        if (policy === undefined) {
          return yield* Effect.fail(new CredentialsError(404, `App ${ownerApp} does not exist`));
        }
        if (policy !== ownerApp) {
          return yield* Effect.fail(new CredentialsError(409, `Create service accounts on ${policy}, not preview ${ownerApp}`));
        }
      }

      const rawSlug = input.slug?.trim();
      const slug = rawSlug && rawSlug.length > 0 ? rawSlug : slugify(ownerApp ? `${ownerApp}-${name}` : name);
      if (!slugPattern.test(slug)) {
        return yield* Effect.fail(
          new CredentialsError(400, "Slug must be lower-kebab-case alphanumeric (1–48 characters)"),
        );
      }

      const existing = yield* Effect.promise(() =>
        db.select({ id: serviceAccounts.id }).from(serviceAccounts).where(eq(serviceAccounts.slug, slug)).limit(1)
      );
      if (existing[0] !== undefined) {
        return yield* Effect.fail(new CredentialsError(409, `Service account slug '${slug}' is already taken`));
      }

      const id = `sa_${randomBytes(9).toString("base64url")}`;
      const [inserted] = yield* Effect.promise(() =>
        db.insert(serviceAccounts).values({
          id,
          slug,
          name,
          ownerApp,
          createdBy: input.createdBy ?? null,
        }).returning()
      );
      if (inserted === undefined) {
        return yield* Effect.fail(new CredentialsError(500, "Failed to create service account"));
      }

      const sub = `${SERVICE_SUB_PREFIX}${slug}`;
      if (ownerApp !== null) {
        yield* acl.addMember(ownerApp, sub, input.initialRole ?? "member").pipe(
          Effect.mapError((err) => new CredentialsError(err.status, err.message)),
        );
        if (input.appRoles !== undefined && input.appRoles.length > 0) {
          yield* acl.setMemberAppRoles(ownerApp, sub, input.appRoles).pipe(
            Effect.mapError((err) => new CredentialsError(err.status, err.message)),
          );
        }
      }

      const hydrated = yield* hydrateServiceAccounts([inserted]);
      return hydrated[0]!;
    });

    const listServiceAccounts = Effect.fnUntraced(function*(
      filter?: { readonly ownerApp?: string | null | undefined },
    ) {
      const rows = yield* Effect.promise(() => {
        if (filter?.ownerApp !== undefined && filter.ownerApp !== null) {
          return db.select().from(serviceAccounts)
            .where(eq(serviceAccounts.ownerApp, filter.ownerApp))
            .orderBy(desc(serviceAccounts.createdAt));
        }
        return db.select().from(serviceAccounts).orderBy(desc(serviceAccounts.createdAt));
      });
      const filtered = filter?.ownerApp === null
        ? rows.filter((r) => r.ownerApp === null)
        : rows;
      return yield* hydrateServiceAccounts(filtered);
    });

    const getServiceAccount = Effect.fnUntraced(function*(id: string) {
      const [row] = yield* Effect.promise(() =>
        db.select().from(serviceAccounts).where(eq(serviceAccounts.id, id)).limit(1)
      );
      if (row === undefined) return undefined;
      const hydrated = yield* hydrateServiceAccounts([row]);
      return hydrated[0];
    });

    const deleteServiceAccount = Effect.fnUntraced(function*(id: string) {
      const [row] = yield* Effect.promise(() =>
        db.select().from(serviceAccounts).where(eq(serviceAccounts.id, id)).limit(1)
      );
      if (row === undefined) {
        return yield* Effect.fail(new CredentialsError(404, `Service account ${id} not found`));
      }
      const sub = `${SERVICE_SUB_PREFIX}${row.slug}`;
      yield* Effect.promise(() =>
        Promise.all([
          db.delete(apiKeys).where(and(eq(apiKeys.principalType, "service"), eq(apiKeys.principalSub, sub))),
          db.delete(appRoleAssignments).where(eq(appRoleAssignments.principalSub, sub)),
          db.delete(appAclMembers).where(eq(appAclMembers.userSub, sub)),
          db.delete(serviceAccounts).where(eq(serviceAccounts.id, id)),
        ])
      );
    });

    const toApiKeyView = (row: typeof apiKeys.$inferSelect): ApiKeyView => ({
      id: row.id,
      principalType: row.principalType,
      principalSub: row.principalSub,
      name: row.name,
      prefix: row.prefix,
      appScopeMode: row.appScopeMode,
      allowedApps: row.allowedApps,
      permissionCaps: row.permissionCaps ?? null,
      appPermissionCaps: row.appPermissionCaps ?? null,
      allowControlPlane: row.allowControlPlane,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
      lastUsedAt: row.lastUsedAt,
      createdAt: row.createdAt,
    });

    const normalizeAppPermissionCaps = (
      raw: Readonly<Record<string, ReadonlyArray<string>>> | null | undefined,
    ): Record<string, ReadonlyArray<string>> | null => {
      if (raw === undefined || raw === null) return null;
      const entries: Record<string, ReadonlyArray<string>> = {};
      for (const [appKey, scopes] of Object.entries(raw)) {
        const app = appKey.trim();
        if (app.length === 0) continue;
        const cleaned = Array.from(new Set(scopes.map((s) => s.trim()).filter(Boolean))).sort();
        if (cleaned.length > 0) {
          entries[app] = cleaned;
        }
      }
      return Object.keys(entries).length > 0 ? entries : null;
    };

    const createApiKey = Effect.fnUntraced(function*(input: CreateApiKeyInput) {
      const name = input.name.trim();
      if (name.length === 0 || name.length > 100) {
        return yield* Effect.fail(new CredentialsError(400, "Key name must be 1–100 characters"));
      }
      if (input.expiresAt !== undefined && input.expiresAt !== null) {
        const parsed = Date.parse(input.expiresAt);
        if (!Number.isFinite(parsed) || parsed <= Date.now()) {
          return yield* Effect.fail(new CredentialsError(400, "expiresAt must be a valid future ISO timestamp"));
        }
      }

      const id = `key_${randomBytes(9).toString("base64url")}`;
      const prefixTag = input.principalType === "service" ? SERVICE_KEY_PREFIX : PAT_KEY_PREFIX;
      const shortPrefix = `${prefixTag}${randomBytes(4).toString("hex")}`;
      const secretPart = randomBytes(32).toString("base64url");
      const rawToken = `${shortPrefix}_${secretPart}`;
      const keyHash = hashApiKey(rawToken);

      const appScopeMode: AppScopeMode = input.appScopeMode ?? "all";
      const appPermissionCaps = normalizeAppPermissionCaps(input.appPermissionCaps);
      const allowedAppSet = new Set(
        appScopeMode === "selected"
          ? (input.allowedApps ?? []).map((a) => a.trim()).filter(Boolean)
          : [],
      );
      if (appScopeMode === "selected" && appPermissionCaps !== null) {
        for (const app of Object.keys(appPermissionCaps)) {
          if (!allowedAppSet.has(app)) {
            return yield* Effect.fail(
              new CredentialsError(400, `appPermissionCaps references '${app}' which is not in allowedApps`),
            );
          }
        }
      }
      const allowedApps = Array.from(allowedAppSet).sort();
      const permissionCaps = input.permissionCaps === undefined || input.permissionCaps === null
        ? null
        : Array.from(new Set(input.permissionCaps.map((p) => p.trim()).filter(Boolean))).sort();
      const normalizedPermissionCaps = permissionCaps !== null && permissionCaps.length > 0 ? permissionCaps : null;

      // Only unscoped/all-app human PATs may access control-plane management APIs;
      // app-selected PATs and service account keys are strictly app-plane credentials.
      const allowControlPlane = input.principalType === "user" && appScopeMode === "all"
        ? (input.allowControlPlane ?? (normalizedPermissionCaps === null && appPermissionCaps === null))
        : false;
      if (input.allowControlPlane === true && !allowControlPlane) {
        return yield* Effect.fail(
          new CredentialsError(400, "allowControlPlane can only be enabled on all-app personal access tokens"),
        );
      }

      const [row] = yield* Effect.promise(() =>
        db.insert(apiKeys).values({
          id,
          principalType: input.principalType,
          principalSub: input.principalSub,
          name,
          prefix: shortPrefix,
          keyHash,
          appScopeMode,
          allowedApps,
          permissionCaps: normalizedPermissionCaps,
          appPermissionCaps,
          allowControlPlane,
          expiresAt: input.expiresAt ?? null,
        }).returning()
      );
      if (row === undefined) {
        return yield* Effect.fail(new CredentialsError(500, "Failed to create API key"));
      }
      return { key: toApiKeyView(row), rawToken };
    });

    const listApiKeys = Effect.fnUntraced(function*(
      filter: { readonly principalType: ApiKeyPrincipalType; readonly principalSub: string },
    ) {
      const rows = yield* Effect.promise(() =>
        db.select().from(apiKeys)
          .where(and(eq(apiKeys.principalType, filter.principalType), eq(apiKeys.principalSub, filter.principalSub)))
          .orderBy(desc(apiKeys.createdAt))
      );
      return rows.map(toApiKeyView);
    });

    const getApiKey = Effect.fnUntraced(function*(id: string) {
      const [row] = yield* Effect.promise(() =>
        db.select().from(apiKeys).where(eq(apiKeys.id, id)).limit(1)
      );
      return row === undefined ? undefined : toApiKeyView(row);
    });

    const revokeApiKey = Effect.fnUntraced(function*(id: string) {
      const now = yield* nowIso;
      const [updated] = yield* Effect.promise(() =>
        db.update(apiKeys).set({ revokedAt: now }).where(eq(apiKeys.id, id)).returning()
      );
      if (updated === undefined) {
        return yield* Effect.fail(new CredentialsError(404, `API key ${id} not found`));
      }
    });

    const introspectKeyHash = Effect.fnUntraced(function*(keyHash: string) {
      const normalized = keyHash.trim().toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(normalized)) {
        return { active: false } as KeyIntrospectionResult;
      }
      const [row] = yield* Effect.promise(() =>
        db.select().from(apiKeys).where(eq(apiKeys.keyHash, normalized)).limit(1)
      );
      if (row === undefined || row.revokedAt !== null) {
        return { active: false } as KeyIntrospectionResult;
      }
      const now = yield* nowIso;
      if (row.expiresAt !== null) {
        const expMs = Date.parse(row.expiresAt);
        if (Number.isNaN(expMs) || expMs <= Date.now()) {
          return { active: false } as KeyIntrospectionResult;
        }
      }

      let displayName: string | null = null;
      let ownerApp: string | null = null;
      if (row.principalType === "service") {
        const slug = row.principalSub.startsWith(SERVICE_SUB_PREFIX)
          ? row.principalSub.slice(SERVICE_SUB_PREFIX.length)
          : row.principalSub;
        const [svc] = yield* Effect.promise(() =>
          db.select().from(serviceAccounts).where(eq(serviceAccounts.slug, slug)).limit(1)
        );
        if (svc === undefined || svc.disabledAt !== null) {
          return { active: false } as KeyIntrospectionResult;
        }
        displayName = svc.name;
        ownerApp = svc.ownerApp;
      } else {
        const [user] = yield* Effect.promise(() =>
          db.select({ name: platformUsers.name }).from(platformUsers)
            .where(eq(platformUsers.sub, row.principalSub)).limit(1)
        );
        displayName = user?.name ?? null;
      }

      // Best-effort last_used_at touch (never fails introspection).
      yield* Effect.promise(() =>
        db.update(apiKeys).set({ lastUsedAt: now }).where(eq(apiKeys.id, row.id))
      ).pipe(Effect.ignore);

      return {
        active: true,
        keyId: row.id,
        principalType: row.principalType,
        sub: row.principalSub,
        name: displayName,
        ownerApp,
        appScopeMode: row.appScopeMode,
        allowedApps: row.allowedApps,
        permissionCaps: row.permissionCaps ?? null,
        appPermissionCaps: row.appPermissionCaps ?? null,
        allowControlPlane: row.allowControlPlane,
      } as KeyIntrospectionResult;
    });

    const introspectRawKey = (rawToken: string) =>
      isApiKeyToken(rawToken) ? introspectKeyHash(hashApiKey(rawToken)) : Effect.succeed({ active: false } as const);

    return Credentials.of({
      createServiceAccount,
      listServiceAccounts,
      getServiceAccount,
      deleteServiceAccount,
      createApiKey,
      listApiKeys,
      getApiKey,
      revokeApiKey,
      introspectKeyHash,
      introspectRawKey,
    });
  }));
}
