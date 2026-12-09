/**
 * Dynamic directory discovery for the Vibevarium CLI.
 *
 * Fetches the caller's ACL-filtered apps and MCP tool descriptors from the
 * control plane (`GET /directory`) and caches them locally in
 * `~/.config/vibevarium/directory.json` (mode 0600, scoped to the current
 * control-plane URL and logged-in user `sub`).
 */
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { type CachedSession, requireSession, trySession } from "./auth.ts";
import { controlPlaneUrl, directoryFile, directoryTtlMs, readJsonFile, writeJsonFile } from "./config.ts";
import { formatTable, jsonFlag, printJson } from "./format.ts";

export const ToolDescriptor = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  inputSchema: Schema.optional(Schema.Unknown),
  outputSchema: Schema.optional(Schema.Unknown),
});

export type ToolDescriptor = typeof ToolDescriptor.Type;

export const DirectoryTool = Schema.Struct({
  appName: Schema.String,
  remoteName: Schema.String,
  gatewayName: Schema.String,
  descriptor: ToolDescriptor,
  stale: Schema.optional(Schema.Boolean),
});

export type DirectoryTool = typeof DirectoryTool.Type;

export const DirectoryApp = Schema.Struct({
  name: Schema.String,
  url: Schema.String,
  siteUrl: Schema.optional(Schema.String),
  status: Schema.optional(Schema.String),
  visibility: Schema.optional(Schema.String),
  displayTitle: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  toolCount: Schema.optional(Schema.Number),
  previewOf: Schema.optional(Schema.NullOr(Schema.String)),
  previewPr: Schema.optional(Schema.NullOr(Schema.String)),
  lastError: Schema.optional(Schema.NullOr(Schema.String)),
});

export type DirectoryApp = typeof DirectoryApp.Type;

const DirectoryResponse = Schema.Struct({
  apps: Schema.Array(DirectoryApp),
  tools: Schema.Array(DirectoryTool),
});

export const DirectoryCache = Schema.Struct({
  version: Schema.Literal(1),
  fetchedAt: Schema.Number,
  controlPlaneUrl: Schema.String,
  subject: Schema.optional(Schema.String),
  apps: Schema.Array(DirectoryApp),
  tools: Schema.Array(DirectoryTool),
});

export type DirectoryCache = typeof DirectoryCache.Type;

const decodeDirectoryResponse = Schema.decodeUnknownEffect(DirectoryResponse);
const decodeDirectoryCache = Schema.decodeUnknownSync(DirectoryCache);

const userError = (message: string, cause: unknown = message) =>
  new CliError.UserError({ cause, userMessage: message });

export const emptyDirectory = (subject: string | undefined): DirectoryCache => ({
  version: 1,
  fetchedAt: 0,
  controlPlaneUrl,
  ...(subject === undefined ? {} : { subject }),
  apps: [],
  tools: [],
});

const readDirectoryCache = Effect.tryPromise({
  try: async (): Promise<DirectoryCache | undefined> => {
    const raw = await readJsonFile(directoryFile);
    return raw === undefined ? undefined : decodeDirectoryCache(raw);
  },
  catch: () => undefined,
}).pipe(Effect.catch(() => Effect.succeed(undefined)));

