/**
 * ACL HTTP routes (docs/previews-and-acl.md Part 2).
 *
 * Gating:
 * - Read access (`GET /apps/:name/acl`) requires the caller to pass
 *   `canAccess(app, actor)` — internal apps let any platform user through,
 *   restricted apps only members (superadmins bypass).
 * - Mutations (visibility + member add/remove) require `isAdmin(app, actor)`
 *   — app admins + superadmins.
 * - `POST /platform/superadmins` is the one route gated by isSuperadmin
 *   directly: a superadmin bootstraps other superadmins.
 *
 * The caller supplies the `gated` wrapper (server.ts's GUI-session-or-bearer
 * gate) which provides `CurrentActor`; these handlers read it for the actor's
 * `sub`. When auth is disabled (local dev) there is no actor and every gate
 * is open — same posture as the rest of the control plane.
 */
import { CurrentActor } from "@vibevarium/auth";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Acl, AclError } from "./index.ts";
import { authenticatedApp } from "../app-auth.ts";
import { JobRunner } from "../jobs/index.ts";
import { Registry } from "../registry/index.ts";

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const SetVisibilityInput = Schema.Struct({
  visibility: Schema.Literals(["internal", "restricted"]),
});

const AddMemberInput = Schema.Struct({
  sub: Schema.String.check(Schema.isNonEmpty()),
  role: Schema.Literals(["admin", "member"]),
});

const GrantSuperadminInput = Schema.Struct({
  sub: Schema.String.check(Schema.isNonEmpty()),
});

const UpdateAccountsInput = Schema.Struct({
  githubUsername: Schema.optional(Schema.NullOr(Schema.String)),
  cloudflareEmail: Schema.optional(Schema.NullOr(Schema.String)),
});

const respond = <A>(effect: Effect.Effect<A, AclError>, successStatus = 200) =>
  effect.pipe(
    Effect.tapDefect((cause) => Effect.logError("acl route defect", cause)),
    Effect.matchEffect({
      onFailure: (error) => HttpServerResponse.json({ error: error.message }, { status: error.status }),
      onSuccess: (value) => HttpServerResponse.json(value, { status: successStatus }),
    }),
  );

// The gate factory's exact requirement shape is the caller's business — it
// matches server.ts's `gated` (GUI session OR bearer, providing CurrentActor).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Gated = <E, R>(
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, any>;

