import { and, asc, eq, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Database } from "../store/database.ts";
import {
  appAcl,
  appAclMembers,
  appOidcRegistrations,
  apps,
  connectionGrants,
  integrationGrants,
  type AppRow,
  type AppSettings,
  type AppStatus,
} from "../store/schema.ts";
import { isReservedAppName, RESERVED_APP_NAME } from "../reserved.ts";

export type AppRegistration = AppRow;

/** `control` is the platform's reserved control-surface alias — never an app name. */
const notReserved = Schema.makeFilter((name: string) =>
  isReservedAppName(name)
    ? `"${RESERVED_APP_NAME}" is reserved for the platform control surface and cannot be an app name`
    : undefined
);

export const RegisterAppInput = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/), notReserved),
  url: Schema.String.check(Schema.isPattern(/^https?:\/\//)),
  oidcClientId: Schema.optional(Schema.String),
  /** Preview lineage (docs/previews-and-acl.md) — set by the scaffold on preview apps. */
  previewOf: Schema.optional(Schema.String),
  previewPr: Schema.optional(Schema.String),
  repoUrl: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  d1DatabaseId: Schema.optional(Schema.String),
  r2BucketName: Schema.optional(Schema.String),
});
export type RegisterAppInput = typeof RegisterAppInput.Type;

export interface CloudflareResourcesPatch {
  readonly d1DatabaseId?: string | null | undefined;
  readonly r2BucketName?: string | null | undefined;
  readonly cfWorkerTag?: string | null | undefined;
  readonly cfResourceGroupId?: string | null | undefined;
  readonly cfUserGroupId?: string | null | undefined;
}

export interface AppMetadataPatch {
  readonly displayTitle?: string | null | undefined;
  readonly description?: string | null | undefined;
  readonly iconData?: string | null | undefined;
  readonly iconContentType?: string | null | undefined;
  readonly iconHash?: string | null | undefined;
  readonly iconSourceUrl?: string | null | undefined;
  readonly metadataScrapedAt?: string | null | undefined;
}

type ProvisionedIdentity = {
  readonly m2mClientId: string;
  readonly oidcRegistrationToken: string;
};

