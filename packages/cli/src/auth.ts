import { rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schema from "effect/Schema";
import { authFile, controlPlaneUrl, directoryFile, readJsonFile, writeJsonFile } from "./config.ts";
import { formatExpiry, formatKeyValues, jsonFlag, printJson } from "./format.ts";
import { cliName } from "./name.ts";

// ---------------------------------------------------------------------------
// OIDC client configuration. The CLI is a native/public application:
// no client secret, PKCE only. Defaults target production; overridable by env.
// ---------------------------------------------------------------------------
const ISSUER = (process.env.VIBEVARIUM_OIDC_ISSUER ?? "https://auth.vibevarium.com/orgs/vibevarium").replace(/\/+$/, "");
const CLIENT_ID = process.env.VIBEVARIUM_OIDC_CLIENT_ID ?? "e0c1d4118c92dcd9167a";
/** RFC 8707 resource indicator: keeps the access token audience-restricted. */
const RESOURCE = process.env.VIBEVARIUM_OIDC_AUDIENCE ?? "https://api.vibevarium.com/mcp";
const LOOPBACK_PORT = Number(process.env.VIBEVARIUM_CLI_CALLBACK_PORT ?? 8919);
const REDIRECT_URI = `http://127.0.0.1:${LOOPBACK_PORT}/callback`;
// offline_access requests a refresh token alongside the OIDC identity claims.
const SCOPES = "openid profile email offline_access";

const CachedSession = Schema.Struct({
  version: Schema.Literal(2),
  accessToken: Schema.String,
  tokenType: Schema.String,
  issuer: Schema.String,
  audience: Schema.String,
  subject: Schema.String,
  name: Schema.String,
  expiresAt: Schema.Number,
  refreshToken: Schema.optional(Schema.String),
  idToken: Schema.optional(Schema.String),
});

export type CachedSession = typeof CachedSession.Type;

const userError = (message: string, cause: unknown = message) =>
  new CliError.UserError({ cause, userMessage: message });

const loginHint = `run \`${cliName} login\``;

const decodeSession = Schema.decodeUnknownSync(CachedSession);

const loadSession = async (): Promise<CachedSession> => {
  let value: unknown;
  try {
    value = await readJsonFile(authFile);
    if (value === undefined) {
      throw new Error(`Not logged in; ${loginHint}.`);
    }
    return decodeSession(value);
  } catch (error) {
    if (error instanceof Error && error.message.includes(loginHint)) throw error;
    throw new Error(`Cached SSO session is unreadable; ${loginHint}.`, { cause: error });
  }
};

const writeSession = async (session: CachedSession) => {
  await writeJsonFile(authFile, session);
};

// ---------------------------------------------------------------------------
// PKCE + OIDC discovery helpers
// ---------------------------------------------------------------------------
const base64url = (buffer: Buffer) => buffer.toString("base64url");

export const pkcePair = () => {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
};

const discoveryUrl = `${ISSUER}/.well-known/openid-configuration`;

interface Discovery {
  readonly authorization_endpoint: string;
  readonly token_endpoint: string;
  readonly revocation_endpoint?: string;
}

const fetchDiscovery = async (): Promise<Discovery> => {
  const response = await fetch(discoveryUrl);
  if (!response.ok) throw new Error(`OIDC discovery failed: HTTP ${response.status} from ${discoveryUrl}`);
  const body = (await response.json()) as Discovery;
  return body;
};

/** Decode the payload of a JWT without verifying (the ID token came straight
 * from the issuer's token endpoint over TLS; full verification happens on the
 * resource server / control plane side). */
const decodeJwtPayload = (token: string): Record<string, unknown> => {
  const [, payload] = token.split(".");
  if (payload === undefined) return {};
  return JSON.parse(Buffer.from(payload, "base64url").toString()) as Record<string, unknown>;
};

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

// ---------------------------------------------------------------------------
// Token exchange / refresh against the token endpoint
// ---------------------------------------------------------------------------
interface TokenResponse {
  readonly access_token: string;
  readonly token_type: string;
  readonly expires_in: number;
  readonly refresh_token?: string;
  readonly id_token?: string;
  readonly scope?: string;
}

const tokenRequest = async (params: Record<string, string>): Promise<TokenResponse> => {
  const { token_endpoint } = await fetchDiscovery();
  const body = new URLSearchParams(params);
  const response = await fetch(token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = (await response.json()) as TokenResponse & { error?: string; error_description?: string };
  if (!response.ok) {
    throw new Error(`Token endpoint returned HTTP ${response.status}: ${json.error_description ?? json.error ?? "unknown"}`);
  }
  return json;
};

const sessionFromTokens = (
  tokens: TokenResponse,
  previous?: { refreshToken?: string | undefined; idToken?: string | undefined },
): CachedSession => {
  const idToken = tokens.id_token ?? previous?.idToken;
  if (idToken === undefined) throw new Error("Token response did not include an id_token");
  const claims = decodeJwtPayload(idToken);
  if (typeof claims.sub !== "string" || claims.sub === "") throw new Error("ID token has no sub claim");
  const subject = claims.sub;
  const name =
    nonEmptyString(claims.name) ??
    nonEmptyString(claims.preferred_username) ??
    nonEmptyString(claims.username) ??
    subject;
  return {
    version: 2,
    accessToken: tokens.access_token,
    tokenType: tokens.token_type,
    issuer: ISSUER,
    audience: RESOURCE,
    subject,
    name,
    expiresAt: Date.now() + tokens.expires_in * 1000,
    refreshToken: tokens.refresh_token ?? previous?.refreshToken,
    idToken,
  };
};

// ---------------------------------------------------------------------------
// Live flow: loopback-redirect authorization code + PKCE
// ---------------------------------------------------------------------------
const buildAuthorizeUrl = (challenge: string, state: string, authorizationEndpoint: string) => {
  const url = new URL(authorizationEndpoint);
  url.searchParams.set("client_id", CLIENT_ID);
  url.searchParams.set("redirect_uri", REDIRECT_URI);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", SCOPES);
  url.searchParams.set("resource", RESOURCE);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  return url;
};

const openBrowser = (url: string) => {
  const opener =
    process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", url] : [url];
  // Fire and forget — if no browser is available the user copies the URL.
  void import("node:child_process").then(({ spawn }) => {
    const child = spawn(opener, args, { stdio: "ignore", detached: true });
    child.unref();
  });
};

const waitForCallback = (state: string): Promise<{ code: string }> =>
  new Promise((resolve, reject) => {
    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url ?? "/", `http://127.0.0.1:${LOOPBACK_PORT}`);
      if (url.pathname !== "/callback") {
        response.writeHead(404).end("not found");
        return;
      }
      const error = url.searchParams.get("error");
      const errorDescription = url.searchParams.get("error_description");
      if (error !== null) {
        response.writeHead(400, { "content-type": "text/html" }).end(
          `<p>Sign-in failed. You can close this tab and retry <code>${cliName} login</code>.</p>`,
        );
        server.close();
        reject(new Error(`${error}: ${errorDescription ?? ""}`));
        return;
      }
      if (url.searchParams.get("state") !== state) {
        response.writeHead(400).end("state mismatch");
        server.close();
        reject(new Error(`Callback state mismatch — possible CSRF; retry \`${cliName} login\`.`));
        return;
      }
      const code = url.searchParams.get("code");
      if (code === null) {
        response.writeHead(400).end("missing code");
        server.close();
        reject(new Error("Callback had no authorization code"));
        return;
      }
      response.writeHead(200, { "content-type": "text/html" }).end(
        "<p>Signed in to Vibevarium. You can close this tab and return to the terminal.</p>",
      );
      server.close();
      resolve({ code });
    });
    server.on("error", reject);
    server.listen(LOOPBACK_PORT, "127.0.0.1");
    setTimeout(() => {
      server.close();
      reject(new Error(`Timed out waiting for the sign-in callback on ${REDIRECT_URI}`));
    }, 5 * 60 * 1000).unref();
  });