export const aclRoutes = (
  gated: Gated,
  options: {
    readonly cloudflareAccountId?: string | undefined;
    readonly authEnabled?: boolean | undefined;
    readonly appSecrets?: Readonly<Record<string, string>> | undefined;
  } = {},
) =>
  HttpRouter.use((router) =>
    Effect.gen(function*() {
      const acl = yield* Acl;
      const jobRunnerOption = yield* Effect.serviceOption(JobRunner);
      const registryOption = yield* Effect.serviceOption(Registry);

      const enqueueAccessSync = (app: string, revokeGithubUsernames?: ReadonlyArray<string>) => {
        if (Option.isNone(jobRunnerOption)) return Effect.void;
        return jobRunnerOption.value.enqueue({
          kind: "sync_app_access",
          name: app,
          payload: {
            app,
            ...(revokeGithubUsernames !== undefined && revokeGithubUsernames.length > 0
              ? { revokeGithubUsernames }
              : {}),
          },
          steps: [{ stepId: "sync", label: `Sync external access for ${app}` }],
        }).pipe(
          Effect.tapError((cause) => Effect.logWarning(`Failed to enqueue access sync for ${app}: ${String(cause)}`)),
          Effect.ignore,
        );
      };

      // Internal app-authenticated runtime ACL policy snapshot.
      // The target app is derived exclusively from the caller's M2M credential
      // (never a client-supplied app name), so an app can only fetch its own
      // policy (preview apps transparently inherit their parent's policyApp).
      yield* router.add("GET", "/internal/authz/policy", Effect.gen(function*() {
        if (Option.isNone(registryOption)) {
          return yield* HttpServerResponse.json(
            { error: "registry_unavailable" },
            { status: 503, headers: { "cache-control": "no-store" } },
          );
        }
        const appName = yield* authenticatedApp(
          { authEnabled: options.authEnabled ?? false, appSecrets: options.appSecrets ?? {} },
          registryOption.value,
        );
        if (appName === undefined) {
          return yield* HttpServerResponse.json(
            { error: "unauthorized", error_description: "Expected valid app credentials" },
            { status: 401, headers: { "cache-control": "no-store" } },
          );
        }
        const policy = yield* acl.getRuntimePolicy(appName);
        if (Option.isNone(policy)) {
          return yield* HttpServerResponse.json(
            { error: "app_not_found", error_description: `No ACL policy found for ${appName}` },
            { status: 404, headers: { "cache-control": "no-store" } },
          );
        }
        return yield* HttpServerResponse.json(policy.value, {
          headers: { "cache-control": "no-store" },
        });
      }));

      yield* router.add("GET", "/apps/:name/acl", gated(Effect.gen(function*() {
        const params = yield* HttpRouter.params;
        const name = params.name;
        if (name === undefined || !dnsLabel.test(name)) {
          return yield* HttpServerResponse.json({ error: "Invalid app name" }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        const sub = Option.map(actor, (a) => a.sub);
        if (Option.isSome(sub)) {
          const allowed = yield* acl.canAccess(name, sub.value);
          if (!allowed) {
            return yield* HttpServerResponse.json(
              { error: `You do not have access to ${name}` },
              { status: 403 },
            );
          }
        }
        const view = yield* acl.getAcl(name);
        const members = yield* acl.listMembers(name);
        const admin = Option.isSome(sub) ? yield* acl.isAdmin(name, sub.value) : true;
        const superadmin = Option.isSome(sub) ? yield* acl.isSuperadmin(sub.value) : false;
        let cloudflareLinks: {
          readonly workerUrl: string;
          readonly d1DatabaseName: string;
          readonly d1Url: string | null;
          readonly r2BucketName: string | null;
          readonly r2Url: string | null;
        } | null = null;
        if (admin && options.cloudflareAccountId !== undefined && Option.isSome(registryOption)) {
          const appRow = yield* registryOption.value.get(name);
          if (Option.isSome(appRow)) {
            const accountId = options.cloudflareAccountId;
            const d1Id = appRow.value.d1DatabaseId;
            const r2Bucket = appRow.value.r2BucketName;
            cloudflareLinks = {
              workerUrl: `https://dash.cloudflare.com/${accountId}/workers/services/view/${encodeURIComponent(name)}/production`,
              d1DatabaseName: `${name}-data`,
              d1Url: d1Id === null
                ? null
                : `https://dash.cloudflare.com/${accountId}/workers/d1/databases/${encodeURIComponent(d1Id)}`,
              r2BucketName: r2Bucket,
              r2Url: r2Bucket === null
                ? null
                : `https://dash.cloudflare.com/${accountId}/r2/default/buckets/${encodeURIComponent(r2Bucket)}`,
            };
          }
        }
        const current = Option.getOrElse(view, () => ({
          app: name,
          visibility: "internal" as const,
          createdBy: null,
          createdByName: null,
          createdByEmail: null,
        }));
        return yield* HttpServerResponse.json({
          app: name,
          policyApp: (yield* acl.policyApp(name)) ?? null,
          visibility: current.visibility,
          createdBy: current.createdBy,
          createdByName: current.createdByName,
          createdByEmail: current.createdByEmail,
          members,
          caller: { sub: Option.getOrNull(sub), isAdmin: admin, isSuperadmin: superadmin },
          cloudflareLinks,
        });
      })));

      yield* router.add("PUT", "/apps/:name/acl/visibility", gated(Effect.gen(function*() {
        const params = yield* HttpRouter.params;
        const name = params.name;
        if (name === undefined || !dnsLabel.test(name)) {
          return yield* HttpServerResponse.json({ error: "Invalid app name" }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor)) {
          const admin = yield* acl.isAdmin(name, actor.value.sub);
          if (!admin) {
            return yield* HttpServerResponse.json(
              { error: `Only admins of ${name} can change visibility` },
              { status: 403 },
            );
          }
        }
        const request = yield* HttpServerRequest;
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(SetVisibilityInput)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return yield* HttpServerResponse.json(
            { error: "Expected { visibility: 'internal' | 'restricted' }", details: decoded.failure.message },
            { status: 400 },
          );
        }
        return yield* respond(acl.setVisibility(name, decoded.success.visibility));
      })));

      yield* router.add("POST", "/apps/:name/acl/members", gated(Effect.gen(function*() {
        const params = yield* HttpRouter.params;
        const name = params.name;
        if (name === undefined || !dnsLabel.test(name)) {
          return yield* HttpServerResponse.json({ error: "Invalid app name" }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor)) {
          const admin = yield* acl.isAdmin(name, actor.value.sub);
          if (!admin) {
            return yield* HttpServerResponse.json(
              { error: `Only admins of ${name} can add members` },
              { status: 403 },
            );
          }
        }
        const request = yield* HttpServerRequest;
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(AddMemberInput)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return yield* HttpServerResponse.json(
            { error: "Expected { sub, role: 'admin' | 'member' }", details: decoded.failure.message },
            { status: 400 },
          );
        }
        return yield* respond(
          acl.addMember(name, decoded.success.sub, decoded.success.role).pipe(
            Effect.tap(() => enqueueAccessSync(name)),
          ),
          201,
        );
      })));

      yield* router.add("DELETE", "/apps/:name/acl/members/:sub", gated(Effect.gen(function*() {
        const params = yield* HttpRouter.params;
        const name = params.name;
        const target = params.sub;
        if (name === undefined || !dnsLabel.test(name)) {
          return yield* HttpServerResponse.json({ error: "Invalid app name" }, { status: 400 });
        }
        if (target === undefined || target === "") {
          return yield* HttpServerResponse.json({ error: "Missing member sub" }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor)) {
          const admin = yield* acl.isAdmin(name, actor.value.sub);
          if (!admin) {
            return yield* HttpServerResponse.json(
              { error: `Only admins of ${name} can remove members` },
              { status: 403 },
            );
          }
        }
        const accounts = yield* acl.getUserAccounts(target);
        const revokeHandle = accounts.githubUsername ?? accounts.connectedGithubUsername;
        return yield* respond(
          acl.removeMember(name, target).pipe(
            Effect.tap(() => enqueueAccessSync(name, revokeHandle ? [revokeHandle] : undefined)),
            Effect.as({ removed: target }),
          ),
        );
      })));

      // Admin-triggered manual re-sync of GitHub repo + Cloudflare Worker access.
      yield* router.add("POST", "/apps/:name/acl/sync", gated(Effect.gen(function*() {
        const params = yield* HttpRouter.params;
        const name = params.name;
        if (name === undefined || !dnsLabel.test(name)) {
          return yield* HttpServerResponse.json({ error: "Invalid app name" }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor)) {
          const admin = yield* acl.isAdmin(name, actor.value.sub);
          if (!admin) {
            return yield* HttpServerResponse.json(
              { error: `Only admins of ${name} can sync access` },
              { status: 403 },
            );
          }
        }
        yield* enqueueAccessSync(name);
        return yield* HttpServerResponse.json({ app: name, queued: true }, { status: 202 });
      })));

      // Signed-in user's own developer account links (GitHub handle + optional CF email).
      yield* router.add("GET", "/me/accounts", gated(Effect.gen(function*() {
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isNone(actor)) {
          return yield* HttpServerResponse.json({ error: "Authentication required" }, { status: 401 });
        }
        const accounts = yield* acl.getUserAccounts(actor.value.sub);
        return yield* HttpServerResponse.json(accounts);
      })));

      yield* router.add("PUT", "/me/accounts", gated(Effect.gen(function*() {
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isNone(actor)) {
          return yield* HttpServerResponse.json({ error: "Authentication required" }, { status: 401 });
        }
        const request = yield* HttpServerRequest;
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(UpdateAccountsInput)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return yield* HttpServerResponse.json(
            { error: "Expected { githubUsername?: string | null, cloudflareEmail?: string | null }", details: decoded.failure.message },
            { status: 400 },
          );
        }
        return yield* respond(
          acl.updateUserAccounts(actor.value.sub, decoded.success).pipe(
            Effect.tap(({ user, previousGithubUsername, memberApps }) => {
              const revoked =
                previousGithubUsername !== null &&
                previousGithubUsername.toLowerCase() !== (user.githubUsername ?? "").toLowerCase()
                  ? [previousGithubUsername]
                  : undefined;
              return Effect.forEach(memberApps, (app) => enqueueAccessSync(app, revoked), { discard: true });
            }),
            Effect.map(({ user }) => user),
          ),
        );
      })));

      // Superadmin: update any user's linked developer accounts and re-sync their apps.
      yield* router.add("PUT", "/platform/users/:sub/accounts", gated(Effect.gen(function*() {
        const params = yield* HttpRouter.params;
        const target = params.sub;
        if (target === undefined || target === "") {
          return yield* HttpServerResponse.json({ error: "Missing user sub" }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor)) {
          const superadmin = yield* acl.isSuperadmin(actor.value.sub);
          if (!superadmin) {
            return yield* HttpServerResponse.json(
              { error: "Only superadmins can update another user's linked accounts" },
              { status: 403 },
            );
          }
        }
        const request = yield* HttpServerRequest;
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(UpdateAccountsInput)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return yield* HttpServerResponse.json(
            { error: "Expected { githubUsername?: string | null, cloudflareEmail?: string | null }", details: decoded.failure.message },
            { status: 400 },
          );
        }
        return yield* respond(
          acl.updateUserAccounts(target, decoded.success).pipe(
            Effect.tap(({ user, previousGithubUsername, memberApps }) => {
              const revoked =
                previousGithubUsername !== null &&
                previousGithubUsername.toLowerCase() !== (user.githubUsername ?? "").toLowerCase()
                  ? [previousGithubUsername]
                  : undefined;
              return Effect.forEach(memberApps, (app) => enqueueAccessSync(app, revoked), { discard: true });
            }),
            Effect.map(({ user }) => user),
          ),
        );
      })));

      yield* router.add("GET", "/apps/:name/acl/users", gated(Effect.gen(function*() {
        const { name } = yield* HttpRouter.params;
        if (name === undefined || !dnsLabel.test(name)) {
          return yield* HttpServerResponse.json({ error: "Invalid app name" }, { status: 400 });
        }
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor) && !(yield* acl.isAdmin(name, actor.value.sub))) {
          return yield* HttpServerResponse.json({ error: "App admin access is required" }, { status: 403 });
        }
        const request = yield* HttpServerRequest;
        const query = new URL(request.url, "http://localhost").searchParams.get("q")?.trim() ?? "";
        if (query.length > 200) {
          return yield* HttpServerResponse.json({ error: "Search must be at most 200 characters" }, { status: 400 });
        }
        const users = yield* acl.searchUsers(query);
        return yield* HttpServerResponse.json({ users });
      })));

      // Platform admin: list known users and their superadmin status (superadmin-only).
      yield* router.add("GET", "/platform/users", gated(Effect.gen(function*() {
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor)) {
          const superadmin = yield* acl.isSuperadmin(actor.value.sub);
          if (!superadmin) {
            return yield* HttpServerResponse.json(
              { error: "Only superadmins can list platform users" },
              { status: 403 },
            );
          }
        }
        const users = yield* acl.listUsers();
        return yield* HttpServerResponse.json({ users });
      })));

      // Superadmin bootstrap: the one route gated by isSuperadmin directly.
      yield* router.add("POST", "/platform/superadmins", gated(Effect.gen(function*() {
        const actor = yield* Effect.serviceOption(CurrentActor);
        if (Option.isSome(actor)) {
          const superadmin = yield* acl.isSuperadmin(actor.value.sub);
          if (!superadmin) {
            return yield* HttpServerResponse.json(
              { error: "Only superadmins can grant superadmin" },
              { status: 403 },
            );
          }
        }
        const request = yield* HttpServerRequest;
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(GrantSuperadminInput)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return yield* HttpServerResponse.json(
            { error: "Expected { sub }", details: decoded.failure.message },
            { status: 400 },
          );
        }
        yield* acl.grantSuperadmin(decoded.success.sub);
        return yield* HttpServerResponse.json({ granted: decoded.success.sub }, { status: 201 });
      })));
    })
  );
