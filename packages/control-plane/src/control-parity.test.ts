import { fetchDevToken } from "@vibevarium/auth";
import { PlatformMcpProtocol } from "@vibevarium/auth/mcp";
import { startDevIssuer } from "@vibevarium/dev-issuer";
import { McpClient } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Scope from "effect/Scope";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ConnectionsConfig } from "./config/connections-schema.ts";
import { startControlPlane } from "./server.ts";

const AUDIENCE = "https://mcp.vibevarium.test";
const APP_URL = "http://127.0.0.1:9/mcp";
const CONFIG = {
  secrets: { shared: { ref: "TEST_SHARED_PROXY_TOKEN" } },
  oauthProviders: {},
  proxiedSecrets: {
    shared: { displayName: "Shared", baseUrl: "https://example.test", secret: "shared" },
  },
  webhooks: {},
  webhookDeliverySecrets: {},
} satisfies ConnectionsConfig;

const callMcpTool = (mcpUrl: string, token: string, toolName: string, args: Record<string, unknown>) =>
  Effect.runPromise(
    Effect.gen(function*() {
      const client = yield* McpClient.McpClient;
      const tools = yield* client.listTools();
      const target = tools.find((tool) => tool.name === toolName);
      if (target === undefined) throw new Error(`Tool ${toolName} not found`);
      return yield* client.callTool({ tool: target, arguments: args });
    }).pipe(
      Effect.provide(McpClient.layerHttp({
        name: "control-parity-test",
        version: "0.0.1",
        url: mcpUrl,
        protocol: PlatformMcpProtocol,
        headers: { authorization: `Bearer ${token}` },
      })),
      Effect.provide(FetchHttpClient.layer),
      Effect.scoped,
    ),
  );

const mcpToolsList = (mcpUrl: string, token: string) =>
  Effect.runPromise(
    Effect.gen(function*() {
      const client = yield* McpClient.McpClient;
      return (yield* client.listTools()).map((tool) => tool.name);
    }).pipe(
      Effect.provide(McpClient.layerHttp({
        name: "control-parity-test",
        version: "0.0.1",
        url: mcpUrl,
        protocol: PlatformMcpProtocol,
        headers: { authorization: `Bearer ${token}` },
      })),
      Effect.provide(FetchHttpClient.layer),
      Effect.scoped,
    ),
  );

