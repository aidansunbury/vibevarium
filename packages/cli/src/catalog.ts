/**
 * First-class discovery & inspection commands: `apps`, `tools`, `connections`.
 *
 * Gives users a clear, human-readable view of every app, MCP tool, and OAuth
 * connection available to their signed-in account (with `--json` for scripts).
 */
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import { requireSession } from "./auth.ts";
import { controlPlaneUrl } from "./config.ts";
import { fetchLiveDirectory, type DirectoryTool } from "./discovery.ts";
import { formatTable, formatTimestamp, jsonFlag, printJson, truncate } from "./format.ts";
import { assignToolCommandNames } from "./mcp-cli.ts";
import { cliName } from "./name.ts";

const userError = (message: string, cause: unknown = message) =>
  new CliError.UserError({ cause, userMessage: message });

const authedGet = (path: string) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    let request = HttpClientRequest.get(`${controlPlaneUrl}${path}`);
    if (process.env.VIBEVARIUM_AUTH_MODE !== "none") {
      const session = yield* requireSession;
      request = HttpClientRequest.setHeader(
        request,
        "Authorization",
        `${session.tokenType} ${session.accessToken}`,
      );
    }
    const response = yield* client.execute(request).pipe(
      Effect.mapError((cause) => userError(`Could not reach control plane at ${controlPlaneUrl}: ${String(cause)}`, cause)),
    );
    const text = yield* response.text.pipe(
      Effect.mapError((cause) => userError(`Could not read ${path} response: ${String(cause)}`, cause)),
    );
    let json: unknown;
    try {
      json = text === "" ? undefined : JSON.parse(text);
    } catch {
      return yield* userError(`Control plane returned non-JSON (HTTP ${response.status}): ${text.slice(0, 200)}`);
    }
    if (response.status >= 400) {
      const detail =
        typeof json === "object" && json !== null && "error_description" in json
          ? String((json as { error_description: unknown }).error_description)
          : typeof json === "object" && json !== null && "error" in json
            ? String((json as { error: unknown }).error)
            : `HTTP ${response.status}`;
      return yield* userError(`Control plane error (GET ${path}): ${detail}`);
    }
    return json;
  });

const listAppsHandler = (json: boolean) =>
  Effect.gen(function* () {
    const directory = yield* fetchLiveDirectory;
    const toolCountByApp = new Map<string, number>();
    for (const tool of directory.tools) {
      toolCountByApp.set(tool.appName, (toolCountByApp.get(tool.appName) ?? 0) + 1);
    }

    const apps = directory.apps.map((app) => ({
      name: app.name,
      status: app.status ?? "unknown",
      toolCount: toolCountByApp.get(app.name) ?? app.toolCount ?? 0,
      visibility: app.visibility ?? "internal",
      url: app.siteUrl ?? app.url.replace(/\/mcp\/?$/, ""),
      mcpUrl: app.url,
      ...(app.previewOf ? { previewOf: app.previewOf, previewPr: app.previewPr } : {}),
    }));

    if (json) {
      yield* printJson({ controlPlaneUrl: directory.controlPlaneUrl, apps });
      return;
    }

    if (apps.length === 0) {
      yield* Console.log(`No connected apps found on ${directory.controlPlaneUrl}.`);
      return;
    }

    yield* Console.log(
      formatTable(
        ["APP", "STATUS", "TOOLS", "VISIBILITY", "URL"],
        apps.map((app) => [
          app.name,
          app.status,
          String(app.toolCount),
          app.visibility,
          app.url,
        ]),
      ),
    );
  });

const appsListSubcommand = Command.make("list", { json: jsonFlag }, ({ json }) =>
  listAppsHandler(json),
).pipe(Command.withDescription("List apps connected to your account"));

export const appsCommand = Command.make("apps", { json: jsonFlag }, ({ json }) =>
  listAppsHandler(json),
).pipe(
  Command.withSubcommands([appsListSubcommand]),
  Command.withDescription("List apps connected to your account"),
);

