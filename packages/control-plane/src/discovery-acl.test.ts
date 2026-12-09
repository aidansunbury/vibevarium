import { fetchDevToken } from "@vibevarium/auth";
import { PlatformMcpProtocol } from "@vibevarium/auth/mcp";
import { startDevIssuer } from "@vibevarium/dev-issuer";
import { startTicketsServer } from "@vibevarium/template/server";
import { McpClient } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Scope from "effect/Scope";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startControlPlane } from "./server.ts";

const AUDIENCE = "https://mcp.vibevarium.test";

const listMcpTools = (mcpUrl: string, token: string) =>
  Effect.runPromise(
    Effect.gen(function*() {
      const client = yield* McpClient.McpClient;
      return yield* client.listTools();
    }).pipe(
      Effect.provide(
        McpClient.layerHttp({
          name: "acl-test-client",
          version: "0.0.1",
          url: mcpUrl,
          protocol: PlatformMcpProtocol,
          headers: { authorization: `Bearer ${token}` },
        }),
      ),
      Effect.provide(FetchHttpClient.layer),
      Effect.scoped,
    ),
  );

const callMcpTool = (mcpUrl: string, token: string, toolName: string, args: Record<string, unknown>) =>
  Effect.runPromise(
    Effect.gen(function*() {
      const client = yield* McpClient.McpClient;
      const tools = yield* client.listTools();
      const target = tools.find((tool) => tool.name === toolName);
      if (target === undefined) throw new Error(`Tool ${toolName} not found`);
      return yield* client.callTool({ tool: target, arguments: args });
    }).pipe(
      Effect.provide(
        McpClient.layerHttp({
          name: "acl-test-client",
          version: "0.0.1",
          url: mcpUrl,
          protocol: PlatformMcpProtocol,
          headers: { authorization: `Bearer ${token}` },
        }),
      ),
      Effect.provide(FetchHttpClient.layer),
      Effect.scoped,
    ),
  );

