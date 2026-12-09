import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";

/** Register your app's MCP tools here. */
export const registerTools = Layer.effectDiscard(
  Effect.gen(function*() {
    const server = yield* McpServer.McpServer;
    yield* server.addTool({
      tool: new McpSchema.Tool({
        name: "ping",
        description: "Check that the app MCP server is reachable.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
      }),
      annotations: Context.empty(),
      handle: () =>
        Effect.succeed(
          new McpSchema.CallToolResult({
            content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
            structuredContent: { ok: true },
          }),
        ),
    });
  }),
);

export const makeMcpHandler = (name: string) =>
  registerTools.pipe(
    Layer.provideMerge(
      McpServer.layerHttpRequestScoped({
        name,
        version: "0.0.1",
        path: "/mcp",
        protocols: [McpProtocol.v2026_07_28],
      }),
    ),
    HttpRouter.toHttpEffect,
  );
