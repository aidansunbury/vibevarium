import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevIssuer } from "@vibevarium/dev-issuer";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { afterEach, describe, expect, it } from "vitest";
import { Acl } from "./index.ts";
import { startControlPlane } from "../server.ts";
import { Database } from "../store/database.ts";
import { platformUsers } from "../store/schema.ts";
import { Registry } from "../registry/index.ts";

const tempDb = () => mkdtempSync(join(tmpdir(), `vv-admin-${randomUUID()}-`));

const savedSuperadmins = process.env.VIBEVARIUM_SUPERADMINS;
afterEach(() => {
  if (savedSuperadmins === undefined) delete process.env.VIBEVARIUM_SUPERADMINS;
  else process.env.VIBEVARIUM_SUPERADMINS = savedSuperadmins;
});

describe("admin user listing and superadmin promotion", () => {
  it("lists users from platform_users, platform_roles, and env superadmins", async () => {
    const databaseLayer = Database.pgliteLayer(tempDb());
    const aclLayer = Acl.layer({ superadmins: ["env-admin"] }).pipe(Layer.provide(databaseLayer));

    const users = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Layer.build(Layer.mergeAll(databaseLayer, aclLayer));
      const { db } = Context.get(ctx, Database);
      const acl = Context.get(ctx, Acl);

      yield* Effect.promise(() =>
        db.insert(platformUsers).values([
          {
            sub: "user-alice",
            name: "Alice",
            email: "alice@example.com",
            firstSeenAt: "2026-01-01T00:00:00.000Z",
            lastSeenAt: "2026-01-02T00:00:00.000Z",
          },
          {
            sub: "user-bob",
            name: "Bob",
            email: "bob@example.com",
            firstSeenAt: "2026-01-01T00:00:00.000Z",
            lastSeenAt: "2026-01-03T00:00:00.000Z",
          },
        ])
      );
      yield* acl.grantSuperadmin("user-alice");

      return yield* acl.listUsers();
    })));

    expect(users).toHaveLength(3);
    const bySub = new Map(users.map((u) => [u.sub, u]));
    expect(bySub.get("env-admin")).toMatchObject({
      sub: "env-admin",
      isSuperadmin: true,
      superadminSource: "env",
    });
    expect(bySub.get("user-alice")).toMatchObject({
      sub: "user-alice",
      name: "Alice",
      email: "alice@example.com",
      isSuperadmin: true,
      superadminSource: "db",
    });
    expect(bySub.get("user-bob")).toMatchObject({
      sub: "user-bob",
      name: "Bob",
      email: "bob@example.com",
      isSuperadmin: false,
      superadminSource: null,
    });
  });

  it("gates GET /platform/users and POST /platform/superadmins to superadmins and allows promotion", async () => {
    const issuer = await startDevIssuer({
      port: 0,
      audiences: ["https://api.vibevarium.test/mcp"],
    });
    const mintToken = async (sub: string, name: string) => {
      const url = new URL("/dev/token", issuer.issuer);
      url.searchParams.set("sub", sub);
      url.searchParams.set("name", name);
      url.searchParams.set("aud", "https://api.vibevarium.test/mcp");
      const res = await fetch(url);
      const body = await res.json() as { access_token: string };
      return body.access_token;
    };

    process.env.VIBEVARIUM_SUPERADMINS = "super-1";
    const scope = Effect.runSync(Scope.make());
    try {
      const cp = await Effect.runPromise(
        startControlPlane({
          port: 0,
          databasePath: tempDb(),
          discoveryIntervalMs: 0,
          oidc: { issuer: issuer.issuer, audience: "https://api.vibevarium.test/mcp" },
        }).pipe(Scope.provide(scope)),
      );

      const superToken = await mintToken("super-1", "Super One");
      const memberToken = await mintToken("member-1", "Member One");

      // Non-superadmin cannot list users or promote anyone.
      const forbiddenList = await fetch(`${cp.url}/platform/users`, {
        headers: { authorization: `Bearer ${memberToken}` },
      });
      expect(forbiddenList.status).toBe(403);

      const forbiddenPromote = await fetch(`${cp.url}/platform/superadmins`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${memberToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ sub: "member-1" }),
      });
      expect(forbiddenPromote.status).toBe(403);

      // Superadmin can list users.
      const initialList = await fetch(`${cp.url}/platform/users`, {
        headers: { authorization: `Bearer ${superToken}` },
      });
      expect(initialList.status).toBe(200);
      const initialBody = await initialList.json() as { users: Array<{ sub: string; isSuperadmin: boolean }> };
      expect(initialBody.users.some((u) => u.sub === "super-1" && u.isSuperadmin)).toBe(true);

      const register = (name: string, token: string, previewOf?: string) =>
        fetch(`${cp.url}/apps`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ name, url: "https://example.test/mcp", previewOf }),
        });
      const parent = "restricted-app";
      const preview = "restricted-app-pr-1";
      expect((await register(parent, superToken)).status).toBe(201);
      expect((await register(preview, memberToken, parent)).status).toBe(201);
      // A refresh must preserve the original creator and preview lineage.
      expect((await register(preview, superToken)).status).toBe(201);
      const changeVisibility = (name: string) => fetch(`${cp.url}/apps/${name}/acl/visibility`, {
        method: "PUT",
        headers: { authorization: `Bearer ${superToken}`, "content-type": "application/json" },
        body: JSON.stringify({ visibility: "restricted" }),
      });
      expect((await changeVisibility(parent)).status).toBe(200);
      expect((await changeVisibility(preview)).status).toBe(409);
      const readAcl = (token: string) => fetch(`${cp.url}/apps/${preview}/acl`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect((await readAcl(memberToken)).status).toBe(403);
      const previewAcl = await readAcl(superToken);
      expect(await previewAcl.json()).toMatchObject({
        policyApp: parent,
        visibility: "restricted",
        createdBy: "member-1",
        members: [{ userSub: "super-1", role: "admin" }],
        caller: { isAdmin: true, isSuperadmin: true },
      });
      const previews = await fetch(`${cp.url}/previews`, {
        headers: { authorization: `Bearer ${memberToken}` },
      });
      expect(await previews.json()).toEqual({ previews: [] });

      const addParentMember = await fetch(`${cp.url}/apps/${parent}/acl/members`, {
        method: "POST",
        headers: { authorization: `Bearer ${superToken}`, "content-type": "application/json" },
        body: JSON.stringify({ sub: "member-1", role: "member" }),
      });
      expect(addParentMember.status).toBe(201);
      const inheritedAccess = await readAcl(memberToken);
      expect(inheritedAccess.status).toBe(200);
      expect(await inheritedAccess.json()).toMatchObject({
        caller: { isAdmin: false, isSuperadmin: false },
      });

      const search = (token: string) => fetch(`${cp.url}/apps/${parent}/acl/users?q=ada`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect((await search(memberToken)).status).toBe(403);
      const appAdmin = await fetch(`${cp.url}/apps/${parent}/acl/members`, {
        method: "POST",
        headers: { authorization: `Bearer ${superToken}`, "content-type": "application/json" },
        body: JSON.stringify({ sub: "member-1", role: "admin" }),
      });
      expect(appAdmin.status).toBe(201);
      expect((await search(memberToken)).status).toBe(200);

      // Superadmin promotes member-1.
      const promote = await fetch(`${cp.url}/platform/superadmins`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${superToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ sub: "member-1" }),
      });
      expect(promote.status).toBe(201);

      // Promoted member-1 can now list users and sees themselves as superadmin.
      const promotedList = await fetch(`${cp.url}/platform/users`, {
        headers: { authorization: `Bearer ${memberToken}` },
      });
      expect(promotedList.status).toBe(200);
      const promotedBody = await promotedList.json() as {
        users: Array<{ sub: string; isSuperadmin: boolean; superadminSource: string | null }>;
      };
      expect(promotedBody.users.find((u) => u.sub === "member-1")).toMatchObject({
        sub: "member-1",
        isSuperadmin: true,
        superadminSource: "db",
      });
    } finally {
      await Effect.runPromise(Scope.close(scope, { _tag: "Success", value: undefined } as never));
      await issuer.close();
    }
  }, 30_000);

  it("resolves member and creator display names on app ACLs", async () => {
    const databaseLayer = Database.pgliteLayer(tempDb());
    const aclLayer = Acl.layer().pipe(Layer.provide(databaseLayer));
    const registryLayer = Registry.layer.pipe(Layer.provide(databaseLayer));

    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Layer.build(Layer.mergeAll(databaseLayer, aclLayer, registryLayer));
      const { db } = Context.get(ctx, Database);
      const acl = Context.get(ctx, Acl);
      const registry = Context.get(ctx, Registry);

      yield* registry.register({
        name: "demo-app",
        url: "https://demo-app.vibevarium.com/mcp",
        repoUrl: "https://github.com/vibevarium-sandbox/demo-app",
      }, undefined, "user-ada");
      yield* Effect.promise(() =>
        db.insert(platformUsers).values({
          sub: "user-ada",
          name: "Ada Lovelace",
          email: "ada@example.com",
          firstSeenAt: "2026-01-01T00:00:00.000Z",
          lastSeenAt: "2026-01-02T00:00:00.000Z",
        })
      );
      const view = yield* acl.getAcl("demo-app");
      const members = yield* acl.listMembers("demo-app");
      const matches = yield* acl.searchUsers("LOVELACE ada@example");
      const wildcard = yield* acl.searchUsers("%");
      return { view, members, matches, wildcard };
    })));

    expect(result.matches).toEqual([{ sub: "user-ada", name: "Ada Lovelace", email: "ada@example.com" }]);
    expect(result.wildcard).toEqual([]);
    expect(result.view._tag).toBe("Some");
    if (result.view._tag === "Some") {
      expect(result.view.value).toMatchObject({
        createdBy: "user-ada",
        createdByName: "Ada Lovelace",
        createdByEmail: "ada@example.com",
      });
    }
    expect(result.members).toHaveLength(1);
    expect(result.members[0]).toMatchObject({
      userSub: "user-ada",
      userName: "Ada Lovelace",
      userEmail: "ada@example.com",
      role: "admin",
    });
  });
});