export const fetchDirectory = (session: Option.Option<CachedSession>) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const base = HttpClientRequest.get(`${controlPlaneUrl}/directory`);
    const request = Option.isSome(session)
      ? HttpClientRequest.setHeader(
          base,
          "Authorization",
          `${session.value.tokenType} ${session.value.accessToken}`,
        )
      : base;

    const response = yield* client.execute(request).pipe(
      Effect.mapError((cause) => userError(`Could not reach control plane at ${controlPlaneUrl}: ${String(cause)}`, cause)),
    );
    const text = yield* response.text.pipe(
      Effect.mapError((cause) => userError(`Could not read /directory response: ${String(cause)}`, cause)),
    );
    if (response.status >= 400) {
      return yield* userError(`Control plane /directory returned HTTP ${response.status}: ${text.slice(0, 200)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      return yield* userError(`Control plane /directory returned non-JSON: ${text.slice(0, 200)}`, cause);
    }
    const decoded = yield* decodeDirectoryResponse(parsed).pipe(
      Effect.mapError((cause) => userError(`Unexpected /directory payload: ${cause.message}`, cause)),
    );
    const subject = Option.isSome(session) ? session.value.subject : undefined;
    const cache: DirectoryCache = {
      version: 1,
      fetchedAt: Date.now(),
      controlPlaneUrl,
      ...(subject === undefined ? {} : { subject }),
      apps: decoded.apps,
      tools: decoded.tools,
    };
    yield* Effect.tryPromise({
      try: () => writeJsonFile(directoryFile, cache),
      catch: (cause) => userError(`Could not write ${directoryFile}: ${String(cause)}`, cause),
    });
    return cache;
  });

/** Fetch a fresh directory for explicit user-invoked commands (`apps`, `tools`, `sync`). */
export const fetchLiveDirectory = Effect.gen(function* () {
  const session =
    process.env.VIBEVARIUM_AUTH_MODE === "none"
      ? Option.none<CachedSession>()
      : Option.some(yield* requireSession);
  return yield* fetchDirectory(session);
});

/** Built-in subcommands that never need dynamically discovered app subcommands at startup. */
const BUILTIN_SUBCOMMANDS_NO_DISCOVERY = new Set([
  "login",
  "logout",
  "whoami",
  "apps",
  "tools",
  "connections",
  "sync",
  "upgrade",
  "control",
]);

/**
 * Determine whether this invocation needs dynamic app subcommands mounted at
 * startup. Built-in commands (`whoami`, `apps`, `tools`, `control`, etc.) and
 * `--version` skip network discovery so they stay fast and offline-safe.
 */
export const shouldSkipStartupDiscovery = (argv: ReadonlyArray<string>): boolean => {
  const firstPositional = argv.find((arg) => !arg.startsWith("-"));
  if (firstPositional !== undefined) {
    return BUILTIN_SUBCOMMANDS_NO_DISCOVERY.has(firstPositional);
  }
  return argv.includes("--version") || argv.includes("-v");
};

/**
 * Load the user's discovered apps/tools for CLI startup.
 * Uses the local cache when fresh for the same control plane + user; otherwise
 * refreshes from `GET /directory` when authenticated (or in `VIBEVARIUM_AUTH_MODE=none`).
 * Never fails CLI startup so built-in commands and `--help` remain usable even
 * when offline or logged out.
 */
export const loadDirectory = Effect.gen(function* () {
  if (shouldSkipStartupDiscovery(process.argv.slice(2))) {
    return emptyDirectory(undefined);
  }

  const session = yield* trySession;
  const unauthenticatedMode = process.env.VIBEVARIUM_AUTH_MODE === "none";
  const subject = Option.isSome(session) ? session.value.subject : undefined;

  if (Option.isNone(session) && !unauthenticatedMode) {
    return emptyDirectory(undefined);
  }

  const cached = yield* readDirectoryCache;
  const matchesCurrentUser =
    cached !== undefined &&
    cached.controlPlaneUrl === controlPlaneUrl &&
    cached.subject === subject;

  if (matchesCurrentUser && directoryTtlMs > 0 && Date.now() - cached.fetchedAt < directoryTtlMs) {
    return cached;
  }

  const fetched = yield* fetchDirectory(session).pipe(
    Effect.timeoutOption("5 seconds"),
    Effect.catch(() => Effect.succeed(Option.none<DirectoryCache>())),
  );

  if (Option.isSome(fetched)) {
    return fetched.value;
  }
  if (matchesCurrentUser) {
    process.stderr.write(
      `Warning: could not refresh directory from ${controlPlaneUrl}; using cached apps.\n`,
    );
    return cached;
  }
  return emptyDirectory(subject);
});

export const syncCommand = Command.make("sync", { json: jsonFlag }, ({ json }) =>
  Effect.gen(function* () {
    const directory = yield* fetchLiveDirectory;
    const appSummaries = directory.apps.map((app) => ({
      name: app.name,
      status: app.status ?? "unknown",
      toolCount: directory.tools.filter((tool) => tool.appName === app.name).length,
    }));
    const summary = {
      controlPlaneUrl: directory.controlPlaneUrl,
      apps: appSummaries,
      toolCount: directory.tools.length,
    };
    if (json) {
      yield* printJson(summary);
      return;
    }
    const appNoun = appSummaries.length === 1 ? "app" : "apps";
    const toolNoun = directory.tools.length === 1 ? "tool" : "tools";
    yield* Console.log(
      `Synced ${appSummaries.length} ${appNoun} and ${directory.tools.length} ${toolNoun} from ${directory.controlPlaneUrl}.`,
    );
    if (appSummaries.length > 0) {
      yield* Console.log(
        `\n${formatTable(
          ["APP", "STATUS", "TOOLS"],
          appSummaries.map((app) => [app.name, app.status, String(app.toolCount)]),
        )}`,
      );
    }
  }),
).pipe(Command.withDescription("Refresh the local cache of connected apps and tools"));
