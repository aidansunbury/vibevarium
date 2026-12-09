import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fetchDevToken } from "@vibevarium/auth";
import { PlatformMcpProtocol } from "@vibevarium/auth/mcp";
import { startDevIssuer } from "@vibevarium/dev-issuer";
import { startTicketsServer } from "@vibevarium/template/server";
import { McpClient } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startControlPlane } from "../server.ts";

const AUDIENCE = "https://api.vibevarium.test/mcp";
const EDGE_SECRET = "test-edge-gateway-shared-secret";

const sha256Hex = (value: string) => createHash("sha256").update(value).digest("hex");

/** Wraps a real Tickets MCP app server with an optional `GET /_vibevarium/authz` RBAC manifest route. */
const startAppWithAuthz = async (manifest?: Record<string, unknown>) => {
  const scope = await Effect.runPromise(Scope.make());
  const app = await Effect.runPromise(Effect.provideService(startTicketsServer(), Scope.Scope, scope));

  const proxy: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/_vibevarium/authz") {
      if (manifest) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(manifest));
      } else {
        res.statusCode = 404;
        res.end();
      }
      return;
    }
    const chunks: Array<Buffer> = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const upstreamHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string" && k.toLowerCase() !== "host") upstreamHeaders[k] = v;
    }
    const upstream = await fetch(`${app.url}${url.pathname}${url.search}`, {
      method: req.method ?? "GET",
      headers: upstreamHeaders,
      ...(req.method !== "GET" && req.method !== "HEAD" && chunks.length > 0
        ? { body: Buffer.concat(chunks) }
        : {}),
    });
    res.statusCode = upstream.status;
    upstream.headers.forEach((v, k) => {
      if (k.toLowerCase() !== "transfer-encoding" && k.toLowerCase() !== "content-encoding") {
        res.setHeader(k, v);
      }
    });
    res.end(Buffer.from(await upstream.arrayBuffer()));
  });

  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const addr = proxy.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}/mcp`,
    close: async () => {
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
};

const mcpToolsList = async (baseUrl: string, token: string): Promise<Array<string>> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function*() {
        const ctx = yield* Layer.build(
          McpClient.layerHttp({
            name: "credentials-test-client",
            version: "0.0.1",
            url: `${baseUrl}/mcp`,
            protocol: PlatformMcpProtocol,
            headers: { authorization: `Bearer ${token}` },
            timeout: 5_000,
          }).pipe(Layer.provide(FetchHttpClient.layer)),
        );
        const client = Context.get(ctx, McpClient.McpClient);
        const result = yield* client.listTools();
        return result.map((t) => t.name);
      }),
    ),
  );

describe("service accounts, API keys, PATs, opt-in RBAC, public paths & edge policy", () => {
  let issuer: Awaited<ReturnType<typeof startDevIssuer>>;
  let scope: Scope.Closeable;
  let controlPlane: { url: string };
  let ticketsApp: Awaited<ReturnType<typeof startAppWithAuthz>>;
  let notesApp: Awaited<ReturnType<typeof startAppWithAuthz>>;
  let adminToken: string;
  let aliceToken: string;
  let bobToken: string;

  beforeAll(async () => {
    process.env.VIBEVARIUM_SUPERADMINS = "user-super";
    issuer = await startDevIssuer({ audiences: [AUDIENCE] });
    ticketsApp = await startAppWithAuthz({
      roles: {
        viewer: ["tickets:read"],
        triage: ["tickets:read", "tickets:write"],
        admin: ["tickets:*"],
      },
      defaultInternalRole: "viewer",
      platformRoleMap: { admin: "admin", member: "viewer" },
    });
    notesApp = await startAppWithAuthz();

    scope = await Effect.runPromise(Scope.make());
    controlPlane = await Effect.runPromise(
      Effect.provideService(
        startControlPlane({
          port: 0,
          host: "127.0.0.1",
          databasePath: ":memory:",
          discoveryIntervalMs: 0,
          oidc: { issuer: issuer.issuer, audience: AUDIENCE },
          edgeGatewaySecret: EDGE_SECRET,
        }),
        Scope.Scope,
        scope,
      ),
    );

    const mint = async (sub: string, name: string) =>
      (await Effect.runPromise(fetchDevToken({ issuer: issuer.issuer, sub, name, audience: AUDIENCE }))).access_token;

    adminToken = await mint("user-super", "Super Admin");
    aliceToken = await mint("user-alice", "Alice");
    bobToken = await mint("user-bob", "Bob");

    // Register two apps: `tickets` (restricted, Alice is admin) and `notes` (internal).
    for (const [name, url] of [
      ["tickets", ticketsApp.url],
      ["notes", notesApp.url],
    ] as const) {
      const reg = await fetch(`${controlPlane.url}/apps`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ name, url }),
      });
      expect(reg.status).toBe(201);
    }

    // Make `tickets` restricted and add Alice as app admin.
    expect((await fetch(`${controlPlane.url}/apps/tickets/acl/visibility`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ visibility: "restricted" }),
    })).status).toBe(200);

    expect((await fetch(`${controlPlane.url}/apps/tickets/acl/members`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ sub: "user-alice", role: "admin" }),
    })).status).toBe(201);

    // Run discovery so tools + `/_vibevarium/authz` RBAC manifest are auto-registered.
    const discover = await fetch(`${controlPlane.url}/discover`, {
      method: "POST",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(discover.status).toBe(200);
  }, 30_000);

  afterAll(async () => {
    delete process.env.VIBEVARIUM_SUPERADMINS;
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await ticketsApp.close();
    await notesApp.close();
    await issuer.close();
  });

  it("discovers /_vibevarium/authz manifest, assigns custom RBAC roles, manages public paths, and serves complete edge policy", async () => {
    // Assign Alice custom role `triage` on `tickets`.
    const setRoles = await fetch(`${controlPlane.url}/apps/tickets/acl/members/user-alice/roles`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ roles: ["triage"] }),
    });
    expect(setRoles.status).toBe(200);
    expect(await setRoles.json()).toEqual({ app: "tickets", sub: "user-alice", roles: ["triage"] });

    // Non-admin Bob cannot add a public path exception.
    const bobPath = await fetch(`${controlPlane.url}/apps/tickets/public-paths`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({ method: "POST", pathPattern: "/webhooks/stripe" }),
    });
    expect(bobPath.status).toBe(403);

    // App admin Alice CAN add a public path exception.
    const addPath = await fetch(`${controlPlane.url}/apps/tickets/public-paths`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ method: "POST", pathPattern: "/webhooks/stripe" }),
    });
    expect(addPath.status).toBe(201);

    // Internal edge policy endpoint rejects bad secret and returns full policy with valid secret.
    const badSecret = await fetch(`${controlPlane.url}/internal/edge/policy/tickets`, {
      headers: { authorization: "Bearer wrong" },
    });
    expect(badSecret.status).toBe(401);

    const policyRes = await fetch(`${controlPlane.url}/internal/edge/policy/tickets`, {
      headers: { authorization: `Bearer ${EDGE_SECRET}` },
    });
    expect(policyRes.status).toBe(200);
    const policy = (await policyRes.json()) as {
      visibility: string;
      superadmins: Array<string>;
      members: Record<string, { appRole: string; roles: Array<string> }>;
      publicPaths: Array<{ method: string; pathPattern: string }>;
      authzManifest: { roles: Record<string, Array<string>>; defaultInternalRole: string } | null;
    };
    expect(policy.visibility).toBe("restricted");
    expect(policy.superadmins).toContain("user-super");
    expect(policy.members["user-alice"]).toEqual({ appRole: "admin", roles: ["triage"] });
    expect(policy.publicPaths).toEqual([{ method: "POST", pathPattern: "/webhooks/stripe" }]);
    expect(policy.authzManifest?.roles["triage"]).toEqual(["tickets:read", "tickets:write"]);
  });

  it("supports app-scoped & cross-app service accounts (deny-by-default on internal apps) with vv_sk_* keys and meta-MCP enforcement", async () => {
    // Non-admin Bob cannot create a service account on `tickets`.
    const denied = await fetch(`${controlPlane.url}/apps/tickets/service-accounts`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bobToken}` },
      body: JSON.stringify({ name: "Rogue Bot" }),
    });
    expect(denied.status).toBe(403);

    // App admin Alice creates an app-scoped service account on `tickets`.
    const createdSaRes = await fetch(`${controlPlane.url}/apps/tickets/service-accounts`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ name: "Triage Agent", appRoles: ["triage"] }),
    });
    expect(createdSaRes.status).toBe(201);
    const sa = (await createdSaRes.json()) as { id: string; sub: string; ownerApp: string };
    expect(sa.sub.startsWith("svc:")).toBe(true);
    expect(sa.ownerApp).toBe("tickets");

    // Mint a `vv_sk_*` API key for the service account.
    const mintedRes = await fetch(`${controlPlane.url}/service-accounts/${sa.id}/keys`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ name: "prod-agent" }),
    });
    expect(mintedRes.status).toBe(201);
    const minted = (await mintedRes.json()) as { key: { id: string; allowedApps: Array<string> }; rawToken: string };
    expect(minted.rawToken.startsWith("vv_sk_")).toBe(true);
    expect(minted.key.allowedApps).toEqual(["tickets"]);

    // Introspect key hash via `/internal/edge/introspect-key`.
    const introspect = await fetch(`${controlPlane.url}/internal/edge/introspect-key`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${EDGE_SECRET}` },
      body: JSON.stringify({ keyHash: sha256Hex(minted.rawToken) }),
    });
    expect(introspect.status).toBe(200);
    expect(await introspect.json()).toMatchObject({
      active: true,
      principalType: "service",
      sub: sa.sub,
      ownerApp: "tickets",
      appScopeMode: "selected",
      allowedApps: ["tickets"],
    });

    // Edge policy for `tickets` includes the service principal with its `triage` role.
    const policy = (await (await fetch(`${controlPlane.url}/internal/edge/policy/tickets`, {
      headers: { authorization: `Bearer ${EDGE_SECRET}` },
    })).json()) as { servicePrincipals: Record<string, { appRole: string; roles: Array<string> }> };
    expect(policy.servicePrincipals[sa.sub]).toEqual({ appRole: "member", roles: ["triage"] });

    // Meta-MCP with `vv_sk_*` ONLY sees `tickets_*` tools — NOT `notes_*` (even though `notes` is internal!).
    const botTools = await mcpToolsList(controlPlane.url, minted.rawToken);
    expect(botTools.some((t) => t.startsWith("tickets_"))).toBe(true);
    expect(botTools.some((t) => t.startsWith("notes_"))).toBe(false);
    expect(botTools.some((t) => t.startsWith("control_"))).toBe(false);

    // Revoking the key immediately deactivates introspection.
    expect((await fetch(`${controlPlane.url}/service-accounts/${sa.id}/keys/${minted.key.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${aliceToken}` },
    })).status).toBe(200);

    const afterRevoke = await (await fetch(`${controlPlane.url}/internal/edge/introspect-key`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${EDGE_SECRET}` },
      body: JSON.stringify({ keyHash: sha256Hex(minted.rawToken) }),
    })).json();
    expect(afterRevoke).toEqual({ active: false });
  });

  it("supports human Personal Access Tokens (vv_pat_*) with per-app arbitrary scopes, Meta-MCP filtering, and strict control-plane REST gating", async () => {
    // Rejects `allowControlPlane: true` on a selected-app PAT.
    const invalidCp = await fetch(`${controlPlane.url}/me/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        name: "bad-cp-pat",
        appScopeMode: "selected",
        allowedApps: ["notes"],
        allowControlPlane: true,
      }),
    });
    expect(invalidCp.status).toBe(400);

    // Rejects `appPermissionCaps` referencing an app outside `allowedApps`.
    const invalidAppCaps = await fetch(`${controlPlane.url}/me/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        name: "bad-caps-pat",
        appScopeMode: "selected",
        allowedApps: ["notes"],
        appPermissionCaps: { tickets: ["items:write"] },
      }),
    });
    expect(invalidAppCaps.status).toBe(400);

    // Alice creates a PAT scoped ONLY to `notes` with arbitrary app-scoped permissions.
    const createdRes = await fetch(`${controlPlane.url}/me/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        name: "notes-only-cli",
        appScopeMode: "selected",
        allowedApps: ["notes"],
        appPermissionCaps: { notes: ["items:read", "export:csv"] },
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as {
      key: { id: string; allowControlPlane: boolean; appPermissionCaps: Record<string, Array<string>> };
      rawToken: string;
    };
    expect(created.rawToken.startsWith("vv_pat_")).toBe(true);
    expect(created.key.allowControlPlane).toBe(false);
    expect(created.key.appPermissionCaps).toEqual({ notes: ["export:csv", "items:read"] });

    // Introspection returns appPermissionCaps + allowControlPlane for Edge Gateway enforcement.
    const introspected = await (await fetch(`${controlPlane.url}/internal/edge/introspect-key`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${EDGE_SECRET}` },
      body: JSON.stringify({ keyHash: sha256Hex(created.rawToken) }),
    })).json();
    expect(introspected).toMatchObject({
      active: true,
      principalType: "user",
      appScopeMode: "selected",
      allowedApps: ["notes"],
      appPermissionCaps: { notes: ["export:csv", "items:read"] },
      allowControlPlane: false,
    });

    // Selected-app PAT is BLOCKED (403) on control-plane management REST APIs!
    const blockedRest = await fetch(`${controlPlane.url}/apps`, {
      headers: { authorization: `Bearer ${created.rawToken}` },
    });
    expect(blockedRest.status).toBe(403);

    // Meta-MCP with Alice's `notes`-only PAT sees ONLY `notes_*` tools, hiding `tickets_*` and `control_*`.
    const patTools = await mcpToolsList(controlPlane.url, created.rawToken);
    expect(patTools.some((t) => t.startsWith("notes_"))).toBe(true);
    expect(patTools.some((t) => t.startsWith("tickets_"))).toBe(false);
    expect(patTools.some((t) => t.startsWith("control_"))).toBe(false);

    // An all-app PAT with `allowControlPlane: true` CAN call control-plane REST APIs,
    // but CANNOT mint or revoke PATs (prevents self-escalation).
    const cpPatRes = await fetch(`${controlPlane.url}/me/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        name: "platform-cli",
        appScopeMode: "all",
        allowControlPlane: true,
      }),
    });
    expect(cpPatRes.status).toBe(201);
    const cpPat = (await cpPatRes.json()) as { key: { id: string; allowControlPlane: boolean }; rawToken: string };
    expect(cpPat.key.allowControlPlane).toBe(true);

    const appsRes = await fetch(`${controlPlane.url}/apps`, {
      headers: { authorization: `Bearer ${cpPat.rawToken}` },
    });
    expect(appsRes.status).toBe(200);

    const selfMint = await fetch(`${controlPlane.url}/me/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${cpPat.rawToken}` },
      body: JSON.stringify({ name: "escalated" }),
    });
    expect(selfMint.status).toBe(403);

    const selfRevoke = await fetch(`${controlPlane.url}/me/tokens/${created.key.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${cpPat.rawToken}` },
    });
    expect(selfRevoke.status).toBe(403);

    // Revoking the control-plane PAT with Alice's real OIDC token blocks subsequent requests.
    expect((await fetch(`${controlPlane.url}/me/tokens/${cpPat.key.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${aliceToken}` },
    })).status).toBe(200);

    const afterRevoke = await fetch(`${controlPlane.url}/apps`, {
      headers: { authorization: `Bearer ${cpPat.rawToken}` },
    });
    expect(afterRevoke.status).toBe(401);
  });
});