export class Registry extends Context.Service<Registry, {
  readonly register: (input: RegisterAppInput, identity?: ProvisionedIdentity, actorSub?: string) => Effect.Effect<AppRegistration>;
  readonly appForM2mClient: (clientId: string) => Effect.Effect<string | undefined>;
  readonly clearM2mClient: (name: string, clientId: string) => Effect.Effect<void>;
  readonly oidcRegistrationToken: (name: string) => Effect.Effect<string | undefined>;
  readonly list: () => Effect.Effect<ReadonlyArray<AppRegistration>>;
  readonly get: (name: string) => Effect.Effect<Option.Option<AppRegistration>>;
  readonly remove: (name: string) => Effect.Effect<void>;
  readonly markUp: (name: string, seenAt: string) => Effect.Effect<void>;
  readonly markDown: (name: string, error: string) => Effect.Effect<void>;
  readonly setStatus: (name: string, status: AppStatus) => Effect.Effect<void>;
  readonly updateSettings: (name: string, patch: Partial<AppSettings>) => Effect.Effect<Option.Option<AppRegistration>>;
  readonly updateCloudflareResources: (
    name: string,
    patch: CloudflareResourcesPatch,
  ) => Effect.Effect<Option.Option<AppRegistration>>;
  readonly updateMetadata: (
    name: string,
    patch: AppMetadataPatch,
  ) => Effect.Effect<Option.Option<AppRegistration>>;
  /** Increment an app's telemetry HMAC key version, immediately invalidating older tokens. */
  readonly rotateTelemetryKeyVersion: (name: string) => Effect.Effect<Option.Option<number>>;
}>()("@vibevarium/control-plane/registry/Registry") {
  static readonly layer = Layer.effect(Registry)(Effect.gen(function*() {
    const { db } = yield* Database;

    const register = Effect.fnUntraced(function*(input: RegisterAppInput, identity?: ProvisionedIdentity, actorSub?: string) {
      return yield* Effect.promise(() => db.transaction(async (tx) => {
        const insert = tx.insert(apps).values({
          ...input,
          ...(identity === undefined ? {} : { m2mClientId: identity.m2mClientId }),
        });
        const [created] = await (identity === undefined
          ? insert.onConflictDoNothing({ target: apps.name }).returning()
          : insert.returning());
        if (created === undefined) {
          const [updated] = await tx.update(apps).set({
            url: input.url,
            oidcClientId: input.oidcClientId,
            ...(input.repoUrl === undefined ? {} : { repoUrl: input.repoUrl }),
            ...(input.description === undefined ? {} : { description: input.description }),
            ...(input.d1DatabaseId === undefined ? {} : { d1DatabaseId: input.d1DatabaseId }),
            ...(input.r2BucketName === undefined ? {} : { r2BucketName: input.r2BucketName }),
          }).where(eq(apps.name, input.name)).returning();
          return updated;
        }
        if (identity !== undefined) {
          await tx.insert(appOidcRegistrations).values({
            app: input.name,
            accessToken: identity.oidcRegistrationToken,
          });
        }
        if (actorSub !== undefined) {
          await tx.insert(appAcl).values({ app: input.name, createdBy: actorSub });
          if (created.previewOf === null) {
            await tx.insert(appAclMembers).values({
              app: input.name,
              userSub: actorSub,
              role: "admin",
              source: "local",
            });
          }
        }
        return created;
      }));
    });

    const appForM2mClient = (clientId: string) =>
      Effect.promise(async () => {
        const [row] = await db.select({ name: apps.name }).from(apps).where(eq(apps.m2mClientId, clientId)).limit(1);
        return row?.name;
      });

    const clearM2mClient = (name: string, clientId: string) =>
      Effect.promise(() => db.update(apps).set({ m2mClientId: null })
        .where(and(eq(apps.name, name), eq(apps.m2mClientId, clientId)))).pipe(Effect.asVoid);

    const oidcRegistrationToken = (name: string) =>
      Effect.promise(async () => {
        const [row] = await db.select().from(appOidcRegistrations).where(eq(appOidcRegistrations.app, name)).limit(1);
        return row?.accessToken;
      });

    const list = Effect.fnUntraced(function*() {
      return yield* Effect.promise(() => db.select().from(apps).orderBy(asc(apps.name)));
    });

    const get = Effect.fnUntraced(function*(name: string) {
      const rows = yield* Effect.promise(() => db.select().from(apps).where(eq(apps.name, name)).limit(1));
      return Option.fromUndefinedOr(rows[0]);
    });

    const remove = Effect.fnUntraced(function*(name: string) {
      yield* Effect.promise(() => db.transaction(async (tx) => {
        await tx.delete(integrationGrants).where(eq(integrationGrants.app, name));
        await tx.delete(connectionGrants).where(eq(connectionGrants.appId, name));
        await tx.delete(apps).where(eq(apps.name, name));
      }));
    });

    const markUp = Effect.fnUntraced(function*(name: string, seenAt: string) {
      yield* Effect.promise(() =>
        db.update(apps).set({
          status: "up",
          lastSeenAt: seenAt,
          lastCheckedAt: seenAt,
          lastError: null,
        }).where(eq(apps.name, name))
      );
    });

    const markDown = Effect.fnUntraced(function*(name: string, error: string) {
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      yield* Effect.promise(() =>
        db.update(apps).set({ status: "down", lastCheckedAt: checkedAt, lastError: error }).where(
          eq(apps.name, name),
        )
      );
    });

    const setStatus = Effect.fnUntraced(function*(name: string, status: AppStatus) {
      yield* Effect.promise(() => db.update(apps).set({ status }).where(eq(apps.name, name)));
    });

    const updateSettings = Effect.fnUntraced(function*(name: string, patch: Partial<AppSettings>) {
      const rows = yield* Effect.promise(() => db.select().from(apps).where(eq(apps.name, name)).limit(1));
      const existing = rows[0];
      if (existing === undefined) return Option.none<AppRegistration>();
      const next: AppSettings = { ...(existing.settings ?? {}), ...patch };
      const [updated] = yield* Effect.promise(() =>
        db.update(apps).set({ settings: next }).where(eq(apps.name, name)).returning()
      );
      return Option.fromUndefinedOr(updated);
    });

    const updateCloudflareResources = Effect.fnUntraced(function*(name: string, patch: CloudflareResourcesPatch) {
      const updates: Partial<typeof apps.$inferInsert> = {};
      if (patch.d1DatabaseId !== undefined) updates.d1DatabaseId = patch.d1DatabaseId;
      if (patch.r2BucketName !== undefined) updates.r2BucketName = patch.r2BucketName;
      if (patch.cfWorkerTag !== undefined) updates.cfWorkerTag = patch.cfWorkerTag;
      if (patch.cfResourceGroupId !== undefined) updates.cfResourceGroupId = patch.cfResourceGroupId;
      if (patch.cfUserGroupId !== undefined) updates.cfUserGroupId = patch.cfUserGroupId;
      if (Object.keys(updates).length === 0) return yield* get(name);
      const [updated] = yield* Effect.promise(() =>
        db.update(apps).set(updates).where(eq(apps.name, name)).returning()
      );
      return Option.fromUndefinedOr(updated);
    });

    const updateMetadata = Effect.fnUntraced(function*(name: string, patch: AppMetadataPatch) {
      const updates: Partial<typeof apps.$inferInsert> = {};
      if (patch.displayTitle !== undefined) updates.displayTitle = patch.displayTitle;
      if (patch.description !== undefined) updates.description = patch.description;
      if (patch.iconData !== undefined) updates.iconData = patch.iconData;
      if (patch.iconContentType !== undefined) updates.iconContentType = patch.iconContentType;
      if (patch.iconHash !== undefined) updates.iconHash = patch.iconHash;
      if (patch.iconSourceUrl !== undefined) updates.iconSourceUrl = patch.iconSourceUrl;
      if (patch.metadataScrapedAt !== undefined) updates.metadataScrapedAt = patch.metadataScrapedAt;
      if (Object.keys(updates).length === 0) return yield* get(name);
      const [updated] = yield* Effect.promise(() =>
        db.update(apps).set(updates).where(eq(apps.name, name)).returning()
      );
      return Option.fromUndefinedOr(updated);
    });

    const rotateTelemetryKeyVersion = Effect.fnUntraced(function*(name: string) {
      const [updated] = yield* Effect.promise(() =>
        db.update(apps)
          .set({ telemetryKeyVersion: sql`${apps.telemetryKeyVersion} + 1` })
          .where(eq(apps.name, name))
          .returning({ telemetryKeyVersion: apps.telemetryKeyVersion })
      );
      return Option.fromUndefinedOr(updated?.telemetryKeyVersion);
    });

    return Registry.of({
      register,
      appForM2mClient,
      clearM2mClient,
      oidcRegistrationToken,
      list,
      get,
      remove,
      markUp,
      markDown,
      setStatus,
      updateSettings,
      updateCloudflareResources,
      updateMetadata,
      rotateTelemetryKeyVersion,
    });
  }));
}
