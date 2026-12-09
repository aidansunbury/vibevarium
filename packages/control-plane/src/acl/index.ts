/**
 * App ACLs (docs/previews-and-acl.md Part 2).
 *
 * The control plane OWNS the ACL policy as plain rows (Tier 1/2 facts keyed by
 * `sub`). Enforcement at request time belongs to the app/router/gateway — each
 * block authorizes itself. This service is the read/write surface for that
 * policy plus the control-plane's own gates (GUI/API mutations, app detail).
 *
 * Model:
 * - `app_acl` — one row per app: visibility ('internal' | 'restricted') + the
 *   immutable creator seed. `internal` = any authenticated platform user
 *   passes; `restricted` = member-list check.
 * - `app_acl_members` — (app, user_sub, role, source) rows. `source` makes the
 *   model sync-ready: a future Okta/SCIM sync writes source='external' rows
 *   and never fights manual 'local' grants.
 * - `platform_roles` — platform-wide roles. 'superadmin' bypasses every ACL
 *   check and gates sensitive platform ops.
 *
 * Superadmin has two sources, either suffices:
 * - the `VIBEVARIUM_SUPERADMINS` env var (comma-separated subs; legacy alias: `TERRARIUM_SUPERADMINS`), and
 * - the `platform_roles` table (runtime grants).
 */
import { randomBytes } from "node:crypto";
import { and, eq, ilike, inArray, or } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Database } from "../store/database.ts";
import {
  appAcl,
  appAclMembers,
  appAuthzManifests,
  appPublicPaths,
  appRoleAssignments,
  apps,
  connections,
  platformRoles,
  platformUsers,
  serviceAccounts,
  sessions,
  type AclRole,
  type AclSource,
  type AppAuthzManifestData,
  type AppVisibility,
  type PublicPathMethod,
} from "../store/schema.ts";

export const SERVICE_SUB_PREFIX = "svc:";
export const isServiceSub = (sub: string): boolean => sub.startsWith(SERVICE_SUB_PREFIX);

export class AclError extends Error {
  readonly status: number;

  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AclError";
    this.status = status;
  }
}

export interface AclView {
  readonly app: string;
  readonly visibility: AppVisibility;
  readonly createdBy: string | null;
  readonly createdByName: string | null;
  readonly createdByEmail: string | null;
}

export interface MemberView {
  readonly app: string;
  readonly userSub: string;
  readonly principalType: "user" | "service";
  readonly userName: string | null;
  readonly userEmail: string | null;
  readonly githubUsername: string | null;
  readonly cloudflareEmail: string | null;
  readonly role: AclRole;
  readonly appRoles: ReadonlyArray<string>;
  readonly source: AclSource;
  readonly createdAt: string;
}

export interface PublicPathView {
  readonly id: string;
  readonly app: string;
  readonly method: PublicPathMethod;
  readonly pathPattern: string;
  readonly createdBy: string | null;
  readonly createdAt: string;
}

export interface RuntimeMemberPolicy {
  readonly appRole: AclRole;
  readonly roles: ReadonlyArray<string>;
}

/** Runtime policy snapshot served to the Edge Dispatch Worker for edge enforcement. */
export interface RuntimeAclPolicy {
  readonly app: string;
  readonly policyApp: string;
  readonly visibility: AppVisibility;
  /** Platform superadmin subs (bypass restricted visibility, get admin appRole). */
  readonly superadmins: ReadonlyArray<string>;
  /** Human members of `policyApp` with their platform appRole + custom RBAC roles. */
  readonly members: Readonly<Record<string, RuntimeMemberPolicy>>;
  /** Explicitly authorized service accounts (`svc:<slug>`) for `policyApp` (deny-by-default). */
  readonly servicePrincipals: Readonly<Record<string, RuntimeMemberPolicy>>;
  /** Platform system subs (e.g. discovery M2M) allowed on restricted apps. */
  readonly systemSubs: ReadonlyArray<string>;
  /** Platform-managed unauthenticated route exceptions for `policyApp`. */
  readonly publicPaths: ReadonlyArray<{ readonly method: PublicPathMethod; readonly pathPattern: string }>;
  /** Optional app-declared RBAC manifest (roles -> permissions, defaultInternalRole, platformRoleMap). */
  readonly authzManifest: AppAuthzManifestData | null;
  readonly updatedAt: string;
}

export interface PlatformUserView {
  readonly sub: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly githubUsername: string | null;
  readonly cloudflareEmail: string | null;
  readonly isSuperadmin: boolean;
  readonly superadminSource: "env" | "db" | null;
  readonly firstSeenAt: string | null;
  readonly lastSeenAt: string | null;
}

export interface UserAccountsView {
  readonly sub: string;
  readonly name: string | null;
  readonly email: string | null;
  readonly githubUsername: string | null;
  readonly cloudflareEmail: string | null;
  /** Verified handle from an active GitHub OAuth Connection, if any. */
  readonly connectedGithubUsername: string | null;
}

export interface UpdateUserAccountsInput {
  readonly githubUsername?: string | null | undefined;
  readonly cloudflareEmail?: string | null | undefined;
}

