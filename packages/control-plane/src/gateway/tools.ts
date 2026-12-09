import { Auth, CurrentActor } from "@vibevarium/auth";
import { McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Headers from "effect/http/Headers";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Acl } from "../acl/index.ts";
import { Credentials, isApiKeyToken } from "../credentials/index.ts";
import { Directory, type DirectoryTool } from "../discovery/directory.ts";
import { OAuthBroker } from "../oauth-broker/index.ts";
import { Registry } from "../registry/index.ts";
import { toolFields } from "../tool-descriptor.ts";
import { AppProxy } from "./proxy.ts";

export const DIRECTORY_LIST_APPS = "directory_list_apps";
export const DIRECTORY_SEARCH_TOOLS = "directory_search_tools";
const directoryToolNames = new Set([DIRECTORY_LIST_APPS, DIRECTORY_SEARCH_TOOLS]);

/**
 * Reserved control-plane tools (`control_*`) — the platform's own control
 * surface exposed to agents. Registered in control-tools.ts alongside the
 * directory tools; listed here so the visibility middleware keeps them
 * always-visible (they are not per-app directory rows).
 */
export const CONTROL_TOOL_PREFIX = "control_";

export const namespaceTool = (record: DirectoryTool) =>
  new McpSchema.Tool({
    ...toolFields(record.descriptor),
    name: record.gatewayName,
    ["_meta"]: {
      ...record.descriptor["_meta"],
      "vibevarium/app": record.appName,
      "vibevarium/stale": record.stale,
    },
  });

const jsonResult = (value: unknown, isError = false) =>
  new McpSchema.CallToolResult({
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value,
    isError,
  });

const decodeArguments = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown));
const invalidArguments = (cause: Schema.SchemaError) => new McpSchema.InvalidParams({ message: cause.message });

const callerHeaders = Effect.map(
  Effect.serviceOption(HttpServerRequest.HttpServerRequest),
  Option.match({
    onNone: () => Headers.empty,
    onSome: (request) => request.headers,
  }),
);

type CallerAccess =
  | { readonly _tag: "unrestricted" }
  | { readonly _tag: "denied" }
  | {
      readonly _tag: "actor";
      readonly sub: string;
      readonly principalType: "user" | "service";
      readonly appScopeMode: "all" | "selected";
      readonly allowedApps: ReadonlyArray<string>;
      readonly allowControlTools: boolean;
    };

/**
 * Resolve the caller's identity + token-level restrictions for MCP tool
 * visibility and directory queries. Supports:
 * 1. Service API keys (`vv_sk_*`) and human PATs (`vv_pat_*`)
 * 2. Control-plane OAuth 2.1 Broker JWTs (scoped per-app grants + control_* toggle)
 * 3. Upstream IdP OIDC JWTs (full user access, filtered by app_acl)
 */
export const resolveCallerAccess = (
  authOption: Option.Option<Context.Service.Shape<typeof Auth>>,
): Effect.Effect<CallerAccess> =>
  Effect.gen(function*() {
    const credentialsOption = yield* Effect.serviceOption(Credentials);
    const brokerOption = yield* Effect.serviceOption(OAuthBroker);
    const headers = yield* callerHeaders;
    const match = headers.authorization?.match(/^Bearer\s+(\S+)$/i);

    if (match) {
      const token = match[1]!;
      if (isApiKeyToken(token)) {
        if (Option.isNone(credentialsOption)) return { _tag: "denied" } as const;
        const result = yield* credentialsOption.value.introspectRawKey(token);
        if (!result.active) return { _tag: "denied" } as const;
        return {
          _tag: "actor",
          sub: result.sub,
          principalType: result.principalType,
          appScopeMode: result.appScopeMode,
          allowedApps: result.allowedApps,
          allowControlTools: result.principalType === "user" && result.allowControlPlane,
        } as const;
      }

      if (Option.isSome(brokerOption)) {
        const brokerVerified = yield* brokerOption.value.verifyAccessToken(token).pipe(Effect.option);
        if (Option.isSome(brokerVerified)) {
          return {
            _tag: "actor",
            sub: brokerVerified.value.sub,
            principalType: "user",
            appScopeMode: brokerVerified.value.appScope.mode,
            allowedApps: brokerVerified.value.appScope.apps,
            allowControlTools: brokerVerified.value.allowControlTools,
          } as const;
        }
      }
    }

    const actor = yield* Effect.serviceOption(CurrentActor);
    if (Option.isSome(actor)) {
      return {
        _tag: "actor",
        sub: actor.value.sub,
        principalType: "user",
        appScopeMode: "all",
        allowedApps: [],
        allowControlTools: true,
      } as const;
    }
    if (Option.isNone(authOption) || authOption.value.issuer === "auth-disabled") {
      return { _tag: "unrestricted" } as const;
    }
    if (!match) {
      return { _tag: "denied" } as const;
    }
    const verified = yield* authOption.value.verify(match[1]!).pipe(Effect.option);
    return Option.match(verified, {
      onNone: () => ({ _tag: "denied" }) as const,
      onSome: (verifiedActor) => ({
        _tag: "actor",
        sub: verifiedActor.sub,
        principalType: "user",
        appScopeMode: "all",
        allowedApps: [],
        allowControlTools: true,
      }) as const,
    });
  });

export type { CallerAccess };

