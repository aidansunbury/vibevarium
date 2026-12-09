/**
 * Schema-driven CLI builder for dynamically discovered MCP tools.
 *
 * Converts cached MCP tool descriptors (JSON Schemas from `GET /directory`)
 * into `effect/cli` subcommands and flags, and executes invocations through
 * the control plane's meta-MCP endpoint (`/mcp`) with the user's SSO bearer.
 */
import { PlatformMcpProtocol } from "@vibevarium/auth/mcp";
import { McpClient, McpSchema } from "effect/ai";
import type * as McpClientError from "effect/ai/McpClientError";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import { requireSession } from "./auth.ts";
import { controlPlaneUrl } from "./config.ts";
import type { DirectoryTool } from "./discovery.ts";
import { cliVersion } from "./version.ts";

export const RESERVED_TOP_LEVEL = new Set([
  "control",
  "login",
  "logout",
  "whoami",
  "apps",
  "tools",
  "connections",
  "sync",
  "upgrade",
]);

const userError = (message: string, cause: unknown = message) =>
  new CliError.UserError({ cause, userMessage: message });

/** Convert `CamelCase`, `snake_case`, or `dotted.name` to a CLI-friendly kebab-case name. */
export const toKebab = (name: string): string =>
  name
    .replace(/[._/\s]+/g, "-")
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase()
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

/** Deterministically map each tool in an app to its CLI subcommand name. */
export const assignToolCommandNames = (
  appTools: ReadonlyArray<DirectoryTool>,
): ReadonlyArray<{ readonly tool: DirectoryTool; readonly commandName: string }> => {
  const usedNames = new Set<string>();
  return appTools.map((tool) => {
    const base = toKebab(tool.remoteName) || tool.remoteName;
    let name = base;
    let suffix = 2;
    while (usedNames.has(name)) {
      name = `${base}-${suffix++}`;
    }
    usedNames.add(name);
    return { tool, commandName: name };
  });
};

interface JsonSchemaObject {
  readonly type?: string | ReadonlyArray<string> | undefined;
  readonly description?: string | undefined;
  readonly properties?: Readonly<Record<string, JsonSchemaObject>> | undefined;
  readonly required?: ReadonlyArray<string> | undefined;
  readonly additionalProperties?: boolean | JsonSchemaObject | undefined;
  readonly anyOf?: ReadonlyArray<JsonSchemaObject> | undefined;
  readonly oneOf?: ReadonlyArray<JsonSchemaObject> | undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asSchemaObject = (value: unknown): JsonSchemaObject =>
  isRecord(value) ? value : {};

type FlagKind = "string" | "integer" | "number" | "boolean" | "json";

const inferFlagKind = (schema: JsonSchemaObject): FlagKind => {
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants !== undefined && variants.length > 0) {
    const nonNull = variants.filter((variant) => variant.type !== "null");
    if (nonNull.length === 1) {
      return inferFlagKind(nonNull[0]);
    }
    return "json";
  }
  const type = Array.isArray(schema.type)
    ? schema.type.find((entry) => entry !== "null")
    : schema.type;
  switch (type) {
    case "string":
      return "string";
    case "integer":
      return "integer";
    case "number":
      return "number";
    case "boolean":
      return "boolean";
    default:
      return "json";
  }
};

interface FlagSpec {
  readonly key: string;
  readonly flagName: string;
  readonly kind: FlagKind;
  readonly targetPath: readonly [string] | readonly ["input", string];
}

const makeFlagForKind = (
  flagName: string,
  kind: FlagKind,
  description: string | undefined,
): Flag.Flag<Option.Option<unknown>> => {
  const base: Flag.Flag<unknown> =
    kind === "integer"
      ? Flag.Int(flagName)
      : kind === "number"
        ? Flag.Finite(flagName)
        : kind === "boolean"
          ? Flag.Boolean(flagName)
          : Flag.String(flagName);
  const optional = Flag.optional(base);
  const fullDescription =
    kind === "json"
      ? description
        ? `${description} (JSON)`
        : "JSON value"
      : description;
  return fullDescription !== undefined
    ? optional.pipe(Flag.withDescription(fullDescription))
    : optional;
};