export interface UpdateUserAccountsResult {
  readonly user: UserAccountsView;
  readonly previousGithubUsername: string | null;
  readonly memberApps: ReadonlyArray<string>;
}

const githubUsernamePattern = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
const simpleEmailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface AppPolicySummary {
  readonly visibility: AppVisibility;
  readonly memberCount: number;
}

export class Acl extends Context.Service<Acl, {
  /** Resolve a preview to the registered app that controls its ACL. */
  readonly searchUsers: (query: string) => Effect.Effect<ReadonlyArray<{ sub: string; name: string | null; email: string | null }>>;
  readonly policyApp: (app: string) => Effect.Effect<string | undefined>;
  /** Batch summary of ACL visibility + member counts for gallery listing. */
  readonly listPolicySummaries: () => Effect.Effect<ReadonlyMap<string, AppPolicySummary>>;
  /** Effective visibility and the requested app's own creator attribution. */
  readonly getAcl: (app: string) => Effect.Effect<Option.Option<AclView>>;
  /** Full runtime policy snapshot for the Edge Dispatch Worker (follows preview lineage). */
  readonly getRuntimePolicy: (app: string) => Effect.Effect<Option.Option<RuntimeAclPolicy>>;
  /** Opt-in app RBAC manifest (roles -> permissions). */
  readonly getAuthzManifest: (app: string) => Effect.Effect<AppAuthzManifestData | null>;
  readonly upsertAuthzManifest: (app: string, manifest: AppAuthzManifestData) => Effect.Effect<AppAuthzManifestData, AclError>;
  /** Replace the local custom RBAC roles assigned to a member/service account on an app. */
  readonly setMemberAppRoles: (app: string, sub: string, roles: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<string>, AclError>;
  /** Platform-managed unauthenticated public path exceptions. */
  readonly listPublicPaths: (app: string) => Effect.Effect<ReadonlyArray<PublicPathView>>;
  readonly addPublicPath: (
    app: string,
    input: { readonly method: PublicPathMethod; readonly pathPattern: string; readonly createdBy?: string | undefined },
  ) => Effect.Effect<PublicPathView, AclError>;
  readonly removePublicPath: (app: string, id: string) => Effect.Effect<void, AclError>;
  /** Create the ACL row if missing, then set visibility. */
  readonly setVisibility: (app: string, visibility: AppVisibility) => Effect.Effect<AclView, AclError>;
  readonly listMembers: (app: string) => Effect.Effect<ReadonlyArray<MemberView>>;
  readonly addMember: (app: string, sub: string, role: AclRole) => Effect.Effect<MemberView, AclError>;
  /** Only 'local' rows can be removed — 'external' rows belong to the directory sync. */
  readonly removeMember: (app: string, sub: string) => Effect.Effect<void, AclError>;
  /** Superadmin OR internal-visibility OR a member row (any role). */
  readonly canAccess: (app: string, userSub: string) => Effect.Effect<boolean>;
  /** Superadmin OR an admin member row (the creator seed is an admin row too). */
  readonly isAdmin: (app: string, userSub: string) => Effect.Effect<boolean>;
  /** Env seed (VIBEVARIUM_SUPERADMINS / TERRARIUM_SUPERADMINS) OR a platform_roles row. */
  readonly isSuperadmin: (userSub: string) => Effect.Effect<boolean>;
  /** Grant a platform superadmin role (superadmin-gated at the route). */
  readonly grantSuperadmin: (sub: string) => Effect.Effect<void>;
  /** List all known platform users with their superadmin status (superadmin-gated at the route). */
  readonly listUsers: () => Effect.Effect<ReadonlyArray<PlatformUserView>>;
  /** Read a user's linked developer accounts (GitHub handle + optional Cloudflare email). */
  readonly getUserAccounts: (sub: string) => Effect.Effect<UserAccountsView>;
  /** Update a user's linked developer accounts; returns the apps they belong to for re-sync. */
  readonly updateUserAccounts: (
    sub: string,
    input: UpdateUserAccountsInput,
  ) => Effect.Effect<UpdateUserAccountsResult, AclError>;
}>()("@vibevarium/control-plane/acl/Acl") {
  static readonly layer = (options: {
    readonly superadmins?: ReadonlyArray<string> | undefined;
    readonly systemSubs?: ReadonlyArray<string> | undefined;
  } = {}) =>
    Layer.effect(Acl)(Effect.gen(function*() {
      const { db } = yield* Database;
      const envSuperadmins = new Set(options.superadmins ?? []);
      const systemSubs = Array.from(new Set((options.systemSubs ?? []).filter((sub) => sub.length > 0))).sort();

      const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

      const resolveUserProfiles = Effect.fnUntraced(function*(subs: ReadonlyArray<string>) {
        const uniqueSubs = Array.from(new Set(subs.filter((sub) => sub.length > 0)));
        const profiles = new Map<string, {
          name: string | null;
          email: string | null;
          githubUsername: string | null;
          cloudflareEmail: string | null;
        }>();
        if (uniqueSubs.length === 0) return profiles;

        const serviceSlugs = uniqueSubs
          .filter(isServiceSub)
          .map((sub) => sub.slice(SERVICE_SUB_PREFIX.length));

        const [userRows, sessionRows, ghConnectionRows, svcRows] = yield* Effect.promise(() =>
          Promise.all([
            db.select({
              sub: platformUsers.sub,
              name: platformUsers.name,
              email: platformUsers.email,
              githubUsername: platformUsers.githubUsername,
              cloudflareEmail: platformUsers.cloudflareEmail,
            }).from(platformUsers).where(inArray(platformUsers.sub, uniqueSubs)),
            db.select({
              userSub: sessions.userSub,
              userName: sessions.userName,
            }).from(sessions).where(inArray(sessions.userSub, uniqueSubs)),
            db.select({
              userSub: connections.userSub,
              providerAccountLabel: connections.providerAccountLabel,
            }).from(connections).where(
              and(
                inArray(connections.userSub, uniqueSubs),
                eq(connections.provider, "github"),
                eq(connections.status, "active"),
              ),
            ),
            serviceSlugs.length === 0
              ? Promise.resolve([])
              : db.select({
                  slug: serviceAccounts.slug,
                  name: serviceAccounts.name,
                }).from(serviceAccounts).where(inArray(serviceAccounts.slug, serviceSlugs)),
          ])
        );

        for (const row of svcRows) {
          profiles.set(`${SERVICE_SUB_PREFIX}${row.slug}`, {
            name: row.name,
            email: null,
            githubUsername: null,
            cloudflareEmail: null,
          });
        }

        for (const row of userRows) {
          profiles.set(row.sub, {
            name: row.name,
            email: row.email,
            githubUsername: row.githubUsername,
            cloudflareEmail: row.cloudflareEmail,
          });
        }
        for (const row of sessionRows) {
          if (row.userName === null) continue;
          const existing = profiles.get(row.userSub);
          if (existing === undefined) {
            profiles.set(row.userSub, {
              name: row.userName,
              email: null,
              githubUsername: null,
              cloudflareEmail: null,
            });
          } else if (existing.name === null) {
            existing.name = row.userName;
          }
        }
        for (const row of ghConnectionRows) {
          const handle = row.providerAccountLabel.replace(/^@/, "").trim();
          if (!githubUsernamePattern.test(handle)) continue;
          const existing = profiles.get(row.userSub);
          if (existing === undefined) {
            profiles.set(row.userSub, {
              name: null,
              email: null,
              githubUsername: handle,
              cloudflareEmail: null,
            });
          } else if (existing.githubUsername === null) {
            existing.githubUsername = handle;
          }
        }
        return profiles;
      });

      const isSuperadmin = Effect.fnUntraced(function*(userSub: string) {
        if (envSuperadmins.has(userSub)) return true;
        const rows = yield* Effect.promise(() =>
          db.select().from(platformRoles).where(eq(platformRoles.userSub, userSub)).limit(1)
        );
        return rows[0]?.role === "superadmin";
      });

      // Follow registered lineage so a preview never falls back to its own ACL.
      const policyApp = Effect.fnUntraced(function*(app: string) {
        const seen = new Set<string>();
        let name = app;
        while (!seen.has(name)) {
          seen.add(name);
          const [row] = yield* Effect.promise(() =>
            db.select({ previewOf: apps.previewOf }).from(apps).where(eq(apps.name, name)).limit(1)
          );
          if (row === undefined) return undefined;
          if (row.previewOf === null) return name;
          name = row.previewOf;
        }
        return undefined;
      });

      const aclRow = (app: string) =>
        Effect.promise(async () => {
          const [row] = await db.select().from(appAcl).where(eq(appAcl.app, app)).limit(1);
          return row;
        });

      const listPolicySummaries = Effect.fnUntraced(function*() {
        const [aclRows, memberRows] = yield* Effect.promise(() =>
          Promise.all([
            db.select({ app: appAcl.app, visibility: appAcl.visibility }).from(appAcl),
            db.select({ app: appAclMembers.app }).from(appAclMembers),
          ])
        );
        const counts = new Map<string, number>();
        for (const row of memberRows) {
          counts.set(row.app, (counts.get(row.app) ?? 0) + 1);
        }
        const summaries = new Map<string, AppPolicySummary>();
        for (const row of aclRows) {
          summaries.set(row.app, {
            visibility: row.visibility,
            memberCount: counts.get(row.app) ?? 0,
          });
        }
        for (const [app, memberCount] of counts) {
          if (!summaries.has(app)) {
            summaries.set(app, { visibility: "internal", memberCount });
          }
        }
        return summaries;
      });

      const getAcl = Effect.fnUntraced(function*(app: string) {
        const policy = yield* policyApp(app);
        const own = yield* aclRow(app);
        const effective = policy === undefined ? undefined : policy === app ? own : yield* aclRow(policy);
        if (effective === undefined && own === undefined && policy === app) return Option.none<AclView>();
        const createdBy = own?.createdBy ?? null;
        const profiles = yield* resolveUserProfiles(createdBy === null ? [] : [createdBy]);
        const creator = createdBy === null ? undefined : profiles.get(createdBy);
        return Option.some<AclView>({
          app,
          visibility: policy === undefined ? "restricted" : effective?.visibility ?? "internal",
          createdBy,
          createdByName: creator?.name ?? null,
          createdByEmail: creator?.email ?? null,
        });
      });

      const getAuthzManifest = Effect.fnUntraced(function*(app: string) {
        const policy = yield* policyApp(app);
        if (policy === undefined) return null;
        const [row] = yield* Effect.promise(() =>
          db.select().from(appAuthzManifests).where(eq(appAuthzManifests.app, policy)).limit(1)
        );
        if (row === undefined) return null;
        return {
          roles: row.roles,
          defaultInternalRole: row.defaultInternalRole,
          platformRoleMap: row.platformRoleMap,
        } satisfies AppAuthzManifestData;
      });

      const upsertAuthzManifest = Effect.fnUntraced(function*(app: string, manifest: AppAuthzManifestData) {
        const policy = yield* policyApp(app);
        if (policy === undefined) {
          return yield* Effect.fail(new AclError(404, `No app found for ${app}`));
        }
        const updatedAt = yield* nowIso;
        yield* Effect.promise(() =>
          db.insert(appAuthzManifests)
            .values({
              app: policy,
              roles: manifest.roles,
              defaultInternalRole: manifest.defaultInternalRole ?? null,
              platformRoleMap: manifest.platformRoleMap ?? {},
              updatedAt,
            })
            .onConflictDoUpdate({
              target: appAuthzManifests.app,
              set: {
                roles: manifest.roles,
                defaultInternalRole: manifest.defaultInternalRole ?? null,
                platformRoleMap: manifest.platformRoleMap ?? {},
                updatedAt,
              },
            })
        );
        return {
          roles: manifest.roles,
          defaultInternalRole: manifest.defaultInternalRole ?? null,
          platformRoleMap: manifest.platformRoleMap ?? {},
        } satisfies AppAuthzManifestData;
      });

      const listPublicPaths = Effect.fnUntraced(function*(app: string) {
        const policy = yield* policyApp(app);
        if (policy === undefined) return [];
        const rows = yield* Effect.promise(() =>
          db.select().from(appPublicPaths).where(eq(appPublicPaths.app, policy))
        );
        return rows.map((row) => ({
          id: row.id,
          app: row.app,
          method: row.method,
          pathPattern: row.pathPattern,
          createdBy: row.createdBy,
          createdAt: row.createdAt,
        } satisfies PublicPathView));
      });

      const addPublicPath = Effect.fnUntraced(function*(
        app: string,
        input: { readonly method: PublicPathMethod; readonly pathPattern: string; readonly createdBy?: string | undefined },
      ) {
        yield* requireOwnPolicy(app);
        const trimmed = input.pathPattern.trim();
        if (!trimmed.startsWith("/") || trimmed.includes("..") || trimmed.includes("?")) {
          return yield* Effect.fail(
            new AclError(400, "Public path pattern must start with '/' and not contain '..' or query strings"),
          );
        }
        const id = `pp_${randomBytes(9).toString("base64url")}`;
        const [row] = yield* Effect.promise(() =>
          db.insert(appPublicPaths)
            .values({
              id,
              app,
              method: input.method,
              pathPattern: trimmed,
              createdBy: input.createdBy ?? null,
            })
            .returning()
        );
        if (row === undefined) {
          return yield* Effect.fail(new AclError(500, `Failed to add public path for ${app}`));
        }
        return {
          id: row.id,
          app: row.app,
          method: row.method,
          pathPattern: row.pathPattern,
          createdBy: row.createdBy,
          createdAt: row.createdAt,
        } satisfies PublicPathView;
      });

      const removePublicPath = Effect.fnUntraced(function*(app: string, id: string) {
        yield* requireOwnPolicy(app);
        const [deleted] = yield* Effect.promise(() =>
          db.delete(appPublicPaths)
            .where(and(eq(appPublicPaths.app, app), eq(appPublicPaths.id, id)))
            .returning()
        );
        if (deleted === undefined) {
          return yield* Effect.fail(new AclError(404, `Public path ${id} not found on ${app}`));
        }
      });

      const getRuntimePolicy = Effect.fnUntraced(function*(app: string) {
        const policy = yield* policyApp(app);
        if (policy === undefined) return Option.none<RuntimeAclPolicy>();
        const [row, memberRows, superadminRows, roleRows, publicPathRows, manifestRows, disabledSvcRows] =
          yield* Effect.promise(() =>
            Promise.all([
              db.select().from(appAcl).where(eq(appAcl.app, policy)).limit(1).then((rows) => rows[0]),
              db.select().from(appAclMembers).where(eq(appAclMembers.app, policy)),
              db.select({ userSub: platformRoles.userSub }).from(platformRoles).where(eq(platformRoles.role, "superadmin")),
              db.select().from(appRoleAssignments).where(eq(appRoleAssignments.app, policy)),
              db.select().from(appPublicPaths).where(eq(appPublicPaths.app, policy)),
              db.select().from(appAuthzManifests).where(eq(appAuthzManifests.app, policy)).limit(1),
              db.select({ slug: serviceAccounts.slug, disabledAt: serviceAccounts.disabledAt }).from(serviceAccounts),
            ])
          );

        const disabledServices = new Set(
          disabledSvcRows
            .filter((s) => s.disabledAt !== null)
            .map((s) => `${SERVICE_SUB_PREFIX}${s.slug}`),
        );

        const rolesBySub = new Map<string, Array<string>>();
        for (const r of roleRows) {
          const list = rolesBySub.get(r.principalSub) ?? [];
          list.push(r.role);
          rolesBySub.set(r.principalSub, list);
        }

        const superadminSet = new Set<string>(envSuperadmins);
        for (const s of superadminRows) superadminSet.add(s.userSub);

        const members: Record<string, RuntimeMemberPolicy> = {};
        const servicePrincipals: Record<string, RuntimeMemberPolicy> = {};
        for (const member of memberRows) {
          const customRoles = Array.from(new Set(rolesBySub.get(member.userSub) ?? [])).sort();
          if (isServiceSub(member.userSub)) {
            if (disabledServices.has(member.userSub)) continue;
            servicePrincipals[member.userSub] = { appRole: member.role, roles: customRoles };
          } else {
            members[member.userSub] = { appRole: member.role, roles: customRoles };
          }
        }

        const manifestRow = manifestRows[0];
        const authzManifest: AppAuthzManifestData | null = manifestRow === undefined
          ? null
          : {
              roles: manifestRow.roles,
              defaultInternalRole: manifestRow.defaultInternalRole,
              platformRoleMap: manifestRow.platformRoleMap,
            };

        const updatedAt = row?.updatedAt ?? manifestRow?.updatedAt ?? (yield* nowIso);
        return Option.some<RuntimeAclPolicy>({
          app,
          policyApp: policy,
          visibility: row?.visibility ?? "internal",
          superadmins: Array.from(superadminSet).sort(),
          members,
          servicePrincipals,
          systemSubs,
          publicPaths: publicPathRows.map((p) => ({ method: p.method, pathPattern: p.pathPattern })),
          authzManifest,
          updatedAt,
        });
      });

      const requireOwnPolicy = Effect.fnUntraced(function*(app: string) {
        const policy = yield* policyApp(app);
        if (policy === undefined) {
          return yield* Effect.fail(new AclError(404, `No app ACL policy found for ${app}`));
        }
        if (policy !== app) {
          return yield* Effect.fail(new AclError(409, `Preview access is managed on ${policy}`));
        }
      });

      /** Upsert the ACL row (legacy apps get one on first mutation). */
      const ensureAcl = Effect.fnUntraced(function*(app: string) {
        yield* requireOwnPolicy(app);
        const updatedAt = yield* nowIso;
        yield* Effect.promise(() =>
          db.insert(appAcl).values({ app, updatedAt }).onConflictDoNothing({ target: appAcl.app })
        );
      });

      const setVisibility = Effect.fnUntraced(function*(app: string, visibility: AppVisibility) {
        yield* ensureAcl(app);
        const updatedAt = yield* nowIso;
        const rows = yield* Effect.promise(() =>
          db.update(appAcl).set({ visibility, updatedAt }).where(eq(appAcl.app, app)).returning()
        );
        const row = rows[0];
        if (row === undefined) {
          return yield* Effect.fail(new AclError(404, `App ${app} has no ACL row`));
        }
        const profiles = row.createdBy === null
          ? new Map<string, { name: string | null; email: string | null }>()
          : yield* resolveUserProfiles([row.createdBy]);
        const creator = row.createdBy === null ? undefined : profiles.get(row.createdBy);
        return {
          app: row.app,
          visibility: row.visibility,
          createdBy: row.createdBy,
          createdByName: creator?.name ?? null,
          createdByEmail: creator?.email ?? null,
        };
      });

      const listMembers = Effect.fnUntraced(function*(app: string) {
        const policy = yield* policyApp(app);
        if (policy === undefined) return [];
        const [rows, roleRows] = yield* Effect.promise(() =>
          Promise.all([
            db.select().from(appAclMembers).where(eq(appAclMembers.app, policy)),
            db.select().from(appRoleAssignments).where(eq(appRoleAssignments.app, policy)),
          ])
        );
        const rolesBySub = new Map<string, Array<string>>();
        for (const r of roleRows) {
          const list = rolesBySub.get(r.principalSub) ?? [];
          list.push(r.role);
          rolesBySub.set(r.principalSub, list);
        }
        const profiles = yield* resolveUserProfiles(rows.map((row) => row.userSub));
        return rows.map((row) => {
          const profile = profiles.get(row.userSub);
          return {
            app: row.app,
            userSub: row.userSub,
            principalType: isServiceSub(row.userSub) ? "service" : "user",
            userName: profile?.name ?? null,
            userEmail: profile?.email ?? null,
            githubUsername: profile?.githubUsername ?? null,
            cloudflareEmail: profile?.cloudflareEmail ?? null,
            role: row.role,
            appRoles: Array.from(new Set(rolesBySub.get(row.userSub) ?? [])).sort(),
            source: row.source,
            createdAt: row.createdAt,
          } satisfies MemberView;
        });
      });

      const addMember = Effect.fnUntraced(function*(app: string, sub: string, role: AclRole) {
        yield* ensureAcl(app);
        const rows = yield* Effect.promise(() =>
          db.insert(appAclMembers).values({ app, userSub: sub, role, source: "local" })
            .onConflictDoUpdate({
              target: [appAclMembers.app, appAclMembers.userSub],
              set: { role, source: "local" },
            })
            .returning()
        );
        const row = rows[0];
        if (row === undefined) {
          return yield* Effect.fail(new AclError(500, `Failed to add member ${sub} to ${app}`));
        }
        const [profiles, roleRows] = yield* Effect.all([
          resolveUserProfiles([row.userSub]),
          Effect.promise(() =>
            db.select().from(appRoleAssignments)
              .where(and(eq(appRoleAssignments.app, app), eq(appRoleAssignments.principalSub, sub)))
          ),
        ]);
        const profile = profiles.get(row.userSub);
        return {
          app: row.app,
          userSub: row.userSub,
          principalType: isServiceSub(row.userSub) ? "service" : "user",
          userName: profile?.name ?? null,
          userEmail: profile?.email ?? null,
          githubUsername: profile?.githubUsername ?? null,
          cloudflareEmail: profile?.cloudflareEmail ?? null,
          role: row.role,
          appRoles: roleRows.map((r) => r.role).sort(),
          source: row.source,
          createdAt: row.createdAt,
        } satisfies MemberView;
      });

      const setMemberAppRoles = Effect.fnUntraced(function*(app: string, sub: string, roles: ReadonlyArray<string>) {
        yield* requireOwnPolicy(app);
        const [member] = yield* Effect.promise(() =>
          db.select().from(appAclMembers)
            .where(and(eq(appAclMembers.app, app), eq(appAclMembers.userSub, sub)))
            .limit(1)
        );
        if (member === undefined) {
          return yield* Effect.fail(new AclError(404, `${sub} is not a member of ${app}`));
        }
        const normalized = Array.from(new Set(roles.map((r) => r.trim()).filter((r) => r.length > 0))).sort();
        yield* Effect.promise(async () => {
          await db.delete(appRoleAssignments).where(
            and(
              eq(appRoleAssignments.app, app),
              eq(appRoleAssignments.principalSub, sub),
              eq(appRoleAssignments.source, "local"),
            ),
          );
          if (normalized.length > 0) {
            await db.insert(appRoleAssignments)
              .values(normalized.map((role) => ({ app, principalSub: sub, role, source: "local" as const })))
              .onConflictDoNothing();
          }
        });
        return normalized;
      });

      const removeMember = Effect.fnUntraced(function*(app: string, sub: string) {
        yield* requireOwnPolicy(app);
        const existing = yield* Effect.promise(() =>
          db.select().from(appAclMembers)
            .where(and(eq(appAclMembers.app, app), eq(appAclMembers.userSub, sub)))
            .limit(1)
        );
        const row = existing[0];
        if (row === undefined) {
          return yield* Effect.fail(new AclError(404, `${sub} is not a member of ${app}`));
        }
        if (row.source === "external") {
          return yield* Effect.fail(new AclError(
            409,
            `${sub} was synced from an external directory — remove the grant at the source`,
          ));
        }
        yield* Effect.promise(() =>
          Promise.all([
            db.delete(appAclMembers)
              .where(and(eq(appAclMembers.app, app), eq(appAclMembers.userSub, sub))),
            db.delete(appRoleAssignments)
              .where(and(eq(appRoleAssignments.app, app), eq(appRoleAssignments.principalSub, sub))),
          ])
        );
      });

      const canAccess = Effect.fnUntraced(function*(app: string, userSub: string) {
        const policy = yield* policyApp(app);
        if (policy === undefined) return false;
        // Service accounts are strictly deny-by-default across ALL apps (even internal ones).
        if (isServiceSub(userSub)) {
          const slug = userSub.slice(SERVICE_SUB_PREFIX.length);
          const [svcRows, memberRows] = yield* Effect.promise(() =>
            Promise.all([
              db.select({ disabledAt: serviceAccounts.disabledAt }).from(serviceAccounts)
                .where(eq(serviceAccounts.slug, slug)).limit(1),
              db.select().from(appAclMembers)
                .where(and(eq(appAclMembers.app, policy), eq(appAclMembers.userSub, userSub)))
                .limit(1),
            ])
          );
          return svcRows[0] !== undefined && svcRows[0].disabledAt === null && memberRows[0] !== undefined;
        }
        if (yield* isSuperadmin(userSub)) return true;
        const row = yield* aclRow(policy);
        if (row?.visibility !== "restricted") return true;
        const rows = yield* Effect.promise(() =>
          db.select().from(appAclMembers)
            .where(and(eq(appAclMembers.app, policy), eq(appAclMembers.userSub, userSub)))
            .limit(1)
        );
        return rows[0] !== undefined;
      });

      const isAdmin = Effect.fnUntraced(function*(app: string, userSub: string) {
        if (yield* isSuperadmin(userSub)) return true;
        const policy = yield* policyApp(app);
        if (policy === undefined) return false;
        const rows = yield* Effect.promise(() =>
          db.select().from(appAclMembers)
            .where(and(eq(appAclMembers.app, policy), eq(appAclMembers.userSub, userSub)))
            .limit(1)
        );
        return rows[0]?.role === "admin";
      });

      const grantSuperadmin = Effect.fnUntraced(function*(sub: string) {
        yield* Effect.promise(() =>
          db.insert(platformRoles).values({ userSub: sub, role: "superadmin" })
            .onConflictDoNothing({ target: platformRoles.userSub })
        );
      });

      const searchUsers = (query: string) => Effect.promise(() => {
        const terms = query.trim().split(/\s+/).filter(Boolean);
        const matches = terms.map((term) => {
          const pattern = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
          return or(ilike(platformUsers.name, pattern), ilike(platformUsers.email, pattern), ilike(platformUsers.sub, pattern));
        });
        return db.select({ sub: platformUsers.sub, name: platformUsers.name, email: platformUsers.email })
          .from(platformUsers)
          .where(and(...matches))
          .orderBy(platformUsers.name, platformUsers.email, platformUsers.sub)
          .limit(25);
      });

      const listUsers = Effect.fnUntraced(function*() {
        const [userRows, sessionRows, roleRows, memberRows, connectionRows] = yield* Effect.promise(() =>
          Promise.all([
            db.select().from(platformUsers),
            db.select({
              userSub: sessions.userSub,
              userName: sessions.userName,
              createdAt: sessions.createdAt,
              updatedAt: sessions.updatedAt,
            }).from(sessions),
            db.select().from(platformRoles),
            db.select({ userSub: appAclMembers.userSub, createdAt: appAclMembers.createdAt }).from(appAclMembers),
            db.select({ userSub: connections.userSub, createdAt: connections.createdAt }).from(connections),
          ])
        );

        const dbSuperadmins = new Set(
          roleRows.filter((row) => row.role === "superadmin").map((row) => row.userSub),
        );

        const bySub = new Map<string, {
          name: string | null;
          email: string | null;
          githubUsername: string | null;
          cloudflareEmail: string | null;
          firstSeenAt: string | null;
          lastSeenAt: string | null;
        }>();

        const touch = (
          sub: string,
          patch: {
            name?: string | null;
            email?: string | null;
            githubUsername?: string | null;
            cloudflareEmail?: string | null;
            firstSeenAt?: string | null;
            lastSeenAt?: string | null;
          } = {},
        ) => {
          const existing = bySub.get(sub) ?? {
            name: null,
            email: null,
            githubUsername: null,
            cloudflareEmail: null,
            firstSeenAt: null,
            lastSeenAt: null,
          };
          if (patch.name !== undefined && patch.name !== null && patch.name.length > 0 && existing.name === null) {
            existing.name = patch.name;
          }
          if (patch.email !== undefined && patch.email !== null && patch.email.length > 0 && existing.email === null) {
            existing.email = patch.email;
          }
          if (
            patch.githubUsername !== undefined &&
            patch.githubUsername !== null &&
            patch.githubUsername.length > 0 &&
            existing.githubUsername === null
          ) {
            existing.githubUsername = patch.githubUsername;
          }
          if (
            patch.cloudflareEmail !== undefined &&
            patch.cloudflareEmail !== null &&
            patch.cloudflareEmail.length > 0 &&
            existing.cloudflareEmail === null
          ) {
            existing.cloudflareEmail = patch.cloudflareEmail;
          }
          if (
            patch.firstSeenAt !== undefined &&
            patch.firstSeenAt !== null &&
            (existing.firstSeenAt === null || patch.firstSeenAt < existing.firstSeenAt)
          ) {
            existing.firstSeenAt = patch.firstSeenAt;
          }
          if (
            patch.lastSeenAt !== undefined &&
            patch.lastSeenAt !== null &&
            (existing.lastSeenAt === null || patch.lastSeenAt > existing.lastSeenAt)
          ) {
            existing.lastSeenAt = patch.lastSeenAt;
          }
          bySub.set(sub, existing);
        };

        for (const row of userRows) {
          touch(row.sub, {
            name: row.name,
            email: row.email,
            githubUsername: row.githubUsername,
            cloudflareEmail: row.cloudflareEmail,
            firstSeenAt: row.firstSeenAt,
            lastSeenAt: row.lastSeenAt,
          });
        }
        for (const row of sessionRows) {
          touch(row.userSub, {
            name: row.userName,
            firstSeenAt: row.createdAt,
            lastSeenAt: row.updatedAt,
          });
        }
        for (const row of roleRows) {
          touch(row.userSub, { firstSeenAt: row.createdAt, lastSeenAt: row.createdAt });
        }
        for (const row of memberRows) {
          touch(row.userSub, { firstSeenAt: row.createdAt, lastSeenAt: row.createdAt });
        }
        for (const row of connectionRows) {
          touch(row.userSub, { firstSeenAt: row.createdAt, lastSeenAt: row.createdAt });
        }
        for (const sub of envSuperadmins) {
          touch(sub);
        }

        const result: Array<PlatformUserView> = [];
        for (const [sub, info] of bySub.entries()) {
          const inEnv = envSuperadmins.has(sub);
          const inDb = dbSuperadmins.has(sub);
          const superadminSource = inEnv ? "env" : inDb ? "db" : null;
          result.push({
            sub,
            name: info.name,
            email: info.email,
            githubUsername: info.githubUsername,
            cloudflareEmail: info.cloudflareEmail,
            isSuperadmin: superadminSource !== null,
            superadminSource,
            firstSeenAt: info.firstSeenAt,
            lastSeenAt: info.lastSeenAt,
          });
        }

        result.sort((a, b) => {
          if (a.isSuperadmin !== b.isSuperadmin) return a.isSuperadmin ? -1 : 1;
          if (a.lastSeenAt !== b.lastSeenAt) {
            if (a.lastSeenAt === null) return 1;
            if (b.lastSeenAt === null) return -1;
            return b.lastSeenAt.localeCompare(a.lastSeenAt);
          }
          return a.sub.localeCompare(b.sub);
        });

        return result;
      });

      const getUserAccounts = Effect.fnUntraced(function*(sub: string) {
        const [userRows, ghConnRows] = yield* Effect.promise(() =>
          Promise.all([
            db.select().from(platformUsers).where(eq(platformUsers.sub, sub)).limit(1),
            db.select({ providerAccountLabel: connections.providerAccountLabel })
              .from(connections)
              .where(
                and(
                  eq(connections.userSub, sub),
                  eq(connections.provider, "github"),
                  eq(connections.status, "active"),
                ),
              )
              .limit(1),
          ])
        );
        const row = userRows[0];
        const rawConnected = ghConnRows[0]?.providerAccountLabel.replace(/^@/, "").trim() ?? null;
        const connectedGithubUsername = rawConnected !== null && githubUsernamePattern.test(rawConnected)
          ? rawConnected
          : null;
        return {
          sub,
          name: row?.name ?? null,
          email: row?.email ?? null,
          githubUsername: row?.githubUsername ?? null,
          cloudflareEmail: row?.cloudflareEmail ?? null,
          connectedGithubUsername,
        } satisfies UserAccountsView;
      });

      const updateUserAccounts = Effect.fnUntraced(function*(sub: string, input: UpdateUserAccountsInput) {
        let normalizedGh: string | null | undefined = undefined;
        if (input.githubUsername !== undefined) {
          if (input.githubUsername === null || input.githubUsername.trim() === "") {
            normalizedGh = null;
          } else {
            const candidate = input.githubUsername.trim().replace(/^@/, "");
            if (!githubUsernamePattern.test(candidate)) {
              return yield* Effect.fail(
                new AclError(400, "Invalid GitHub username (alphanumeric and hyphens, 1-39 characters)"),
              );
            }
            normalizedGh = candidate;
          }
        }

        let normalizedCf: string | null | undefined = undefined;
        if (input.cloudflareEmail !== undefined) {
          if (input.cloudflareEmail === null || input.cloudflareEmail.trim() === "") {
            normalizedCf = null;
          } else {
            const candidate = input.cloudflareEmail.trim().toLowerCase();
            if (!simpleEmailPattern.test(candidate)) {
              return yield* Effect.fail(new AclError(400, "Invalid Cloudflare email address"));
            }
            normalizedCf = candidate;
          }
        }

        const existingRows = yield* Effect.promise(() =>
          db.select().from(platformUsers).where(eq(platformUsers.sub, sub)).limit(1)
        );
        const existing = existingRows[0];
        const previousGithubUsername = existing?.githubUsername ?? null;

        const now = yield* nowIso;
        const nextGh = normalizedGh === undefined ? (existing?.githubUsername ?? null) : normalizedGh;
        const nextCf = normalizedCf === undefined ? (existing?.cloudflareEmail ?? null) : normalizedCf;

        yield* Effect.promise(() =>
          db.insert(platformUsers)
            .values({
              sub,
              githubUsername: nextGh,
              cloudflareEmail: nextCf,
              firstSeenAt: now,
              lastSeenAt: now,
            })
            .onConflictDoUpdate({
              target: platformUsers.sub,
              set: {
                ...(normalizedGh === undefined ? {} : { githubUsername: normalizedGh }),
                ...(normalizedCf === undefined ? {} : { cloudflareEmail: normalizedCf }),
              },
            })
        );

        const memberRows = yield* Effect.promise(() =>
          db.select({ app: appAclMembers.app }).from(appAclMembers).where(eq(appAclMembers.userSub, sub))
        );
        const user = yield* getUserAccounts(sub);
        return {
          user,
          previousGithubUsername,
          memberApps: memberRows.map((row) => row.app),
        } satisfies UpdateUserAccountsResult;
      });

      return Acl.of({
        searchUsers,
        policyApp,
        listPolicySummaries,
        getAcl,
        getRuntimePolicy,
        getAuthzManifest,
        upsertAuthzManifest,
        setMemberAppRoles,
        listPublicPaths,
        addPublicPath,
        removePublicPath,
        setVisibility,
        listMembers,
        addMember,
        removeMember,
        canAccess,
        isAdmin,
        isSuperadmin,
        grantSuperadmin,
        listUsers,
        getUserAccounts,
        updateUserAccounts,
      });
    }));
}
