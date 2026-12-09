/**
 * Platform-managed Edge Access Barrier (SUN-20 Layer 1 + Layer 2).
 *
 * Runs as the Cloudflare Workers for Platforms Dynamic Dispatch Worker on
 * `*.<domain>/*`. Every request — HTML, JS/CSS static assets, REST APIs, and
 * `/mcp` — passes through this barrier BEFORE `dispatcher.get(appName).fetch()`
 * is ever invoked.
 *
 * Invariant:
 * - Unauthenticated requests NEVER reach an app Worker (or its static frontend)
 *   unless explicitly matched by a platform-managed `publicPaths` exception.
 * - Unauthorized users (non-members on `restricted` apps, service accounts
 *   without explicit membership, or scoped MCP/PAT tokens targeting a different
 *   app) receive 403 before the app is ever invoked.
 * - Inbound `x-vibevarium-*` headers are stripped unconditionally; the gateway
 *   injects a single trusted `x-vibevarium-actor` header over the private
 *   Dispatch Namespace binding.
 */
import { createRemoteJWKSet, jwtVerify } from "jose";
import {
  EDGE_ACTOR_HEADER,
  EDGE_APP_HEADER,
  encodeActorHeader,
  forbiddenHtml,
  matchesPublicPath,
  resolveAppTokenCaps,
  resolveRolesAndPermissions,
  type RuntimeAclPolicy,
  type VerifiedEdgeActor,
} from "./policy.ts";

export interface DispatchWorkerFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface DispatchNamespaceLike {
  get(
    name: string,
    args?: Record<string, unknown>,
    options?: { readonly limits?: { readonly cpuMs?: number } },
  ): DispatchWorkerFetcher;
}

export interface EdgeGatewayConfig {
  /** Base domain apps hang off of (e.g. `vibevarium.com`). */
  readonly domain: string;
  /** Public control-plane API origin (e.g. `https://api.vibevarium.com`). */
  readonly controlPlaneUrl: string;
  /** Shared secret authenticating calls to `/internal/edge/*`. */
  readonly edgeSecret: string;
  /** Upstream OIDC issuer (optional fallback for direct IdP JWTs, e.g. CLI/discovery). */
  readonly oidcIssuer?: string | undefined;
  /** Platform audience accepted for upstream IdP JWTs (e.g. `https://api.vibevarium.com/mcp`). */
  readonly platformAudience?: string | undefined;
  /** Subdomains reserved for platform infrastructure (never dispatched as apps). */
  readonly reservedSubdomains?: ReadonlyArray<string> | undefined;
  /** In-memory cache TTL for policies, verified sessions, and introspected keys (default 30s). */
  readonly cacheTtlMs?: number | undefined;
  /** Bounded stale policy grace window when control plane is briefly unreachable (default 5m). */
  readonly staleMaxMs?: number | undefined;
  /** Per-request CPU limit (ms) applied to untrusted user Workers (default 50ms). */
  readonly userWorkerCpuMs?: number | undefined;
}

export interface EdgeGatewayDeps {
  readonly dispatcher: DispatchNamespaceLike;
  readonly fetch?: typeof globalThis.fetch | undefined;
  readonly now?: (() => number) | undefined;
}

const DEFAULT_RESERVED = new Set(["api", "platform", "auth", "www", "router", "registry"]);
const DEFAULT_CACHE_TTL_MS = 30_000;
const DEFAULT_STALE_MAX_MS = 5 * 60_000;
const DEFAULT_USER_CPU_MS = 50;
const SESSION_COOKIE_NAME = "vibevarium_session";
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

interface AuthenticatedCaller {
  readonly sub: string;
  readonly name?: string | undefined;
  readonly type: "user" | "service";
  readonly ownerApp?: string | null | undefined;
  readonly appScopeMode: "all" | "selected";
  readonly allowedApps: ReadonlyArray<string>;
  readonly permissionCaps: ReadonlyArray<string> | null;
  readonly appPermissionCaps: Readonly<Record<string, ReadonlyArray<string>>> | null;
}

interface CacheEntry<T> {
  readonly value: T;
  readonly fetchedAt: number;
}

const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
};

const parseCookie = (header: string | null, name: string): string | undefined => {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
};

const wantsHtml = (request: Request): boolean => {
  const accept = request.headers.get("accept") ?? "";
  return accept.includes("text/html");
};

const isApiKeyToken = (token: string): boolean =>
  token.startsWith("vv_sk_") || token.startsWith("vv_pat_");

const jsonResponse = (body: unknown, status: number, extraHeaders: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });

