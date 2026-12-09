import type * as McpClientError from "effect/ai/McpClientError";
import type * as Headers from "effect/http/Headers";

const rebuiltRequestHeaders = new Set([
  "accept",
  "accept-encoding",
  "connection",
  "content-length",
  "content-type",
  "host",
  "keep-alive",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Forward caller credentials and tracing/custom headers. The gateway's HTTP
 * client negotiates response compression based on its own decoder support.
 */
export const forwardedHeaders = (headers: Headers.Headers): Readonly<Record<string, string>> =>
  Object.fromEntries(
    Object.entries(headers).filter(([name]) => !rebuiltRequestHeaders.has(name) && !name.startsWith("mcp-")),
  );

export const describeClientError = (error: McpClientError.McpClientError) => ({
  _tag: error.reason["_tag"],
  message: error.message,
});
