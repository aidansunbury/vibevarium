/**
 * Slim Edge Actor + Opt-In Progressive RBAC + AuthZEN helper for Vibevarium apps.
 *
 * Authentication and coarse ACL enforcement (`internal` vs `restricted`, service
 * accounts, API keys, PATs, scoped MCP OAuth tokens, and `public_paths`) run in
 * the platform-owned Cloudflare Workers for Platforms Edge Dispatch Worker BEFORE
 * any request reaches this app.
 *
 * The Dispatch Worker strips inbound `x-vibevarium-*` headers and injects a
 * verified `x-vibevarium-actor` header over the private dispatch binding.
 *
 * Progressive authorization ladder (zero complexity for v1):
 * - Level 0 (default): `requireAuth` — provides `CurrentActor`, zero config.
 * - Level 1 (built-in admin): `requireAppAdmin` — zero config.
 * - Level 2 (opt-in RBAC): `defineAuthz(...)` + `authzManifestRoute(...)` +
 *   `requireRole(...)` / `requirePermission(...)`.
 * - Level 3 (per-record / AuthZEN shape): `can(actor, action, resource, rule)`.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";

export const EDGE_ACTOR_HEADER = "x-vibevarium-actor";

export const Actor = Schema.Struct({
  sub: Schema.String,
  name: Schema.optional(Schema.String),
  type: Schema.Literals(["user", "service"]),
  isSuperadmin: Schema.Boolean,
  appRole: Schema.optional(Schema.Literals(["admin", "member"])),
  roles: Schema.Array(Schema.String),
  permissions: Schema.Array(Schema.String),
  tokenScopes: Schema.optional(Schema.Array(Schema.String)),
});
export type Actor = typeof Actor.Type;

export class CurrentActor extends Context.Service<CurrentActor, Actor>()("app/auth/CurrentActor") {}

export interface AppAuthzManifest {
  readonly roles: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly defaultInternalRole?: string | null | undefined;
  readonly platformRoleMap?: {
    readonly admin?: string | undefined;
    readonly member?: string | undefined;
  } | undefined;
}

/** Declare an opt-in app RBAC manifest (roles -> permissions). */
export const defineAuthz = <const T extends AppAuthzManifest>(manifest: T): T => manifest;

/** Expose `GET /_vibevarium/authz` so control-plane discovery auto-registers the app's roles. */
export const authzManifestRoute = (manifest: AppAuthzManifest) =>
  HttpServerResponse.jsonUnsafe(manifest, {
    headers: { "cache-control": "no-store" },
  });

const base64urlToUtf8 = (raw: string): string => {
  const padded = raw.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (raw.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
};

export const decodeActorHeader = (raw: string | undefined): Actor | undefined => {
  if (raw === undefined || raw.length === 0) return undefined;
  try {
    const parsed = JSON.parse(base64urlToUtf8(raw)) as unknown;
    const decoded = Schema.decodeUnknownOption(Actor)(parsed);
    return decoded._tag === "Some" ? decoded.value : undefined;
  } catch {
    return undefined;
  }
};

export const isEdgeMode = (env: Record<string, unknown>): boolean =>
  (env["VIBEVARIUM_EDGE_MODE"] ?? env["TERRARIUM_EDGE_MODE"]) === "on";

const devFallbackActor = (env: Record<string, unknown>): Actor | undefined => {
  const raw = env["VIBEVARIUM_DEV_ACTOR"] ?? env["TERRARIUM_DEV_ACTOR"];
  if (typeof raw !== "string" || raw.trim().length === 0) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    const decoded = Schema.decodeUnknownOption(Actor)(parsed);
    return decoded._tag === "Some" ? decoded.value : undefined;
  } catch {
    return undefined;
  }
};

const unauthorized = (description: string) =>
  HttpServerResponse.jsonUnsafe(
    { error: "unauthorized", error_description: description },
    { status: 401, headers: { "cache-control": "no-store" } },
  );

const forbidden = (description: string) =>
  HttpServerResponse.jsonUnsafe(
    { error: "forbidden", error_description: description },
    { status: 403, headers: { "cache-control": "no-store" } },
  );

/**
 * Require a verified platform actor injected by the Edge Dispatch Worker.
 * In local dev (`VIBEVARIUM_EDGE_MODE !== "on"`), falls back to `VIBEVARIUM_DEV_ACTOR`
 * if set, or allows an unauthenticated local dev actor so `alchemy dev` works
 * without running Workers for Platforms locally.
 */
