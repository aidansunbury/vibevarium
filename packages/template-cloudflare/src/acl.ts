/**
 * Runtime ACL enforcement seam for Cloudflare Worker apps (Phase 1).
 *
 * Vendored cleanly into generated apps (zero workspace dependencies).
 *
 * Off unless `TERRARIUM_CONTROL_PLANE_URL` and the app's M2M credentials
 * (`TERRARIUM_ISSUER`, `TERRARIUM_PLATFORM_AUDIENCE`, `TERRARIUM_M2M_CLIENT_ID`,
 * `TERRARIUM_M2M_CLIENT_SECRET`) are configured.
 *
 * When on:
 * - Fetches the app's runtime ACL policy snapshot from the control plane's
 *   `GET /internal/authz/policy` using the app's M2M client_credentials token
 *   (previews transparently inherit their parent app's `policyApp`).
 * - Caches the M2M token in isolate memory until shortly before expiry, and
 *   caches the policy in isolate memory for `cacheTtlMs` (default 30s) with
 *   single-flight deduplication.
 * - Persists the last fetched snapshot in D1 (`_vibevarium_acl_policy`) so a
 *   brief control-plane restart can serve stale policy up to `staleMaxMs`
 *   (default 5 min).
 * - Fails CLOSED (`AclUnavailableError` -> HTTP 503) if no fresh or within-grace
 *   policy can be loaded. Never silently allows access to a restricted app.
 */
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const DEFAULT_ACL_CACHE_TTL_MS = 30_000;
export const DEFAULT_ACL_STALE_MAX_MS = 5 * 60_000;
const M2M_TOKEN_REFRESH_SKEW_MS = 60_000;
const POLICY_FETCH_TIMEOUT_MS = 5_000;
const ACL_TABLE = "_vibevarium_acl_policy";

