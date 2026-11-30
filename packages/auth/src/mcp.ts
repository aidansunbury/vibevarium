import { McpProtocol } from "effect/ai"

/**
 * The single MCP transport used by the platform, its CLI, and its app templates.
 * All owned surfaces are stateless; never select this by hostname.
 */
export const PlatformMcpProtocol = McpProtocol.v2026_07_28