export const toolsCommand = Command.make(
  "tools",
  {
    app: Argument.optional(
      Argument.String("app").pipe(Argument.withDescription("Filter tools to a single app")),
    ),
    search: Flag.optional(
      Flag.String("search").pipe(Flag.withDescription("Filter tools by name or description")),
    ),
    json: jsonFlag,
  },
  ({ app, search, json }) =>
    Effect.gen(function* () {
      const directory = yield* fetchLiveDirectory;

      const byApp = new Map<string, Array<DirectoryTool>>();
      for (const tool of directory.tools) {
        const list = byApp.get(tool.appName) ?? [];
        list.push(tool);
        byApp.set(tool.appName, list);
      }

      const appFilter = Option.getOrUndefined(app);
      const searchNeedle = Option.getOrUndefined(search)?.trim().toLowerCase();

      const entries: Array<{
        readonly app: string;
        readonly name: string;
        readonly remoteName: string;
        readonly gatewayName: string;
        readonly command: string;
        readonly stale: boolean;
        readonly description: string;
      }> = [];

      for (const [appName, appTools] of [...byApp.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
        if (appFilter !== undefined && appName !== appFilter) continue;
        for (const { tool, commandName } of assignToolCommandNames(appTools)) {
          const description = tool.descriptor.description ?? "";
          if (
            searchNeedle !== undefined &&
            searchNeedle !== "" &&
            !`${appName} ${commandName} ${tool.remoteName} ${tool.gatewayName} ${description}`
              .toLowerCase()
              .includes(searchNeedle)
          ) {
            continue;
          }
          entries.push({
            app: appName,
            name: commandName,
            remoteName: tool.remoteName,
            gatewayName: tool.gatewayName,
            command: `${cliName} ${appName} ${commandName}`,
            stale: tool.stale === true,
            description,
          });
        }
      }

      if (json) {
        yield* printJson({ controlPlaneUrl: directory.controlPlaneUrl, tools: entries });
        return;
      }

      if (entries.length === 0) {
        if (appFilter !== undefined) {
          const knownApp = directory.apps.find((entry) => entry.name === appFilter);
          if (knownApp === undefined) {
            yield* Console.log(`No app named "${appFilter}" found. Run \`${cliName} apps\` to see available apps.`);
          } else {
            yield* Console.log(`App "${appFilter}" currently exposes 0 MCP tools.`);
          }
          return;
        }
        if (searchNeedle !== undefined && searchNeedle !== "") {
          yield* Console.log(`No tools matching "${searchNeedle}".`);
          return;
        }
        yield* Console.log(`No connected tools found on ${directory.controlPlaneUrl}.`);
        return;
      }

      yield* Console.log(
        formatTable(
          ["COMMAND", "STATUS", "DESCRIPTION"],
          entries.map((entry) => [
            entry.command,
            entry.stale ? "stale" : "ready",
            entry.description === "" ? "-" : truncate(entry.description, 72),
          ]),
        ),
      );
    }),
).pipe(Command.withDescription("List MCP tools exposed by your connected apps"));

interface ConnectionRecord {
  readonly id?: string;
  readonly connection_id?: string;
  readonly provider?: string;
  readonly status?: string;
  readonly provider_account?: { readonly label?: string; readonly id?: string };
  readonly providerAccountLabel?: string;
  readonly granted_scopes?: ReadonlyArray<string> | string;
  readonly grantedScopes?: ReadonlyArray<string> | string;
}

interface GrantRecord {
  readonly id?: string;
  readonly app_id?: string;
  readonly appId?: string;
  readonly provider?: string;
  readonly access?: string;
  readonly status?: string;
  readonly created_at?: string;
  readonly createdAt?: string;
}

const listConnectionsHandler = (json: boolean) =>
  Effect.gen(function* () {
    const payload = (yield* authedGet("/connections")) as { connections?: ReadonlyArray<ConnectionRecord> };
    const list = payload?.connections ?? [];
    if (json) {
      yield* printJson({ connections: list });
      return;
    }
    if (list.length === 0) {
      yield* Console.log("No third-party OAuth accounts connected.");
      return;
    }
    const formatScopes = (raw: ReadonlyArray<string> | string | undefined): string => {
      if (Array.isArray(raw)) return raw.length > 0 ? raw.join(", ") : "-";
      if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
      return "-";
    };
    yield* Console.log(
      formatTable(
        ["PROVIDER", "ACCOUNT", "STATUS", "SCOPES"],
        list.map((conn) => [
          conn.provider ?? "-",
          conn.provider_account?.label ?? conn.providerAccountLabel ?? "-",
          conn.status ?? "active",
          truncate(formatScopes(conn.granted_scopes ?? conn.grantedScopes), 48),
        ]),
      ),
    );
  });

const grantsSubcommand = Command.make("grants", { json: jsonFlag }, ({ json }) =>
  Effect.gen(function* () {
    const payload = (yield* authedGet("/grants")) as { grants?: ReadonlyArray<GrantRecord> };
    const list = payload?.grants ?? [];
    if (json) {
      yield* printJson({ grants: list });
      return;
    }
    if (list.length === 0) {
      yield* Console.log("No active app connection grants.");
      return;
    }
    yield* Console.log(
      formatTable(
        ["APP", "PROVIDER", "ACCESS", "STATUS", "CREATED"],
        list.map((grant) => [
          grant.app_id ?? grant.appId ?? "-",
          grant.provider ?? "-",
          grant.access ?? "-",
          grant.status ?? "active",
          formatTimestamp(grant.created_at ?? grant.createdAt),
        ]),
      ),
    );
  }),
).pipe(Command.withDescription("List app grants for your connected OAuth accounts"));

export const connectionsCommand = Command.make("connections", { json: jsonFlag }, ({ json }) =>
  listConnectionsHandler(json),
).pipe(
  Command.withSubcommands([grantsSubcommand]),
  Command.withDescription("List connected third-party OAuth accounts and app grants"),
);
