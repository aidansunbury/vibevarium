import { randomBytes, randomUUID } from "node:crypto"
import { createServer } from "node:http"
import type { IncomingMessage, ServerResponse } from "node:http"
import { base64url, exportJWK, generateKeyPair, SignJWT } from "jose"
import type { JWK } from "jose"

export interface DevIssuerClient {
  readonly clientId: string
  readonly clientSecret?: string | undefined
}

export interface DevIssuerUser {
  readonly sub: string
  readonly name: string
  readonly email?: string | undefined
  readonly role?: string | undefined
}

export interface DevIssuerOptions {
  readonly port?: number | undefined
  readonly host?: string | undefined
  readonly issuer?: string | undefined
  readonly audiences?: ReadonlyArray<string> | undefined
  readonly clients?: ReadonlyArray<DevIssuerClient> | undefined
  readonly users?: ReadonlyArray<DevIssuerUser> | undefined
  readonly interactiveLogin?: boolean | undefined
  readonly tokenTtlSeconds?: number | undefined
}

export interface DevIssuer {
  readonly issuer: string
  readonly port: number
  readonly close: () => Promise<void>
}

interface AuthorizationCode {
  readonly sub: string
  readonly name: string | undefined
  readonly email: string | undefined
  readonly audience: string
  readonly clientId: string
  readonly redirectUri: string
  readonly codeChallenge: string
  readonly scope: string
  readonly nonce: string | undefined
  readonly expiresAt: number
}

interface RefreshGrant {
  readonly sub: string
  readonly name: string | undefined
  readonly email: string | undefined
  readonly audience: string
  readonly clientId: string
  readonly scope: string
}

interface AuthorizeParams {
  readonly clientId: string
  readonly redirectUri: string
  readonly audience: string
  readonly codeChallenge: string
  readonly scope: string
  readonly state: string | undefined
  readonly nonce: string | undefined
  readonly resource: string | undefined
}

export const DEFAULT_DEV_USERS: ReadonlyArray<DevIssuerUser> = [
  { sub: "dev-admin", name: "Ada Lovelace", email: "ada@vibevarium.local", role: "Super admin" },
  { sub: "dev-member", name: "Grace Hopper", email: "grace@vibevarium.local", role: "Member" },
  { sub: "dev-outsider", name: "Linus Torvalds", email: "linus@vibevarium.local", role: "External user" }
]

const normalizeIssuer = (issuer: string) => issuer.replace(/\/+$/, "")

const escapeHtml = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")

const hiddenInput = (name: string, value: string | undefined) =>
  value === undefined ? "" : `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`

const sendJson = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers
  })
  response.end(JSON.stringify(body))
}

const sendHtml = (response: ServerResponse, status: number, body: string) => {
  response.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store"
  })
  response.end(body)
}

const oauthError = (response: ServerResponse, description: string, status = 400, error = "invalid_request") => {
  sendJson(response, status, { error, error_description: description })
}

const readForm = async (request: IncomingMessage) => {
  let body = ""
  request.setEncoding("utf8")
  for await (const chunk of request) {
    body += chunk
    if (body.length > 16_384) {
      throw new Error("Token request body is too large")
    }
  }
  return new URLSearchParams(body)
}

const parseBasicAuth = (request: IncomingMessage): { readonly clientId: string; readonly clientSecret: string } | undefined => {
  const authorization = request.headers.authorization
  if (!authorization?.startsWith("Basic ")) return undefined
  const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8")
  const separator = decoded.indexOf(":")
  return {
    clientId: separator < 0 ? decoded : decoded.slice(0, separator),
    clientSecret: separator < 0 ? "" : decoded.slice(separator + 1)
  }
}

