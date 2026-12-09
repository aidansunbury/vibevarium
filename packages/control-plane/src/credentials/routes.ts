/**
 * HTTP routes for unified Service Accounts, Service API Keys (`vv_sk_*`), and
 * human Personal Access Tokens (`vv_pat_*`).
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
import { Credentials, CredentialsError, isApiKeyToken } from "./index.ts";

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const CreateServiceAccountBody = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty()),
  slug: Schema.optional(Schema.String),
  initialRole: Schema.optional(Schema.Literals(["admin", "member"])),
  appRoles: Schema.optional(Schema.Array(Schema.String)),
});

const CreateKeyBody = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty()),
  appScopeMode: Schema.optional(Schema.Literals(["all", "selected"])),
  allowedApps: Schema.optional(Schema.Array(Schema.String)),
  permissionCaps: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  appPermissionCaps: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Array(Schema.String)))),
  allowControlPlane: Schema.optional(Schema.Boolean),
  expiresAt: Schema.optional(Schema.NullOr(Schema.String)),
});

const isPatBearerRequest = (request: { readonly headers: Readonly<Record<string, string | undefined>> }): boolean => {
  const bearer = request.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  return bearer !== undefined && isApiKeyToken(bearer);
};

const respond = <A>(effect: Effect.Effect<A, CredentialsError>, status = 200) =>
  effect.pipe(
    Effect.tapDefect((cause) => Effect.logError("credentials route defect", cause)),
    Effect.matchEffect({
      onFailure: (error) => HttpServerResponse.json({ error: error.message }, { status: error.status }),
      onSuccess: (value) => HttpServerResponse.json(value, { status, headers: { "cache-control": "no-store" } }),
    }),
  );

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Gated = <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, any>;

export const credentialsRoutes = (gated: Gated) =>
  HttpRouter.use((router) =>
    Effect.gen(function*() {
      const credentials = yield* Credentials;
      const acl = yield* Acl;

      // --- App-scoped Service Accounts (managed by app admins) ---------------

      yield* router.add("GET", "/apps/:name/service-accounts", gated(Effect.gen(function*() {
        const { name } = yield* HttpRouter.params;
        if (name === undefined || !dnsLabel.test(name)) {
          return yield* HttpServerResponse.json({ error: "Invalid app name" }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor) && !(yield* acl.canAccess(name, actor.value.sub))) {
          return yield* HttpServerResponse.json({ error: `You do not have access to ${name}` }, { status: 403 });
        }
        const policyApp = (yield* acl.policyApp(name)) ?? name;
        const serviceAccounts = yield* credentials.listServiceAccounts({ ownerApp: policyApp });
        return yield* HttpServerResponse.json({ serviceAccounts });
      })));

      yield* router.add("POST", "/apps/:name/service-accounts", gated(Effect.gen(function*() {
        const { name } = yield* HttpRouter.params;
        if (name === undefined || !dnsLabel.test(name)) {
          return yield* HttpServerResponse.json({ error: "Invalid app name" }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor) && !(yield* acl.isAdmin(name, actor.value.sub))) {
          return yield* HttpServerResponse.json(
            { error: `Only admins of ${name} can create service accounts` },
            { status: 403 },
          );
        }
        const request = yield* HttpServerRequest;
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(CreateServiceAccountBody)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return yield* HttpServerResponse.json(
            { error: "Invalid service account payload", details: decoded.failure.message },
            { status: 400 },
          );
        }
        return yield* respond(
          credentials.createServiceAccount({
            ...decoded.success,
            ownerApp: name,
            createdBy: Option.isSome(actor) ? actor.value.sub : undefined,
          }),
          201,
        );
      })));

      yield* router.add("DELETE", "/apps/:name/service-accounts/:id", gated(Effect.gen(function*() {
        const { name, id } = yield* HttpRouter.params;
        if (name === undefined || !dnsLabel.test(name) || id === undefined || id === "") {
          return yield* HttpServerResponse.json({ error: "Invalid app name or service account id" }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor) && !(yield* acl.isAdmin(name, actor.value.sub))) {
          return yield* HttpServerResponse.json(
            { error: `Only admins of ${name} can delete service accounts` },
            { status: 403 },
          );
        }
        const existing = yield* credentials.getServiceAccount(id);
        if (existing === undefined || existing.ownerApp !== name) {
          return yield* HttpServerResponse.json({ error: `Service account ${id} not found on ${name}` }, { status: 404 });
        }
        return yield* respond(credentials.deleteServiceAccount(id).pipe(Effect.as({ deleted: id })));
      })));

      // --- Platform / Cross-App Service Accounts (superadmin-gated) ----------

      yield* router.add("GET", "/platform/service-accounts", gated(Effect.gen(function*() {
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor) && !(yield* acl.isSuperadmin(actor.value.sub))) {
          return yield* HttpServerResponse.json(
            { error: "Only superadmins can list all platform service accounts" },
            { status: 403 },
          );
        }
        const serviceAccounts = yield* credentials.listServiceAccounts();
        return yield* HttpServerResponse.json({ serviceAccounts });
      })));

      yield* router.add("POST", "/platform/service-accounts", gated(Effect.gen(function*() {
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor) && !(yield* acl.isSuperadmin(actor.value.sub))) {
          return yield* HttpServerResponse.json(
            { error: "Only superadmins can create cross-app service accounts" },
            { status: 403 },
          );
        }
        const request = yield* HttpServerRequest;
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(CreateServiceAccountBody)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return yield* HttpServerResponse.json(
            { error: "Invalid service account payload", details: decoded.failure.message },
            { status: 400 },
          );
        }
        return yield* respond(
          credentials.createServiceAccount({
            ...decoded.success,
            ownerApp: null,
            createdBy: Option.isSome(actor) ? actor.value.sub : undefined,
          }),
          201,
        );
      })));

      yield* router.add("DELETE", "/platform/service-accounts/:id", gated(Effect.gen(function*() {
        const { id } = yield* HttpRouter.params;
        if (id === undefined || id === "") {
          return yield* HttpServerResponse.json({ error: "Missing service account id" }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor) && !(yield* acl.isSuperadmin(actor.value.sub))) {
          return yield* HttpServerResponse.json(
            { error: "Only superadmins can delete platform service accounts" },
            { status: 403 },
          );
        }
        return yield* respond(credentials.deleteServiceAccount(id).pipe(Effect.as({ deleted: id })));
      })));

      // --- Service Account API Keys (`vv_sk_*`) ------------------------------

      const canManageServiceAccount = Effect.fnUntraced(function*(saId: string) {
        const sa = yield* credentials.getServiceAccount(saId);
        if (sa === undefined) return { ok: false as const, status: 404, error: `Service account ${saId} not found` };
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor)) {
          const allowed = sa.ownerApp !== null
            ? yield* acl.isAdmin(sa.ownerApp, actor.value.sub)
            : yield* acl.isSuperadmin(actor.value.sub);
          if (!allowed) {
            return { ok: false as const, status: 403, error: "Not authorized to manage this service account" };
          }
        }
        return { ok: true as const, sa };
      });

      yield* router.add("GET", "/service-accounts/:id/keys", gated(Effect.gen(function*() {
        const { id } = yield* HttpRouter.params;
        if (id === undefined || id === "") {
          return yield* HttpServerResponse.json({ error: "Missing service account id" }, { status: 400 });
        }
        const check = yield* canManageServiceAccount(id);
        if (!check.ok) {
          return yield* HttpServerResponse.json({ error: check.error }, { status: check.status });
        }
        const keys = yield* credentials.listApiKeys({ principalType: "service", principalSub: check.sa.sub });
        return yield* HttpServerResponse.json({ keys });
      })));

      yield* router.add("POST", "/service-accounts/:id/keys", gated(Effect.gen(function*() {
        const { id } = yield* HttpRouter.params;
        if (id === undefined || id === "") {
          return yield* HttpServerResponse.json({ error: "Missing service account id" }, { status: 400 });
        }
        const check = yield* canManageServiceAccount(id);
        if (!check.ok) {
          return yield* HttpServerResponse.json({ error: check.error }, { status: check.status });
        }
        const request = yield* HttpServerRequest;
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(CreateKeyBody)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return yield* HttpServerResponse.json(
            { error: "Invalid API key payload", details: decoded.failure.message },
            { status: 400 },
          );
        }
        // App-owned service accounts are hard-scoped to their ownerApp.
        const effectiveScope = check.sa.ownerApp !== null
          ? { appScopeMode: "selected" as const, allowedApps: [check.sa.ownerApp] }
          : { appScopeMode: decoded.success.appScopeMode ?? ("all" as const), allowedApps: decoded.success.allowedApps };
        return yield* respond(
          credentials.createApiKey({
            principalType: "service",
            principalSub: check.sa.sub,
            name: decoded.success.name,
            ...effectiveScope,
            permissionCaps: decoded.success.permissionCaps,
            appPermissionCaps: decoded.success.appPermissionCaps,
            expiresAt: decoded.success.expiresAt,
          }),
          201,
        );
      })));

      yield* router.add("DELETE", "/service-accounts/:id/keys/:keyId", gated(Effect.gen(function*() {
        const { id, keyId } = yield* HttpRouter.params;
        if (id === undefined || id === "" || keyId === undefined || keyId === "") {
          return yield* HttpServerResponse.json({ error: "Missing service account id or key id" }, { status: 400 });
        }
        const check = yield* canManageServiceAccount(id);
        if (!check.ok) {
          return yield* HttpServerResponse.json({ error: check.error }, { status: check.status });
        }
        const key = yield* credentials.getApiKey(keyId);
        if (key === undefined || key.principalType !== "service" || key.principalSub !== check.sa.sub) {
          return yield* HttpServerResponse.json({ error: `Key ${keyId} not found on service account ${id}` }, { status: 404 });
        }
        return yield* respond(credentials.revokeApiKey(keyId).pipe(Effect.as({ revoked: keyId })));
      })));

      // --- Personal Access Tokens (`vv_pat_*`, owned by signed-in user) ------

      yield* router.add("GET", "/me/tokens", gated(Effect.gen(function*() {
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isNone(actor)) {
          return yield* HttpServerResponse.json({ error: "Authentication required" }, { status: 401 });
        }
        const tokens = yield* credentials.listApiKeys({ principalType: "user", principalSub: actor.value.sub });
        return yield* HttpServerResponse.json({ tokens });
      })));

      yield* router.add("POST", "/me/tokens", gated(Effect.gen(function*() {
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isNone(actor)) {
          return yield* HttpServerResponse.json({ error: "Authentication required" }, { status: 401 });
        }
        const request = yield* HttpServerRequest;
        if (isPatBearerRequest(request)) {
          return yield* HttpServerResponse.json(
            { error: "Personal access tokens cannot mint new personal access tokens" },
            { status: 403 },
          );
        }
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(CreateKeyBody)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return yield* HttpServerResponse.json(
            { error: "Invalid PAT payload", details: decoded.failure.message },
            { status: 400 },
          );
        }
        return yield* respond(
          credentials.createApiKey({
            principalType: "user",
            principalSub: actor.value.sub,
            name: decoded.success.name,
            appScopeMode: decoded.success.appScopeMode ?? "all",
            allowedApps: decoded.success.allowedApps,
            permissionCaps: decoded.success.permissionCaps,
            appPermissionCaps: decoded.success.appPermissionCaps,
            allowControlPlane: decoded.success.allowControlPlane,
            expiresAt: decoded.success.expiresAt,
          }),
          201,
        );
      })));

      yield* router.add("DELETE", "/me/tokens/:keyId", gated(Effect.gen(function*() {
        const { keyId } = yield* HttpRouter.params;
        if (keyId === undefined || keyId === "") {
          return yield* HttpServerResponse.json({ error: "Missing token id" }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isNone(actor)) {
          return yield* HttpServerResponse.json({ error: "Authentication required" }, { status: 401 });
        }
        const request = yield* HttpServerRequest;
        if (isPatBearerRequest(request)) {
          return yield* HttpServerResponse.json(
            { error: "Personal access tokens cannot revoke personal access tokens" },
            { status: 403 },
          );
        }
        const key = yield* credentials.getApiKey(keyId);
        if (key === undefined || key.principalType !== "user" || key.principalSub !== actor.value.sub) {
          return yield* HttpServerResponse.json({ error: `Token ${keyId} not found` }, { status: 404 });
        }
        return yield* respond(credentials.revokeApiKey(keyId).pipe(Effect.as({ revoked: keyId })));
      })));
    }),
  );