const parseJsonValue = (raw: string, label: string): Effect.Effect<unknown, CliError.UserError> =>
  Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: (cause) => userError(`Invalid JSON for ${label}: ${cause instanceof Error ? cause.message : String(cause)}`, cause),
  });

const callMcpTool = (
  record: DirectoryTool,
  args: Readonly<Record<string, unknown>>,
) =>
  Effect.gen(function* () {
    const headers: Record<string, string> = {};
    if (process.env.VIBEVARIUM_AUTH_MODE !== "none") {
      const session = yield* requireSession;
      headers["authorization"] = `${session.tokenType} ${session.accessToken}`;
    }
    const httpClient = yield* HttpClient.HttpClient;
    const result = yield* Effect.gen(function* () {
      const client = yield* McpClient.McpClient;
      const tool = new McpSchema.Tool({
        name: record.gatewayName,
        ...(record.descriptor.description === undefined ? {} : { description: record.descriptor.description }),
        inputSchema: isRecord(record.descriptor.inputSchema)
          ? record.descriptor.inputSchema
          : { type: "object", properties: {} },
      });
      return yield* client.callTool({ tool, arguments: args });
    }).pipe(
      Effect.provide(
        McpClient.layerHttp({
          name: "vibevarium-cli",
          version: cliVersion,
          url: `${controlPlaneUrl}/mcp`,
          protocol: PlatformMcpProtocol,
          headers,
        }),
      ),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.scoped,
      Effect.mapError((error: McpClientError.McpClientError) =>
        userError(`MCP tool call ${record.gatewayName} failed: ${error.message}`, error),
      ),
    );

    const textOutput = result.content
      .filter((block): block is { readonly type: "text"; readonly text: string } => block.type === "text")
      .map((block) => block.text)
      .join("\n");

    if (result.isError === true) {
      const detail =
        result.structuredContent !== undefined
          ? JSON.stringify(result.structuredContent, null, 2)
          : textOutput || `Tool ${record.gatewayName} returned an error`;
      return yield* userError(detail);
    }

    if (result.structuredContent !== undefined) {
      return yield* Console.log(JSON.stringify(result.structuredContent, null, 2));
    }

    if (textOutput !== "") {
      try {
        const parsed = JSON.parse(textOutput) as unknown;
        return yield* Console.log(JSON.stringify(parsed, null, 2));
      } catch {
        return yield* Console.log(textOutput);
      }
    }
    return undefined;
  });

