import { describe, expect, it } from "vitest";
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
} from "../src/server/platform/auth.ts";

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

describe("edge auth & progressive RBAC", () => {
  it("Level 0: decodes x-vibevarium-actor in edge mode and rejects missing/tampered header with 401", async () => {
    const okHandler = requireAuth(
      Effect.map(CurrentActor, (actor) => HttpServerResponse.jsonUnsafe({ actor })),
      { VIBEVARIUM_EDGE_MODE: "on" },
    );

    const missing = await runHandler(okHandler);
    expect(missing.status).toBe(401);

    const malformed = await runHandler(okHandler, { [EDGE_ACTOR_HEADER]: "not-valid-base64" });
    expect(malformed.status).toBe(401);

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
    expect(ok.status).toBe(200);
    expect((ok.body as { actor: Actor }).actor).toEqual(actor);
  });

  it("Level 0 local dev: provides local-dev admin fallback when VIBEVARIUM_EDGE_MODE is off", async () => {
    const handler = requireAuth(
      Effect.map(CurrentActor, (actor) => HttpServerResponse.jsonUnsafe({ actor })),
      {},
    );
    const res = await runHandler(handler);
    expect(res.status).toBe(200);
    const body = res.body as { actor: Actor };
    expect(body.actor.sub).toBe("local-dev");
    expect(body.actor.appRole).toBe("admin");
    expect(body.actor.isSuperadmin).toBe(true);
  });

  it("Level 1: requireAppAdmin allows admin/superadmin and blocks member with 403", async () => {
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
    expect(memberRes.status).toBe(403);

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
    expect(adminRes.status).toBe(200);
  });

  it("Level 2: defineAuthz + authzManifestRoute + requireRole + requirePermission with token scope attenuation", async () => {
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
    expect(manifestResp.status).toBe(200);
    expect(await manifestResp.json()).toEqual(manifest);

    const triageActor: Actor = {
      sub: "svc:triage-bot",
      name: "Triage Bot",
      type: "service",
      isSuperadmin: false,
      appRole: "member",
      roles: ["triage"],
      permissions: ["tickets:read", "tickets:write"],
    };
    expect(hasRole(triageActor, "triage")).toBe(true);
    expect(hasRole(triageActor, "admin")).toBe(false);
    expect(hasPermission(triageActor, "tickets:write")).toBe(true);
    expect(hasPermission(triageActor, "tickets:delete")).toBe(false);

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
    expect(hasPermission(readOnlySuperadmin, "tickets:read")).toBe(true);
    expect(hasPermission(readOnlySuperadmin, "tickets:write")).toBe(false);

    const writeHandler = requireAuth(
      requirePermission("tickets:write")(Effect.succeed(HttpServerResponse.jsonUnsafe({ ok: true }))),
      { VIBEVARIUM_EDGE_MODE: "on" },
    );
    const blocked = await runHandler(writeHandler, {
      [EDGE_ACTOR_HEADER]: encodeActor(readOnlySuperadmin),
    });
    expect(blocked.status).toBe(403);

    const roleHandler = requireAuth(
      requireRole("triage")(Effect.succeed(HttpServerResponse.jsonUnsafe({ ok: true }))),
      { VIBEVARIUM_EDGE_MODE: "on" },
    );
    const allowed = await runHandler(roleHandler, {
      [EDGE_ACTOR_HEADER]: encodeActor(triageActor),
    });
    expect(allowed.status).toBe(200);
  });

  it("Level 3: AuthZEN-shaped can(actor, action, resource) supports owner check, overridePermission, and custom rules", () => {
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

    expect(can(alice, "edit", ownTicket)).toBe(true);
    expect(can(alice, "edit", otherTicket)).toBe(false);
    expect(can(admin, "edit", otherTicket, { overridePermission: "ticket:admin" })).toBe(true);
    expect(
      can(alice, "edit", otherTicket, { rule: (_sub, _act, res) => res.team === "eng" }),
    ).toBe(true);
  });
});
