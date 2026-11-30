import { Auth } from "@vibevarium/auth";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import { authenticatedApp } from "../app-auth.ts";
import { GuiAuth, SessionRefreshError, sessionFromRequest, sessionRefreshErrorResponse } from "../auth-flow.ts";
import { Registry } from "../registry/index.ts";
import type { GrantAccessMode, RequestedProviderAccess } from "../store/schema.ts";
import { ConnectionError, Connections, type ConsentProviderItem, type ConsentView } from "./service.ts";

export interface ConnectionsRouteOptions {
  readonly authEnabled: boolean;
  readonly guiAuthEnabled: boolean;
  /** Local development credentials, enabled when OIDC is off. */
  readonly appSecrets: Readonly<Record<string, string>>;
}

type Response = HttpServerResponse.HttpServerResponse;

const json = (body: unknown, status = 200): Effect.Effect<Response, never, never> =>
  HttpServerResponse.json(body, { status }).pipe(
    Effect.orElseSucceed(() => HttpServerResponse.text("Internal JSON error", { status: 500 })),
  );

const errorJson = (error: ConnectionError) =>
  json({
    error: error.code,
    error_description: error.message,
    ...error.details,
  }, error.status);

/** Recover from ConnectionError into its JSON response; usable with .pipe on any failing Effect. */
const catchConnection = <A, R>(self: Effect.Effect<A, ConnectionError, R>): Effect.Effect<A | Response, never, R> =>
  self.pipe(Effect.catch((error: ConnectionError) => errorJson(error)));

const catchSessionRefresh = <E, R>(
  self: Effect.Effect<Response, E | SessionRefreshError, R>,
): Effect.Effect<Response, E, R> =>
  self.pipe(Effect.catchIf(
    (error): error is SessionRefreshError => error instanceof SessionRefreshError,
    () => Effect.succeed(sessionRefreshErrorResponse()),
  ));

const parseJsonBody = Effect.gen(function*() {
  const request = yield* HttpServerRequest.HttpServerRequest;
  return yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
});

const bodyRecord = (body: unknown): Record<string, unknown> | undefined =>
  typeof body === "object" && body !== null && !Array.isArray(body) ? body as Record<string, unknown> : undefined;

const stringList = (value: unknown): ReadonlyArray<string> | undefined => {
  if (Array.isArray(value)) {
    return value.filter((scope): scope is string => typeof scope === "string");
  }
  if (typeof value === "string") return value.split(/[\s,]+/).filter(Boolean);
  return undefined;
};

const parseAccessMode = (value: unknown): GrantAccessMode | undefined =>
  value === "read-only" || value === "full" ? value : undefined;

const parseRequestedProviders = (body: Record<string, unknown>): ReadonlyArray<RequestedProviderAccess> | undefined => {
  if (Array.isArray(body.providers)) {
    const out: Array<RequestedProviderAccess> = [];
    for (const entry of body.providers) {
      if (typeof entry === "string") {
        out.push({ provider: entry, access: "read-only" });
        continue;
      }
      const rec = bodyRecord(entry);
      if (rec === undefined || typeof rec.provider !== "string") return undefined;
      const access = rec.access === undefined ? "read-only" : parseAccessMode(rec.access);
      if (access === undefined) return undefined;
      out.push({ provider: rec.provider, access });
    }
    return out;
  }
  if (typeof body.provider === "string") {
    const access = body.access === undefined ? "read-only" : parseAccessMode(body.access);
    if (access === undefined) return undefined;
    return [{ provider: body.provider, access }];
  }
  return undefined;
};

const escapeHtml = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

const splitScopes = (value: string) => [...new Set(value.split(/[\s,]+/).filter(Boolean))];

const resolveLogoSrc = (logoUrl: string | undefined, guiOrigin: string): string | undefined => {
  if (logoUrl === undefined || logoUrl.length === 0) return undefined;
  if (logoUrl.startsWith("http://") || logoUrl.startsWith("https://")) return logoUrl;
  if (logoUrl.startsWith("/") && guiOrigin.length > 0) return `${guiOrigin}${logoUrl}`;
  return logoUrl;
};

