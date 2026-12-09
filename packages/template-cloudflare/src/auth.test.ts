import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Effect from "effect/Effect";
import { HttpServerRequest, fromWeb } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import {
  authzManifestRoute,
  can,
  CurrentActor,
  defineAuthz,
  EDGE_ACTOR_HEADER,
  hasPermission,
  hasRole,
  requireAppAdmin,
  requireAuth,
  requirePermission,
  requireRole,
  type Actor,
} from "./auth.ts";

const encodeActor = (actor: Actor): string =>
  Buffer.from(JSON.stringify(actor), "utf8").toString("base64url");

const runHandler = async (
  handler: Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest>,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: unknown }> => {
  const req = fromWeb(new Request("https://tickets.vibevarium.test/test", { headers }));
  const response = await Effect.runPromise(handler.pipe(Effect.provideService(HttpServerRequest, req)));
  const web = HttpServerResponse.toWeb(response);
  return { status: web.status, body: await web.json() };
};

void describe("template-cloudflare slim edge auth & progressive RBAC", () => {
  void it("Level 0: decodes x-vibevarium-actor in edge mode and rejects missing/tampered header with 401", async () => {
    const okHandler = requireAuth(
      Effect.map(CurrentActor, (actor) => HttpServerResponse.jsonUnsafe({ actor })),
      { TERRARIUM_EDGE_MODE: "on" },
    );

    const missing = await runHandler(okHandler);
    assert.equal(missing.status, 401);

    const malformed = await runHandler(okHandler, { [EDGE_ACTOR_HEADER]: "not-valid-base64" });
    assert.equal(malformed.status, 401);

    const actor: Actor = {
      sub: "user-ada",
      name: "Ada",
      type: "user",
      isSuperadmin: false,
      appRole: "member",
      roles: ["viewer"],
      permissions: ["tickets:read"],
    };
    const ok = await runHandler(okHandler, { [EDGE_ACTOR_HEADER]: encodeActor(actor) });
    assert.equal(ok.status, 200);
    assert.deepEqual((ok.body as { actor: Actor }).actor, actor);
  });

  void it("Level 0 local dev: provides local-dev admin fallback when VIBEVARIUM_EDGE_MODE is off", async () => {
    const handler = requireAuth(
      Effect.map(CurrentActor, (actor) => HttpServerResponse.jsonUnsafe({ actor })),
      {},
    );
    const res = await runHandler(handler);
    assert.equal(res.status, 200);
    const body = res.body as { actor: Actor };
    assert.equal(body.actor.sub, "local-dev");
    assert.equal(body.actor.appRole, "admin");
    assert.equal(body.actor.isSuperadmin, true);
  });

  void it("Level 1: requireAppAdmin allows admin/superadmin and blocks member with 403", async () => {
    const handler = requireAuth(
      requireAppAdmin(Effect.succeed(HttpServerResponse.jsonUnsafe({ ok: true }))),
      { VIBEVARIUM_EDGE_MODE: "on" },
    );

    const memberRes = await runHandler(handler, {
      [EDGE_ACTOR_HEADER]: encodeActor({
        sub: "user-bob",
        type: "user",
        isSuperadmin: false,
        appRole: "member",
        roles: [],
        permissions: [],
      }),
    });
    assert.equal(memberRes.status, 403);

    const adminRes = await runHandler(handler, {
      [EDGE_ACTOR_HEADER]: encodeActor({
        sub: "user-ada",
        type: "user",
        isSuperadmin: false,
        appRole: "admin",
        roles: [],
        permissions: [],
      }),
    });
    assert.equal(adminRes.status, 200);
  });

  void it("Level 2: defineAuthz + authzManifestRoute + requireRole + requirePermission with token scope attenuation", async () => {
    const manifest = defineAuthz({
      roles: {
        viewer: ["tickets:read"],
        triage: ["tickets:read", "tickets:write"],
        admin: ["tickets:*"],
      },
      defaultInternalRole: "viewer",
      platformRoleMap: { admin: "admin", member: "viewer" },
    });

    const manifestResp = HttpServerResponse.toWeb(authzManifestRoute(manifest));
    assert.equal(manifestResp.status, 200);
    assert.deepEqual(await manifestResp.json(), manifest);

    const triageActor: Actor = {
      sub: "svc:triage-bot",
      name: "Triage Bot",
      type: "service",
      isSuperadmin: false,
      appRole: "member",
      roles: ["triage"],
      permissions: ["tickets:read", "tickets:write"],
    };
    assert.equal(hasRole(triageActor, "triage"), true);
    assert.equal(hasRole(triageActor, "admin"), false);
    assert.equal(hasPermission(triageActor, "tickets:write"), true);
    assert.equal(hasPermission(triageActor, "tickets:delete"), false);

    // Superadmin with read-only token cap MUST NOT bypass permission attenuation.
    const readOnlySuperadmin: Actor = {
      sub: "user-root",
      type: "user",
      isSuperadmin: true,
      appRole: "admin",
      roles: ["admin"],
      permissions: ["tickets:read"],
      tokenScopes: ["*:read"],
    };
    assert.equal(hasPermission(readOnlySuperadmin, "tickets:read"), true);
    assert.equal(hasPermission(readOnlySuperadmin, "tickets:write"), false);

    const writeHandler = requireAuth(
      requirePermission("tickets:write")(Effect.succeed(HttpServerResponse.jsonUnsafe({ ok: true }))),
      { TERRARIUM_EDGE_MODE: "on" },
    );
    const blocked = await runHandler(writeHandler, {
      [EDGE_ACTOR_HEADER]: encodeActor(readOnlySuperadmin),
    });
    assert.equal(blocked.status, 403);

    const roleHandler = requireAuth(
      requireRole("triage")(Effect.succeed(HttpServerResponse.jsonUnsafe({ ok: true }))),
      { TERRARIUM_EDGE_MODE: "on" },
    );
    const allowed = await runHandler(roleHandler, {
      [EDGE_ACTOR_HEADER]: encodeActor(triageActor),
    });
    assert.equal(allowed.status, 200);
  });

  void it("Level 3: AuthZEN-shaped can(actor, action, resource) supports owner check, overridePermission, and custom rules", () => {
    const alice: Actor = {
      sub: "user-alice",
      type: "user",
      isSuperadmin: false,
      appRole: "member",
      roles: ["editor"],
      permissions: ["ticket:edit"],
    };
    const admin: Actor = {
      sub: "user-admin",
      type: "user",
      isSuperadmin: false,
      appRole: "admin",
      roles: ["admin"],
      permissions: ["ticket:*"],
    };

    const ownTicket = { type: "ticket", id: "t-1", ownerSub: "user-alice", team: "eng" };
    const otherTicket = { type: "ticket", id: "t-2", ownerSub: "user-bob", team: "eng" };

    assert.equal(can(alice, "edit", ownTicket), true);
    assert.equal(can(alice, "edit", otherTicket), false);
    assert.equal(can(admin, "edit", otherTicket, { overridePermission: "ticket:admin" }), true);
    assert.equal(
      can(alice, "edit", otherTicket, { rule: (_sub, _act, res) => res.team === "eng" }),
      true,
    );
  });
});
