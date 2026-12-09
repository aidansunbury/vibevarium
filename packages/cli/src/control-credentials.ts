import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as CliError from "effect/cli/CliError";
import * as Effect from "effect/Effect";
import type * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  appNameArg,
  controlRequest,
  jsonDecodeError,
  parseJsonObject,
  printJson,
  userError,
} from "./control-shared.ts";

const CreateServiceAccount = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty()),
  slug: Schema.optional(Schema.String),
  initialRole: Schema.optional(Schema.Literals(["admin", "member"])),
  appRoles: Schema.optional(Schema.Array(Schema.String)),
});

const CreateKey = Schema.Struct({
  name: Schema.String.check(Schema.isNonEmpty()),
  appScopeMode: Schema.optional(Schema.Literals(["all", "selected"])),
  allowedApps: Schema.optional(Schema.Array(Schema.String)),
  permissionCaps: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  appPermissionCaps: Schema.optional(
    Schema.NullOr(Schema.Record(Schema.String, Schema.Array(Schema.String))),
  ),
  allowControlPlane: Schema.optional(Schema.Boolean),
  expiresAt: Schema.optional(Schema.NullOr(Schema.String)),
});

const jsonFlag = (description: string) =>
  Flag.optional(Flag.String("json")).pipe(Flag.withDescription(description));

const mergeBody = Effect.fnUntraced(function* (
  name: string,
  raw: Option.Option<string>,
  schema: Schema.Decoder<Record<string, unknown>, unknown>,
) {
  if (Option.isNone(raw)) return { name };
  const extra = yield* parseJsonObject(raw.value, "--json");
  if (extra["name"] !== undefined) {
    return yield* userError("Do not include name in --json; pass the required <name> positional argument instead");
  }
  const decoded = yield* Schema.decodeUnknownEffect(schema)({ name, ...extra }).pipe(
    Effect.mapError(jsonDecodeError("credential payload")),
  );
  return decoded;
});

const serviceAccountsList = Command.make("list", { app: appNameArg }, ({ app }) =>
  Effect.gen(function* () {
    const json = yield* controlRequest("GET", `/apps/${encodeURIComponent(app)}/service-accounts`);
    yield* printJson(json);
  }),
).pipe(Command.withDescription("List app-scoped service accounts"));

const serviceAccountsCreate = Command.make(
  "create",
  {
    app: appNameArg,
    name: Argument.String("name").pipe(Argument.withDescription("Human-readable service account name")),
    json: jsonFlag("Optional CreateServiceAccountBody fields: slug, initialRole, and appRoles"),
  },
  ({ app, name, json }) =>
    Effect.gen(function* () {
      const body = yield* mergeBody(name, json, CreateServiceAccount);
      const result = yield* controlRequest(
        "POST",
        `/apps/${encodeURIComponent(app)}/service-accounts`,
        body,
      );
      yield* printJson(result);
    }),
).pipe(Command.withDescription("Create an app service account; use --json for slug/role options"));