export const startDevIssuer = async (options: DevIssuerOptions = {}): Promise<DevIssuer> => {
  const host = options.host ?? "127.0.0.1"
  const port = options.port ?? 0
  const audiences = options.audiences ?? ["my-app"]
  const allowedAudiences = new Set(audiences)
  const defaultAudience = audiences[0]
  if (!defaultAudience || allowedAudiences.size === 0 || audiences.some((audience) => audience.length === 0)) {
    throw new Error("dev-issuer requires at least one non-empty audience")
  }
  const tokenTtlSeconds = options.tokenTtlSeconds ?? 3600
  if (!Number.isInteger(tokenTtlSeconds)) {
    throw new Error("tokenTtlSeconds must be an integer")
  }

  const clientsById = new Map((options.clients ?? []).map((client) => [client.clientId, client]))
  const users = options.users ?? DEFAULT_DEV_USERS
  const usersBySub = new Map(users.map((user) => [user.sub, user]))
  const interactiveLogin = options.interactiveLogin ?? false

  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true })
  const kid = randomUUID()
  const publicJwk: JWK = {
    ...await exportJWK(publicKey),
    kid,
    alg: "RS256",
    use: "sig"
  }
  const codes = new Map<string, AuthorizationCode>()
  const refreshTokens = new Map<string, RefreshGrant>()
  let issuer = normalizeIssuer(options.issuer ?? "")

  const isKnownClient = (clientId: string) => clientsById.has(clientId) || allowedAudiences.has(clientId)

  const resolveAudience = (clientId: string, resource: string | null | undefined): string | undefined => {
    if (resource && resource.length > 0) {
      return allowedAudiences.has(resource) ? resource : undefined
    }
    if (allowedAudiences.has(clientId)) return clientId
    return defaultAudience
  }

  const verifyClientSecret = (request: IncomingMessage, form: URLSearchParams, clientId: string): boolean => {
    const client = clientsById.get(clientId)
    if (client === undefined || !client.clientSecret) return true
    const basic = parseBasicAuth(request)
    if (basic !== undefined) {
      return basic.clientId === clientId && basic.clientSecret === client.clientSecret
    }
    return form.get("client_secret") === client.clientSecret
  }

  const mintTokenPair = async (
    input: {
      readonly sub: string
      readonly name: string | undefined
      readonly email?: string | undefined
      readonly audience: string
      readonly ttlSeconds: number
      readonly scope?: string | undefined
      readonly nonce?: string | undefined
      readonly clientId?: string | undefined
      readonly includeRefreshToken?: boolean | undefined
    }
  ) => {
    const now = Math.floor(Date.now() / 1000)
    const claims: Record<string, string> = {}
    if (input.name !== undefined) claims.name = input.name
    if (input.email !== undefined) claims.email = input.email
    const makeToken = (typ: string, extraClaims: Record<string, string> = {}) =>
      new SignJWT({ ...claims, ...extraClaims })
        .setProtectedHeader({ alg: "RS256", kid, typ })
        .setIssuer(issuer)
        .setSubject(input.sub)
        .setAudience(input.audience)
        .setIssuedAt(now)
        .setExpirationTime(now + input.ttlSeconds)
        .setJti(randomUUID())
        .sign(privateKey)

    const [accessToken, idToken] = await Promise.all([
      makeToken("at+jwt"),
      makeToken("JWT", input.nonce === undefined ? {} : { nonce: input.nonce })
    ])
    const scope = input.scope ?? "openid profile"
    let refreshToken: string | undefined
    if (input.includeRefreshToken && input.clientId !== undefined) {
      refreshToken = randomBytes(32).toString("base64url")
      refreshTokens.set(refreshToken, {
        sub: input.sub,
        name: input.name,
        email: input.email,
        audience: input.audience,
        clientId: input.clientId,
        scope
      })
    }
    return {
      access_token: accessToken,
      id_token: idToken,
      ...(refreshToken === undefined ? {} : { refresh_token: refreshToken }),
      token_type: "Bearer",
      expires_in: input.ttlSeconds,
      scope
    }
  }

  const handleDevToken = async (url: URL, response: ServerResponse) => {
    const sub = url.searchParams.get("sub") ?? "user-1"
    const name = url.searchParams.get("name") ?? "Ada"
    const email = url.searchParams.get("email") ?? undefined
    const audience = url.searchParams.get("aud") ?? defaultAudience
    const ttlParam = url.searchParams.get("expires_in")
    const ttlSeconds = ttlParam === null ? tokenTtlSeconds : Number(ttlParam)
    if (!sub) return oauthError(response, "sub must not be empty")
    if (!allowedAudiences.has(audience)) {
      return oauthError(response, `Unsupported aud. Configure one of: ${[...allowedAudiences].join(", ")}`)
    }
    if (!Number.isInteger(ttlSeconds)) {
      return oauthError(response, "expires_in must be an integer number of seconds")
    }
    sendJson(response, 200, await mintTokenPair({ sub, name, email, audience, ttlSeconds }))
  }

  const parseAuthorizeParams = (params: URLSearchParams): AuthorizeParams | { readonly error: string } => {
    const clientId = params.get("client_id")
    const redirectUri = params.get("redirect_uri")
    const codeChallenge = params.get("code_challenge")
    const method = params.get("code_challenge_method")
    const responseType = params.get("response_type")
    const scope = params.get("scope") ?? ""
    const resource = params.get("resource") ?? undefined
    if (responseType !== "code") return { error: "Only response_type=code is supported" }
    if (!clientId || !isKnownClient(clientId)) {
      return { error: "client_id must be a configured client or audience" }
    }
    const audience = resolveAudience(clientId, resource)
    if (!audience) {
      return { error: `Unsupported resource. Configure one of: ${[...allowedAudiences].join(", ")}` }
    }
    if (!redirectUri) return { error: "redirect_uri is required" }
    try {
      const redirect = new URL(redirectUri)
      if (redirect.protocol !== "http:" && redirect.protocol !== "https:") throw new Error("Unsupported protocol")
    } catch {
      return { error: "redirect_uri must be an absolute HTTP(S) URL" }
    }
    if (!codeChallenge || method !== "S256") {
      return { error: "PKCE with code_challenge_method=S256 is required" }
    }
    if (!scope.split(/\s+/).includes("openid")) {
      return { error: "scope must include openid" }
    }
    return {
      clientId,
      redirectUri,
      audience,
      codeChallenge,
      scope,
      state: params.get("state") ?? undefined,
      nonce: params.get("nonce") ?? undefined,
      resource
    }
  }

  const completeAuthorize = (
    response: ServerResponse,
    input: AuthorizeParams,
    user: { readonly sub: string; readonly name: string | undefined; readonly email?: string | undefined },
    status: 302 | 303 = 302
  ) => {
    const code = randomUUID()
    codes.set(code, {
      sub: user.sub,
      name: user.name,
      email: user.email,
      audience: input.audience,
      clientId: input.clientId,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      scope: input.scope,
      nonce: input.nonce,
      expiresAt: Date.now() + 5 * 60_000
    })
    const redirect = new URL(input.redirectUri)
    redirect.searchParams.set("code", code)
    if (input.state !== undefined) redirect.searchParams.set("state", input.state)
    response.writeHead(status, { location: redirect.toString(), "cache-control": "no-store" })
    response.end()
  }

  const renderLoginPicker = (input: AuthorizeParams) => {
    const sharedFields = [
      hiddenInput("response_type", "code"),
      hiddenInput("client_id", input.clientId),
      hiddenInput("redirect_uri", input.redirectUri),
      hiddenInput("scope", input.scope),
      hiddenInput("code_challenge", input.codeChallenge),
      hiddenInput("code_challenge_method", "S256"),
      hiddenInput("state", input.state),
      hiddenInput("nonce", input.nonce),
      hiddenInput("resource", input.resource)
    ].join("\n")

    const personaButtons = users.map((user) => `
      <form method="post" action="${escapeHtml(`${issuer}/authorize`)}" class="persona-form">
        ${sharedFields}
        ${hiddenInput("selected_sub", user.sub)}
        <button type="submit" class="persona-btn">
          <span class="avatar">${escapeHtml((user.name || user.sub).slice(0, 1).toUpperCase())}</span>
          <span class="meta">
            <span class="name-row">
              <strong>${escapeHtml(user.name)}</strong>
              ${user.role ? `<span class="badge">${escapeHtml(user.role)}</span>` : ""}
            </span>
            <span class="sub">${escapeHtml(user.email ?? user.sub)} · <code>${escapeHtml(user.sub)}</code></span>
          </span>
          <span class="arrow" aria-hidden="true">→</span>
        </button>
      </form>
    `).join("")

    return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Local Dev Sign In · vibevarium</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f4ee;
    --surface: #fcfbf7;
    --border: #d8d3c8;
    --text: #1c1b18;
    --muted: #5c584f;
    --accent: #2f5233;
    --accent-fg: #f8f7f3;
    --hover: #efece3;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #121311;
      --surface: #1a1c19;
      --border: #2e322c;
      --text: #eceae4;
      --muted: #9da198;
      --accent: #6ea874;
      --accent-fg: #0f120f;
      --hover: #232721;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: grid;
    place-items: center;
    padding: 1.5rem;
    font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
    background: var(--bg);
    color: var(--text);
  }
  main {
    width: 100%;
    max-width: 440px;
    background: var(--surface);
    border: 1px solid var(--border);
    padding: 1.5rem;
  }
  .kicker {
    font-size: 0.72rem;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--muted);
    margin: 0 0 0.25rem;
  }
  h1 {
    font-family: Georgia, "Times New Roman", serif;
    font-size: 1.45rem;
    font-weight: 600;
    margin: 0 0 0.35rem;
  }
  .subtitle {
    margin: 0 0 1.25rem;
    font-size: 0.875rem;
    color: var(--muted);
    line-height: 1.45;
  }
  .personas { display: grid; gap: 0.55rem; }
  .persona-form { margin: 0; }
  .persona-btn {
    width: 100%;
    display: flex;
    align-items: center;
    gap: 0.75rem;
    text-align: left;
    padding: 0.75rem 0.85rem;
    background: transparent;
    color: inherit;
    border: 1px solid var(--border);
    cursor: pointer;
    font: inherit;
  }
  .persona-btn:hover { background: var(--hover); border-color: var(--accent); }
  .avatar {
    width: 2rem;
    height: 2rem;
    flex-shrink: 0;
    display: grid;
    place-items: center;
    background: var(--accent);
    color: var(--accent-fg);
    font-weight: 600;
    font-size: 0.875rem;
  }
  .meta { display: flex; flex-direction: column; gap: 0.15rem; min-width: 0; flex: 1; }
  .name-row { display: flex; align-items: center; gap: 0.45rem; flex-wrap: wrap; }
  .badge {
    font-size: 0.7rem;
    padding: 0.1rem 0.4rem;
    border: 1px solid var(--border);
    color: var(--muted);
  }
  .sub { font-size: 0.78rem; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .arrow { color: var(--muted); font-size: 0.95rem; }
  details { margin-top: 1.1rem; border-top: 1px solid var(--border); padding-top: 0.9rem; }
  summary { cursor: pointer; font-size: 0.82rem; color: var(--muted); }
  .custom-form { display: grid; gap: 0.6rem; margin-top: 0.75rem; }
  label { display: grid; gap: 0.2rem; font-size: 0.78rem; color: var(--muted); }
  input[type="text"], input[type="email"] {
    padding: 0.45rem 0.6rem;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
    font: inherit;
  }
  .submit-btn {
    padding: 0.55rem 0.85rem;
    border: 1px solid var(--accent);
    background: var(--accent);
    color: var(--accent-fg);
    font: inherit;
    font-weight: 500;
    cursor: pointer;
  }
  .footer {
    margin-top: 1rem;
    padding-top: 0.75rem;
    border-top: 1px solid var(--border);
    font-size: 0.72rem;
    color: var(--muted);
    word-break: break-all;
  }
</style>
</head>
<body>
  <main>
    <p class="kicker">Local Dev OIDC Issuer</p>
    <h1>Sign in to vibevarium</h1>
    <p class="subtitle">Pick a local test identity to mint real RS256 OIDC tokens and complete PKCE login.</p>
    <div class="personas">${personaButtons}</div>
    <details>
      <summary>Or sign in as a custom user</summary>
      <form method="post" action="${escapeHtml(`${issuer}/authorize`)}" class="custom-form">
        ${sharedFields}
        <label>Subject (sub) <input type="text" name="custom_sub" placeholder="user-custom" required></label>
        <label>Display name <input type="text" name="custom_name" placeholder="Custom Dev"></label>
        <label>Email <input type="email" name="custom_email" placeholder="dev@vibevarium.local"></label>
        <button type="submit" class="submit-btn">Continue as custom user</button>
      </form>
    </details>
    <p class="footer">Redirecting back to <code>${escapeHtml(input.redirectUri)}</code></p>
  </main>
</body>
</html>`
  }

  const handleAuthorizeGet = (url: URL, response: ServerResponse) => {
    const parsed = parseAuthorizeParams(url.searchParams)
    if ("error" in parsed) return oauthError(response, parsed.error)
    const explicitSub = url.searchParams.get("sub")
    if (interactiveLogin && explicitSub === null) {
      return sendHtml(response, 200, renderLoginPicker(parsed))
    }
    const preset = explicitSub !== null ? usersBySub.get(explicitSub) : undefined
    completeAuthorize(response, parsed, {
      sub: explicitSub ?? "user-1",
      name: url.searchParams.get("name") ?? preset?.name ?? "Ada",
      email: url.searchParams.get("email") ?? preset?.email
    })
  }

  const handleAuthorizePost = async (request: IncomingMessage, response: ServerResponse) => {
    const form = await readForm(request)
    const parsed = parseAuthorizeParams(form)
    if ("error" in parsed) return oauthError(response, parsed.error)
    const selectedSub = form.get("selected_sub")
    if (selectedSub) {
      const preset = usersBySub.get(selectedSub)
      if (!preset) return oauthError(response, "Unknown dev user")
      return completeAuthorize(response, parsed, preset, 303)
    }
    const customSub = form.get("custom_sub")?.trim()
    if (!customSub) return oauthError(response, "Choose a dev user or provide a subject")
    const customName = form.get("custom_name")?.trim() || customSub
    const customEmail = form.get("custom_email")?.trim() || undefined
    return completeAuthorize(response, parsed, { sub: customSub, name: customName, email: customEmail }, 303)
  }

  const handleToken = async (request: IncomingMessage, response: ServerResponse) => {
    const form = await readForm(request)
    const grantType = form.get("grant_type")
    const basic = parseBasicAuth(request)
    const clientId = basic?.clientId ?? form.get("client_id") ?? ""

    if (grantType === "authorization_code") {
      const code = form.get("code")
      const verifier = form.get("code_verifier")
      if (!code || !verifier) {
        return oauthError(response, "grant_type=authorization_code, code, and code_verifier are required")
      }
      const grant = codes.get(code)
      codes.delete(code)
      if (!grant || grant.expiresAt < Date.now()) {
        return sendJson(response, 400, { error: "invalid_grant", error_description: "Code is invalid or expired" })
      }
      if (clientId !== grant.clientId || form.get("redirect_uri") !== grant.redirectUri) {
        return sendJson(response, 400, { error: "invalid_grant", error_description: "client_id or redirect_uri mismatch" })
      }
      if (!verifyClientSecret(request, form, grant.clientId)) {
        return oauthError(response, "Invalid client credentials", 401, "invalid_client")
      }
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))
      const actualChallenge = base64url.encode(new Uint8Array(digest))
      if (actualChallenge !== grant.codeChallenge) {
        return sendJson(response, 400, { error: "invalid_grant", error_description: "PKCE verification failed" })
      }
      const includeRefreshToken = grant.scope.split(/\s+/).includes("offline_access")
      return sendJson(response, 200, await mintTokenPair({
        sub: grant.sub,
        name: grant.name,
        email: grant.email,
        audience: grant.audience,
        ttlSeconds: tokenTtlSeconds,
        scope: grant.scope,
        nonce: grant.nonce,
        clientId: grant.clientId,
        includeRefreshToken
      }))
    }

    if (grantType === "refresh_token") {
      const presented = form.get("refresh_token") ?? ""
      const grant = refreshTokens.get(presented)
      refreshTokens.delete(presented)
      if (!grant || grant.clientId !== clientId) {
        return sendJson(response, 400, { error: "invalid_grant", error_description: "Refresh token is invalid or already used" })
      }
      if (!verifyClientSecret(request, form, grant.clientId)) {
        return oauthError(response, "Invalid client credentials", 401, "invalid_client")
      }
      return sendJson(response, 200, await mintTokenPair({
        sub: grant.sub,
        name: grant.name,
        email: grant.email,
        audience: grant.audience,
        ttlSeconds: tokenTtlSeconds,
        scope: grant.scope,
        clientId: grant.clientId,
        includeRefreshToken: true
      }))
    }

    if (grantType === "client_credentials") {
      if (!clientId || !isKnownClient(clientId)) {
        return oauthError(response, "Unknown client_id", 401, "invalid_client")
      }
      if (!verifyClientSecret(request, form, clientId)) {
        return oauthError(response, "Invalid client credentials", 401, "invalid_client")
      }
      const audience = resolveAudience(clientId, form.get("resource"))
      if (!audience) return oauthError(response, "Unsupported resource")
      return sendJson(response, 200, await mintTokenPair({
        sub: clientId,
        name: clientId,
        audience,
        ttlSeconds: tokenTtlSeconds,
        scope: form.get("scope") ?? ""
      }))
    }

    return oauthError(response, "grant_type=authorization_code, code, and code_verifier are required")
  }

  const handleLogout = (url: URL, response: ServerResponse) => {
    const postLogout = url.searchParams.get("post_logout_redirect_uri")
    if (postLogout) {
      try {
        const parsed = new URL(postLogout)
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          response.writeHead(302, { location: parsed.toString(), "cache-control": "no-store" })
          response.end()
          return
        }
      } catch {
        // fall through to JSON response
      }
    }
    sendJson(response, 200, { ok: true })
  }

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", issuer || "http://127.0.0.1")
      if (request.method === "GET" && url.pathname === "/health") {
        return sendJson(response, 200, { ok: true, issuer })
      }
      if (request.method === "GET" && url.pathname === "/.well-known/openid-configuration") {
        return sendJson(response, 200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          end_session_endpoint: `${issuer}/api/logout`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token", "client_credentials"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
          code_challenge_methods_supported: ["S256"],
          scopes_supported: ["openid", "profile", "email", "offline_access"],
          claims_supported: ["iss", "sub", "aud", "exp", "iat", "name", "email", "nonce"]
        }, { "cache-control": "public, max-age=60" })
      }
      if (request.method === "GET" && url.pathname === "/jwks") {
        return sendJson(response, 200, { keys: [publicJwk] }, { "cache-control": "public, max-age=60" })
      }
      if (request.method === "GET" && url.pathname === "/dev/token") {
        return await handleDevToken(url, response)
      }
      if (request.method === "GET" && url.pathname === "/authorize") {
        return handleAuthorizeGet(url, response)
      }
      if (request.method === "POST" && url.pathname === "/authorize") {
        return await handleAuthorizePost(request, response)
      }
      if (request.method === "POST" && url.pathname === "/token") {
        return await handleToken(request, response)
      }
      if (request.method === "GET" && (url.pathname === "/api/logout" || url.pathname === "/logout")) {
        return handleLogout(url, response)
      }
      if (url.pathname === "/token" || url.pathname === "/dev/token" || url.pathname === "/authorize") {
        return sendJson(response, 405, { error: "method_not_allowed" }, { allow: url.pathname === "/token" ? "POST" : "GET" })
      }
      sendJson(response, 404, { error: "not_found" })
    })().catch((cause: unknown) => {
      if (!response.headersSent) {
        sendJson(response, 500, { error: "server_error", error_description: cause instanceof Error ? cause.message : String(cause) })
      } else {
        response.end()
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (cause: Error) => reject(cause)
    server.once("error", onError)
    server.listen(port, host, () => {
      server.off("error", onError)
      resolve()
    })
  })
  const address = server.address()
  if (address === null || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    throw new Error("dev-issuer did not bind to a TCP address")
  }
  if (!issuer) {
    const hostname = address.address.includes(":") ? `[${address.address}]` : address.address
    issuer = `http://${hostname}:${address.port}`
  }

  return {
    issuer,
    port: address.port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((cause) => cause ? reject(cause) : resolve())
    })
  }
}