const liveLogin = async (): Promise<CachedSession> => {
  const { authorization_endpoint } = await fetchDiscovery();
  const { verifier, challenge } = pkcePair();
  const state = base64url(randomBytes(16));
  const authorizeUrl = buildAuthorizeUrl(challenge, state, authorization_endpoint);

  const callback = waitForCallback(state);
  openBrowser(authorizeUrl.toString());
  process.stderr.write(
    `\nOpening your browser to sign in. If it does not open, visit:\n\n${authorizeUrl}\n\nWaiting for the callback on ${REDIRECT_URI} …\n`,
  );
  const { code } = await callback;

  // RFC 8707: repeat the resource indicator so the access token keeps the
  // audience restriction from the authorization request.
  const tokens = await tokenRequest({
    grant_type: "authorization_code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    code,
    code_verifier: verifier,
    resource: RESOURCE,
  });
  const session = sessionFromTokens(tokens);
  await writeSession(session);
  return session;
};

// ---------------------------------------------------------------------------
// Session loading with transparent refresh (offline_access → refresh_token grant)
// ---------------------------------------------------------------------------
const refreshSession = async (session: CachedSession): Promise<CachedSession> => {
  if (session.refreshToken === undefined) {
    throw new Error(
      `SSO token expired at ${new Date(session.expiresAt).toISOString()} and no refresh token is cached; ${loginHint}.`,
    );
  }
  try {
    const tokens = await tokenRequest({
      grant_type: "refresh_token",
      client_id: CLIENT_ID,
      refresh_token: session.refreshToken,
      resource: RESOURCE,
    });
    const next = sessionFromTokens(tokens, session);
    await writeSession(next);
    return next;
  } catch (error) {
    throw new Error(
      `SSO token refresh failed (${error instanceof Error ? error.message : String(error)}); ${loginHint}.`,
      { cause: error },
    );
  }
};