const CREATE_ACL_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS ${ACL_TABLE} (
  id TEXT PRIMARY KEY,
  policy_json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL
)`;

export const RuntimeAclPolicy = Schema.Struct({
  app: Schema.String,
  policyApp: Schema.String,
  visibility: Schema.Literals(["internal", "restricted"]),
  allowedSubs: Schema.Array(Schema.String),
  systemSubs: Schema.optional(Schema.Array(Schema.String)),
  updatedAt: Schema.String,
});
export type RuntimeAclPolicy = typeof RuntimeAclPolicy.Type;

export class AclUnavailableError extends Schema.TaggedError<AclUnavailableError>()("AclUnavailableError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export interface AppAclConfig {
  readonly controlPlaneUrl: string;
  readonly issuer: string;
  readonly platformAudience: string;
  readonly m2mClientId: string;
  readonly m2mClientSecret: string;
  readonly cacheTtlMs: number;
  readonly staleMaxMs: number;
}

/** Structural subset of Cloudflare D1 QueryDatabaseClient needed for ACL caching. */
export interface AclPreparedStatement<R = RuntimeContext> {
  bind(...values: ReadonlyArray<unknown>): AclPreparedStatement<R>;
  first<T = unknown>(): Effect.Effect<T | null, unknown, R>;
  run(): Effect.Effect<unknown, unknown, R>;
}

export interface AclDatabase<R = RuntimeContext> {
  prepare(query: string): AclPreparedStatement<R>;
}

export interface AppAclMakeOptions {
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly now?: (() => number) | undefined;
}

const parsePositiveMs = (raw: unknown, fallback: number): number => {
  if (typeof raw !== "string" && typeof raw !== "number") return fallback;
  const parsed = typeof raw === "number" ? raw : Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
};

/** Read runtime ACL config from worker env; undefined keeps enforcement off. */
export const aclConfigFromEnv = (env: Record<string, unknown>): AppAclConfig | undefined => {
  const controlPlaneUrl = env.TERRARIUM_CONTROL_PLANE_URL;
  const issuer = env.TERRARIUM_ISSUER;
  const platformAudience = env.TERRARIUM_PLATFORM_AUDIENCE;
  const m2mClientId = env.TERRARIUM_M2M_CLIENT_ID;
  const m2mClientSecret = env.TERRARIUM_M2M_CLIENT_SECRET;
  if (
    typeof controlPlaneUrl !== "string" || controlPlaneUrl.trim().length === 0 ||
    typeof issuer !== "string" || issuer.trim().length === 0 ||
    typeof platformAudience !== "string" || platformAudience.trim().length === 0 ||
    typeof m2mClientId !== "string" || m2mClientId.trim().length === 0 ||
    typeof m2mClientSecret !== "string" || m2mClientSecret.trim().length === 0
  ) {
    return undefined;
  }
  return {
    controlPlaneUrl: controlPlaneUrl.trim().replace(/\/+$/, ""),
    issuer: issuer.trim().replace(/\/+$/, ""),
    platformAudience: platformAudience.trim().replace(/\/+$/, ""),
    m2mClientId: m2mClientId.trim(),
    m2mClientSecret,
    cacheTtlMs: parsePositiveMs(env.TERRARIUM_ACL_CACHE_TTL_MS, DEFAULT_ACL_CACHE_TTL_MS),
    staleMaxMs: parsePositiveMs(env.TERRARIUM_ACL_STALE_MAX_MS, DEFAULT_ACL_STALE_MAX_MS),
  };
};

interface CachedPolicy {
  readonly policy: RuntimeAclPolicy;
  readonly fetchedAt: number;
}

interface PolicyRow {
  readonly policy_json: string;
  readonly fetched_at: number;
}

export const isSubAllowedByPolicy = (policy: RuntimeAclPolicy, sub: string): boolean => {
  if (policy.visibility !== "restricted") return true;
  if (policy.allowedSubs.includes(sub)) return true;
  if (policy.systemSubs !== undefined && policy.systemSubs.includes(sub)) return true;
  return false;
};

export const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export const forbiddenHtml = (actor?: { readonly sub: string; readonly name?: string | undefined }): string => {
  const who = actor === undefined
    ? ""
    : `<p class="who">Signed in as <strong>${escapeHtml(actor.name ?? actor.sub)}</strong> (${escapeHtml(actor.sub)}).</p>`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Access denied</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0d12; color: #e5e7eb; padding: 24px; }
    main { max-width: 440px; width: 100%; background: #131722; border: 1px solid #262c3a; border-radius: 12px; padding: 28px; box-sizing: border-box; }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; color: #f9fafb; }
    p { margin: 0 0 16px; line-height: 1.5; font-size: 14px; color: #9ca3af; }
    .who { color: #d1d5db; }
    a { display: inline-block; padding: 8px 14px; border-radius: 8px; border: 1px solid #374151; color: #f9fafb; text-decoration: none; font-size: 14px; }
    a:hover { background: #1f2937; }
  </style>
</head>
<body>
  <main>
    <h1>Access denied</h1>
    <p>This app is restricted. Ask an app admin to add you as a member.</p>
    ${who}
    <a href="/auth/logout">Sign out</a>
  </main>
</body>
</html>`;
};