const sanitizeAndForward = (
  request: Request,
  appName: string,
  actor?: VerifiedEdgeActor,
): Request => {
  const headers = new Headers();
  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    // Strip any client-supplied platform assertion headers unconditionally.
    if (lower.startsWith("x-vibevarium-")) return;
    headers.set(key, value);
  });
  headers.set(EDGE_APP_HEADER, appName);
  if (actor !== undefined) {
    headers.set(EDGE_ACTOR_HEADER, encodeActorHeader(actor));
  }
  return new Request(request.url, {
    method: request.method,
    headers,
    ...(request.method === "GET" || request.method === "HEAD" ? {} : { body: request.body }),
    redirect: "manual",
  });
};

export const createEdgeGatewayHandler = (config: EdgeGatewayConfig, deps: EdgeGatewayDeps) => {
  const domain = config.domain.toLowerCase().replace(/^\.+/, "");
  const controlPlaneUrl = config.controlPlaneUrl.replace(/\/+$/, "");
  const oidcIssuer = config.oidcIssuer?.replace(/\/+$/, "");
  const platformAudience = config.platformAudience;
  const reserved = new Set([...DEFAULT_RESERVED, ...(config.reservedSubdomains ?? [])]);
  const cacheTtlMs = config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const staleMaxMs = config.staleMaxMs ?? DEFAULT_STALE_MAX_MS;
  const userWorkerCpuMs = config.userWorkerCpuMs ?? DEFAULT_USER_CPU_MS;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;

  const policyCache = new Map<string, CacheEntry<RuntimeAclPolicy | null>>();
  const policyInFlight = new Map<string, Promise<RuntimeAclPolicy | null>>();
  const sessionCache = new Map<string, CacheEntry<AuthenticatedCaller | null>>();
  const keyCache = new Map<string, CacheEntry<AuthenticatedCaller | null>>();

  let brokerJwks: ReturnType<typeof createRemoteJWKSet> | undefined;
  let oidcJwksPromise: Promise<ReturnType<typeof createRemoteJWKSet>> | undefined;

  const getBrokerJwks = () => {
    brokerJwks ??= createRemoteJWKSet(new URL(`${controlPlaneUrl}/.well-known/jwks.json`), {
      // Custom fetch isn't directly supported in older jose builds; standard global fetch works in Workers.
    });
    return brokerJwks;
  };

  const getOidcJwks = (): Promise<ReturnType<typeof createRemoteJWKSet>> => {
    if (oidcIssuer === undefined) return Promise.reject(new Error("OIDC issuer not configured"));
    oidcJwksPromise ??= (async () => {
      const res = await fetchImpl(`${oidcIssuer}/.well-known/openid-configuration`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) throw new Error(`OIDC discovery returned HTTP ${res.status}`);
      const doc = (await res.json()) as { issuer?: string; jwks_uri?: string };
      if (!doc.jwks_uri) throw new Error("OIDC discovery missing jwks_uri");
      return createRemoteJWKSet(new URL(doc.jwks_uri));
    })().catch((err) => {
      oidcJwksPromise = undefined;
      throw err;
    });
    return oidcJwksPromise;
  };

  const fetchPolicy = async (appName: string): Promise<RuntimeAclPolicy | null> => {
    const cached = policyCache.get(appName);
    const current = now();
    if (cached !== undefined && current - cached.fetchedAt < cacheTtlMs) {
      return cached.value;
    }

    let pending = policyInFlight.get(appName);
    if (pending === undefined) {
      pending = (async (): Promise<RuntimeAclPolicy | null> => {
        const response = await fetchImpl(
          `${controlPlaneUrl}/internal/edge/policy/${encodeURIComponent(appName)}`,
          {
            method: "GET",
            redirect: "manual",
            signal: AbortSignal.timeout(5_000),
            headers: {
              authorization: `Bearer ${config.edgeSecret}`,
              accept: "application/json",
            },
          },
        );
        if (response.status === 404) {
          policyCache.set(appName, { value: null, fetchedAt: now() });
          return null;
        }
        if (!response.ok) {
          throw new Error(`Control-plane policy endpoint returned HTTP ${response.status}`);
        }
        const policy = (await response.json()) as RuntimeAclPolicy;
        policyCache.set(appName, { value: policy, fetchedAt: now() });
        return policy;
      })().finally(() => {
        policyInFlight.delete(appName);
      });
      policyInFlight.set(appName, pending);
    }

    try {
      return await pending;
    } catch (error) {
      if (cached !== undefined && now() - cached.fetchedAt <= staleMaxMs) {
        return cached.value;
      }
      throw error;
    }
  };

  const introspectApiKey = async (rawToken: string): Promise<AuthenticatedCaller | null> => {
    const keyHash = await sha256Hex(rawToken);
    const cached = keyCache.get(keyHash);
    if (cached !== undefined && now() - cached.fetchedAt < cacheTtlMs) {
      return cached.value;
    }
    const response = await fetchImpl(`${controlPlaneUrl}/internal/edge/introspect-key`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
      headers: {
        authorization: `Bearer ${config.edgeSecret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ keyHash }),
    });
    if (!response.ok) {
      throw new Error(`Key introspection failed (HTTP ${response.status})`);
    }
    const body = (await response.json()) as {
      active?: boolean;
      principalType?: "user" | "service";
      sub?: string;
      name?: string | null;
      ownerApp?: string | null;
      appScopeMode?: "all" | "selected";
      allowedApps?: ReadonlyArray<string>;
      permissionCaps?: ReadonlyArray<string> | null;
      appPermissionCaps?: Readonly<Record<string, ReadonlyArray<string>>> | null;
    };
    const caller: AuthenticatedCaller | null = body.active && body.sub && body.principalType
      ? {
          sub: body.sub,
          name: body.name ?? undefined,
          type: body.principalType,
          ownerApp: body.ownerApp ?? null,
          appScopeMode: body.appScopeMode ?? "all",
          allowedApps: body.allowedApps ?? [],
          permissionCaps: body.permissionCaps ?? null,
          appPermissionCaps: body.appPermissionCaps ?? null,
        }
      : null;
    keyCache.set(keyHash, { value: caller, fetchedAt: now() });
    return caller;
  };

  const verifySessionCookie = async (cookieValue: string): Promise<AuthenticatedCaller | null> => {
    const cookieHash = await sha256Hex(cookieValue);
    const cached = sessionCache.get(cookieHash);
    if (cached !== undefined && now() - cached.fetchedAt < cacheTtlMs) {
      return cached.value;
    }
    const response = await fetchImpl(`${controlPlaneUrl}/internal/edge/verify-session`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(5_000),
      headers: {
        authorization: `Bearer ${config.edgeSecret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ cookie: cookieValue }),
    });
    if (!response.ok) {
      throw new Error(`Session verification failed (HTTP ${response.status})`);
    }
    const body = (await response.json()) as {
      active?: boolean;
      actor?: { sub: string; name?: string };
    };
    const caller: AuthenticatedCaller | null = body.active && body.actor?.sub
      ? {
          sub: body.actor.sub,
          name: body.actor.name,
          type: "user",
          appScopeMode: "all",
          allowedApps: [],
          permissionCaps: null,
          appPermissionCaps: null,
        }
      : null;
    sessionCache.set(cookieHash, { value: caller, fetchedAt: now() });
    return caller;
  };

  const verifyJwtBearer = async (token: string, appName: string): Promise<AuthenticatedCaller | null> => {
    // 1. Try Control-Plane MCP OAuth 2.1 Broker JWT (EdDSA) first.
    try {
      const { payload } = await jwtVerify(token, getBrokerJwks(), {
        issuer: controlPlaneUrl,
        algorithms: ["EdDSA"],
        requiredClaims: ["sub", "exp"],
      });
      if (typeof payload.sub === "string") {
        const scope = payload["app_scope"] as { mode?: string; apps?: unknown } | undefined;
        const caps = payload["permission_caps"];
        return {
          sub: payload.sub,
          name: typeof payload["name"] === "string" ? payload["name"] : undefined,
          type: "user",
          appScopeMode: scope?.mode === "selected" ? "selected" : "all",
          allowedApps: Array.isArray(scope?.apps) ? scope.apps.filter((a): a is string => typeof a === "string") : [],
          permissionCaps: Array.isArray(caps) ? caps.filter((p): p is string => typeof p === "string") : null,
          appPermissionCaps: null,
        };
      }
    } catch {
      // Not a broker token — fall through to upstream OIDC issuer.
    }

    // 2. Fallback: Upstream IdP OIDC JWT (CLI, discovery M2M, external OIDC clients).
    if (oidcIssuer === undefined) return null;
    try {
      const jwks = await getOidcJwks();
      const audiences = [`${appName}.${domain}`, ...(platformAudience ? [platformAudience] : [])];
      const { payload } = await jwtVerify(token, jwks, {
        issuer: oidcIssuer,
        audience: audiences,
        requiredClaims: ["sub", "exp"],
      });
      if (typeof payload.sub !== "string") return null;
      if (payload.sub.startsWith("admin/vibevarium-m2m-")) return null;
      return {
        sub: payload.sub,
        name: typeof payload["name"] === "string" ? payload["name"] : undefined,
        type: "user",
        appScopeMode: "all",
        allowedApps: [],
        permissionCaps: null,
        appPermissionCaps: null,
      };
    } catch {
      return null;
    }
  };

  const extractAppName = (request: Request): { readonly kind: "app"; readonly name: string } | { readonly kind: "reserved" } | { readonly kind: "invalid" } => {
    const incomingUrl = new URL(request.url);
    const hostHeader = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? incomingUrl.hostname;
    const hostname = hostHeader.split(":")[0]!.toLowerCase();
    const suffix = `.${domain}`;
    if (!hostname.endsWith(suffix)) return { kind: "invalid" };
    const label = hostname.slice(0, -suffix.length);
    if (reserved.has(label)) return { kind: "reserved" };
    if (!DNS_LABEL.test(label)) return { kind: "invalid" };
    return { kind: "app", name: label };
  };

  const dispatchToApp = async (appName: string, request: Request, actor?: VerifiedEdgeActor): Promise<Response> => {
    const forwarded = sanitizeAndForward(request, appName, actor);
    try {
      const worker = deps.dispatcher.get(appName, {}, { limits: { cpuMs: userWorkerCpuMs } });
      return await worker.fetch(forwarded);
    } catch (error) {
      return jsonResponse(
        {
          error: "app_dispatch_failed",
          error_description: `Could not dispatch to app '${appName}': ${error instanceof Error ? error.message : String(error)}`,
        },
        502,
      );
    }
  };

  return async (request: Request): Promise<Response> => {
    const host = extractAppName(request);
    if (host.kind === "reserved") {
      // Reserved platform subdomains (api, auth, platform, www, ...) pass through untouched.
      return fetchImpl(request);
    }
    if (host.kind === "invalid") {
      return new Response("Not a Vibevarium app hostname", { status: 404 });
    }
    const appName = host.name;

    const url = new URL(request.url);
    const pathname = url.pathname;
    const appOrigin = `https://${appName}.${domain}`;

    // Convenience logout redirect handled directly by the platform edge.
    if (pathname === "/auth/logout") {
      return Response.redirect(`${controlPlaneUrl}/auth/logout`, 302);
    }

    // RFC 9728 Protected Resource Metadata for direct per-app MCP clients.
    if (request.method === "GET" && pathname === "/.well-known/oauth-protected-resource") {
      return jsonResponse(
        {
          resource: appOrigin,
          authorization_servers: [controlPlaneUrl],
          bearer_methods_supported: ["header"],
        },
        200,
        { "cache-control": "public, max-age=300" },
      );
    }

    // Load authoritative app policy (fail closed on unreachable control plane).
    let policy: RuntimeAclPolicy | null;
    try {
      policy = await fetchPolicy(appName);
    } catch {
      return wantsHtml(request)
        ? new Response("Unable to verify app access policy. Please try again shortly.", {
            status: 503,
            headers: { "cache-control": "no-store" },
          })
        : jsonResponse({ error: "acl_unavailable", error_description: "Could not verify app access policy" }, 503);
    }

    if (policy === null) {
      return jsonResponse({ error: "app_not_found", error_description: `No Vibevarium app named ${appName}` }, 404);
    }

    // Platform-level signed webhook delivery seam (/hooks/platform) & health probe.
    const isSignedPlatformHook =
      request.method === "POST" &&
      pathname === "/hooks/platform" &&
      request.headers.has("webhook-signature") &&
      request.headers.has("webhook-id") &&
      request.headers.has("webhook-timestamp");

    if (
      isSignedPlatformHook ||
      (request.method === "GET" && pathname === "/health") ||
      matchesPublicPath(policy.publicPaths, request.method, pathname)
    ) {
      return dispatchToApp(appName, request);
    }

    // Authenticate caller (Bearer API key -> Bearer JWT -> vibevarium_session cookie).
    let caller: AuthenticatedCaller | null = null;
    try {
      const authHeader = request.headers.get("authorization");
      const bearer = authHeader?.match(/^Bearer\s+(\S+)$/i)?.[1];
      if (bearer !== undefined) {
        caller = isApiKeyToken(bearer)
          ? await introspectApiKey(bearer)
          : await verifyJwtBearer(bearer, appName);
      } else {
        const cookie = parseCookie(request.headers.get("cookie"), SESSION_COOKIE_NAME);
        if (cookie !== undefined) {
          caller = await verifySessionCookie(cookie);
        }
      }
    } catch {
      return jsonResponse({ error: "auth_unavailable", error_description: "Authentication service temporarily unavailable" }, 503);
    }

    if (caller === null) {
      if (wantsHtml(request)) {
        const loginUrl = `${controlPlaneUrl}/auth/login?returnTo=${encodeURIComponent(request.url)}`;
        return Response.redirect(loginUrl, 302);
      }
      return jsonResponse(
        { error: "invalid_token", error_description: "Authentication required" },
        401,
        { "www-authenticate": `Bearer resource_metadata="${appOrigin}/.well-known/oauth-protected-resource"` },
      );
    }

    // Token-level app scope enforcement (MCP OAuth selected apps / PAT selected apps / service key).
    if (
      caller.appScopeMode === "selected" &&
      !caller.allowedApps.includes(appName) &&
      !caller.allowedApps.includes(policy.policyApp)
    ) {
      return wantsHtml(request)
        ? new Response(forbiddenHtml(caller, `${controlPlaneUrl}/auth/logout`), {
            status: 403,
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
          })
        : jsonResponse(
            { error: "forbidden", error_description: `Token is not authorized for app '${appName}'` },
            403,
          );
    }

    // Platform system actor (e.g., gateway discovery M2M).
    if (policy.systemSubs.includes(caller.sub)) {
      return dispatchToApp(appName, request, {
        sub: caller.sub,
        name: caller.name ?? "vibevarium-system",
        type: "service",
        isSuperadmin: false,
        roles: ["system"],
        permissions: ["*"],
      });
    }

    // Service account authorization: strictly deny-by-default across ALL apps (even internal!).
    if (caller.type === "service") {
      if (caller.ownerApp !== null && caller.ownerApp !== undefined && caller.ownerApp !== policy.policyApp) {
        return jsonResponse(
          { error: "forbidden", error_description: `Service account is scoped to '${caller.ownerApp}'` },
          403,
        );
      }
      const svcPolicy = policy.servicePrincipals[caller.sub];
      if (svcPolicy === undefined) {
        return jsonResponse(
          { error: "forbidden", error_description: `Service account does not have access to '${appName}'` },
          403,
        );
      }
      const effectiveCaps = resolveAppTokenCaps({
        appName,
        policyApp: policy.policyApp,
        globalCaps: caller.permissionCaps,
        appPermissionCaps: caller.appPermissionCaps,
      });
      const resolved = resolveRolesAndPermissions({
        isSuperadmin: false,
        appRole: svcPolicy.appRole,
        explicitRoles: svcPolicy.roles,
        manifest: policy.authzManifest,
        permissionCaps: effectiveCaps,
      });
      return dispatchToApp(appName, request, {
        sub: caller.sub,
        name: caller.name,
        type: "service",
        isSuperadmin: false,
        appRole: svcPolicy.appRole,
        roles: resolved.roles,
        permissions: resolved.permissions,
        ...(effectiveCaps === null ? {} : { tokenScopes: effectiveCaps }),
      });
    }

    // Human user authorization: superadmin OR internal visibility OR explicit member.
    const isSuperadmin = policy.superadmins.includes(caller.sub);
    const memberPolicy = policy.members[caller.sub];
    if (policy.visibility === "restricted" && !isSuperadmin && memberPolicy === undefined) {
      return wantsHtml(request)
        ? new Response(forbiddenHtml(caller, `${controlPlaneUrl}/auth/logout`), {
            status: 403,
            headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
          })
        : jsonResponse(
            { error: "forbidden", error_description: `You do not have access to '${appName}'` },
            403,
          );
    }

    const appRole = isSuperadmin ? "admin" : memberPolicy?.appRole;
    const effectiveCaps = resolveAppTokenCaps({
      appName,
      policyApp: policy.policyApp,
      globalCaps: caller.permissionCaps,
      appPermissionCaps: caller.appPermissionCaps,
    });
    const resolved = resolveRolesAndPermissions({
      isSuperadmin,
      appRole,
      explicitRoles: memberPolicy?.roles ?? [],
      manifest: policy.authzManifest,
      permissionCaps: effectiveCaps,
    });

    return dispatchToApp(appName, request, {
      sub: caller.sub,
      name: caller.name,
      type: "user",
      isSuperadmin,
      appRole,
      roles: resolved.roles,
      permissions: resolved.permissions,
      ...(effectiveCaps === null ? {} : { tokenScopes: effectiveCaps }),
    });
  };
};
