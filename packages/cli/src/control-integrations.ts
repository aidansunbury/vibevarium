import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { appNameArg, appNameFlag, controlRequest, printJson } from "./control-shared.ts";

const integrationArg = Argument.String("integration").pipe(
  Argument.withDescription("Shared integration name"),
);

const definitions = Command.make("definitions", {}, () =>
  Effect.gen(function* () {
    const json = yield* controlRequest("GET", "/integrations");
    yield* printJson(json);
  }),
).pipe(Command.withDescription("List configured shared integration definitions"));

const grantsList = Command.make(
  "list",
  {
    app: Flag.optional(appNameFlag()).pipe(Flag.withDescription("Show only this app's grants")),
  },
  ({ app }) =>
    Effect.gen(function* () {
      const query = Option.isSome(app) ? `?app=${encodeURIComponent(app.value)}` : "";
      const json = yield* controlRequest("GET", `/integrations/grants${query}`);
      yield* printJson(json);
    }),
).pipe(Command.withDescription("List app-to-shared-integration grants (--app for non-superadmins)"));

const grant = Command.make(
  "grant",
  { integration: integrationArg, app: appNameArg },
  ({ integration, app }) =>
    Effect.gen(function* () {
      const json = yield* controlRequest(
        "POST",
        `/integrations/${encodeURIComponent(integration)}/grants`,
        { app },
      );
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Grant an app access to a shared integration"));

const revoke = Command.make(
  "revoke",
  { integration: integrationArg, app: appNameArg },
  ({ integration, app }) =>
    Effect.gen(function* () {
      const json = yield* controlRequest(
        "DELETE",
        `/integrations/${encodeURIComponent(integration)}/grants/${encodeURIComponent(app)}`,
      );
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Revoke an app's access to a shared integration"));

const grants = Command.make("grants").pipe(
  Command.withSubcommands([grantsList, grant, revoke]),
  Command.withDescription("List, grant, and revoke shared integration access"),
);

const audit = Command.make(
  "audit",
  {
    integration: integrationArg,
    limit: Flag.optional(Flag.Int("limit")).pipe(
      Flag.withDescription("Maximum number of audit entries (default 50)"),
    ),
  },
  ({ integration, limit }) =>
    Effect.gen(function* () {
      const query = Option.isSome(limit) ? `?limit=${encodeURIComponent(String(limit.value))}` : "";
      const json = yield* controlRequest(
        "GET",
        `/integrations/${encodeURIComponent(integration)}/audit${query}`,
      );
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Read proxy audit history for a shared integration"));

export const integrations = Command.make("integrations").pipe(
  Command.withSubcommands([definitions, grants, audit]),
  Command.withDescription("Read shared integrations and manage app grants"),
);
