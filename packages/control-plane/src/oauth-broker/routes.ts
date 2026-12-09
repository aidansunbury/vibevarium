/**
 * HTTP routes for the Control-Plane MCP OAuth 2.1 Broker:
 * - `GET  /.well-known/jwks.json` — EdDSA public key for verifying broker JWTs
 * - `POST /oauth/register`        — RFC 7591 Dynamic Client Registration
 * - `GET  /oauth/authorize`       — Consent UI (all apps vs selected apps + control_*)
 * - `POST /oauth/authorize`       — Approve/deny consent and issue PKCE code
 * - `POST /oauth/token`           — Exchange authorization_code or refresh_token
 * - `GET/PATCH/DELETE /me/oauth-grants` — Manage & revoke user's MCP grants
 */
import { CurrentActor } from "@vibevarium/auth";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Acl } from "../acl/index.ts";
import { sessionFromRequest } from "../auth-flow.ts";
import { isApiKeyToken } from "../credentials/index.ts";
import { Registry } from "../registry/index.ts";
import { OAuthBroker, OAuthBrokerError } from "./index.ts";

const isPatBearerRequest = (request: { readonly headers: Readonly<Record<string, string | undefined>> }): boolean => {
  const bearer = request.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  return bearer !== undefined && isApiKeyToken(bearer);
};

const RegisterClientBody = Schema.Struct({
  client_name: Schema.optional(Schema.String),
  redirect_uris: Schema.Array(Schema.String),
  token_endpoint_auth_method: Schema.optional(Schema.String),
});