export const canCallerAccessApp = (
  aclOption: Option.Option<Context.Service.Shape<typeof Acl>>,
  access: CallerAccess,
  appName: string,
): Effect.Effect<boolean> => {
  if (access._tag === "unrestricted") {
    return Effect.succeed(true);
  }
  if (access._tag === "denied") {
    return Effect.succeed(false);
  }
  return Effect.gen(function*() {
    const policyApp = Option.isSome(aclOption) ? (yield* aclOption.value.policyApp(appName)) ?? appName : appName;
    if (access.appScopeMode === "selected") {
      if (!access.allowedApps.includes(appName) && !access.allowedApps.includes(policyApp)) {
        return false;
      }
    }
    if (Option.isNone(aclOption)) return true;
    return yield* aclOption.value.canAccess(appName, access.sub);
  });
};

export const isCallerAppAdmin = (
  aclOption: Option.Option<Context.Service.Shape<typeof Acl>>,
  access: CallerAccess,
  appName: string,
): Effect.Effect<boolean> => {
  if (access._tag === "unrestricted") return Effect.succeed(true);
  if (access._tag === "denied" || Option.isNone(aclOption)) return Effect.succeed(false);
  return Effect.gen(function*() {
    if (!(yield* canCallerAccessApp(aclOption, access, appName))) return false;
    return yield* aclOption.value.isAdmin(appName, access.sub);
  });
};

export const isCallerSuperadmin = (
  aclOption: Option.Option<Context.Service.Shape<typeof Acl>>,
  access: CallerAccess,
): Effect.Effect<boolean> => {
  if (access._tag === "unrestricted") return Effect.succeed(true);
  if (access._tag === "denied" || Option.isNone(aclOption)) return Effect.succeed(false);
  return aclOption.value.isSuperadmin(access.sub);
};

export const syncGatewayTools = Effect.gen(function*() {
  const server = yield* McpServer.McpServer;
  const directory = yield* Directory;
  const proxy = yield* AppProxy;
  const records = yield* directory.list();

  for (const record of records) {
    yield* server.addTool({
      tool: namespaceTool(record),
      annotations: Context.empty(),
      handle: (payload: unknown) =>
        Effect.gen(function*() {
          const args = yield* decodeArguments(payload).pipe(Effect.mapError(invalidArguments));
          const headers = yield* callerHeaders;
          return yield* proxy.call(record.gatewayName, args, headers);
        }),
    });
  }
});

export const registerDirectoryTools = Effect.gen(function*() {
  const server = yield* McpServer.McpServer;
  const registry = yield* Registry;
  const directory = yield* Directory;
  const authOption = yield* Effect.serviceOption(Auth);
  const aclOption = yield* Effect.serviceOption(Acl);

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: DIRECTORY_LIST_APPS,
      description: "List registered apps, their URLs, discovery status, and last-known timestamps.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: () =>
      Effect.gen(function*() {
        const access = yield* resolveCallerAccess(authOption);
        const allApps = yield* registry.list();
        const apps = yield* Effect.filter(allApps, (app) => canCallerAccessApp(aclOption, access, app.name));
        return jsonResult({ apps });
      }),
  });

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: DIRECTORY_SEARCH_TOOLS,
      description: "Search last-known app tools by app, tool name, or description. Includes stale tools from down apps.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string", description: "Case-insensitive substring to search for." } },
        required: ["query"],
        additionalProperties: false,
      },
      outputSchema: { type: "object" },
    }),
    annotations: Context.empty(),
    handle: (payload: unknown) =>
      Effect.gen(function*() {
        const { query } = yield* Schema.decodeUnknownEffect(Schema.Struct({ query: Schema.String }))(payload).pipe(
          Effect.mapError(invalidArguments),
        );
        const access = yield* resolveCallerAccess(authOption);
        const allTools = yield* directory.search(query);
        const tools = yield* Effect.filter(allTools, (tool) => canCallerAccessApp(aclOption, access, tool.appName));
        return jsonResult({
          tools: tools.map((tool) => ({
            app: tool.appName,
            appStatus: tool.appStatus,
            stale: tool.stale,
            discoveredAt: tool.discoveredAt,
            tool: toolFields(namespaceTool(tool)),
          })),
        });
      }),
  });
});

/** addTool has no removal API: visibility makes the current directory rows + per-user ACLs authoritative on every list/call. */
export const directoryVisibility = McpServer.visibility(
  Effect.gen(function*() {
    const directory = yield* Directory;
    const authOption = yield* Effect.serviceOption(Auth);
    const aclOption = yield* Effect.serviceOption(Acl);
    return ({ target }: McpServer.MiddlewareOptions) =>
      directoryToolNames.has(target)
        ? Effect.succeed(true)
        : target.startsWith(CONTROL_TOOL_PREFIX)
          ? Effect.gen(function*() {
              const access = yield* resolveCallerAccess(authOption);
              if (access._tag === "unrestricted") return true;
              if (access._tag === "denied") return false;
              return access.allowControlTools;
            })
          : Effect.gen(function*() {
              const found = yield* directory.find(target);
              if (Option.isNone(found)) return false;
              const access = yield* resolveCallerAccess(authOption);
              return yield* canCallerAccessApp(aclOption, access, found.value.appName);
            });
  }),
  { global: true },
);

export const gatewayRegistrations = Layer.mergeAll(
  directoryVisibility,
  Layer.effectDiscard(registerDirectoryTools),
  Layer.effectDiscard(syncGatewayTools),
);
