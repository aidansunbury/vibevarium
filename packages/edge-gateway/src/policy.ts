/**
 * Pure policy evaluation, permission resolution, and verified actor header
 * encoding shared by the Cloudflare Workers for Platforms Edge Dispatch Worker.
 */

export const EDGE_ACTOR_HEADER = "x-vibevarium-actor";
export const EDGE_APP_HEADER = "x-vibevarium-app";

export type PublicPathMethod = "*" | "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RuntimeMemberPolicy {
  readonly appRole: "admin" | "member";
  readonly roles: ReadonlyArray<string>;
}

export interface AppAuthzManifest {
  readonly roles: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly defaultInternalRole?: string | null | undefined;
  readonly platformRoleMap?: {
    readonly admin?: string | undefined;
    readonly member?: string | undefined;
  } | undefined;
}

export interface RuntimeAclPolicy {
  readonly app: string;
  readonly policyApp: string;
  readonly visibility: "internal" | "restricted";
  readonly superadmins: ReadonlyArray<string>;
  readonly members: Readonly<Record<string, RuntimeMemberPolicy>>;
  readonly servicePrincipals: Readonly<Record<string, RuntimeMemberPolicy>>;
  readonly systemSubs: ReadonlyArray<string>;
  readonly publicPaths: ReadonlyArray<{ readonly method: PublicPathMethod; readonly pathPattern: string }>;
  readonly authzManifest: AppAuthzManifest | null;
  readonly updatedAt: string;
}

export interface VerifiedEdgeActor {
  readonly sub: string;
  readonly name?: string | undefined;
  readonly type: "user" | "service";
  readonly isSuperadmin: boolean;
  readonly appRole?: "admin" | "member" | undefined;
  readonly roles: ReadonlyArray<string>;
  readonly permissions: ReadonlyArray<string>;
  readonly tokenScopes?: ReadonlyArray<string> | undefined;
}

const bytesToBase64url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export const encodeActorHeader = (actor: VerifiedEdgeActor): string =>
  bytesToBase64url(new TextEncoder().encode(JSON.stringify(actor)));

export const matchesPublicPath = (
  publicPaths: ReadonlyArray<{ readonly method: PublicPathMethod; readonly pathPattern: string }>,
  method: string,
  pathname: string,
): boolean => {
  const upperMethod = method.toUpperCase();
  for (const entry of publicPaths) {
    if (entry.method !== "*" && entry.method !== upperMethod) continue;
    const pattern = entry.pathPattern;
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1); // keep trailing "/"
      if (pathname.startsWith(prefix) || pathname === prefix.slice(0, -1)) return true;
    } else if (pathname === pattern) {
      return true;
    }
  }
  return false;
};

/** Match a single permission string against a cap pattern (exact, `*`, `prefix:*`, `*:suffix`). */
export const permissionMatchesPattern = (permission: string, pattern: string): boolean => {
  if (pattern === "*" || permission === pattern) return true;
  if (pattern.endsWith(":*")) {
    return permission.startsWith(pattern.slice(0, -1));
  }
  if (pattern.startsWith("*:")) {
    return permission.endsWith(pattern.slice(1));
  }
  return false;
};

/**
 * Intersect two permission patterns (`*`, `prefix:*`, `*:suffix`, or exact).
 * Returns the most specific pattern covered by both, or `null` if disjoint.
 */
export const intersectPermissionPair = (a: string, b: string): string | null => {
  if (a === "*") return b;
  if (b === "*") return a;
  if (a === b) return a;
  if (permissionMatchesPattern(a, b)) return a;
  if (permissionMatchesPattern(b, a)) return b;
  if (a.endsWith(":*") && b.startsWith("*:")) {
    return `${a.slice(0, -1)}${b.slice(2)}`;
  }
  if (b.endsWith(":*") && a.startsWith("*:")) {
    return `${b.slice(0, -1)}${a.slice(2)}`;
  }
  return null;
};