/**
 * Headless bearer supplied by automation. There is deliberately no local
 * expiry: the control plane remains authoritative for validity and revocation.
 */
const environmentSession = (): CachedSession | undefined => {
  const accessToken = process.env.VIBEVARIUM_TOKEN?.trim();
  if (accessToken === undefined || accessToken === "") return undefined;
  return {
    version: 2,
    accessToken,
    tokenType: "Bearer",
    issuer: "VIBEVARIUM_TOKEN",
    audience: RESOURCE,
    subject: "environment-token",
    name: "VIBEVARIUM_TOKEN",
    expiresAt: 8_640_000_000_000_000,
  };
};

export const requireSession = Effect.tryPromise({
  try: async () => {
    const fromEnvironment = environmentSession();
    if (fromEnvironment !== undefined) return fromEnvironment;
    const session = await loadSession();
    if (session.expiresAt <= Date.now()) {
      return await refreshSession(session);
    }
    return session;
  },
  catch: (cause) =>
    userError(cause instanceof Error ? cause.message : `SSO session unavailable; ${loginHint}.`, cause),
});

/** Non-failing session lookup for startup discovery (returns None when logged out). */
export const trySession: Effect.Effect<Option.Option<CachedSession>> = requireSession.pipe(Effect.option);

/** Runs once per toCli invocation, so token cache updates need no CLI restart. */
export const ssoHeaders = Effect.map(requireSession, (session) => ({
  Authorization: `${session.tokenType} ${session.accessToken}`,
}));

/**
 * Domain.protocolHttp + the same NDJSON serialization, with real HTTP auth.
 * beta.87 puts toCli's headers in the RPC envelope but never copies them to
 * the HTTP request, so this transport adapter supplies the header apps verify.
 */
export const ssoProtocolHttp = (url: string) =>
  Layer.effect(
    RpcClient.Protocol,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const targeted = HttpClient.mapRequest(client, HttpClientRequest.prependUrl(url));
      const authenticated = HttpClient.mapRequestEffect(targeted, (request) =>
        requireSession.pipe(
          Effect.mapError(
            (error) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  cause: error,
                  description: error.message,
                }),
              }),
          ),
          Effect.map((session) =>
            HttpClientRequest.setHeader(
              request,
              "Authorization",
              `${session.tokenType} ${session.accessToken}`,
            ),
          ),
        ),
      );
      return yield* RpcClient.makeProtocolHttp(authenticated);
    }),
  ).pipe(Layer.provide(RpcSerialization.layerNdjson));

// ---------------------------------------------------------------------------
// Dev-issuer fallback (local development without a hosted IdP). Enabled only
// when VIBEVARIUM_AUTH_MODE=dev so production behavior is live PKCE by default.
// ---------------------------------------------------------------------------
const DevTokenResponse = Schema.Struct({
  access_token: Schema.String,
  token_type: Schema.String,
  expires_in: Schema.Number,
});
const decodeDevToken = Schema.decodeUnknownSync(DevTokenResponse);

const mintDevSession = async (): Promise<CachedSession> => {
  const issuer = (process.env.VIBEVARIUM_OIDC_ISSUER ?? "http://127.0.0.1:4010").replace(/\/+$/, "");
  const audience = process.env.VIBEVARIUM_OIDC_AUDIENCE ?? "my-app";
  const subject = process.env.VIBEVARIUM_DEV_SUB ?? "user-1";
  const name = process.env.VIBEVARIUM_DEV_NAME ?? "Ada";
  const query = new URLSearchParams({ sub: subject, name, aud: audience });
  const response = await fetch(`${issuer}/dev/token?${query}`);
  const body: unknown = await response.json();
  if (!response.ok) {
    throw new Error(`Dev issuer returned HTTP ${response.status}: ${JSON.stringify(body)}`);
  }
  const token = decodeDevToken(body);
  const session: CachedSession = {
    version: 2,
    accessToken: token.access_token,
    tokenType: token.token_type,
    issuer,
    audience,
    subject,
    name,
    expiresAt: Date.now() + token.expires_in * 1000,
  };
  await writeSession(session);
  return session;
};

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
export const login = Command.make("login", {}, () =>
  Effect.gen(function* () {
    const useDevIssuer = process.env.VIBEVARIUM_AUTH_MODE === "dev";
    const session = yield* Effect.tryPromise({
      try: useDevIssuer ? mintDevSession : liveLogin,
      catch: (cause) => userError(`Login failed: ${cause instanceof Error ? cause.message : String(cause)}`, cause),
    });
    yield* Console.log(
      `Logged in as ${session.name} (${formatExpiry(session.expiresAt)}).`,
    );
  }),
).pipe(Command.withDescription("Sign in to Vibevarium in your browser"));