describe("API, CLI-supporting routes, and meta-MCP parity", () => {
  let issuer: Awaited<ReturnType<typeof startDevIssuer>>;
  let controlPlane: { url: string };
  let scope: Scope.Closeable;
  let adminToken: string;
  let aliceToken: string;
  let bobToken: string;
  const previousSuperadmins = process.env.VIBEVARIUM_SUPERADMINS;

  const request = (path: string, token: string, init: RequestInit = {}) =>
    fetch(`${controlPlane.url}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...Object.fromEntries(new Headers(init.headers).entries()) },
    });
  const jsonRequest = (path: string, token: string, method: string, body?: unknown) =>
    request(path, token, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const call = (token: string, tool: string, args: Record<string, unknown> = {}) =>
    callMcpTool(`${controlPlane.url}/mcp`, token, tool, args);

  beforeAll(async () => {
    process.env.VIBEVARIUM_SUPERADMINS = "admin";
    issuer = await startDevIssuer({ audiences: [AUDIENCE] });
    scope = await Effect.runPromise(Scope.make());
    controlPlane = await Effect.runPromise(Effect.provideService(startControlPlane({
      port: 0,
      discoveryIntervalMs: 0,
      discoveryTimeoutMs: 50,
      connectionsConfig: CONFIG,
      oidc: { issuer: issuer.issuer, audience: AUDIENCE },
      telemetry: { provider: "memory" },
    }), Scope.Scope, scope));
    const mint = async (sub: string) => (await Effect.runPromise(fetchDevToken({
      issuer: issuer.issuer,
      audience: AUDIENCE,
      sub,
    }))).access_token;
    [adminToken, aliceToken, bobToken] = await Promise.all([mint("admin"), mint("alice"), mint("bob")]);
    expect((await jsonRequest("/apps", adminToken, "POST", { name: "demo", url: APP_URL })).status).toBe(201);
    expect((await jsonRequest("/apps/demo/acl/visibility", adminToken, "PUT", { visibility: "restricted" })).status).toBe(200);
    expect((await jsonRequest("/apps/demo/acl/members", adminToken, "POST", { sub: "alice", role: "member" })).status).toBe(201);
  }, 30_000);

  afterAll(async () => {
    if (previousSuperadmins === undefined) delete process.env.VIBEVARIUM_SUPERADMINS;
    else process.env.VIBEVARIUM_SUPERADMINS = previousSuperadmins;
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await issuer.close();
  });

  it("enforces app ACLs on history, deletion, and generic job status", async () => {
    expect((await request("/apps/demo/history", aliceToken)).status).toBe(200);
    expect((await request("/apps/demo/history", bobToken)).status).toBe(403);
    expect((await jsonRequest("/apps/demo?deleteRepo=true", bobToken, "DELETE")).status).toBe(403);
    expect((await jsonRequest("/apps/demo?deleteRepo=true", aliceToken, "DELETE")).status).toBe(403);

    expect((await jsonRequest("/apps", adminToken, "POST", { name: "gone", url: APP_URL })).status).toBe(201);
    expect((await jsonRequest("/apps/gone/acl/visibility", adminToken, "PUT", { visibility: "restricted" })).status).toBe(200);
    const deleted = await jsonRequest("/apps/gone", adminToken, "DELETE");
    expect(deleted.status).toBe(202);
    const { jobId } = await deleted.json() as { jobId: string };
    expect((await request(`/jobs/${jobId}`, bobToken)).status).toBe(403);
    expect((await request(`/jobs/${jobId}`, adminToken)).status).toBe(200);
  });

  it("enforces app-admin integration mutations and superadmin audit reads", async () => {
    expect((await jsonRequest("/integrations/shared/grants", bobToken, "POST", { app: "demo" })).status).toBe(403);
    expect((await jsonRequest("/integrations/shared/grants", aliceToken, "POST", { app: "demo" })).status).toBe(403);
    expect((await jsonRequest("/integrations/shared/grants", adminToken, "POST", { app: "demo" })).status).toBe(201);
    expect((await request("/integrations/grants?app=demo", aliceToken)).status).toBe(200);
    expect((await request("/integrations/grants", aliceToken)).status).toBe(403);
    expect((await request("/integrations/shared/audit", aliceToken)).status).toBe(403);
    expect((await request("/integrations/shared/audit", adminToken)).status).toBe(200);
  });

  it("exposes safe operational and debugging tools without credential-minting tools", async () => {
    const tools = await mcpToolsList(`${controlPlane.url}/mcp`, aliceToken);
    for (const name of [
      "control_provisioning_options",
      "control_provisioning_requirements",
      "control_discover",
      "control_get_app_settings",
      "control_update_app_settings",
      "control_event_sources",
      "control_event_subscriptions",
      "control_event_subscribe",
      "control_event_deliveries",
      "control_secret_names",
      "control_integrations",
      "control_integration_grants",
      "control_integration_audit",
      "control_platform_errors",
      "control_telemetry_status",
    ]) expect(tools).toContain(name);
    expect(tools.some((name) => /token|pat|service_account|credential|set_secret|grant_integration|rotate_telemetry/.test(name))).toBe(false);

    const options = await call(aliceToken, "control_provisioning_options");
    expect(options.isError).toBe(false);
    expect(options.structuredContent).toMatchObject({
      defaultTarget: "cloudflare",
      defaultDatabase: "cf-d1",
    });
    const optionKeys = options.structuredContent as {
      deployTargets: Record<string, unknown>;
      database: Record<string, unknown>;
      features: Record<string, unknown>;
    };
    expect(Object.keys(optionKeys.deployTargets)).toEqual(["cloudflare"]);
    expect(Object.keys(optionKeys.database)).toEqual(["cf-d1"]);
    expect(Object.keys(optionKeys.features)).toEqual(["r2"]);

    expect((await jsonRequest("/provisioning", adminToken, "POST", { name: "bad-target", target: "aws" })).status).toBe(400);
    expect((await jsonRequest("/provisioning", adminToken, "POST", { name: "bad-db", database: "planetscale-hyperdrive" })).status).toBe(400);
    expect((await jsonRequest("/provisioning", adminToken, "POST", { name: "bad-feature", features: ["hyperdrive"] })).status).toBe(400);

    const discover = await call(aliceToken, "control_discover");
    expect(discover.isError).toBe(false);
    expect((discover.structuredContent as { results: Array<{ name: string }> }).results.map((result) => result.name)).toContain("demo");

    const settings = await call(aliceToken, "control_get_app_settings", { app: "demo" });
    expect(settings.isError).toBe(false);
    const deniedSettings = await call(aliceToken, "control_update_app_settings", { app: "demo", autoPushDeploys: true });
    expect(deniedSettings.isError).toBe(true);
    const updated = await call(adminToken, "control_update_app_settings", { app: "demo", autoPushDeploys: true });
    expect(updated.structuredContent).toMatchObject({ settings: { autoPushDeploys: true } });

    const acl = await call(aliceToken, "control_get_acl", { app: "demo" });
    expect(acl.structuredContent).toHaveProperty("authzManifest");
    expect(acl.structuredContent).toHaveProperty("publicPaths");
    expect(acl.structuredContent).toHaveProperty("policyApp", "demo");

    expect((await call(aliceToken, "control_secret_names", { app: "demo" })).isError).toBe(true);
    expect((await call(aliceToken, "control_integrations")).structuredContent).toHaveProperty("integrations");
    expect((await call(aliceToken, "control_integration_grants", { app: "demo" })).structuredContent).toEqual({
      grants: [{ app: "demo", integration: "shared" }],
    });
    expect((await call(aliceToken, "control_integration_grants")).isError).toBe(true);
    expect((await call(aliceToken, "control_integration_audit", { integration: "shared" })).isError).toBe(true);
    expect((await call(adminToken, "control_integration_audit", { integration: "shared" })).isError).toBe(false);
    expect((await call(aliceToken, "control_telemetry_status")).structuredContent).toMatchObject({
      provider: "memory",
      configured: true,
    });
    expect((await call(aliceToken, "control_platform_errors")).isError).toBe(true);
    expect((await call(adminToken, "control_platform_errors")).isError).toBe(false);
  }, 30_000);

  it("ACL-gates generic MCP job status and history", async () => {
    expect((await call(bobToken, "control_app_history", { app: "demo" })).isError).toBe(true);
    expect((await call(aliceToken, "control_app_history", { app: "demo" })).isError).toBe(false);
    expect((await jsonRequest("/apps", adminToken, "POST", { name: "other-gone", url: APP_URL })).status).toBe(201);
    expect((await jsonRequest("/apps/other-gone/acl/visibility", adminToken, "PUT", { visibility: "restricted" })).status).toBe(200);
    const deleted = await call(adminToken, "control_delete_app", { name: "other-gone", deleteRepo: true });
    expect(deleted.isError).toBe(false);
    const { jobId } = deleted.structuredContent as { jobId: string };
    expect((await call(bobToken, "control_job_status", { jobId })).isError).toBe(true);
    expect((await call(adminToken, "control_job_status", { jobId })).isError).toBe(false);
  }, 30_000);
});
