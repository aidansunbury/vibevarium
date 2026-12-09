import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createEdgeGatewayHandler, type DispatchNamespaceLike } from "./handler.ts";
import {
  EDGE_ACTOR_HEADER,
  intersectPermissions,
  type RuntimeAclPolicy,
  type VerifiedEdgeActor,
} from "./policy.ts";

const decodeActor = (raw: string | null): VerifiedEdgeActor => {
  expect(raw).toBeTruthy();
  const json = Buffer.from(raw!, "base64url").toString("utf8");
  return JSON.parse(json) as VerifiedEdgeActor;
};

interface MockControlPlaneState {
  policies: Record<string, RuntimeAclPolicy>;
  sessions: Record<string, { sub: string; name: string }>;
  keysByHash: Record<
    string,
    {
      active: true;
      keyId: string;
      principalType: "user" | "service";
      sub: string;
      name: string | null;
      ownerApp: string | null;
      appScopeMode: "all" | "selected";
      allowedApps: ReadonlyArray<string>;
      permissionCaps: ReadonlyArray<string> | null;
      appPermissionCaps?: Readonly<Record<string, ReadonlyArray<string>>> | null;
    }
  >;
  offline: boolean;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

describe("Edge Dispatch Gateway (Workers for Platforms access barrier)", () => {
  const edgeSecret = "edge-gateway-test-secret-0123456789";
  let privateKey: CryptoKey;
  let jwkPublic: Record<string, unknown>;
  let controlPlaneUrl = "";
  let closeControlPlane: () => Promise<void> = async () => {};
  let state: MockControlPlaneState;
  let dispatched: Array<{ app: string; url: string; method: string; headers: Record<string, string> }>;

  const makeDispatcher = (): DispatchNamespaceLike => ({
    get: (appName) => ({
      fetch: async (request: Request) => {
        const headers: Record<string, string> = {};
        request.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        dispatched.push({ app: appName, url: request.url, method: request.method, headers });
        return Response.json({
          app: appName,
          actorHeader: request.headers.get(EDGE_ACTOR_HEADER),
          spoofed: request.headers.get("x-vibevarium-spoof"),
        });
      },
    }),
  });

  beforeAll(async () => {
    const pair = await generateKeyPair("EdDSA");
    privateKey = pair.privateKey;
    const exported = await exportJWK(pair.publicKey);
    jwkPublic = { ...exported, kid: "test-broker-kid", alg: "EdDSA", use: "sig" };

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (state.offline) {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "unavailable" }));
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/.well-known/jwks.json") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ keys: [jwkPublic] }));
        return;
      }

      if (url.pathname.startsWith("/internal/edge/")) {
        if (req.headers.authorization !== `Bearer ${edgeSecret}`) {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: "bad_edge_secret" }));
          return;
        }
        if (url.pathname.startsWith("/internal/edge/policy/")) {
          const app = decodeURIComponent(url.pathname.slice("/internal/edge/policy/".length));
          const policy = state.policies[app];
          if (!policy) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: "not_found" }));
            return;
          }
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(policy));
          return;
        }

        const chunks: Array<Buffer> = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, string>;

        if (url.pathname === "/internal/edge/verify-session") {
          const session = state.sessions[body.cookie ?? ""];
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify(
              session ? { active: true, actor: { sub: session.sub, name: session.name } } : { active: false },
            ),
          );
          return;
        }
        if (url.pathname === "/internal/edge/introspect-key") {
          const found = state.keysByHash[body.keyHash ?? ""];
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(found ?? { active: false }));
          return;
        }
      }

      res.statusCode = 404;
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock control plane");
    controlPlaneUrl = `http://127.0.0.1:${addr.port}`;
    closeControlPlane = () => new Promise<void>((resolve) => server.close(() => resolve()));
  });

  afterAll(async () => {
    await closeControlPlane();
  });

  beforeEach(() => {
    dispatched = [];
    state = {
      offline: false,
      sessions: {
        "sess-ada": { sub: "user-ada", name: "Ada Lovelace" },
        "sess-outsider": { sub: "user-outsider", name: "Outsider" },
        "sess-super": { sub: "user-super", name: "Super Admin" },
      },
      keysByHash: {},
      policies: {
        tickets: {
          app: "tickets",
          policyApp: "tickets",
          visibility: "restricted",
          superadmins: ["user-super"],
          members: {
            "user-ada": { appRole: "admin", roles: ["triage"] },
          },
          servicePrincipals: {
            "svc:triage-bot": { appRole: "member", roles: ["triage"] },
          },
          systemSubs: [],
          publicPaths: [
            { method: "POST", pathPattern: "/webhooks/stripe" },
            { method: "GET", pathPattern: "/public/*" },
          ],
          authzManifest: {
            roles: {
              viewer: ["tickets:read"],
              triage: ["tickets:read", "tickets:write"],
              admin: ["tickets:*"],
            },
            defaultInternalRole: "viewer",
            platformRoleMap: { admin: "admin", member: "viewer" },
          },
          updatedAt: new Date().toISOString(),
        },
        "tickets-pr-7": {
          app: "tickets-pr-7",
          policyApp: "tickets",
          visibility: "restricted",
          superadmins: ["user-super"],
          members: {
            "user-ada": { appRole: "admin", roles: ["triage"] },
          },
          servicePrincipals: {},
          systemSubs: [],
          publicPaths: [],
          authzManifest: null,
          updatedAt: new Date().toISOString(),
        },
        notes: {
          app: "notes",
          policyApp: "notes",
          visibility: "internal",
          superadmins: ["user-super"],
          members: {},
          servicePrincipals: {},
          systemSubs: [],
          publicPaths: [],
          authzManifest: {
            roles: {
              reader: ["notes:read"],
              editor: ["notes:read", "notes:write"],
            },
            defaultInternalRole: "reader",
          },
          updatedAt: new Date().toISOString(),
        },
      },
    };
  });

  const makeHandler = (opts: { cacheTtlMs?: number; staleMaxMs?: number } = {}) =>
    createEdgeGatewayHandler(
      {
        domain: "vibevarium.test",
        controlPlaneUrl,
        edgeSecret,
        cacheTtlMs: opts.cacheTtlMs ?? 60_000,
        staleMaxMs: opts.staleMaxMs ?? 60_000,
      },
      { dispatcher: makeDispatcher() },
    );

  it("blocks unauthenticated browsers (even static /) with 302 to login and unauthenticated API/MCP with 401 — app is NEVER invoked", async () => {
    const handler = makeHandler();

    const htmlRes = await handler(
      new Request("https://tickets.vibevarium.test/", { headers: { accept: "text/html" } }),
    );
    expect(htmlRes.status).toBe(302);
    expect(htmlRes.headers.get("location")).toBe(
      `${controlPlaneUrl}/auth/login?returnTo=${encodeURIComponent("https://tickets.vibevarium.test/")}`,
    );

    const apiRes = await handler(
      new Request("https://tickets.vibevarium.test/mcp", { method: "POST" }),
    );
    expect(apiRes.status).toBe(401);
    expect(apiRes.headers.get("www-authenticate")).toContain("resource_metadata=");

    // Critical invariant: app Worker was NEVER invoked.
    expect(dispatched).toHaveLength(0);
  });

  it("allows /health and platform-managed publicPaths without auth, stripping spoofed x-vibevarium-* headers", async () => {
    const handler = makeHandler();

    const spoofHeaders = {
      [EDGE_ACTOR_HEADER]: "spoofed-actor-payload",
      "x-vibevarium-spoof": "evil",
    };

    const health = await handler(new Request("https://tickets.vibevarium.test/health", { headers: spoofHeaders }));
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as { actorHeader: string | null; spoofed: string | null };
    expect(healthJson.actorHeader).toBeNull();
    expect(healthJson.spoofed).toBeNull();

    const webhook = await handler(
      new Request("https://tickets.vibevarium.test/webhooks/stripe", { method: "POST", headers: spoofHeaders }),
    );
    expect(webhook.status).toBe(200);

    // Wrong HTTP method on method-restricted public path must still require auth.
    const wrongMethod = await handler(
      new Request("https://tickets.vibevarium.test/webhooks/stripe", { method: "GET" }),
    );
    expect(wrongMethod.status).toBe(401);

    // Prefix wildcard `/public/*`
    const publicAsset = await handler(
      new Request("https://tickets.vibevarium.test/public/logo.svg", { method: "GET" }),
    );
    expect(publicAsset.status).toBe(200);
  });

  it("enforces internal vs restricted visibility for cookie sessions, including preview policyApp inheritance and RBAC resolution", async () => {
    const handler = makeHandler();

    // Outsider can access `internal` app `notes` and receives defaultInternalRole ("reader") permissions.
    const notesRes = await handler(
      new Request("https://notes.vibevarium.test/api/notes", {
        headers: { cookie: "vibevarium_session=sess-outsider" },
      }),
    );
    expect(notesRes.status).toBe(200);
    const notesActor = decodeActor(((await notesRes.json()) as { actorHeader: string }).actorHeader);
    expect(notesActor.sub).toBe("user-outsider");
    expect(notesActor.roles).toContain("reader");
    expect(notesActor.permissions).toEqual(["notes:read"]);

    // Outsider is blocked with 403 HTML on `restricted` app `tickets` (app never invoked).
    const beforeCount = dispatched.length;
    const blockedRes = await handler(
      new Request("https://tickets.vibevarium.test/", {
        headers: { cookie: "vibevarium_session=sess-outsider", accept: "text/html" },
      }),
    );
    expect(blockedRes.status).toBe(403);
    expect(blockedRes.headers.get("content-type")).toContain("text/html");
    expect(dispatched.length).toBe(beforeCount);

    // Member Ada is allowed on `tickets` with resolved admin + triage RBAC roles & permissions.
    const adaRes = await handler(
      new Request("https://tickets.vibevarium.test/api/tickets", {
        headers: { cookie: "vibevarium_session=sess-ada" },
      }),
    );
    expect(adaRes.status).toBe(200);
    const adaActor = decodeActor(((await adaRes.json()) as { actorHeader: string }).actorHeader);
    expect(adaActor.sub).toBe("user-ada");
    expect(adaActor.appRole).toBe("admin");
    expect(adaActor.roles).toEqual(expect.arrayContaining(["triage", "admin"]));
    expect(adaActor.permissions).toContain("tickets:*");

    // Preview `tickets-pr-7` inherits parent `tickets` restricted policy: outsider 403, Ada 200.
    const previewDenied = await handler(
      new Request("https://tickets-pr-7.vibevarium.test/", {
        headers: { cookie: "vibevarium_session=sess-outsider" },
      }),
    );
    expect(previewDenied.status).toBe(403);
    const previewAllowed = await handler(
      new Request("https://tickets-pr-7.vibevarium.test/", {
        headers: { cookie: "vibevarium_session=sess-ada" },
      }),
    );
    expect(previewAllowed.status).toBe(200);

    // Superadmin bypasses restricted ACL.
    const superRes = await handler(
      new Request("https://tickets.vibevarium.test/", {
        headers: { cookie: "vibevarium_session=sess-super" },
      }),
    );
    expect(superRes.status).toBe(200);
    const superActor = decodeActor(((await superRes.json()) as { actorHeader: string }).actorHeader);
    expect(superActor.isSuperadmin).toBe(true);
    expect(superActor.appRole).toBe("admin");
  });

  it("enforces service account deny-by-default (even on internal apps) and PAT app scoping + read-only caps", async () => {
    const handler = makeHandler();
    const botToken = "vv_sk_test_triage_bot_token";
    state.keysByHash[sha256(botToken)] = {
      active: true,
      keyId: "key-bot-1",
      principalType: "service",
      sub: "svc:triage-bot",
      name: "Triage Bot",
      ownerApp: "tickets",
      appScopeMode: "selected",
      allowedApps: ["tickets"],
      permissionCaps: null,
    };

    // Allowed on `tickets` (explicitly in servicePrincipals).
    const botOk = await handler(
      new Request("https://tickets.vibevarium.test/api/tickets", {
        headers: { authorization: `Bearer ${botToken}` },
      }),
    );
    expect(botOk.status).toBe(200);
    const botActor = decodeActor(((await botOk.json()) as { actorHeader: string }).actorHeader);
    expect(botActor.type).toBe("service");
    expect(botActor.sub).toBe("svc:triage-bot");
    expect(botActor.permissions).toEqual(expect.arrayContaining(["tickets:read", "tickets:write"]));

    // Denied on `notes` even though `notes` is `internal`!
    const botDenied = await handler(
      new Request("https://notes.vibevarium.test/api/notes", {
        headers: { authorization: `Bearer ${botToken}` },
      }),
    );
    expect(botDenied.status).toBe(403);

    // Cross-app service account with `appScopeMode: "all"` is STILL denied on `internal` `notes` without membership.
    const crossBotToken = "vv_sk_test_cross_bot_token";
    state.keysByHash[sha256(crossBotToken)] = {
      active: true,
      keyId: "key-cross-1",
      principalType: "service",
      sub: "svc:cross-bot",
      name: "Cross Bot",
      ownerApp: null,
      appScopeMode: "all",
      allowedApps: [],
      permissionCaps: null,
    };
    const crossBotDenied = await handler(
      new Request("https://notes.vibevarium.test/api/notes", {
        headers: { authorization: `Bearer ${crossBotToken}` },
      }),
    );
    expect(crossBotDenied.status).toBe(403);

    // Human PAT scoped to `tickets` only + read-only cap (`*:read`).
    const patToken = "vv_pat_test_ada_readonly";
    state.keysByHash[sha256(patToken)] = {
      active: true,
      keyId: "key-pat-1",
      principalType: "user",
      sub: "user-ada",
      name: "Ada Lovelace",
      ownerApp: null,
      appScopeMode: "selected",
      allowedApps: ["tickets"],
      permissionCaps: ["*:read"],
    };
    const patOnTickets = await handler(
      new Request("https://tickets.vibevarium.test/api/tickets", {
        headers: { authorization: `Bearer ${patToken}` },
      }),
    );
    expect(patOnTickets.status).toBe(200);
    const patActor = decodeActor(((await patOnTickets.json()) as { actorHeader: string }).actorHeader);
    expect(patActor.permissions).toEqual(["tickets:read"]);
    expect(patActor.tokenScopes).toEqual(["*:read"]);

    // Same PAT calling `notes` directly is blocked 403 by token scope!
    const patOnNotes = await handler(
      new Request("https://notes.vibevarium.test/api/notes", {
        headers: { authorization: `Bearer ${patToken}` },
      }),
    );
    expect(patOnNotes.status).toBe(403);
  });

  it("verifies Control-Plane MCP OAuth Broker EdDSA JWTs and blocks direct calls to out-of-scope apps", async () => {
    const handler = makeHandler();
    const brokerJwt = await new SignJWT({
      name: "Ada Lovelace",
      grant_id: "grant-1",
      client_id: "client-claude",
      app_scope: { mode: "selected", apps: ["tickets"] },
      allow_control_tools: false,
      permission_caps: ["*:read"],
    })
      .setProtectedHeader({ alg: "EdDSA", kid: "test-broker-kid" })
      .setIssuer(controlPlaneUrl)
      .setSubject("user-ada")
      .setAudience(`${controlPlaneUrl}/mcp`)
      .setIssuedAt()
      .setExpirationTime("15m")
      .sign(privateKey);

    // Direct call to granted app `tickets` succeeds with read-only cap applied.
    const okRes = await handler(
      new Request("https://tickets.vibevarium.test/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${brokerJwt}` },
      }),
    );
    expect(okRes.status).toBe(200);
    const actor = decodeActor(((await okRes.json()) as { actorHeader: string }).actorHeader);
    expect(actor.sub).toBe("user-ada");
    expect(actor.permissions).toEqual(["tickets:read"]);

    // Direct call to non-granted `internal` app `notes` is blocked 403 at the edge!
    const blockedRes = await handler(
      new Request("https://notes.vibevarium.test/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${brokerJwt}` },
      }),
    );
    expect(blockedRes.status).toBe(403);
    expect(dispatched.filter((d) => d.app === "notes")).toHaveLength(0);
  });

  it("narrows wildcard permissions accurately and isolates overlapping per-app arbitrary scopes without collision", async () => {
    // Unit-level wildcard narrowing checks
    expect(intersectPermissions(["tickets:*"], ["tickets:read"])).toEqual(["tickets:read"]);
    expect(intersectPermissions(["tickets:*"], ["*:read"])).toEqual(["tickets:read"]);
    expect(intersectPermissions(["tickets:read", "tickets:write"], ["*:read"])).toEqual(["tickets:read"]);
    expect(intersectPermissions(["*"], ["custom:export"])).toEqual(["custom:export"]);
    expect(intersectPermissions(["items:read"], ["items:write"])).toEqual([]);

    // Give BOTH `tickets` and `notes` identical, overlapping RBAC permission names (`items:read`, `items:write`, `items:*`)
    state.policies.tickets = {
      ...state.policies.tickets!,
      authzManifest: {
        roles: {
          admin: ["items:*"],
        },
        platformRoleMap: { admin: "admin" },
      },
    };
    state.policies.notes = {
      ...state.policies.notes!,
      members: {
        "user-ada": { appRole: "admin", roles: [] },
      },
      authzManifest: {
        roles: {
          admin: ["items:*"],
        },
        platformRoleMap: { admin: "admin" },
      },
    };

    const handler = makeHandler();
    const scopedPat = "vv_pat_per_app_overlapping_scopes";
    state.keysByHash[sha256(scopedPat)] = {
      active: true,
      keyId: "key-pat-per-app",
      principalType: "user",
      sub: "user-ada",
      name: "Ada Lovelace",
      ownerApp: null,
      appScopeMode: "selected",
      allowedApps: ["tickets", "notes"],
      permissionCaps: null,
      appPermissionCaps: {
        tickets: ["items:write"],
        notes: ["items:read"],
      },
    };

    // On `tickets`, Ada's `items:*` narrows strictly to `items:write`.
    const ticketsRes = await handler(
      new Request("https://tickets.vibevarium.test/api/items", {
        headers: { authorization: `Bearer ${scopedPat}` },
      }),
    );
    expect(ticketsRes.status).toBe(200);
    const ticketsActor = decodeActor(((await ticketsRes.json()) as { actorHeader: string }).actorHeader);
    expect(ticketsActor.permissions).toEqual(["items:write"]);
    expect(ticketsActor.tokenScopes).toEqual(["items:write"]);

    // On `notes`, the SAME PAT narrows Ada's `items:*` strictly to `items:read` — zero collision!
    const notesRes = await handler(
      new Request("https://notes.vibevarium.test/api/items", {
        headers: { authorization: `Bearer ${scopedPat}` },
      }),
    );
    expect(notesRes.status).toBe(200);
    const notesActor = decodeActor(((await notesRes.json()) as { actorHeader: string }).actorHeader);
    expect(notesActor.permissions).toEqual(["items:read"]);
    expect(notesActor.tokenScopes).toEqual(["items:read"]);

    // Combining global `*:read` cap + per-app `items:read, items:write` narrows to `items:read`!
    const combinedPat = "vv_pat_combined_global_and_per_app";
    state.keysByHash[sha256(combinedPat)] = {
      active: true,
      keyId: "key-pat-combined",
      principalType: "user",
      sub: "user-ada",
      name: "Ada Lovelace",
      ownerApp: null,
      appScopeMode: "selected",
      allowedApps: ["tickets"],
      permissionCaps: ["*:read"],
      appPermissionCaps: {
        tickets: ["items:read", "items:write"],
      },
    };
    const combinedRes = await handler(
      new Request("https://tickets.vibevarium.test/api/items", {
        headers: { authorization: `Bearer ${combinedPat}` },
      }),
    );
    expect(combinedRes.status).toBe(200);
    const combinedActor = decodeActor(((await combinedRes.json()) as { actorHeader: string }).actorHeader);
    expect(combinedActor.permissions).toEqual(["items:read"]);
    expect(combinedActor.tokenScopes).toEqual(["items:read"]);
  });

  it("fails closed with 503 when control plane is unreachable and no cached policy exists", async () => {
    state.offline = true;
    const handler = makeHandler();

    const res = await handler(
      new Request("https://tickets.vibevarium.test/api/tickets", {
        headers: { cookie: "vibevarium_session=sess-ada" },
      }),
    );
    expect(res.status).toBe(503);
    expect(dispatched).toHaveLength(0);
  });
});