const page = (title: string, body: string) => `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Vibevarium</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f6f4;
    --surface: #ffffff;
    --surface-subtle: #fafaf9;
    --border: #e7e5e4;
    --border-strong: #d6d3d1;
    --text: #1c1917;
    --text-muted: #57534e;
    --text-subtle: #78716c;
    --primary: #18181b;
    --primary-fg: #fafafa;
    --primary-hover: #27272a;
    --chip-bg: #f5f5f4;
    --ok-bg: #ecfdf5;
    --ok-fg: #047857;
    --ok-border: #a7f3d0;
    --warn-bg: #fffbeb;
    --warn-fg: #b45309;
    --warn-border: #fde68a;
    --read-bg: #eff6ff;
    --read-fg: #1d4ed8;
    --read-border: #bfdbfe;
    --full-bg: #fef3c7;
    --full-fg: #92400e;
    --full-border: #fcd34d;
    --err-fg: #b91c1c;
    --shadow: 0 1px 2px rgb(0 0 0 / 0.05), 0 8px 24px rgb(0 0 0 / 0.06);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0c0a09;
      --surface: #181615;
      --surface-subtle: #1f1d1b;
      --border: #292524;
      --border-strong: #44403c;
      --text: #fafaf9;
      --text-muted: #d6d3d1;
      --text-subtle: #a8a29e;
      --primary: #fafaf9;
      --primary-fg: #18181b;
      --primary-hover: #e7e5e4;
      --chip-bg: #292524;
      --ok-bg: rgb(6 78 59 / 0.35);
      --ok-fg: #6ee7b7;
      --ok-border: rgb(16 185 129 / 0.35);
      --warn-bg: rgb(120 53 15 / 0.35);
      --warn-fg: #fcd34d;
      --warn-border: rgb(245 158 11 / 0.35);
      --read-bg: rgb(30 58 138 / 0.35);
      --read-fg: #93c5fd;
      --read-border: rgb(59 130 246 / 0.35);
      --full-bg: rgb(120 53 15 / 0.4);
      --full-fg: #fbbf24;
      --full-border: rgb(245 158 11 / 0.4);
      --err-fg: #f87171;
      --shadow: 0 1px 2px rgb(0 0 0 / 0.35), 0 12px 32px rgb(0 0 0 / 0.45);
    }
  }
  * { box-sizing: border-box; }
  body {
    font-family: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    background: var(--bg);
    color: var(--text);
    margin: 0;
    padding: 1.5rem 1rem;
    display: grid;
    place-items: center;
    min-height: 100vh;
  }
  main {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 1.75rem;
    max-width: 34rem;
    width: 100%;
    box-shadow: var(--shadow);
  }
  .brand {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    margin-bottom: 1.25rem;
    font-size: 0.8rem;
    color: var(--text-subtle);
  }
  .brand-mark {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    font-weight: 600;
    color: var(--text);
    letter-spacing: -0.01em;
  }
  .brand-dot {
    width: 10px;
    height: 10px;
    border-radius: 999px;
    background: var(--text);
    display: inline-block;
  }
  .actor-pill {
    background: var(--chip-bg);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 0.2rem 0.65rem;
    font-size: 0.78rem;
    color: var(--text-muted);
    max-width: 14rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  h1 {
    font-size: 1.35rem;
    line-height: 1.25;
    letter-spacing: -0.02em;
    margin: 0 0 0.4rem;
  }
  p { margin: 0.4rem 0; line-height: 1.5; color: var(--text-muted); font-size: 0.92rem; }
  .providers { display: flex; flex-direction: column; gap: 0.75rem; margin: 1.25rem 0; }
  .provider-card {
    background: var(--surface-subtle);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 0.95rem 1rem;
    display: flex;
    flex-direction: column;
    gap: 0.55rem;
  }
  .provider-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
  }
  .provider-id {
    display: flex;
    align-items: center;
    gap: 0.65rem;
    font-weight: 600;
    font-size: 0.98rem;
  }
  .provider-logo {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    object-fit: contain;
    background: var(--surface);
    border: 1px solid var(--border);
    padding: 2px;
  }
  .provider-monogram {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    display: grid;
    place-items: center;
    font-size: 0.78rem;
    font-weight: 700;
    background: var(--chip-bg);
    border: 1px solid var(--border);
    color: var(--text);
  }
  .badges { display: flex; align-items: center; gap: 0.4rem; flex-wrap: wrap; }
  .badge {
    display: inline-flex;
    align-items: center;
    gap: 0.3rem;
    border-radius: 999px;
    padding: 0.15rem 0.6rem;
    font-size: 0.75rem;
    font-weight: 600;
    border: 1px solid transparent;
  }
  .badge-read { background: var(--read-bg); color: var(--read-fg); border-color: var(--read-border); }
  .badge-full { background: var(--full-bg); color: var(--full-fg); border-color: var(--full-border); }
  .badge-ok { background: var(--ok-bg); color: var(--ok-fg); border-color: var(--ok-border); }
  .badge-warn { background: var(--warn-bg); color: var(--warn-fg); border-color: var(--warn-border); }
  .access-note { font-size: 0.82rem; color: var(--text-subtle); }
  .account-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    flex-wrap: wrap;
    padding-top: 0.35rem;
    border-top: 1px dashed var(--border);
    font-size: 0.84rem;
    color: var(--text-muted);
  }
  .scopes-wrap { display: flex; flex-direction: column; gap: 0.3rem; }
  .scopes-label { font-size: 0.74rem; color: var(--text-subtle); text-transform: uppercase; letter-spacing: 0.04em; }
  .scopes { display: flex; gap: 0.3rem; flex-wrap: wrap; }
  .scope {
    background: var(--chip-bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 0.1rem 0.45rem;
    font-size: 0.75rem;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    color: var(--text-muted);
  }
  .connect-form { margin: 0; }
  .connect-btn {
    border-radius: 8px;
    padding: 0.42rem 0.8rem;
    font-size: 0.84rem;
    font-weight: 600;
    cursor: pointer;
    background: var(--primary);
    color: var(--primary-fg);
    border: 1px solid transparent;
  }
  .connect-btn:hover:not(:disabled) { background: var(--primary-hover); }
  .connect-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .decision-form { display: flex; gap: 0.65rem; margin-top: 1.25rem; }
  .decision-form button {
    flex: 1;
    border-radius: 10px;
    padding: 0.7rem 1rem;
    font-size: 0.94rem;
    font-weight: 600;
    cursor: pointer;
    border: 1px solid transparent;
  }
  button[value="approve"] { background: var(--primary); color: var(--primary-fg); }
  button[value="approve"]:hover:not(:disabled) { background: var(--primary-hover); }
  button[value="approve"]:disabled { opacity: 0.4; cursor: not-allowed; }
  button[value="deny"] { background: transparent; border-color: var(--border-strong); color: var(--text); }
  button[value="deny"]:hover { background: var(--chip-bg); }
  .hint { font-size: 0.82rem; color: var(--text-subtle); margin-top: 0.75rem; text-align: center; }
  .footer-note {
    margin-top: 1.25rem;
    padding-top: 0.9rem;
    border-top: 1px solid var(--border);
    font-size: 0.78rem;
    color: var(--text-subtle);
    line-height: 1.45;
  }
  .error { color: var(--err-fg); }
  a { color: var(--text); }
  .dashboard-link {
    display: inline-block;
    margin-top: 1rem;
    border-radius: 10px;
    padding: 0.625rem 1rem;
    background: var(--primary);
    color: var(--primary-fg);
    font-size: 0.92rem;
    font-weight: 600;
    text-decoration: none;
  }
</style></head><body><main>${body}</main></body></html>`;