export const buildToolCommand = (record: DirectoryTool, subcommandName: string) => {
  const schema = asSchemaObject(record.descriptor.inputSchema);
  const properties = schema.properties ?? {};
  const requiredTop = new Set(schema.required ?? []);

  const flags: Record<string, Flag.Flag<Option.Option<unknown>>> = {
    json: Flag.optional(Flag.String("json")).pipe(
      Flag.withDescription("Raw JSON arguments object (merged with individual flags)"),
    ),
  };
  const usedFlagNames = new Set<string>(["json"]);
  const specs: Array<FlagSpec> = [];

  for (const [propName, propSchema] of Object.entries(properties)) {
    const baseName = toKebab(propName) || propName;
    const flagName = usedFlagNames.has(baseName) ? `arg-${baseName}` : baseName;
    usedFlagNames.add(flagName);
    const kind = inferFlagKind(asSchemaObject(propSchema));
    const description = propSchema?.description;
    flags[flagName] = makeFlagForKind(flagName, kind, description);
    specs.push({ key: flagName, flagName, kind, targetPath: [propName] });
  }

  // Ergonomic hoisting for Alchemy Domain MCP commands, which wrap command
  // fields under a required `input` object (e.g. `{ target?, input: { title, reporter } }`).
  const inputSchema = properties["input"] !== undefined ? asSchemaObject(properties["input"]) : undefined;
  const inputProps = inputSchema?.type === "object" ? (inputSchema.properties ?? {}) : undefined;
  const requiredInputProps = new Set(inputSchema?.required ?? []);
  const autoEmptyInput =
    inputSchema?.type === "object" &&
    requiredTop.has("input") &&
    Object.keys(inputProps ?? {}).length === 0;

  if (inputProps !== undefined) {
    for (const [subName, subSchema] of Object.entries(inputProps)) {
      const flagName = toKebab(subName) || subName;
      if (usedFlagNames.has(flagName)) continue;
      usedFlagNames.add(flagName);
      const kind = inferFlagKind(asSchemaObject(subSchema));
      flags[flagName] = makeFlagForKind(flagName, kind, subSchema?.description);
      specs.push({ key: flagName, flagName, kind, targetPath: ["input", subName] });
    }
  }

  const command = Command.make(subcommandName, flags, (parsedFlags) =>
    Effect.gen(function* () {
      const args: Record<string, unknown> = {};

      const rawJson = parsedFlags["json"];
      if (Option.isSome(rawJson) && typeof rawJson.value === "string") {
        const parsed = yield* parseJsonValue(rawJson.value, "--json");
        if (!isRecord(parsed)) {
          return yield* userError("--json must be a JSON object");
        }
        Object.assign(args, parsed);
      }

      for (const spec of specs) {
        const opt = parsedFlags[spec.key];
        if (Option.isNone(opt)) continue;
        const value =
          spec.kind === "json" && typeof opt.value === "string"
            ? yield* parseJsonValue(opt.value, `--${spec.flagName}`)
            : opt.value;

        if (spec.targetPath.length === 1) {
          args[spec.targetPath[0]] = value;
        } else {
          const existing = isRecord(args["input"]) ? args["input"] : {};
          args["input"] = { ...existing, [spec.targetPath[1]]: value };
        }
      }

      if (autoEmptyInput && args["input"] === undefined) {
        args["input"] = {};
      }

      // Validate required top-level fields (and required `input` sub-fields).
      const missing: Array<string> = [];
      for (const req of requiredTop) {
        if (args[req] === undefined) {
          if (req === "input" && inputProps !== undefined && requiredInputProps.size > 0) {
            for (const subReq of requiredInputProps) {
              missing.push(`--${toKebab(subReq) || subReq}`);
            }
          } else {
            missing.push(`--${toKebab(req) || req}`);
          }
        }
      }
      if (isRecord(args["input"])) {
        for (const subReq of requiredInputProps) {
          if (args["input"][subReq] === undefined) {
            missing.push(`--${toKebab(subReq) || subReq}`);
          }
        }
      }
      if (missing.length > 0) {
        return yield* userError(
          `Missing required argument(s) for ${subcommandName}: ${missing.join(", ")} (or pass --json '{...}')`,
        );
      }

      return yield* callMcpTool(record, args);
    }),
  );

  const description = record.descriptor.description;
  return description !== undefined
    ? command.pipe(Command.withDescription(description))
    : command;
};

/** Group discovered directory tools by app into one parent CLI command per app. */
export const buildAppCommands = (tools: ReadonlyArray<DirectoryTool>) => {
  const byApp = new Map<string, Array<DirectoryTool>>();
  for (const tool of tools) {
    if (RESERVED_TOP_LEVEL.has(tool.appName)) continue;
    const list = byApp.get(tool.appName) ?? [];
    list.push(tool);
    byApp.set(tool.appName, list);
  }

  const appCommands = [];
  for (const [appName, appTools] of [...byApp.entries()].toSorted(([a], [b]) => a.localeCompare(b))) {
    const assigned = assignToolCommandNames(appTools);
    const subcommands = assigned.map(({ tool, commandName }) => buildToolCommand(tool, commandName));
    const staleCount = appTools.filter((tool) => tool.stale === true).length;
    const toolNoun = appTools.length === 1 ? "tool" : "tools";
    const description =
      staleCount === appTools.length
        ? `${appName} (${appTools.length} ${toolNoun}, stale — unreachable on last check)`
        : `${appName} (${appTools.length} ${toolNoun})`;
    appCommands.push(
      Command.make(appName).pipe(
        Command.withSubcommands(subcommands),
        Command.withDescription(description),
      ),
    );
  }
  return appCommands;
};