const UpdateGrantBody = Schema.Struct({
  appScopeMode: Schema.optional(Schema.Literals(["all", "selected"])),
  allowedApps: Schema.optional(Schema.Array(Schema.String)),
  allowControlTools: Schema.optional(Schema.Boolean),
  permissionCaps: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const renderConsentHtml = (params: {
  readonly clientName: string;
  readonly userName: string;
  readonly userSub: string;
  readonly txToken: string;
  readonly apps: ReadonlyArray<{ readonly name: string; readonly visibility: string }>;
  readonly preselectedApp?: string | undefined;
}): string => {
  const defaultSelected = params.preselectedApp !== undefined;
  const appCheckboxes = params.apps.length === 0
    ? `<p class="muted">No apps registered yet.</p>`
    : params.apps.map((app) => {
        const checked = params.preselectedApp === app.name ? " checked" : "";
        return `<label class="check-row"><input type="checkbox" name="app" value="${escapeHtml(app.name)}"${checked} /> <span>${escapeHtml(app.name)}</span> <span class="pill">${escapeHtml(app.visibility)}</span></label>`;
      }).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize ${escapeHtml(params.clientName)} · Vibevarium</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0b0d12; color: #e5e7eb; padding: 24px; }
    main { max-width: 500px; width: 100%; background: #131722; border: 1px solid #262c3a; border-radius: 14px; padding: 28px; box-sizing: border-box; }
    h1 { margin: 0 0 6px; font-size: 20px; font-weight: 600; color: #f9fafb; }
    .sub { margin: 0 0 20px; font-size: 13px; color: #9ca3af; }
    fieldset { border: 1px solid #262c3a; border-radius: 10px; padding: 14px 16px; margin: 0 0 16px; }
    legend { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.04em; color: #9ca3af; padding: 0 6px; }
    label { display: flex; align-items: center; gap: 8px; font-size: 14px; margin: 8px 0; cursor: pointer; }
    .apps-box { margin-left: 22px; padding: 8px 10px; border-left: 2px solid #262c3a; max-height: 180px; overflow-y: auto; }
    .pill { font-size: 11px; padding: 2px 6px; border-radius: 999px; background: #1f2937; color: #9ca3af; margin-left: auto; }
    .muted { font-size: 13px; color: #6b7280; margin: 4px 0; }
    .actions { display: flex; gap: 10px; justify-content: flex-end; margin-top: 20px; }
    button { padding: 9px 16px; border-radius: 8px; font-size: 14px; font-weight: 500; cursor: pointer; border: 1px solid #374151; }
    .deny { background: transparent; color: #d1d5db; }
    .approve { background: #f9fafb; color: #0b0d12; border-color: #f9fafb; }
  </style>
</head>
<body>
  <main>
    <h1>Authorize ${escapeHtml(params.clientName)}</h1>
    <p class="sub">Signed in as <strong>${escapeHtml(params.userName)}</strong> (${escapeHtml(params.userSub)}). Choose which apps this MCP client may access.</p>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="tx" value="${escapeHtml(params.txToken)}" />
      <fieldset>
        <legend>App access</legend>
        <label><input type="radio" name="app_scope_mode" value="all"${defaultSelected ? "" : " checked"} /> All apps I have access to</label>
        <label><input type="radio" name="app_scope_mode" value="selected"${defaultSelected ? " checked" : ""} /> Only selected apps</label>
        <div class="apps-box">
          ${appCheckboxes}
        </div>
      </fieldset>
      <fieldset>
        <legend>Capabilities</legend>
        <label><input type="checkbox" name="allow_control_tools" value="true" /> Allow platform management tools (<code>control_*</code>)</label>
        <label><input type="checkbox" name="read_only" value="true" /> Restrict to read-only permissions (<code>*:read</code>)</label>
      </fieldset>
      <div class="actions">
        <button class="deny" type="submit" name="decision" value="deny">Deny</button>
        <button class="approve" type="submit" name="decision" value="approve">Authorize</button>
      </div>
    </form>
  </main>
</body>
</html>`;
};

const extractBasicClientAuth = (header: string | undefined): { clientId?: string; clientSecret?: string } => {
  const match = header?.match(/^Basic\s+(\S+)$/i);
  if (!match) return {};
  try {
    const decoded = Buffer.from(match[1]!, "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    if (idx <= 0) return {};
    return {
      clientId: decodeURIComponent(decoded.slice(0, idx)),
      clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
    };
  } catch {
    return {};
  }
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Gated = <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, any>;

export const oauthBrokerRoutes = (gated: Gated, options: { readonly domain?: string | undefined } = {}) =>
  HttpRouter.use((router) =>
    Effect.gen(function*() {
      const broker = yield* OAuthBroker;
      const acl = yield* Acl;
      const registry = yield* Registry;

      // Public JWKS for verifying Vibevarium-issued MCP OAuth tokens.
      yield* router.add("GET", "/.well-known/jwks.json", Effect.gen(function*() {
        const jwks = yield* broker.publicJwks();
        return HttpServerResponse.jsonUnsafe(jwks, {
          headers: { "cache-control": "public, max-age=300" },
        });
      }));

      // RFC 7591 Dynamic Client Registration.
      yield* router.add("POST", "/oauth/register", Effect.gen(function*() {
        const request = yield* HttpServerRequest;
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(RegisterClientBody)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return HttpServerResponse.jsonUnsafe(
            { error: "invalid_client_metadata", error_description: decoded.failure.message },
            { status: 400, headers: { "cache-control": "no-store" } },
          );
        }
        return yield* broker.registerClient({
          clientName: decoded.success.client_name ?? "MCP Client",
          redirectUris: decoded.success.redirect_uris,
          tokenEndpointAuthMethod: decoded.success.token_endpoint_auth_method,
        }).pipe(
          Effect.matchEffect({
            onFailure: (error: OAuthBrokerError) =>
              Effect.succeed(HttpServerResponse.jsonUnsafe(
                { error: error.code, error_description: error.message },
                { status: error.status, headers: { "cache-control": "no-store" } },
              )),
            onSuccess: (registered) =>
              Effect.succeed(HttpServerResponse.jsonUnsafe(registered, {
                status: 201,
                headers: { "cache-control": "no-store" },
              })),
          }),
        );
      }));

      // OAuth 2.1 Authorization Endpoint (Consent Screen).
      yield* router.add("GET", "/oauth/authorize", Effect.gen(function*() {
        const request = yield* HttpServerRequest;
        const parsed = new URL(request.url, broker.issuer);
        const clientId = parsed.searchParams.get("client_id");
        const redirectUri = parsed.searchParams.get("redirect_uri");
        const responseType = parsed.searchParams.get("response_type");
        const codeChallenge = parsed.searchParams.get("code_challenge");
        const codeChallengeMethod = parsed.searchParams.get("code_challenge_method");
        const state = parsed.searchParams.get("state");
        const resource = parsed.searchParams.get("resource") ?? broker.defaultResource;

        if (!clientId || !redirectUri || responseType !== "code") {
          return HttpServerResponse.jsonUnsafe(
            { error: "invalid_request", error_description: "Expected client_id, redirect_uri, and response_type=code" },
            { status: 400 },
          );
        }
        if (!codeChallenge || codeChallengeMethod !== "S256") {
          return HttpServerResponse.jsonUnsafe(
            { error: "invalid_request", error_description: "PKCE with code_challenge_method=S256 is required" },
            { status: 400 },
          );
        }
        const client = yield* broker.getClient(clientId);
        if (client === undefined || !client.redirectUris.includes(redirectUri)) {
          return HttpServerResponse.jsonUnsafe(
            { error: "invalid_client", error_description: "Unknown client_id or unregistered redirect_uri" },
            { status: 400 },
          );
        }

        // Require authenticated human GUI session; otherwise bounce through upstream IdP login.
        const sessionRes = yield* Effect.result(sessionFromRequest);
        if (sessionRes._tag === "Failure" || sessionRes.success === undefined) {
          const returnPath = parsed.pathname + parsed.search;
          return HttpServerResponse.empty({
            status: 302,
            headers: {
              location: `/auth/login?returnTo=${encodeURIComponent(returnPath)}`,
              "cache-control": "no-store",
            },
          });
        }
        const session = sessionRes.success;

        const allApps = yield* registry.list();
        const accessibleApps: Array<{ name: string; visibility: string }> = [];
        for (const app of allApps) {
          if (app.previewOf !== null) continue;
          if (yield* acl.canAccess(app.name, session.sub)) {
            const view = yield* acl.getAcl(app.name);
            accessibleApps.push({
              name: app.name,
              visibility: Option.isSome(view) ? view.value.visibility : "internal",
            });
          }
        }
        accessibleApps.sort((a, b) => a.name.localeCompare(b.name));

        // If `resource` targets a specific app subdomain (https://<app>.<domain>), pre-select it.
        let preselectedApp: string | undefined;
        if (options.domain !== undefined) {
          try {
            const resUrl = new URL(resource);
            const suffix = `.${options.domain}`;
            if (resUrl.hostname.endsWith(suffix)) {
              const candidate = resUrl.hostname.slice(0, -suffix.length);
              if (accessibleApps.some((a) => a.name === candidate)) {
                preselectedApp = candidate;
              }
            }
          } catch {}
        }

        const txToken = broker.sealConsentTx({
          clientId,
          redirectUri,
          codeChallenge,
          resource,
          state,
          userSub: session.sub,
        });

        return HttpServerResponse.text(
          renderConsentHtml({
            clientName: client.clientName,
            userName: session.name,
            userSub: session.sub,
            txToken,
            apps: accessibleApps,
            preselectedApp,
          }),
          {
            status: 200,
            contentType: "text/html; charset=utf-8",
            headers: { "cache-control": "no-store" },
          },
        );
      }));

      yield* router.add("POST", "/oauth/authorize", Effect.gen(function*() {
        const request = yield* HttpServerRequest;
        const sessionRes = yield* Effect.result(sessionFromRequest);
        if (sessionRes._tag === "Failure" || sessionRes.success === undefined) {
          return HttpServerResponse.jsonUnsafe({ error: "login_required" }, { status: 401 });
        }
        const session = sessionRes.success;

        const rawBody = yield* request.text.pipe(Effect.catch(() => Effect.succeed("")));
        const form = new URLSearchParams(rawBody);
        const txToken = form.get("tx") ?? "";
        const tx = broker.openConsentTx(txToken);
        if (tx === undefined || tx.userSub !== session.sub) {
          return HttpServerResponse.jsonUnsafe(
            { error: "invalid_request", error_description: "Expired or invalid consent transaction" },
            { status: 400 },
          );
        }

        const redirect = new URL(tx.redirectUri);
        if (tx.state !== null) redirect.searchParams.set("state", tx.state);

        if (form.get("decision") !== "approve") {
          redirect.searchParams.set("error", "access_denied");
          redirect.searchParams.set("error_description", "The user denied the authorization request");
          return HttpServerResponse.empty({
            status: 302,
            headers: { location: redirect.toString(), "cache-control": "no-store" },
          });
        }

        const appScopeMode = form.get("app_scope_mode") === "selected" ? ("selected" as const) : ("all" as const);
        const selectedApps = form.getAll("app").map((a) => a.trim()).filter(Boolean);
        const allowControlTools = form.get("allow_control_tools") === "true";
        const readOnly = form.get("read_only") === "true";

        const created = yield* broker.createGrantAndCode({
          userSub: session.sub,
          userName: session.name,
          clientId: tx.clientId,
          redirectUri: tx.redirectUri,
          codeChallenge: tx.codeChallenge,
          resource: tx.resource,
          appScopeMode,
          allowedApps: selectedApps,
          allowControlTools,
          permissionCaps: readOnly ? ["*:read"] : null,
        }).pipe(Effect.result);

        if (created._tag === "Failure") {
          redirect.searchParams.set("error", created.failure.code);
          redirect.searchParams.set("error_description", created.failure.message);
          return HttpServerResponse.empty({
            status: 302,
            headers: { location: redirect.toString(), "cache-control": "no-store" },
          });
        }

        redirect.searchParams.set("code", created.success.code);
        return HttpServerResponse.empty({
          status: 302,
          headers: { location: redirect.toString(), "cache-control": "no-store" },
        });
      }));

      // OAuth 2.1 Token Endpoint (authorization_code + refresh_token).
      yield* router.add("POST", "/oauth/token", Effect.gen(function*() {
        const request = yield* HttpServerRequest;
        const rawBody = yield* request.text.pipe(Effect.catch(() => Effect.succeed("")));
        const contentType = request.headers["content-type"] ?? "";
        const params = contentType.includes("application/json")
          ? (() => {
              try {
                const obj = JSON.parse(rawBody) as Record<string, unknown>;
                const usp = new URLSearchParams();
                for (const [k, v] of Object.entries(obj)) {
                  if (typeof v === "string") usp.set(k, v);
                }
                return usp;
              } catch {
                return new URLSearchParams();
              }
            })()
          : new URLSearchParams(rawBody);

        const basic = extractBasicClientAuth(request.headers.authorization);
        const grantType = params.get("grant_type");
        const clientId = basic.clientId ?? params.get("client_id") ?? "";
        const clientSecret = basic.clientSecret ?? params.get("client_secret") ?? undefined;

        const handleResult = <A>(effect: Effect.Effect<A, OAuthBrokerError>) =>
          effect.pipe(
            Effect.matchEffect({
              onFailure: (error) =>
                Effect.succeed(HttpServerResponse.jsonUnsafe(
                  { error: error.code, error_description: error.message },
                  { status: error.status, headers: { "cache-control": "no-store" } },
                )),
              onSuccess: (tokens) =>
                Effect.succeed(HttpServerResponse.jsonUnsafe(tokens, {
                  status: 200,
                  headers: { "cache-control": "no-store" },
                })),
            }),
          );

        if (grantType === "authorization_code") {
          const code = params.get("code") ?? "";
          const redirectUri = params.get("redirect_uri") ?? "";
          const codeVerifier = params.get("code_verifier") ?? "";
          return yield* handleResult(
            broker.exchangeAuthorizationCode({ code, clientId, clientSecret, redirectUri, codeVerifier }),
          );
        }

        if (grantType === "refresh_token") {
          const refreshToken = params.get("refresh_token") ?? "";
          const resource = params.get("resource") ?? undefined;
          return yield* handleResult(
            broker.exchangeRefreshToken({ refreshToken, clientId, clientSecret, resource }),
          );
        }

        return HttpServerResponse.jsonUnsafe(
          { error: "unsupported_grant_type", error_description: "Supported grant_types: authorization_code, refresh_token" },
          { status: 400, headers: { "cache-control": "no-store" } },
        );
      }));

      // User's own Authorized MCP Clients management API.
      yield* router.add("GET", "/me/oauth-grants", gated(Effect.gen(function*() {
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isNone(actor)) {
          return yield* HttpServerResponse.json({ error: "Authentication required" }, { status: 401 });
        }
        const grants = yield* broker.listUserGrants(actor.value.sub);
        return yield* HttpServerResponse.json({ grants }, { headers: { "cache-control": "no-store" } });
      })));

      yield* router.add("PATCH", "/me/oauth-grants/:id", gated(Effect.gen(function*() {
        const { id } = yield* HttpRouter.params;
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isNone(actor)) {
          return yield* HttpServerResponse.json({ error: "Authentication required" }, { status: 401 });
        }
        if (id === undefined || id === "") {
          return yield* HttpServerResponse.json({ error: "Missing grant id" }, { status: 400 });
        }
        const request = yield* HttpServerRequest;
        if (isPatBearerRequest(request)) {
          return yield* HttpServerResponse.json(
            { error: "Personal access tokens cannot modify OAuth grants" },
            { status: 403 },
          );
        }
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(UpdateGrantBody)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return yield* HttpServerResponse.json({ error: "Invalid grant update", details: decoded.failure.message }, { status: 400 });
        }
        return yield* broker.updateUserGrant(actor.value.sub, id, decoded.success).pipe(
          Effect.matchEffect({
            onFailure: (error) => HttpServerResponse.json({ error: error.message }, { status: error.status }),
            onSuccess: (grant) => HttpServerResponse.json(grant, { headers: { "cache-control": "no-store" } }),
          }),
        );
      })));

      yield* router.add("DELETE", "/me/oauth-grants/:id", gated(Effect.gen(function*() {
        const { id } = yield* HttpRouter.params;
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isNone(actor)) {
          return yield* HttpServerResponse.json({ error: "Authentication required" }, { status: 401 });
        }
        if (id === undefined || id === "") {
          return yield* HttpServerResponse.json({ error: "Missing grant id" }, { status: 400 });
        }
        const request = yield* HttpServerRequest;
        if (isPatBearerRequest(request)) {
          return yield* HttpServerResponse.json(
            { error: "Personal access tokens cannot revoke OAuth grants" },
            { status: 403 },
          );
        }
        return yield* broker.revokeUserGrant(actor.value.sub, id).pipe(
          Effect.matchEffect({
            onFailure: (error) => HttpServerResponse.json({ error: error.message }, { status: error.status }),
            onSuccess: () => HttpServerResponse.json({ revoked: id }, { headers: { "cache-control": "no-store" } }),
          }),
        );
      })));
    }),
  );