const htmlResponse = (markup: string, status = 200) =>
  HttpServerResponse.text(markup, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });

const renderProviderCard = (
  item: ConsentProviderItem,
  requestId: string,
  csrfToken: string,
  guiOrigin: string,
): string => {
  const logoSrc = resolveLogoSrc(item.logoUrl, guiOrigin);
  const monogram = escapeHtml(item.provider.displayName.slice(0, 1).toUpperCase());
  const icon = logoSrc === undefined
    ? `<span class="provider-monogram" aria-hidden="true">${monogram}</span>`
    : `<img class="provider-logo" src="${escapeHtml(logoSrc)}" alt="" onerror="this.style.display='none'">`;

  const accessBadge = item.access === "read-only"
    ? `<span class="badge badge-read">Read-only</span>`
    : `<span class="badge badge-full">Full access</span>`;
  const accessNote = item.access === "read-only"
    ? "Proxy allows GET, HEAD, QUERY, and GraphQL queries only. Writes and mutations are blocked."
    : "Proxy forwards all requests using your control-plane connection.";

  if (item.connection !== undefined) {
    const underlyingScopes = splitScopes(item.connection.grantedScopes);
    const scopesMarkup = underlyingScopes.length === 0
      ? ""
      : `<div class="scopes-wrap">
  <span class="scopes-label">Underlying control-plane OAuth scopes</span>
  <div class="scopes">${underlyingScopes.map((s) => `<span class="scope">${escapeHtml(s)}</span>`).join("")}</div>
</div>`;
    return `<section class="provider-card" data-provider="${escapeHtml(item.provider.name)}" data-connected="true">
  <div class="provider-head">
    <div class="provider-id">${icon}<span>${escapeHtml(item.provider.displayName)}</span></div>
    <div class="badges">${accessBadge}<span class="badge badge-ok">Connected</span></div>
  </div>
  <div class="access-note">${escapeHtml(accessNote)}</div>
  <div class="account-row">
    <span>Account: <strong>${escapeHtml(item.connection.providerAccountLabel)}</strong></span>
  </div>
  ${scopesMarkup}
</section>`;
  }

  return `<section class="provider-card" data-provider="${escapeHtml(item.provider.name)}" data-connected="false">
  <div class="provider-head">
    <div class="provider-id">${icon}<span>${escapeHtml(item.provider.displayName)}</span></div>
    <div class="badges">${accessBadge}<span class="badge badge-warn">Not connected</span></div>
  </div>
  <div class="access-note">${escapeHtml(accessNote)}</div>
  <div class="account-row">
    <span>${item.configured ? "Connect your account once to grant access." : "Provider OAuth client is not configured on the control plane."}</span>
    <form class="connect-form" method="post" action="/connections/start-form">
      <input type="hidden" name="provider" value="${escapeHtml(item.provider.name)}">
      <input type="hidden" name="request" value="${escapeHtml(requestId)}">
      <input type="hidden" name="csrf" value="${escapeHtml(csrfToken)}">
      <button class="connect-btn" type="submit" ${item.configured ? "" : "disabled"}>Connect ${escapeHtml(item.provider.displayName)}</button>
    </form>
  </div>
</section>`;
};

