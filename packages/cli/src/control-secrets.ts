import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { appNameArg, controlRequest, printJson, userError } from "./control-shared.ts";

const secretReference = /^[a-z0-9][a-z0-9/_-]*$/;
const readSecretStdin = Effect.tryPromise({
  try: async () => {
    const chunks: Array<Buffer> = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks).toString("utf8");
  },
  catch: (cause) => userError(`Could not read secret from stdin: ${String(cause)}`, cause),
});
const referenceArg = Argument.String("reference").pipe(
  Argument.withSchema(Schema.String.check(Schema.isPattern(secretReference))),
  Argument.withDescription("Lowercase secret path (letters, digits, /, _, and -)"),
);

const list = Command.make("list", { app: appNameArg }, ({ app }) =>
  Effect.gen(function* () {
    const json = yield* controlRequest("GET", `/secrets?app=${encodeURIComponent(app)}`);
    yield* printJson(json);
  }),
).pipe(Command.withDescription("List app Worker secret metadata (secret values are never returned)"));

const set = Command.make(
  "set",
  { app: appNameArg, reference: referenceArg },
  ({ app, reference }) =>
    Effect.gen(function* () {
      const value = yield* readSecretStdin;
      if (value.length === 0) {
        yield* userError(
          "Secret value is empty. Pipe the value on stdin, e.g. `printf %s \"$VALUE\" | vibevarium control secrets set my-app api/token`.",
        );
        return;
      }
      // Do not log or include this value in errors; only the API response is printed.
      const json = yield* controlRequest("PUT", "/secrets", { app, reference, value });
      yield* printJson(json);
    }),
).pipe(
  Command.withDescription("Set an app Worker secret; the value must be supplied on stdin, never as a flag"),
  Command.withExamples([{
    command: "printf %s \"$VALUE\" | vibevarium control secrets set my-app api/token",
    description: "Set api/token without exposing its value in argv or shell history",
  }]),
);

const remove = Command.make(
  "delete",
  { app: appNameArg, reference: referenceArg },
  ({ app, reference }) =>
    Effect.gen(function* () {
      const json = yield* controlRequest("DELETE", "/secrets", { app, reference });
      yield* printJson(json);
    }),
).pipe(Command.withDescription("Delete an app Worker secret by reference"));

export const secrets = Command.make("secrets").pipe(
  Command.withSubcommands([list, set, remove]),
  Command.withDescription("Manage app Worker secrets (list/set/delete; set reads the secret value from stdin)"),
);