const serviceAccountsDelete = Command.make(
  "delete",
  {
    app: appNameArg,
    id: Argument.String("id").pipe(Argument.withDescription("Service account id (not its svc: subject)")),
  },
  ({ app, id }) =>
    Effect.gen(function* () {
      const json = yield* controlRequest(
        "DELETE",
        `/apps/${encodeURIComponent(app)}/service-accounts/${encodeURIComponent(id)}`,
      );
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Delete an app service account and revoke its keys"));

export const serviceAccounts = Command.make("service-accounts").pipe(
  Command.withSubcommands([serviceAccountsList, serviceAccountsCreate, serviceAccountsDelete]),
  Command.withDescription("List, create, and delete app-scoped service accounts"),
);

const serviceAccountIdArg = Argument.String("serviceAccountId").pipe(
  Argument.withDescription("Service account id returned by list/create"),
);

const keysList = Command.make("list", { id: serviceAccountIdArg }, ({ id }) =>
  Effect.gen(function* () {
    const json = yield* controlRequest("GET", `/service-accounts/${encodeURIComponent(id)}/keys`);
    yield* printJson(json);
  }),
).pipe(Command.withDescription("List service-account API key metadata (plaintext keys are not returned)"));

const keysCreate = Command.make(
  "create",
  {
    id: serviceAccountIdArg,
    name: Argument.String("name").pipe(Argument.withDescription("Human-readable key name")),
    json: jsonFlag(
      "Optional CreateKeyBody fields: appScopeMode, allowedApps, permissionCaps, appPermissionCaps, expiresAt",
    ),
  },
  ({ id, name, json }) =>
    Effect.gen(function* () {
      const body = yield* mergeBody(name, json, CreateKey);
      const result = yield* controlRequest(
        "POST",
        `/service-accounts/${encodeURIComponent(id)}/keys`,
        body,
      );
      // Creation returns the plaintext key by design; print only the API response.
      yield* printJson(result);
    }),
).pipe(
  Command.withDescription("Create a service-account API key; save the plaintext key returned once by the API"),
  Command.withExamples([{
    command: "control credentials service-account-keys create svc-id deploy --json '{\"permissionCaps\":[\"tickets:read\"]}'",
    description: "Create a key limited to tickets:read",
  }]),
);

const keysRevoke = Command.make(
  "revoke",
  {
    id: serviceAccountIdArg,
    keyId: Argument.String("keyId").pipe(Argument.withDescription("Key id returned by list/create")),
  },
  ({ id, keyId }) =>
    Effect.gen(function* () {
      const json = yield* controlRequest(
        "DELETE",
        `/service-accounts/${encodeURIComponent(id)}/keys/${encodeURIComponent(keyId)}`,
      );
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Revoke a service-account API key"));

const serviceAccountKeys = Command.make("service-account-keys").pipe(
  Command.withSubcommands([keysList, keysCreate, keysRevoke]),
  Command.withDescription("List, create, and revoke service-account API keys"),
);

const tokensList = Command.make("list", {}, () =>
  Effect.gen(function* () {
    const json = yield* controlRequest("GET", "/me/tokens");
    yield* printJson(json);
  }),
).pipe(Command.withDescription("List your personal access token metadata"));

const tokensCreate = Command.make(
  "create",
  {
    name: Argument.String("name").pipe(Argument.withDescription("Human-readable token name")),
    json: jsonFlag(
      "Optional CreateKeyBody fields: appScopeMode, allowedApps, permissionCaps, appPermissionCaps, allowControlPlane, expiresAt",
    ),
  },
  ({ name, json }) =>
    Effect.gen(function* () {
      const body = yield* mergeBody(name, json, CreateKey);
      const result = yield* controlRequest("POST", "/me/tokens", body);
      // The plaintext PAT appears only in this API response; do not write it elsewhere.
      yield* printJson(result);
    }),
).pipe(
  Command.withDescription("Create your personal access token; save the plaintext token returned once by the API"),
  Command.withExamples([{
    command: "control credentials tokens create automation --json '{\"allowControlPlane\":true}'",
    description: "Mint a token suitable for VIBEVARIUM_TOKEN control-plane access",
  }]),
);

const tokensRevoke = Command.make(
  "revoke",
  { keyId: Argument.String("keyId").pipe(Argument.withDescription("Token id returned by list/create")) },
  ({ keyId }) =>
    Effect.gen(function* () {
      const json = yield* controlRequest("DELETE", `/me/tokens/${encodeURIComponent(keyId)}`);
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Revoke one of your personal access tokens"));

const tokens = Command.make("tokens").pipe(
  Command.withSubcommands([tokensList, tokensCreate, tokensRevoke]),
  Command.withDescription("Manage your personal access tokens (plaintext is returned only on create)"),
);

const credentialsCommand = Command.make("credentials").pipe(
  Command.withSubcommands([serviceAccounts, serviceAccountKeys, tokens]),
  Command.withDescription("App service accounts, service-account keys, and personal access tokens"),
);
// The heterogeneous subcommand union widens HttpClient to unknown; every leaf
// command above uses the same controlRequest service, so narrow it here.
export const credentials = credentialsCommand as Command.Command<
  "credentials",
  {},
  {},
  CliError.UserError,
  HttpClient.HttpClient
>;