export const requireAuth = <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  env: Record<string, unknown> = {},
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, HttpServerRequest | Exclude<R, CurrentActor>> =>
  Effect.gen(function*() {
    const request = yield* HttpServerRequest;
    const actor = decodeActorHeader(request.headers[EDGE_ACTOR_HEADER]);
    if (actor !== undefined) {
      return yield* handler.pipe(Effect.provideService(CurrentActor, actor));
    }
    if (!isEdgeMode(env)) {
      const localActor = devFallbackActor(env) ?? {
        sub: "local-dev",
        name: "Local Developer",
        type: "user" as const,
        isSuperadmin: true,
        appRole: "admin" as const,
        roles: ["admin"],
        permissions: ["*"],
      };
      return yield* handler.pipe(Effect.provideService(CurrentActor, localActor));
    }
    return unauthorized("Expected verified platform identity from the Vibevarium edge gateway");
  });

// --- Level 1: Built-in Admin Check (Zero Config) ----------------------------

export const isAppAdmin = (actor: Actor): boolean =>
  actor.isSuperadmin || actor.appRole === "admin";

export const requireAppAdmin = <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
): Effect.Effect<HttpServerResponse.HttpServerResponse, E, CurrentActor | R> =>
  Effect.gen(function*() {
    const actor = yield* CurrentActor;
    if (!isAppAdmin(actor)) {
      return forbidden("App admin role is required");
    }
    return yield* handler;
  });

// --- Level 2: Opt-In App RBAC Checks ----------------------------------------

const permissionMatches = (granted: string, required: string): boolean => {
  if (granted === "*" || granted === required) return true;
  if (granted.endsWith(":*")) return required.startsWith(granted.slice(0, -1));
  if (granted.startsWith("*:")) return required.endsWith(granted.slice(1));
  return false;
};

export const hasRole = (actor: Actor, role: string): boolean =>
  actor.isSuperadmin || actor.roles.includes(role);

export const hasPermission = (actor: Actor, permission: string): boolean => {
  // Respect token-level attenuation (PAT / MCP read-only cap) even for superadmins.
  if (actor.tokenScopes !== undefined && actor.tokenScopes.length > 0) {
    return actor.permissions.some((granted) => permissionMatches(granted, permission));
  }
  if (actor.isSuperadmin) return true;
  return actor.permissions.some((granted) => permissionMatches(granted, permission));
};

export const requireRole = (role: string) =>
  <E, R>(
    handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ): Effect.Effect<HttpServerResponse.HttpServerResponse, E, CurrentActor | R> =>
    Effect.gen(function*() {
      const actor = yield* CurrentActor;
      if (!hasRole(actor, role)) {
        return forbidden(`Role '${role}' is required`);
      }
      return yield* handler;
    });

export const requirePermission = (permission: string) =>
  <E, R>(
    handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  ): Effect.Effect<HttpServerResponse.HttpServerResponse, E, CurrentActor | R> =>
    Effect.gen(function*() {
      const actor = yield* CurrentActor;
      if (!hasPermission(actor, permission)) {
        return forbidden(`Permission '${permission}' is required`);
      }
      return yield* handler;
    });

// --- Level 3: AuthZEN-Shaped Resource Helper (Local D1 / Future ReBAC) ------

export interface AuthzResource {
  readonly type: string;
  readonly id: string;
  readonly ownerSub?: string | null | undefined;
}

/**
 * AuthZEN-shaped local resource check (`subject`, `action`, `resource`).
 * Allows access when the actor holds `overridePermission` (e.g. `tickets:admin`),
 * owns the resource (`ownerSub === actor.sub`), or passes an optional custom rule.
 */
export const can = <Res extends AuthzResource>(
  actor: Actor,
  action: string,
  resource: Res,
  options?: {
    readonly overridePermission?: string | undefined;
    readonly rule?: ((subject: Actor, action: string, resource: Res) => boolean) | undefined;
  },
): boolean => {
  if (options?.overridePermission !== undefined && hasPermission(actor, options.overridePermission)) {
    return true;
  }
  if (hasPermission(actor, `${resource.type}:${action}`)) {
    if (resource.ownerSub === undefined || resource.ownerSub === null) return true;
    if (resource.ownerSub === actor.sub) return true;
  }
  if (options?.rule !== undefined) {
    return options.rule(actor, action, resource);
  }
  return false;
};
