/**
 * Authorization-code + PKCE login for the app against the hosted OIDC provider
 * (Casdoor). The Worker is a confidential client: the client secret stays in
 * worker env, tokens are encrypted at rest in the app's D1 database
 * (`_vibevarium_sessions`), and the browser only ever holds a tiny (~80 byte)
 * signed, httpOnly session ID cookie.
 *
 * Why D1-backed sessions instead of storing JWTs in cookies:
 * - Casdoor JWTs embed the full user object (~2.5-3 KB each); sealing tokens
 *   into a cookie blows past the 4,096-byte browser cookie limit and causes
 *   browsers to silently drop the cookie (triggering an infinite login loop).
 * - Keeping tokens server-side (AES-256-GCM encrypted in D1) matches the
 *   control plane, gives real server-side logout/revocation, and leaves room
 *   for refresh tokens without bloating cookies.
 * - The short-lived PKCE handshake (`vibevarium_login`, 10 min) only holds
 *   `{ verifier, state, expiresAt }` (~180 bytes), so it stays a signed cookie.
 *
 * Env (all optional — unset TERRARIUM_CLIENT_SECRET keeps auth off):
 *   TERRARIUM_ISSUER              e.g. https://auth.vibevarium.com/orgs/vibevarium
 *   TERRARIUM_CLIENT_ID           per-app OIDC client id
 *   TERRARIUM_CLIENT_SECRET       its secret (worker secret, never in source)
 *   TERRARIUM_PLATFORM_AUDIENCE   RFC 8707 resource the session token targets
 *   TERRARIUM_APP_ORIGIN          public origin (defaults to the request's)
 */
import type { RuntimeContext } from "alchemy/RuntimeContext";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";
import { AppAcl, forbiddenHtml } from "./acl.ts";

export interface AuthFlowConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret: string;
  /** RFC 8707 resource indicator for the access token (the platform audience). */
  readonly resource: string | undefined;
  /** Public origin of this app; overrides the request-derived origin. */
  readonly appOrigin: string | undefined;
}

/** Structural subset of Cloudflare D1 QueryDatabaseClient needed for sessions. */
export interface SessionPreparedStatement<R = RuntimeContext> {
  bind(...values: ReadonlyArray<unknown>): SessionPreparedStatement<R>;
  first<T = unknown>(): Effect.Effect<T | null, unknown, R>;
  run(): Effect.Effect<unknown, unknown, R>;
}

export interface SessionDatabase<R = RuntimeContext> {
  prepare(query: string): SessionPreparedStatement<R>;
}

/** Read the flow config from the worker env; undefined keeps the flow off. */
export const authFlowConfigFromEnv = (env: Record<string, unknown>): AuthFlowConfig | undefined => {
  const issuer = env.TERRARIUM_ISSUER;
  const clientId = env.TERRARIUM_CLIENT_ID;
  const clientSecret = env.TERRARIUM_CLIENT_SECRET;
  if (
    typeof issuer !== "string" || issuer.length === 0 || typeof clientId !== "string" || clientId.length === 0 ||
    typeof clientSecret !== "string" || clientSecret.length === 0
  ) {
    return undefined;
  }
  return {
    issuer: issuer.replace(/\/+$/, ""),
    clientId,
    clientSecret,
    resource: typeof env.TERRARIUM_PLATFORM_AUDIENCE === "string" && env.TERRARIUM_PLATFORM_AUDIENCE.length > 0
      ? env.TERRARIUM_PLATFORM_AUDIENCE
      : undefined,
    appOrigin: typeof env.TERRARIUM_APP_ORIGIN === "string" && env.TERRARIUM_APP_ORIGIN.length > 0
      ? env.TERRARIUM_APP_ORIGIN.replace(/\/+$/, "")
      : undefined,
  };
};

export interface Session {
  readonly sub: string;
  readonly name: string;
  readonly accessToken: string;
  readonly refreshToken?: string | undefined;
  readonly expiresAt: number;
}

