import * as CliError from "effect/cli/CliError";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  appNameArg,
  controlRequest,
  jsonDecodeError,
  parseJson,
  printJson,
} from "./control-shared.ts";

const appPath = (app: string) => `/apps/${encodeURIComponent(app)}`;
const subjectArg = Argument.String("sub").pipe(
  Argument.withDescription("User subject (sub) or service-account principal (svc:<slug>)"),
);

const get = Command.make("get", { app: appNameArg }, ({ app }) =>
  Effect.gen(function* () {
    const json = yield* controlRequest("GET", `${appPath(app)}/acl`);
    yield* printJson(json);
  }),
).pipe(Command.withDescription("Read app visibility, members, RBAC manifest, public paths, and caller access"));

const visibility = Command.make(
  "visibility",
  {
    app: appNameArg,
    visibility: Argument.Literals("visibility", ["internal", "restricted"]).pipe(
      Argument.withDescription("internal: every platform user; restricted: members only"),
    ),
  },
  ({ app, visibility: value }) =>
    Effect.gen(function* () {
      const json = yield* controlRequest("PUT", `${appPath(app)}/acl/visibility`, { visibility: value });
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Set app visibility to internal or restricted (app admin only)"));

const memberAdd = Command.make(
  "add",
  {
    app: appNameArg,
    sub: subjectArg,
    role: Flag.Literals("role", ["admin", "member"]).pipe(
      Flag.withDefault("member"),
      Flag.withDescription("Base app role (default member)"),
    ),
  },
  ({ app, sub, role }) =>
    Effect.gen(function* () {
      const json = yield* controlRequest("POST", `${appPath(app)}/acl/members`, { sub, role });
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Add an app member and queue external access synchronization"));

const memberRemove = Command.make(
  "remove",
  { app: appNameArg, sub: subjectArg },
  ({ app, sub }) =>
    Effect.gen(function* () {
      const json = yield* controlRequest(
        "DELETE",
        `${appPath(app)}/acl/members/${encodeURIComponent(sub)}`,
      );
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Remove an app member and queue revocation of external access"));

const memberRoles = Command.make(
  "roles",
  {
    app: appNameArg,
    sub: subjectArg,
    json: Flag.String("json").pipe(
      Flag.withDescription("JSON array of app-defined role names, e.g. '[\"support\",\"billing\"]' (use [] to clear)"),
    ),
  },
  ({ app, sub, json: raw }) =>
    Effect.gen(function* () {
      const parsed = yield* parseJson(raw, "--json");
      const decoded = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.String))(parsed).pipe(
        Effect.mapError(jsonDecodeError("role list; expected a JSON array of strings")),
      );
      const json = yield* controlRequest(
        "PUT",
        `${appPath(app)}/acl/members/${encodeURIComponent(sub)}/roles`,
        { roles: decoded },
      );
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Assign custom RBAC roles to an app member or service account"));

const members = Command.make("members").pipe(
  Command.withSubcommands([memberAdd, memberRemove, memberRoles]),
  Command.withDescription("Manage app membership and custom member roles"),
);

const AuthzManifest = Schema.Struct({
  roles: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  defaultInternalRole: Schema.optional(Schema.NullOr(Schema.String)),
  platformRoleMap: Schema.optional(Schema.Struct({
    admin: Schema.optional(Schema.String),
    member: Schema.optional(Schema.String),
  })),
});

const manifest = Command.make(
  "manifest",
  {
    app: appNameArg,
    json: Flag.String("json").pipe(
      Flag.withDescription("Complete authz manifest JSON: roles, optional defaultInternalRole and platformRoleMap"),
    ),
  },
  ({ app, json: raw }) =>
    Effect.gen(function* () {
      const parsed = yield* parseJson(raw, "--json");
      const decoded = yield* Schema.decodeUnknownEffect(AuthzManifest)(parsed).pipe(
        Effect.mapError(jsonDecodeError("authz manifest")),
      );
      const json = yield* controlRequest("PUT", `${appPath(app)}/authz/manifest`, decoded);
      yield* printJson(json);
    }),
).pipe(
  Command.withDescription("Replace the app RBAC roles/permissions manifest (app admin only)"),
  Command.withExamples([{
    command: "control acl authz manifest my-app --json '{\"roles\":{\"support\":[\"tickets:read\"]}}'",
    description: "Declare a support role with tickets:read permission",
  }]),
);

const authz = Command.make("authz").pipe(
  Command.withSubcommands([manifest]),
  Command.withDescription("Manage the app-defined RBAC authorization manifest"),
);

const publicPathsList = Command.make("list", { app: appNameArg }, ({ app }) =>
  Effect.gen(function* () {
    const json = yield* controlRequest("GET", `${appPath(app)}/public-paths`);
    yield* printJson(json);
  }),
).pipe(Command.withDescription("List unauthenticated public path exceptions for an app"));

const publicPathsAdd = Command.make(
  "add",
  {
    app: appNameArg,
    pathPattern: Argument.String("path").pipe(
      Argument.withDescription("Public path pattern, e.g. /health or /webhooks/*"),
    ),
    method: Flag.optional(Flag.Literals("method", ["*", "GET", "POST", "PUT", "PATCH", "DELETE"])).pipe(
      Flag.withDescription("HTTP method to expose (default *)"),
    ),
  },
  ({ app, pathPattern, method }) =>
    Effect.gen(function* () {
      const json = yield* controlRequest("POST", `${appPath(app)}/public-paths`, {
        pathPattern,
        ...(Option.isSome(method) ? { method: method.value } : {}),
      });
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Allow unauthenticated access to an app path (app admin only)"));

const publicPathsDelete = Command.make(
  "delete",
  {
    app: appNameArg,
    id: Argument.String("id").pipe(Argument.withDescription("Public path id returned by list/add")),
  },
  ({ app, id }) =>
    Effect.gen(function* () {
      const json = yield* controlRequest(
        "DELETE",
        `${appPath(app)}/public-paths/${encodeURIComponent(id)}`,
      );
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Remove an unauthenticated public path exception"));

const publicPaths = Command.make("public-paths").pipe(
  Command.withSubcommands([publicPathsList, publicPathsAdd, publicPathsDelete]),
  Command.withDescription("List, add, and remove app public path exceptions"),
);

const sync = Command.make("sync", { app: appNameArg }, ({ app }) =>
  Effect.gen(function* () {
    const json = yield* controlRequest("POST", `${appPath(app)}/acl/sync`);
    yield* printJson(json);
  }),
).pipe(Command.withDescription("Queue a fresh GitHub access synchronization for an app"));

const users = Command.make(
  "users",
  {
    app: appNameArg,
    query: Argument.String("query").pipe(Argument.withDescription("Name, email, or subject search text")),
  },
  ({ app, query }) =>
    Effect.gen(function* () {
      const json = yield* controlRequest(
        "GET",
        `${appPath(app)}/acl/users?q=${encodeURIComponent(query)}`,
      );
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Search users eligible to add to an app (app admin only)"));
export const acl: Command.Command<"acl", {}, {}, CliError.UserError, HttpClient.HttpClient> =
  Command.make("acl").pipe(
  Command.withSubcommands([get, visibility, members, authz, publicPaths, sync, users]),
  Command.withDescription("App-scoped access control: visibility, members, RBAC, public paths, and access sync"),
);
