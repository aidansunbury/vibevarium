import * as Command from "effect/cli/Command";
import * as Effect from "effect/Effect";
import { authCommands } from "./auth.ts";
import { control } from "./control.ts";
import { loadDirectory, syncCommand } from "./discovery.ts";
import { buildAppCommands } from "./mcp-cli.ts";
import { cliName } from "./name.ts";

/**
 * Dynamically assembled platform CLI.
 *
 * Fetches (and caches) the logged-in user's ACL-filtered apps and MCP tool
 * descriptors from the control plane (`GET /directory`), derives one subcommand
 * tree per app from each tool's JSON Schema, and invokes tools through `/mcp`
 * with the user's SSO bearer token — no app code is bundled into the binary.
 */
export const dynamicPlatform = Effect.gen(function* () {
  const directory = yield* loadDirectory;
  const appCommands = buildAppCommands(directory.tools);
  return Command.make(cliName).pipe(
    Command.withSubcommands([...authCommands, syncCommand, control, ...appCommands]),
    Command.withDescription("One SSO login for every dynamically discovered Vibevarium app"),
  );
});