/** Intersect a set of granted permissions with token-level permission caps. */
export const intersectPermissions = (
  granted: ReadonlyArray<string>,
  caps: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const out = new Set<string>();
  for (const p of granted) {
    for (const c of caps) {
      const narrowed = intersectPermissionPair(p, c);
      if (narrowed !== null) out.add(narrowed);
    }
  }
  return Array.from(out).sort();
};

/**
 * Resolve the effective token permission caps for a specific target app,
 * combining optional global `permissionCaps` with app-scoped `appPermissionCaps`
 * so overlapping scope names across different apps never collide.
 */
export const resolveAppTokenCaps = (input: {
  readonly appName: string;
  readonly policyApp: string;
  readonly globalCaps: ReadonlyArray<string> | null;
  readonly appPermissionCaps: Readonly<Record<string, ReadonlyArray<string>>> | null;
}): ReadonlyArray<string> | null => {
  const appCaps =
    input.appPermissionCaps?.[input.appName] ??
    input.appPermissionCaps?.[input.policyApp] ??
    null;
  const globalCaps = input.globalCaps !== null && input.globalCaps.length > 0 ? input.globalCaps : null;

  if (globalCaps !== null && appCaps !== null) {
    return intersectPermissions(globalCaps, appCaps);
  }
  if (appCaps !== null) {
    return Array.from(new Set(appCaps)).sort();
  }
  if (globalCaps !== null) {
    return Array.from(new Set(globalCaps)).sort();
  }
  return null;
};

/**
 * Resolve effective roles and flattened permissions for an authorized actor on
 * an app, then intersect with any token-level `permissionCaps` (PAT / API key /
 * MCP OAuth caps, already resolved for this app).
 */
export const resolveRolesAndPermissions = (input: {
  readonly isSuperadmin: boolean;
  readonly appRole: "admin" | "member" | undefined;
  readonly explicitRoles: ReadonlyArray<string>;
  readonly manifest: AppAuthzManifest | null;
  readonly permissionCaps: ReadonlyArray<string> | null;
}): { readonly roles: ReadonlyArray<string>; readonly permissions: ReadonlyArray<string> } => {
  const roleSet = new Set<string>(input.explicitRoles);

  if (input.manifest !== null) {
    const roleMap = input.manifest.platformRoleMap ?? {};
    if (input.isSuperadmin || input.appRole === "admin") {
      if (roleMap.admin) roleSet.add(roleMap.admin);
      else if (Object.hasOwn(input.manifest.roles, "admin")) roleSet.add("admin");
    } else if (input.appRole === "member") {
      if (roleMap.member) roleSet.add(roleMap.member);
    } else if (roleSet.size === 0 && input.manifest.defaultInternalRole) {
      roleSet.add(input.manifest.defaultInternalRole);
    }
  }

  const permSet = new Set<string>();
  if (input.manifest === null && (input.isSuperadmin || input.appRole === "admin")) {
    permSet.add("*");
  } else if (input.manifest !== null) {
    if (input.isSuperadmin) {
      permSet.add("*");
    }
    for (const role of roleSet) {
      const rolePerms = input.manifest.roles[role];
      if (rolePerms !== undefined) {
        for (const perm of rolePerms) permSet.add(perm);
      }
    }
  }

  let permissions: ReadonlyArray<string> = Array.from(permSet).sort();
  if (input.permissionCaps !== null) {
    permissions = intersectPermissions(permissions, input.permissionCaps);
  }

  return {
    roles: Array.from(roleSet).sort(),
    permissions,
  };
};

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

export const forbiddenHtml = (
  actor: { readonly sub: string; readonly name?: string | undefined },
  logoutUrl: string,
): string => `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Access denied · Vibevarium</title>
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
    <p>You do not have access to this app. Ask an app admin to add you as a member.</p>
    <p class="who">Signed in as <strong>${escapeHtml(actor.name ?? actor.sub)}</strong> (${escapeHtml(actor.sub)}).</p>
    <a href="${escapeHtml(logoutUrl)}">Sign out</a>
  </main>
</body>
</html>`;