// Distinct from the control plane's `vibevarium_session` / `vibevarium_login`
// cookies (which are set with Domain=.vibevarium.com). Sharing cookie names
// across the parent domain and app subdomains causes browsers to send both
// (older parent-domain cookie first per RFC 6265 §5.4.2), shadowing the app's
// own session cookie and triggering an infinite login redirect loop.
export const SESSION_COOKIE = "vibevarium_app_session";
export const PENDING_COOKIE = "vibevarium_app_login";
/** Pending-login transactions are good for 10 minutes. */
const PENDING_TTL_MS = 10 * 60 * 1000;
const SESSIONS_TABLE = "_vibevarium_sessions";

const CREATE_SESSIONS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS ${SESSIONS_TABLE} (
  id TEXT PRIMARY KEY,
  sub TEXT NOT NULL,
  name TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
)`;

const cookieOptions = "Path=/; HttpOnly; SameSite=Lax; Secure";

// --- tiny WebCrypto helpers (worker runtime; no node:crypto) ---------------

const bytesToBase64url = (bytes: Uint8Array<ArrayBuffer>): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const base64urlToBytes = (s: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

const randomBase64url = (length: number): string => {
  const bytes = new Uint8Array(new ArrayBuffer(length));
  crypto.getRandomValues(bytes);
  return bytesToBase64url(bytes);
};

export const pkcePair = async (): Promise<{ verifier: string; challenge: string }> => {
  const verifier = randomBase64url(32);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return { verifier, challenge: bytesToBase64url(new Uint8Array(digest)) };
};

const decodeJwtPayload = (token: string): Record<string, unknown> => {
  const part = token.split(".")[1] ?? "";
  const padded = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (part.length % 4)) % 4);
  return JSON.parse(atob(padded)) as Record<string, unknown>;
};

const deriveKeyMaterial = async (secret: string, domain: string): Promise<ArrayBuffer> =>
  crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${domain}:${secret}`));

// --- session storage + cookie signing --------------------------------------

const StoredTokens = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.optional(Schema.String),
});

interface SessionRow {
  readonly id: string;
  readonly sub: string;
  readonly name: string;
  readonly ciphertext: string;
  readonly expires_at: number;
}