const renderConsentPage = (
  view: ConsentView,
  actor: { readonly sub: string; readonly name: string },
  guiOrigin: string,
): string => {
  const count = view.items.length;
  const approveLabel = count > 1 ? `Approve all (${count})` : "Approve access";
  const cards = view.items
    .map((item) => renderProviderCard(item, view.request.id, view.request.csrfToken, guiOrigin))
    .join("\n");
  const hint = view.allConnected
    ? ""
    : `<p class="hint">Connect each service above first — you’ll return right here to finish approving in one click.</p>`;
  const returnNote = view.request.redirectUri === null
    ? ""
    : ` After deciding, you’ll be redirected back to <strong>${escapeHtml(new URL(view.request.redirectUri).origin)}</strong>.`;

  return page(`Authorize ${view.request.appId}`, `
<div class="brand">
  <span class="brand-mark"><span class="brand-dot" aria-hidden="true"></span>Vibevarium</span>
  <span class="actor-pill" title="${escapeHtml(actor.sub)}">${escapeHtml(actor.name)}</span>
</div>
<h1>Authorize ${escapeHtml(view.request.appId)}</h1>
<p><strong>${escapeHtml(view.request.appId)}</strong> is requesting proxied access to ${count === 1 ? "this connection" : `these ${count} connections`} on your behalf.</p>
<div class="providers">${cards}</div>
<form class="decision-form" method="post" action="/grants/decision">
  <input type="hidden" name="request" value="${escapeHtml(view.request.id)}">
  <input type="hidden" name="csrf" value="${escapeHtml(view.request.csrfToken)}">
  <button type="submit" name="decision" value="deny">Deny</button>
  <button type="submit" name="decision" value="approve" ${view.allConnected ? "" : "disabled"}>${escapeHtml(approveLabel)}</button>
</form>
${hint}
<div class="footer-note">
  Tokens stay inside the Vibevarium control plane and are never exposed to the app. Every proxied request is audited, and you can revoke access anytime from Connections.${returnNote}
</div>`);
};