describe("ACL-filtered discovery (HTTP /directory + meta-MCP /mcp)", () => {
  let issuer: Awaited<ReturnType<typeof startDevIssuer>>;
  let controlPlane: { url: string };
  let scope: Scope.Closeable;
  let adminToken: string;
  let aliceToken: string;
  let bobToken: string;
  const previousSuperadmins = process.env.VIBEVARIUM_SUPERADMINS;

  beforeAll(async () => {
    process.env.VIBEVARIUM_SUPERADMINS = "admin-1";
    issuer = await startDevIssuer({ audiences: [AUDIENCE] });
    scope = await Effect.runPromise(Scope.make());

    const publicApp = await Effect.runPromise(
      Effect.provideService(startTicketsServer(), Scope.Scope, scope),
    );
    const secretApp = await Effect.runPromise(
      Effect.provideService(startTicketsServer(), Scope.Scope, scope),
    );

    controlPlane = await Effect.runPromise(
      Effect.provideService(
        startControlPlane({
          port: 0,
          host: "127.0.0.1",
          discoveryIntervalMs: 0,
          oidc: { issuer: issuer.issuer, audience: AUDIENCE },
        }),
        Scope.Scope,
        scope,
      ),
    );

    adminToken = (
      await Effect.runPromise(fetchDevToken({ issuer: issuer.issuer, sub: "admin-1", audience: AUDIENCE, name: "Admin" }))
    ).access_token;
    aliceToken = (
      await Effect.runPromise(fetchDevToken({ issuer: issuer.issuer, sub: "alice", audience: AUDIENCE, name: "Alice" }))
    ).access_token;
    bobToken = (
      await Effect.runPromise(fetchDevToken({ issuer: issuer.issuer, sub: "bob", audience: AUDIENCE, name: "Bob" }))
    ).access_token;

    const authHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    // Register both apps and run discovery.
    const regPublic = await fetch(`${controlPlane.url}/apps`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "public-app", url: `${publicApp.url}/mcp` }),
    });
    expect(regPublic.status).toBe(201);

    const regSecret = await fetch(`${controlPlane.url}/apps`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "secret-app", url: `${secretApp.url}/mcp` }),
    });
    expect(regSecret.status).toBe(201);

    const discover = await fetch(`${controlPlane.url}/discover`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(discover.status).toBe(200);

    // Restrict secret-app and grant membership only to alice.
    const restrict = await fetch(`${controlPlane.url}/apps/secret-app/acl/visibility`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({ visibility: "restricted" }),
    });
    expect(restrict.status).toBe(200);

    const addAlice = await fetch(`${controlPlane.url}/apps/secret-app/acl/members`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ sub: "alice", role: "member" }),
    });
    expect(addAlice.status).toBe(201);
  }, 30_000);

  afterAll(async () => {
    if (previousSuperadmins === undefined) {
      delete process.env.VIBEVARIUM_SUPERADMINS;
    } else {
      process.env.VIBEVARIUM_SUPERADMINS = previousSuperadmins;
    }
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await issuer.close();
  });

  it("hides restricted apps from non-members on GET /directory and GET /apps", async () => {
    const dirRes = await fetch(`${controlPlane.url}/directory`, {
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(dirRes.status).toBe(200);
    const dir = (await dirRes.json()) as {
      apps: Array<{ name: string }>;
      tools: Array<{ appName: string; gatewayName: string }>;
    };
    expect(dir.apps.map((a) => a.name)).toEqual(["public-app"]);
    expect(dir.tools.length).toBeGreaterThan(0);
    expect(dir.tools.every((t) => t.appName === "public-app")).toBe(true);

    const appsRes = await fetch(`${controlPlane.url}/apps`, {
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(appsRes.status).toBe(200);
    const appsBody = (await appsRes.json()) as { apps: Array<{ name: string }> };
    expect(appsBody.apps.map((a) => a.name)).toEqual(["public-app"]);
  });

  it("shows restricted apps to members and superadmins on GET /directory", async () => {
    for (const token of [aliceToken, adminToken]) {
      const res = await fetch(`${controlPlane.url}/directory`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const dir = (await res.json()) as {
        apps: Array<{ name: string }>;
        tools: Array<{ appName: string }>;
      };
      expect(dir.apps.map((a) => a.name).toSorted()).toEqual(["public-app", "secret-app"]);
      expect(dir.tools.some((t) => t.appName === "secret-app")).toBe(true);
      expect(dir.tools.some((t) => t.appName === "public-app")).toBe(true);
    }
  });

  it("filters restricted app tools on /mcp tools/list, directory_list_apps, directory_search_tools, and control_list_apps", async () => {
    const mcpUrl = `${controlPlane.url}/mcp`;

    const bobTools = await listMcpTools(mcpUrl, bobToken);
    expect(bobTools.some((t) => t.name.startsWith("public-app_"))).toBe(true);
    expect(bobTools.some((t) => t.name.startsWith("secret-app_"))).toBe(false);

    const aliceTools = await listMcpTools(mcpUrl, aliceToken);
    expect(aliceTools.some((t) => t.name.startsWith("public-app_"))).toBe(true);
    expect(aliceTools.some((t) => t.name.startsWith("secret-app_"))).toBe(true);

    const bobSearch = await callMcpTool(mcpUrl, bobToken, "directory_search_tools", { query: "ticket" });
    const bobSearchData = bobSearch.structuredContent as { tools: Array<{ app: string }> };
    expect(bobSearchData.tools.length).toBeGreaterThan(0);
    expect(bobSearchData.tools.every((t) => t.app === "public-app")).toBe(true);

    const bobListApps = await callMcpTool(mcpUrl, bobToken, "directory_list_apps", {});
    const bobListData = bobListApps.structuredContent as { apps: Array<{ name: string }> };
    expect(bobListData.apps.map((a) => a.name)).toEqual(["public-app"]);

    const bobControlApps = await callMcpTool(mcpUrl, bobToken, "control_list_apps", {});
    const bobControlData = bobControlApps.structuredContent as { apps: Array<{ name: string }> };
    expect(bobControlData.apps.map((a) => a.name)).toEqual(["public-app"]);
  });
});
