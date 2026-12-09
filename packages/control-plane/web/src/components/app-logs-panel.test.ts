import { describe, expect, it } from "vitest";
import {
  buildAgentPrompt,
  buildCliErrorsCommand,
  buildCliLogsCommand,
  buildCliTraceCommand,
  buildMcpErrorsArgs,
  buildMcpLogsArgs,
  buildMcpTraceArgs,
} from "./app-logs-panel";

describe("AppLogsPanel CLI & MCP snippets", () => {
  it("builds CLI logs command reflecting active filters and shell quoting", () => {
    expect(buildCliLogsCommand({ app: "tickets", since: "1h", level: "all" }))
      .toBe("vibevarium control logs tickets --since 1h");

    expect(buildCliLogsCommand({
      app: "tickets-pr-42",
      since: "15m",
      level: "error",
      search: "connection reset",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    })).toBe(
      "vibevarium control logs tickets-pr-42 --since 15m --level error --search 'connection reset' --trace 4bf92f3577b34da6a3ce929d0e0e4736",
    );

    expect(buildCliLogsCommand({
      app: "tickets",
      search: "can't connect",
    })).toBe("vibevarium control logs tickets --search 'can'\\''t connect'");
  });

  it("builds CLI errors and trace commands", () => {
    expect(buildCliErrorsCommand("tickets-pr-42", "24h"))
      .toBe("vibevarium control errors tickets-pr-42 --since 24h");
    expect(buildCliTraceCommand("4bf92f3577b34da6a3ce929d0e0e4736", "tickets-pr-42"))
      .toBe("vibevarium control trace 4bf92f3577b34da6a3ce929d0e0e4736 --app tickets-pr-42");
  });

  it("builds MCP tool argument payloads", () => {
    expect(JSON.parse(buildMcpLogsArgs({
      app: "tickets-pr-42",
      since: "6h",
      level: "warn",
      search: "timeout",
      traceId: "abcd1234abcd1234",
    }))).toEqual({
      app: "tickets-pr-42",
      since: "6h",
      level: "warn",
      search: "timeout",
      traceId: "abcd1234abcd1234",
    });

    expect(JSON.parse(buildMcpLogsArgs({ app: "tickets", since: "1h", level: "all", search: "   " }))).toEqual({
      app: "tickets",
      since: "1h",
    });

    expect(JSON.parse(buildMcpErrorsArgs("tickets-pr-42", "24h"))).toEqual({
      app: "tickets-pr-42",
      since: "24h",
    });

    expect(JSON.parse(buildMcpTraceArgs("abcd1234abcd1234", "tickets-pr-42"))).toEqual({
      traceId: "abcd1234abcd1234",
      app: "tickets-pr-42",
    });
  });

  it("builds agent prompts for prod, preview, and trace drill-down", () => {
    expect(buildAgentPrompt("tickets", false)).toContain("tickets");
    expect(buildAgentPrompt("tickets", false)).toContain("control_app_logs");
    expect(buildAgentPrompt("tickets-pr-42", true)).toContain("preview deploy tickets-pr-42");
    expect(buildAgentPrompt("tickets-pr-42", true, "abcd1234abcd1234")).toContain("Inspect trace abcd1234abcd1234");
  });
});