const buildDecisionRedirect = (
  redirectUri: string,
  status: "approved" | "denied",
  requestId: string,
  state: string | null,
): string => {
  const target = new URL(redirectUri);
  target.searchParams.set("status", status);
  target.searchParams.set("request_id", requestId);
  if (state !== null) target.searchParams.set("state", state);
  return target.toString();
};

/**
 * The consent session: the GUI session cookie when present, else (bearer-auth
 * deployments) a verified bearer actor. The consent screen REQUIRES an actor —
 * there is no anonymous path to a decision.
 */
const consentActor = Effect.gen(function*() {
  const session = yield* sessionFromRequest;
  if (session !== undefined) return { sub: session.sub, name: session.name };
  const request = yield* HttpServerRequest.HttpServerRequest;
  const match = request.headers.authorization?.match(/^Bearer\s+(\S+)$/i);
  if (!match) return undefined;
  const auth = yield* Auth;
  const verified = yield* Effect.result(auth.verify(match[1]));
  return verified._tag === "Success" ? { sub: verified.success.sub, name: verified.success.name ?? verified.success.sub } : undefined;
});

export const connectionRoutes = (options: ConnectionsRouteOptions) =>
  HttpRouter.use((router) =>
    Effect.gen(function*() {
      const connections = yield* Connections;
      const registry = yield* Registry;

      // ---- User routes: GUI session cookie (or bearer fallback) ----

      const userGate = <E, R>(
        handler: (actor: { readonly sub: string; readonly name: string }) => Effect.Effect<Response, E, R>,
      ): Effect.Effect<Response, E, R | HttpServerRequest.HttpServerRequest | GuiAuth | Auth> =>
        Effect.gen(function*() {
          const actor = yield* consentActor;
          if (actor === undefined) {
            return yield* json({
              error: "session_required",
              error_description: options.guiAuthEnabled
                ? "Sign in to the control plane (the GUI session cookie) to manage connections"
                : "Expected a user bearer token",
            }, 401);
          }
          return yield* handler(actor);
        }).pipe(catchSessionRefresh);

      yield* router.add("GET", "/connections/providers", userGate(() =>
        Effect.gen(function*() {
          const providers = yield* connections.listProviders();
          return yield* json({ providers });
        }).pipe(catchConnection)));

      yield* router.add("GET", "/connections", userGate((actor) =>
        Effect.gen(function*() {
          return yield* json({ connections: yield* connections.listConnections(actor.sub) });
        }).pipe(catchConnection)));

      yield* router.add("POST", "/connections/start", userGate((actor) =>
        Effect.gen(function*() {
          const body = bodyRecord(yield* parseJsonBody);
          if (body === undefined || typeof body.provider !== "string") {
            return yield* json({ error: "invalid_body", error_description: "Expected { provider, scopes?, returnTo? }" }, 400);
          }
          const returnTo = typeof body.returnTo === "string" ? body.returnTo : undefined;
          const started = yield* connections.startConnection(actor.sub, body.provider, stringList(body.scopes), returnTo);
          return yield* json(started);
        }).pipe(catchConnection)));

      const callbackHandler = Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const url = new URL(request.url, "http://cp.local");
        const body = request.method === "POST"
          ? yield* request.text.pipe(Effect.catch(() => Effect.succeed("")))
          : "";
        const params = request.method === "POST" ? new URLSearchParams(body) : url.searchParams;
        const accept = request.headers.accept ?? "";
        const guiAuth = yield* GuiAuth;
        const guiOrigin = (guiAuth.options.guiOrigin ?? guiAuth.options.baseUrl).replace(/\/+$/, "");
        const dashboardLink = `<p><a class="dashboard-link" href="${escapeHtml(guiOrigin === "" ? "/" : `${guiOrigin}/`)}">Back to dashboard</a></p>`;
        return yield* connections.completeConnection(params).pipe(
          Effect.map(({ connection, returnTo }) => {
            if (returnTo !== undefined && accept.includes("text/html")) {
              return HttpServerResponse.empty({ status: 303, headers: { location: returnTo, "cache-control": "no-store" } });
            }
            return accept.includes("text/html")
              ? htmlResponse(page("Connected", `
<h1>Connected ${escapeHtml(connection.provider)}</h1>
<p>Account: <strong>${escapeHtml(connection.provider_account.label)}</strong></p>
<p>You can close this tab and return to the app.</p>${dashboardLink}`))
              : HttpServerResponse.jsonUnsafe(connection, { status: 200 });
          }),
          Effect.catch((error: ConnectionError) =>
            accept.includes("text/html")
              ? Effect.succeed(htmlResponse(page("Connection failed", `<h1>Connection failed</h1><p class="error">${escapeHtml(error.message)}</p>${dashboardLink}`), error.status))
              : errorJson(error)
          ),
        );
      });
      yield* router.add("GET", "/connections/callback", callbackHandler);
      yield* router.add("POST", "/connections/callback", callbackHandler);

      yield* router.add("POST", "/connections/revoke", userGate((actor) =>
        Effect.gen(function*() {
          const body = bodyRecord(yield* parseJsonBody);
          if (body === undefined || typeof body.connectionId !== "string") {
            return yield* json({ error: "invalid_body", error_description: "Expected { connectionId }" }, 400);
          }
          return yield* json(yield* connections.revokeConnection(actor.sub, body.connectionId));
        }).pipe(catchConnection)));

      // ---- Grant consent (user-facing, server-rendered) ----

      yield* router.add("GET", "/grants/consent", Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const searchParams = new URL(request.url, "http://cp.local").searchParams;
        const requestId = searchParams.get("request") ?? searchParams.get("grant") ?? "";
        const actor = yield* consentActor;
        if (actor === undefined) {
          if (options.guiAuthEnabled) {
            return HttpServerResponse.empty({
              status: 302,
              headers: { location: `/auth/login?returnTo=${encodeURIComponent(`/grants/consent?request=${requestId}`)}` },
            });
          }
          return yield* json({ error: "session_required", error_description: "Sign in to approve this grant" }, 401);
        }
        const guiAuth = yield* GuiAuth;
        const guiOrigin = (guiAuth.options.guiOrigin ?? guiAuth.options.baseUrl).replace(/\/+$/, "");
        return yield* connections.consentView(actor.sub, requestId).pipe(
          Effect.map((view) => htmlResponse(renderConsentPage(view, actor, guiOrigin))),
          Effect.catch((error: ConnectionError) =>
            Effect.succeed(htmlResponse(
              page("Grant error", `<h1>Grant error</h1><p class="error">${escapeHtml(error.message)}</p>`),
              error.status,
            ))
          ),
        );
      }).pipe(catchSessionRefresh));

      // Inline "Connect <Provider>" button on the consent screen: starts the
      // upstream provider OAuth flow with returnTo pointing back to this exact
      // consent screen so the user resumes in one continuous flow.
      yield* router.add("POST", "/connections/start-form", Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const actor = yield* consentActor;
        if (actor === undefined) return yield* json({ error: "session_required", error_description: "Sign in first" }, 401);
        const body = yield* request.text.pipe(Effect.catch(() => Effect.succeed("")));
        const form = new URLSearchParams(body);
        const provider = form.get("provider") ?? "";
        const requestId = form.get("request") ?? "";
        const csrf = form.get("csrf") ?? "";
        let returnTo: string | undefined;
        if (requestId.length > 0) {
          const viewResult = yield* Effect.result(connections.consentView(actor.sub, requestId));
          if (viewResult._tag === "Failure") {
            return htmlResponse(page("Grant error", `<h1>Grant error</h1><p class="error">${escapeHtml(viewResult.failure.message)}</p>`), viewResult.failure.status);
          }
          if (viewResult.success.request.csrfToken !== csrf) {
            return htmlResponse(page("Invalid request", `<h1>Invalid request</h1><p class="error">Invalid or missing CSRF token.</p>`), 403);
          }
          returnTo = `/grants/consent?request=${encodeURIComponent(requestId)}`;
        }
        return yield* connections.startConnection(actor.sub, provider, undefined, returnTo).pipe(
          Effect.map((started) =>
            HttpServerResponse.empty({ status: 303, headers: { location: started.authorization_url, "cache-control": "no-store" } })
          ),
          Effect.catch((error: ConnectionError) =>
            Effect.succeed(htmlResponse(page("Connect failed", `<h1>Connect failed</h1><p class="error">${escapeHtml(error.message)}</p>`), error.status))
          ),
        );
      }).pipe(catchSessionRefresh));

      const decisionHandler = Effect.gen(function*() {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const actor = yield* consentActor;
        if (actor === undefined) return yield* json({ error: "session_required", error_description: "Sign in to decide this grant" }, 401);
        const text = yield* request.text.pipe(Effect.catch(() => Effect.succeed("")));
        const form = new URLSearchParams(text);
        const requestId = form.get("request") ?? form.get("grant") ?? "";
        const decision = form.get("decision") ?? "";
        const csrf = form.get("csrf") ?? "";
        if (decision !== "approve" && decision !== "deny") {
          return yield* json({ error: "invalid_decision", error_description: "decision must be approve or deny" }, 400);
        }
        const accept = request.headers.accept ?? "";
        const guiAuth = yield* GuiAuth;
        const guiOrigin = (guiAuth.options.guiOrigin ?? guiAuth.options.baseUrl).replace(/\/+$/, "");
        const dashboardLink = `<p><a class="dashboard-link" href="${escapeHtml(guiOrigin === "" ? "/" : `${guiOrigin}/`)}">Back to dashboard</a></p>`;
        return yield* connections.decideGrant(actor.sub, requestId, decision, csrf).pipe(
          Effect.map((result) => {
            if (accept.includes("application/json")) {
              return HttpServerResponse.jsonUnsafe(result, { status: 200 });
            }
            if (result.redirect_uri !== null) {
              return HttpServerResponse.empty({
                status: 303,
                headers: {
                  location: buildDecisionRedirect(result.redirect_uri, result.status, result.request_id, result.state),
                  "cache-control": "no-store",
                },
              });
            }
            return result.status === "denied"
              ? htmlResponse(page("Denied", `<h1>Access denied</h1><p>The app was not granted access. You can close this tab.</p>${dashboardLink}`))
              : htmlResponse(page("Approved", `
<h1>Access approved</h1>
<p data-request-id="${escapeHtml(result.request_id)}">The app can now use ${result.grants.length === 1 ? "your connection" : `your ${result.grants.length} connections`} through the credential proxy. You can close this tab.</p>${dashboardLink}`));
          }),
          Effect.catch((error: ConnectionError) =>
            accept.includes("application/json")
              ? errorJson(error)
              : Effect.succeed(htmlResponse(page("Grant error", `<h1>Grant error</h1><p class="error">${escapeHtml(error.message)}</p>`), error.status))
          ),
        );
      }).pipe(catchSessionRefresh);
      yield* router.add("POST", "/grants/decision", decisionHandler);

      yield* router.add("GET", "/grants", userGate((actor) =>
        Effect.gen(function*() {
          return yield* json({ grants: yield* connections.listGrants({ ownerSub: actor.sub }) });
        }).pipe(catchConnection)));

      yield* router.add("POST", "/grants/revoke", userGate((actor) =>
        Effect.gen(function*() {
          const body = bodyRecord(yield* parseJsonBody);
          if (body === undefined || typeof body.grantId !== "string") {
            return yield* json({ error: "invalid_body", error_description: "Expected { grantId }" }, 400);
          }
          return yield* json(yield* connections.revokeGrant(actor.sub, body.grantId));
        }).pipe(catchConnection)));

      const appRoute = <R>(handler: (appId: string) => Effect.Effect<Response, never, R>) =>
        Effect.gen(function*() {
          const appId = yield* authenticatedApp(options, registry);
          if (appId === undefined) {
            return yield* json({ error: "invalid_app_credential", error_description: "Expected valid app credentials" }, 401);
          }
          return yield* handler(appId);
        });

      yield* router.add("POST", "/grants/request", appRoute((appId) =>
        Effect.gen(function*() {
          const body = bodyRecord(yield* parseJsonBody);
          if (body === undefined) {
            return yield* json({
              error: "invalid_body",
              error_description: "Expected { providers: [{ provider, access?: 'read-only' | 'full' }], redirect_uri?, state? }",
            }, 400);
          }
          if (body.appId !== undefined && body.appId !== appId) {
            return yield* json({ error: "app_mismatch", error_description: "Body appId does not match the authenticated app" }, 403);
          }
          const providers = parseRequestedProviders(body);
          if (providers === undefined || providers.length === 0) {
            return yield* json({
              error: "invalid_body",
              error_description: "Expected non-empty providers array (or provider) with access 'read-only' or 'full'",
            }, 400);
          }
          const redirectUri = typeof body.redirect_uri === "string"
            ? body.redirect_uri
            : typeof body.redirectUri === "string"
              ? body.redirectUri
              : undefined;
          if (redirectUri !== undefined) {
            let parsedRedirect: URL;
            try {
              parsedRedirect = new URL(redirectUri);
            } catch {
              return yield* json({ error: "invalid_redirect_uri", error_description: "redirect_uri must be a valid absolute URL" }, 400);
            }
            const registeredApp = yield* registry.get(appId);
            if (Option.isSome(registeredApp)) {
              const appOrigin = new URL(registeredApp.value.url).origin;
              if (parsedRedirect.origin !== appOrigin) {
                return yield* json({
                  error: "invalid_redirect_uri",
                  error_description: `redirect_uri origin must match registered app origin (${appOrigin})`,
                }, 400);
              }
            }
          }
          const state = typeof body.state === "string" ? body.state : undefined;
          const created = yield* connections.requestGrant({
            appId,
            providers,
            ...(redirectUri === undefined ? {} : { redirectUri }),
            ...(state === undefined ? {} : { state }),
          });
          return yield* json(created, 201);
        }).pipe(catchConnection)));

      yield* router.add("GET", "/grants/for-app", appRoute((appId) =>
        Effect.gen(function*() {
          return yield* json({ grants: yield* connections.listGrants({ appId }) });
        }).pipe(catchConnection)));

      // NOTE: Raw token vending (/vend) is intentionally NOT exposed.
      // All provider credentials stay inside the control plane and are accessed
      // exclusively through `/proxy/:target/*`, which enforces read-only/full
      // access modes, instant revocation, and unified audit logging.
    }),
  );