export class AuthFlow extends Context.Service<AuthFlow, {
  readonly config: AuthFlowConfig;
  /** base64url(JSON).base64url(hmac) — used for the tiny PKCE pending cookie. */
  readonly seal: (payload: unknown) => Promise<string>;
  /** undefined when the payload is malformed, forged, or undecodable. */
  readonly open: (value: string) => Promise<unknown>;
  /** Persist encrypted tokens in D1 and return a compact signed session ID cookie. */
  readonly createSession: (session: Session) => Effect.Effect<string, Error, RuntimeContext>;
  /** Verify the signed session cookie, load & decrypt the D1 row, or return undefined. */
  readonly getSession: (cookieValue: string | undefined) => Effect.Effect<Session | undefined, never, RuntimeContext>;
  /** Delete the D1 session row (if the cookie signature is valid). */
  readonly destroySession: (cookieValue: string | undefined) => Effect.Effect<void, never, RuntimeContext>;
}>()("app/auth/AuthFlow") {
  static make = (config: AuthFlowConfig, database: SessionDatabase<RuntimeContext>): typeof AuthFlow.Service => {
    let signingKeyPromise: Promise<CryptoKey> | undefined;
    let encryptionKeyPromise: Promise<CryptoKey> | undefined;
    let tableReady = false;

    const signingKey = () => {
      signingKeyPromise ??= deriveKeyMaterial(config.clientSecret, "vibevarium-app-cookie-signing").then((raw) =>
        crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
      );
      return signingKeyPromise;
    };

    const encryptionKey = () => {
      encryptionKeyPromise ??= deriveKeyMaterial(config.clientSecret, "vibevarium-app-session-encryption").then((raw) =>
        crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"])
      );
      return encryptionKeyPromise;
    };

    const signString = async (value: string): Promise<string> => {
      const data = new TextEncoder().encode(value);
      const signature = await crypto.subtle.sign("HMAC", await signingKey(), data);
      return `${value}.${bytesToBase64url(new Uint8Array(signature))}`;
    };

    const verifySignedString = async (signed: string): Promise<string | undefined> => {
      const dot = signed.lastIndexOf(".");
      if (dot <= 0) return undefined;
      const value = signed.slice(0, dot);
      let signature: Uint8Array<ArrayBuffer>;
      try {
        signature = base64urlToBytes(signed.slice(dot + 1));
      } catch {
        return undefined;
      }
      const valid = await crypto.subtle.verify(
        "HMAC",
        await signingKey(),
        signature,
        new TextEncoder().encode(value),
      );
      return valid ? value : undefined;
    };

    const seal = async (payload: unknown): Promise<string> => {
      const encoded = bytesToBase64url(new TextEncoder().encode(JSON.stringify(payload)));
      return signString(encoded);
    };

    const open = async (value: string): Promise<unknown> => {
      const encoded = await verifySignedString(value);
      if (encoded === undefined) return undefined;
      try {
        return JSON.parse(new TextDecoder().decode(base64urlToBytes(encoded))) as unknown;
      } catch {
        return undefined;
      }
    };

    const encryptTokens = async (tokens: { readonly accessToken: string; readonly refreshToken?: string | undefined }): Promise<string> => {
      const iv = new Uint8Array(new ArrayBuffer(12));
      crypto.getRandomValues(iv);
      const plaintext = new TextEncoder().encode(JSON.stringify(tokens));
      const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await encryptionKey(), plaintext);
      return `v1.${bytesToBase64url(iv)}.${bytesToBase64url(new Uint8Array(encrypted))}`;
    };

    const decryptTokens = async (ciphertext: string): Promise<{ readonly accessToken: string; readonly refreshToken?: string | undefined } | undefined> => {
      const parts = ciphertext.split(".");
      if (parts.length !== 3 || parts[0] !== "v1") return undefined;
      try {
        const iv = base64urlToBytes(parts[1]!);
        const data = base64urlToBytes(parts[2]!);
        const decrypted = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, await encryptionKey(), data);
        const parsed = JSON.parse(new TextDecoder().decode(decrypted)) as unknown;
        const decoded = Schema.decodeUnknownOption(StoredTokens)(parsed);
        return decoded._tag === "Some" ? decoded.value : undefined;
      } catch {
        return undefined;
      }
    };

    const ensureTable = Effect.gen(function*() {
      if (tableReady) return;
      yield* database.prepare(CREATE_SESSIONS_TABLE_SQL).run();
      tableReady = true;
    });

    const createSession = (session: Session): Effect.Effect<string, Error, RuntimeContext> =>
      Effect.gen(function*() {
        yield* ensureTable;
        const sessionId = randomBase64url(24);
        const now = Date.now();
        const ciphertext = yield* Effect.tryPromise({
          try: () =>
            encryptTokens({
              accessToken: session.accessToken,
              ...(session.refreshToken === undefined ? {} : { refreshToken: session.refreshToken }),
            }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        yield* database.prepare(
          `INSERT INTO ${SESSIONS_TABLE} (id, sub, name, ciphertext, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
        ).bind(sessionId, session.sub, session.name, ciphertext, session.expiresAt, now).run();
        // Opportunistically sweep expired sessions.
        yield* database.prepare(`DELETE FROM ${SESSIONS_TABLE} WHERE expires_at <= ?`).bind(now).run().pipe(
          Effect.ignore,
        );
        return yield* Effect.tryPromise({
          try: () => signString(sessionId),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      }).pipe(
        Effect.mapError((cause) => (cause instanceof Error ? cause : new Error(String(cause)))),
      );

    const getSession = (cookieValue: string | undefined): Effect.Effect<Session | undefined, never, RuntimeContext> =>
      Effect.gen(function*() {
        if (cookieValue === undefined || cookieValue.length === 0) return undefined;
        const sessionId = yield* Effect.promise(() => verifySignedString(cookieValue));
        if (sessionId === undefined) return undefined;
        yield* ensureTable;
        const row = yield* database.prepare(
          `SELECT id, sub, name, ciphertext, expires_at FROM ${SESSIONS_TABLE} WHERE id = ? LIMIT 1`,
        ).bind(sessionId).first<SessionRow>();
        if (row === null) return undefined;
        if (row.expires_at <= Date.now()) {
          yield* database.prepare(`DELETE FROM ${SESSIONS_TABLE} WHERE id = ?`).bind(sessionId).run().pipe(
            Effect.ignore,
          );
          return undefined;
        }
        const tokens = yield* Effect.promise(() => decryptTokens(row.ciphertext));
        if (tokens === undefined) return undefined;
        return {
          sub: row.sub,
          name: row.name,
          accessToken: tokens.accessToken,
          ...(tokens.refreshToken === undefined ? {} : { refreshToken: tokens.refreshToken }),
          expiresAt: row.expires_at,
        } satisfies Session;
      }).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );

    const destroySession = (cookieValue: string | undefined): Effect.Effect<void, never, RuntimeContext> =>
      Effect.gen(function*() {
        if (cookieValue === undefined || cookieValue.length === 0) return;
        const sessionId = yield* Effect.promise(() => verifySignedString(cookieValue));
        if (sessionId === undefined) return;
        yield* ensureTable;
        yield* database.prepare(`DELETE FROM ${SESSIONS_TABLE} WHERE id = ?`).bind(sessionId).run();
      }).pipe(Effect.ignore);

    return AuthFlow.of({ config, seal, open, createSession, getSession, destroySession });
  };
}

const PendingLogin = Schema.Struct({
  verifier: Schema.String,
  state: Schema.String,
  expiresAt: Schema.Number,
});

const Discovery = Schema.Struct({
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
});

const fetchDiscovery = async (issuer: string) => {
  const response = await fetch(`${issuer}/.well-known/openid-configuration`);
  if (!response.ok) throw new Error(`OIDC discovery failed: HTTP ${response.status}`);
  return Schema.decodeUnknownSync(Discovery)(await response.json());
};

const issuerOrigin = (issuer: string) => issuer.replace(/\/+$/, "").replace(/\/orgs\/[^/]+$/, "");

const requestOrigin = (request: HttpServerRequest, flow: AuthFlowConfig): string => {
  if (flow.appOrigin !== undefined) return flow.appOrigin;
  // originalUrl keeps the public absolute URL (the platform rewrites `url` to
  // a relative path as it routes); fall back for runtimes that don't.
  const absolute = request.originalUrl.length > 0 ? request.originalUrl : request.url;
  const url = new URL(absolute, "https://app.vibevarium.invalid");
  const forwardedProto = request.headers["x-forwarded-proto"];
  const proto = typeof forwardedProto === "string" && forwardedProto.length > 0
    ? forwardedProto.split(",")[0]!.trim()
    : url.protocol.replace(":", "");
  return `${proto}://${url.host}`;
};

const internalError = (where: string, cause: unknown) => {
  console.error(`[auth-flow] ${where} failed:`, cause);
  return HttpServerResponse.jsonUnsafe(
    { error: "auth_flow_error", error_description: cause instanceof Error ? cause.message : String(cause) },
    { status: 500 },
  );
};

const failCallback = (message: string, status: 400 | 401 = 400) =>
  HttpServerResponse.jsonUnsafe({ error: message }, { status });

/** GET /auth/login — 302 to the provider's authorize endpoint with PKCE. */
export const loginRoute = Effect.gen(function*() {
  const flow = yield* AuthFlow;
  const request = yield* HttpServerRequest;
  const discovery = yield* Effect.tryPromise({
    try: () => fetchDiscovery(flow.config.issuer),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(Effect.catch((error) => Effect.succeed({ __error: error } as const)));
  if ("__error" in discovery) return internalError("login/discovery", discovery.__error);

  const pair = yield* Effect.tryPromise({
    try: () => pkcePair(),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(Effect.catch((error) => Effect.succeed({ __error: error } as const)));
  if ("__error" in pair) return internalError("login/pkce", pair.__error);
  const { verifier, challenge } = pair;

  const state = randomBase64url(16);
  const pending = yield* Effect.tryPromise({
    try: () => flow.seal({ verifier, state, expiresAt: Date.now() + PENDING_TTL_MS }),
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(Effect.catch((error) => Effect.succeed({ __error: error } as const)));
  if (typeof pending !== "string") return internalError("login/seal", pending.__error);

  const origin = requestOrigin(request, flow.config);
  const authorize = new URL(discovery.authorization_endpoint);
  authorize.searchParams.set("client_id", flow.config.clientId);
  authorize.searchParams.set("redirect_uri", `${origin}/auth/callback`);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("scope", "openid profile offline_access");
  if (flow.config.resource !== undefined) {
    authorize.searchParams.set("resource", flow.config.resource);
  }
  authorize.searchParams.set("code_challenge", challenge);
  authorize.searchParams.set("code_challenge_method", "S256");
  authorize.searchParams.set("state", state);
  authorize.searchParams.set("prompt", "consent");

  return HttpServerResponse.redirect(authorize.toString(), {
    headers: {
      "set-cookie": `${PENDING_COOKIE}=${pending}; ${cookieOptions}; Max-Age=${Math.floor(PENDING_TTL_MS / 1000)}`,
      "cache-control": "no-store",
    },
  });
}).pipe(
  Effect.catch((error) => Effect.succeed(internalError("login", error))),
  Effect.catchDefect((defect) => Effect.succeed(internalError("login/defect", defect))),
  Effect.orDie,
);

/** GET /auth/callback — exchange the code, persist the D1 session, set a compact cookie. */
export const callbackRoute = Effect.gen(function*() {
  const flow = yield* AuthFlow;
  const request = yield* HttpServerRequest;
  const url = new URL(request.url, "https://app.vibevarium.invalid");
  const fail = failCallback;

  const error = url.searchParams.get("error");
  if (error !== null) {
    return fail(`Sign-in failed: ${error} ${url.searchParams.get("error_description") ?? ""}`);
  }
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (code === null || state === null) return fail("Missing code or state");

  const pendingCookie = request.cookies[PENDING_COOKIE];
  if (pendingCookie === undefined) return fail("Missing login transaction cookie");
  const pendingRaw = yield* Effect.promise(() => flow.open(pendingCookie));
  const pendingOption = Schema.decodeUnknownOption(PendingLogin)(pendingRaw);
  if (pendingOption._tag === "None") return fail("Unknown or expired login transaction");
  const pending = pendingOption.value;
  if (pending.expiresAt <= Date.now()) return fail("Unknown or expired login transaction");
  if (pending.state !== state) return fail("State mismatch", 401);

  const origin = requestOrigin(request, flow.config);
  const tokenResponse = yield* Effect.tryPromise({
    try: async () => {
      const discovery = await fetchDiscovery(flow.config.issuer);
      const body = new URLSearchParams({
        grant_type: "authorization_code",
        client_id: flow.config.clientId,
        client_secret: flow.config.clientSecret,
        redirect_uri: `${origin}/auth/callback`,
        code,
        code_verifier: pending.verifier,
      });
      if (flow.config.resource !== undefined) body.set("resource", flow.config.resource);
      const response = await fetch(discovery.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      });
      const json = (await response.json()) as {
        access_token?: string;
        id_token?: string;
        refresh_token?: string;
        expires_in?: number;
        error?: string;
        error_description?: string;
      };
      if (!response.ok || json.access_token === undefined || json.id_token === undefined) {
        throw new Error(json.error_description ?? json.error ?? `HTTP ${response.status}`);
      }
      return json as { access_token: string; id_token: string; refresh_token?: string; expires_in?: number };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  }).pipe(Effect.catch((cause) => Effect.succeed({ __error: cause } as const)));
  if ("__error" in tokenResponse) return internalError("callback/token-exchange", tokenResponse.__error);

  const claims = decodeJwtPayload(tokenResponse.id_token);
  const sub = typeof claims.sub === "string" ? claims.sub : undefined;
  if (sub === undefined) return fail("ID token has no sub", 401);
  const name =
    (claims.name as string | undefined) ??
    (claims.preferred_username as string | undefined) ??
    (claims.username as string | undefined) ??
    sub;

  const aclOption = yield* Effect.serviceOption(AppAcl);
  if (aclOption._tag === "Some") {
    const checked = yield* Effect.result(aclOption.value.checkAccess(sub));
    if (checked._tag === "Failure") {
      return HttpServerResponse.text("Unable to verify app access policy. Please try again shortly.", {
        status: 503,
        headers: {
          "set-cookie": `${PENDING_COOKIE}=; ${cookieOptions}; Max-Age=0`,
          "cache-control": "no-store",
        },
      });
    }
    if (!checked.success) {
      return HttpServerResponse.text(forbiddenHtml({ sub, name }), {
        status: 403,
        contentType: "text/html; charset=utf-8",
        headers: {
          "set-cookie": `${PENDING_COOKIE}=; ${cookieOptions}; Max-Age=0`,
          "cache-control": "no-store",
        },
      });
    }
  }

  const expiresAt = Date.now() + (tokenResponse.expires_in ?? 3600) * 1000;
  const sessionCookie = yield* flow.createSession({
    sub,
    name,
    accessToken: tokenResponse.access_token,
    ...(tokenResponse.refresh_token === undefined ? {} : { refreshToken: tokenResponse.refresh_token }),
    expiresAt,
  }).pipe(Effect.catch((cause) => Effect.succeed({ __error: cause } as const)));
  if (typeof sessionCookie !== "string") return internalError("callback/create-session", sessionCookie.__error);

  return HttpServerResponse.redirect("/", {
    headers: {
      "set-cookie":
        `${SESSION_COOKIE}=${sessionCookie}; ${cookieOptions}; Max-Age=${Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))}`,
      "cache-control": "no-store",
    },
  });
}).pipe(
  Effect.catch((error) => Effect.succeed(internalError("callback", error))),
  Effect.catchDefect((defect) => Effect.succeed(internalError("callback/defect", defect))),
  Effect.orDie,
);

/** GET /auth/logout — delete the D1 session, clear the cookie, and end the provider session. */
export const logoutRoute = Effect.gen(function*() {
  const flow = yield* AuthFlow;
  const request = yield* HttpServerRequest;
  const origin = requestOrigin(request, flow.config);
  yield* flow.destroySession(request.cookies[SESSION_COOKIE]);
  const endSession = new URL(`${issuerOrigin(flow.config.issuer)}/api/logout`);
  endSession.searchParams.set("post_logout_redirect_uri", `${origin}/`);
  return HttpServerResponse.redirect(endSession.toString(), {
    headers: {
      "set-cookie": `${SESSION_COOKIE}=; ${cookieOptions}; Max-Age=0`,
      "cache-control": "no-store",
    },
  });
}).pipe(Effect.orDie);

/** GET /auth/me — the actor for the SPA header; 401 without a valid session. */
export const meRoute = Effect.gen(function*() {
  const flow = yield* AuthFlow;
  const request = yield* HttpServerRequest;
  const session = yield* flow.getSession(request.cookies[SESSION_COOKIE]);
  if (session === undefined) {
    return HttpServerResponse.jsonUnsafe(
      { actor: null, auth: "on" },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  }
  const aclOption = yield* Effect.serviceOption(AppAcl);
  if (aclOption._tag === "Some") {
    const checked = yield* Effect.result(aclOption.value.checkAccess(session.sub));
    if (checked._tag === "Failure") {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "acl_unavailable",
          error_description: "Could not verify app access policy",
          actor: { sub: session.sub, name: session.name },
          auth: "on",
        },
        { status: 503, headers: { "cache-control": "no-store" } },
      );
    }
    if (!checked.success) {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "forbidden",
          error_description: "You do not have access to this app",
          actor: { sub: session.sub, name: session.name },
          auth: "on",
        },
        { status: 403, headers: { "cache-control": "no-store" } },
      );
    }
  }
  return yield* HttpServerResponse.json({
    actor: { sub: session.sub, name: session.name },
    auth: "on",
  });
}).pipe(Effect.orDie);

/**
 * Look up and validate the session from the cookie value. Returns undefined
 * when the cookie is missing, forged, expired, or its D1 row was deleted.
 */
export const sessionFromCookie = (
  flow: typeof AuthFlow.Service,
  cookieValue: string | undefined,
): Effect.Effect<Session | undefined, never, RuntimeContext> =>
  flow.getSession(cookieValue);