export const logout = Command.make("logout", {}, () =>
  Effect.gen(function* () {
    // Best-effort revocation of the refresh token, then clear the cache.
    const cached = yield* Effect.tryPromise({ try: loadSession, catch: () => userError("no session") }).pipe(
      Effect.option,
    );
    if (cached._tag === "Some" && cached.value.refreshToken !== undefined) {
      yield* Effect.tryPromise({
        try: async () => {
          const { token_endpoint, revocation_endpoint } = await fetchDiscovery();
          const revocation = revocation_endpoint ?? token_endpoint.replace(/\/token$/, "/token/revocation");
          await fetch(revocation, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ client_id: CLIENT_ID, token: cached.value.refreshToken ?? "" }),
          });
        },
        catch: () => userError("revocation failed"),
      }).pipe(Effect.ignore);
    }
    yield* Effect.tryPromise({
      try: async () => {
        await rm(authFile, { force: true });
        await rm(directoryFile, { force: true });
      },
      catch: (cause) => userError(`Logout failed: ${String(cause)}`, cause),
    });
    yield* Console.log("Logged out; cached credentials cleared.");
  }),
).pipe(Command.withDescription("Sign out and remove cached credentials"));

const verifyWithControlPlane = (session: CachedSession) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.get(`${controlPlaneUrl}/whoami`).pipe(
      HttpClientRequest.setHeader("Authorization", `${session.tokenType} ${session.accessToken}`),
    );
    const response = yield* client.execute(request).pipe(
      Effect.mapError((cause) => userError(`Could not reach ${controlPlaneUrl}/whoami: ${String(cause)}`, cause)),
    );
    const text = yield* response.text.pipe(
      Effect.mapError((cause) => userError(`Could not read /whoami response: ${String(cause)}`, cause)),
    );
    if (response.status >= 400) {
      return yield* userError(`Control plane rejected session (HTTP ${response.status}): ${text.slice(0, 200)}`);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return { status: response.status };
    }
  });

export const whoami = Command.make(
  "whoami",
  {
    json: jsonFlag,
    claims: Flag.Boolean("claims").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Print the raw decoded ID-token JWT claims"),
    ),
    verify: Flag.Boolean("verify").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Verify the cached session live against the control plane"),
    ),
  },
  ({ json, claims: showClaims, verify }) =>
    Effect.gen(function* () {
      const session = yield* requireSession;
      const decodedClaims = session.idToken !== undefined ? decodeJwtPayload(session.idToken) : {};
      const email = nonEmptyString(decodedClaims.email);
      const displayName = nonEmptyString(decodedClaims.displayName);
      const isAdmin = decodedClaims.isAdmin === true ? true : undefined;
      const tag = nonEmptyString(decodedClaims.tag);
      const verified = verify ? yield* verifyWithControlPlane(session) : undefined;

      if (showClaims) {
        yield* printJson(decodedClaims);
        return;
      }

      const summary = {
        user: session.name,
        ...(displayName !== undefined && displayName !== session.name ? { displayName } : {}),
        ...(email !== undefined ? { email } : {}),
        subject: session.subject,
        ...(isAdmin !== undefined ? { isAdmin } : {}),
        ...(tag !== undefined ? { tag } : {}),
        controlPlaneUrl,
        issuer: session.issuer,
        audience: session.audience,
        ...(environmentSession() !== undefined
          ? { source: "VIBEVARIUM_TOKEN", expiresAt: null }
          : { expiresAt: new Date(session.expiresAt).toISOString() }),
        ...(verified !== undefined ? { verified } : {}),
      };

      if (json) {
        yield* printJson(summary);
        return;
      }

      const userLine =
        displayName !== undefined && displayName !== session.name
          ? email !== undefined
            ? `${displayName} (${session.name}, ${email})`
            : `${displayName} (${session.name})`
          : email !== undefined
            ? `${session.name} (${email})`
            : session.name;

      const roleParts = [isAdmin ? "admin" : undefined, tag].filter((part): part is string => part !== undefined);
      const roleLine = roleParts.length > 0 ? roleParts.join(", ") : undefined;

      yield* Console.log(
        formatKeyValues([
          ["User", userLine],
          ["Subject", session.subject],
          ["Role", roleLine],
          ["Control plane", controlPlaneUrl],
          ["Issuer", session.issuer],
          ["Session", `${formatExpiry(session.expiresAt)}${verified !== undefined ? " — verified" : ""}`],
        ]),
      );
    }),
).pipe(Command.withDescription("Show your current signed-in account and session"));

export const authCommands = [login, logout, whoami] as const;