export class AppAcl extends Context.Service<AppAcl, {
  readonly getPolicy: () => Effect.Effect<RuntimeAclPolicy, AclUnavailableError, RuntimeContext>;
  readonly checkAccess: (sub: string) => Effect.Effect<boolean, AclUnavailableError, RuntimeContext>;
  readonly invalidate: () => Effect.Effect<void, never, RuntimeContext>;
}>()("app/auth/AppAcl") {
  static make = <R = RuntimeContext>(
    config: AppAclConfig,
    database?: AclDatabase<R>,
    options: AppAclMakeOptions = {},
  ): typeof AppAcl.Service => {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    const now = options.now ?? Date.now;

    let tableReady = false;
    let cachedTokenEndpoint: string | undefined;
    let cachedM2mToken: { value: string; expiresAtMs: number } | undefined;
    let memCache: CachedPolicy | undefined;
    let inFlightFetch: Promise<RuntimeAclPolicy> | undefined;

    const ensureTable = (): Effect.Effect<void, never, RuntimeContext> => {
      if (database === undefined || tableReady) return Effect.void;
      return (database.prepare(CREATE_ACL_TABLE_SQL).run() as Effect.Effect<unknown, unknown, RuntimeContext>).pipe(
        Effect.tap(() => Effect.sync(() => { tableReady = true; })),
        Effect.catch(() => Effect.void),
        Effect.asVoid,
      );
    };

    const readPersistedPolicy = (): Effect.Effect<CachedPolicy | undefined, never, RuntimeContext> => {
      if (database === undefined) return Effect.succeed(undefined);
      return Effect.gen(function*() {
        yield* ensureTable();
        const row = yield* (
          database.prepare(`SELECT policy_json, fetched_at FROM ${ACL_TABLE} WHERE id = ?`)
            .bind("current")
            .first<PolicyRow>() as Effect.Effect<PolicyRow | null, unknown, RuntimeContext>
        ).pipe(Effect.catch(() => Effect.succeed(null)));
        if (row === null) return undefined;
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.policy_json);
        } catch {
          return undefined;
        }
        const decoded = Schema.decodeUnknownOption(RuntimeAclPolicy)(parsed);
        if (decoded._tag === "None") return undefined;
        return { policy: decoded.value, fetchedAt: row.fetched_at };
      });
    };

    const writePersistedPolicy = (entry: CachedPolicy): Effect.Effect<void, never, RuntimeContext> => {
      if (database === undefined) return Effect.void;
      return Effect.gen(function*() {
        yield* ensureTable();
        yield* (
          database.prepare(
            `INSERT INTO ${ACL_TABLE} (id, policy_json, fetched_at) VALUES (?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET policy_json = excluded.policy_json, fetched_at = excluded.fetched_at`,
          )
            .bind("current", JSON.stringify(entry.policy), entry.fetchedAt)
            .run() as Effect.Effect<unknown, unknown, RuntimeContext>
        ).pipe(Effect.catch(() => Effect.void));
      });
    };

    const deletePersistedPolicy = (): Effect.Effect<void, never, RuntimeContext> => {
      if (database === undefined) return Effect.void;
      return Effect.gen(function*() {
        yield* ensureTable();
        yield* (
          database.prepare(`DELETE FROM ${ACL_TABLE} WHERE id = ?`)
            .bind("current")
            .run() as Effect.Effect<unknown, unknown, RuntimeContext>
        ).pipe(Effect.catch(() => Effect.void));
      });
    };

    const resolveTokenEndpoint = async (): Promise<string> => {
      if (cachedTokenEndpoint !== undefined) return cachedTokenEndpoint;
      const discovery = await fetchImpl(`${config.issuer}/.well-known/openid-configuration`, {
        redirect: "manual",
        signal: AbortSignal.timeout(POLICY_FETCH_TIMEOUT_MS),
      });
      if (!discovery.ok) {
        throw new Error(`OIDC discovery failed (HTTP ${discovery.status})`);
      }
      const metadata = (await discovery.json()) as { issuer?: string; token_endpoint?: string };
      const normalizedIssuer = typeof metadata.issuer === "string" ? metadata.issuer.replace(/\/+$/, "") : "";
      if (
        normalizedIssuer !== config.issuer ||
        typeof metadata.token_endpoint !== "string" ||
        new URL(metadata.token_endpoint).origin !== new URL(config.issuer).origin
      ) {
        throw new Error("Invalid OIDC token endpoint metadata");
      }
      cachedTokenEndpoint = metadata.token_endpoint;
      return cachedTokenEndpoint;
    };

    const getM2mToken = async (forceRefresh = false): Promise<string> => {
      const currentTime = now();
      if (
        !forceRefresh &&
        cachedM2mToken !== undefined &&
        currentTime + M2M_TOKEN_REFRESH_SKEW_MS < cachedM2mToken.expiresAtMs
      ) {
        return cachedM2mToken.value;
      }
      const tokenEndpoint = await resolveTokenEndpoint();
      const response = await fetchImpl(tokenEndpoint, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(POLICY_FETCH_TIMEOUT_MS),
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: config.m2mClientId,
          client_secret: config.m2mClientSecret,
          resource: `${config.platformAudience}/app`,
        }),
      });
      if (!response.ok) {
        throw new Error(`App M2M token request failed (HTTP ${response.status})`);
      }
      const body = (await response.json()) as { access_token?: unknown; expires_in?: unknown };
      if (typeof body.access_token !== "string" || body.access_token.length === 0) {
        throw new Error("OIDC token endpoint returned no M2M access token");
      }
      const expiresInSec = typeof body.expires_in === "number" && Number.isFinite(body.expires_in) && body.expires_in > 0
        ? body.expires_in
        : 300;
      cachedM2mToken = {
        value: body.access_token,
        expiresAtMs: currentTime + expiresInSec * 1000,
      };
      return cachedM2mToken.value;
    };

    const requestPolicy = async (forceRefreshToken = false): Promise<RuntimeAclPolicy> => {
      const token = await getM2mToken(forceRefreshToken);
      const response = await fetchImpl(`${config.controlPlaneUrl}/internal/authz/policy`, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(POLICY_FETCH_TIMEOUT_MS),
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json",
        },
      });
      if (response.status === 401 && !forceRefreshToken) {
        cachedM2mToken = undefined;
        return requestPolicy(true);
      }
      if (!response.ok) {
        throw new Error(`Control-plane ACL policy request failed (HTTP ${response.status})`);
      }
      const json = (await response.json()) as unknown;
      const decoded = Schema.decodeUnknownOption(RuntimeAclPolicy)(json);
      if (decoded._tag === "None") {
        throw new Error("Control-plane ACL policy response had an invalid shape");
      }
      return decoded.value;
    };

    const fetchFreshPolicy = (): Promise<RuntimeAclPolicy> => {
      if (inFlightFetch === undefined) {
        inFlightFetch = requestPolicy(false).finally(() => {
          inFlightFetch = undefined;
        });
      }
      return inFlightFetch;
    };

    const getPolicy = (): Effect.Effect<RuntimeAclPolicy, AclUnavailableError, RuntimeContext> =>
      Effect.gen(function*() {
        const currentTime = now();
        if (memCache !== undefined && currentTime - memCache.fetchedAt < config.cacheTtlMs) {
          return memCache.policy;
        }

        const fetched = yield* Effect.tryPromise({
          try: () => fetchFreshPolicy(),
          catch: (cause) =>
            new AclUnavailableError({
              message: cause instanceof Error ? cause.message : String(cause),
              cause,
            }),
        }).pipe(Effect.result);

        if (fetched._tag === "Success") {
          const entry: CachedPolicy = { policy: fetched.success, fetchedAt: now() };
          memCache = entry;
          yield* writePersistedPolicy(entry);
          return entry.policy;
        }

        // Control plane unreachable: allow bounded stale fallback (memory, then D1).
        const fallbackTime = now();
        if (memCache !== undefined && fallbackTime - memCache.fetchedAt <= config.staleMaxMs) {
          console.warn(`[acl] control-plane policy fetch failed (${fetched.failure.message}); serving stale memory cache`);
          return memCache.policy;
        }

        const persisted = yield* readPersistedPolicy();
        if (persisted !== undefined && fallbackTime - persisted.fetchedAt <= config.staleMaxMs) {
          memCache = persisted;
          console.warn(`[acl] control-plane policy fetch failed (${fetched.failure.message}); serving stale D1 cache`);
          return persisted.policy;
        }

        return yield* Effect.fail(fetched.failure);
      });

    const checkAccess = (sub: string): Effect.Effect<boolean, AclUnavailableError, RuntimeContext> =>
      Effect.map(getPolicy(), (policy) => isSubAllowedByPolicy(policy, sub));

    const invalidate = (): Effect.Effect<void, never, RuntimeContext> =>
      Effect.gen(function*() {
        memCache = undefined;
        yield* deletePersistedPolicy();
      });

    return AppAcl.of({ getPolicy, checkAccess, invalidate });
  };
}
