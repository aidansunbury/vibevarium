import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { describe, expect, it } from "vitest";
import { Acl } from "../acl/index.ts";
import { Registry } from "../registry/index.ts";
import { GitProvider } from "../scaffold/git-provider.ts";
import { Database } from "../store/database.ts";
import { platformUsers } from "../store/schema.ts";
import { AccessSync } from "./index.ts";

const tempDb = () => mkdtempSync(join(tmpdir(), `vv-access-sync-${randomUUID()}-`));

interface MockCfState {
  readonly createdResourceGroups: Array<{ id: string; name: string; scope: unknown }>;
  readonly createdUserGroups: Array<{ id: string; name: string; policies: unknown }>;
  readonly groupMembers: Map<string, Array<{ id: string }>>;
  readonly invitedEmails: Array<string>;
  readonly deletedUserGroups: Array<string>;
  readonly deletedResourceGroups: Array<string>;
}

const makeMockCloudflareFetch = (opts: {
  readonly accountId: string;
  readonly workerTag: string;
  readonly d1Id: string;
  readonly members: Array<{ id: string; email: string }>;
}) => {
  const state: MockCfState = {
    createdResourceGroups: [],
    createdUserGroups: [],
    groupMembers: new Map(),
    invitedEmails: [],
    deletedUserGroups: [],
    deletedResourceGroups: [],
  };
  const accountMembers = [...opts.members];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const path = url.pathname.replace(/^\/client\/v4/, "");

    const ok = (result: unknown, status = 200) =>
      new Response(JSON.stringify({ success: true, errors: [], result, result_info: { page: 1, total_pages: 1 } }), {
        status,
        headers: { "Content-Type": "application/json" },
      });

    if (method === "GET" && path === `/accounts/${opts.accountId}/workers/scripts`) {
      return ok([{ id: "tickets", tag: opts.workerTag }]);
    }
    if (method === "GET" && path === `/accounts/${opts.accountId}/d1/database`) {
      return ok([{ uuid: opts.d1Id, name: "tickets-data" }]);
    }
    if (method === "GET" && path === `/accounts/${opts.accountId}/iam/permission_groups`) {
      return ok([
        {
          id: "perm-worker-editor",
          name: "Individual Workers Editor",
          meta: { label: "granular_workers_editor", scopes: "com.cloudflare.edge.worker.script" },
        },
      ]);
    }
    if (method === "GET" && path === `/accounts/${opts.accountId}/iam/resource_groups`) {
      return ok(state.createdResourceGroups);
    }
    if (method === "POST" && path === `/accounts/${opts.accountId}/iam/resource_groups`) {
      const created = { id: `rg-${state.createdResourceGroups.length + 1}`, name: body.name, scope: body.scope };
      state.createdResourceGroups.push(created);
      return ok(created, 201);
    }
    if (method === "DELETE" && path.startsWith(`/accounts/${opts.accountId}/iam/resource_groups/`)) {
      const id = path.split("/").pop()!;
      state.deletedResourceGroups.push(id);
      return ok({ id });
    }
    if (method === "GET" && path === `/accounts/${opts.accountId}/iam/user_groups`) {
      return ok(state.createdUserGroups);
    }
    if (method === "POST" && path === `/accounts/${opts.accountId}/iam/user_groups`) {
      const created = { id: `ug-${state.createdUserGroups.length + 1}`, name: body.name, policies: body.policies };
      state.createdUserGroups.push(created);
      return ok(created, 201);
    }
    if (method === "DELETE" && path.startsWith(`/accounts/${opts.accountId}/iam/user_groups/`)) {
      const id = path.split("/").pop()!;
      state.deletedUserGroups.push(id);
      return ok({ id });
    }
    if (method === "GET" && path === `/accounts/${opts.accountId}/members`) {
      return ok(accountMembers.map((m) => ({ id: m.id, user: { email: m.email } })));
    }
    if (method === "POST" && path === `/accounts/${opts.accountId}/members`) {
      const id = `cf-member-invited-${accountMembers.length + 1}`;
      accountMembers.push({ id, email: body.email });
      state.invitedEmails.push(body.email);
      return ok({ id, user: { email: body.email } }, 201);
    }
    if (method === "PUT" && path.endsWith("/members") && path.includes("/iam/user_groups/")) {
      const parts = path.split("/");
      const ugId = parts[parts.length - 2]!;
      state.groupMembers.set(ugId, body);
      return ok(body);
    }

    return new Response(JSON.stringify({ success: false, errors: [{ message: `Unhandled ${method} ${path}` }] }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof globalThis.fetch;

  return { mockFetch, state };
};

describe("AccessSync (GitHub repo + Cloudflare granular Worker IAM)", () => {
  it("syncs members to GitHub only, admins to GitHub + Cloudflare Worker Editor, and revokes on demotion/removal", async () => {
    const databaseLayer = Database.pgliteLayer(tempDb());
    const aclLayer = Acl.layer().pipe(Layer.provide(databaseLayer));
    const registryLayer = Registry.layer.pipe(Layer.provide(databaseLayer));

    const orgMembers = new Set(["alice-gh", "bob-gh"]);
    const ghCollaborators = new Map<string, "push" | "maintain">();
    const ghRevoked: Array<string> = [];

    const mockGitLayer = Layer.succeed(GitProvider, GitProvider.of({
      createRepo: () => Effect.die("unused"),
      isOrgMember: (username) => Effect.succeed(orgMembers.has(username)),
      addCollaborator: (_repo, username, permission) => Effect.sync(() => {
        ghCollaborators.set(username, permission);
      }),
      removeCollaborator: (_repo, username) => Effect.sync(() => {
        ghCollaborators.delete(username);
        ghRevoked.push(username);
      }),
    }));

    const { mockFetch, state } = makeMockCloudflareFetch({
      accountId: "acct-123",
      workerTag: "worker-tag-abc",
      d1Id: "d1-uuid-456",
      members: [
        { id: "cf-alice", email: "alice@example.com" },
        { id: "cf-bob", email: "bob@example.com" },
      ],
    });

    const accessSyncLayer = AccessSync.layer({
      cloudflare: { accountId: "acct-123", apiToken: "tok", fetch: mockFetch },
    }).pipe(
      Layer.provide(aclLayer),
      Layer.provide(registryLayer),
      Layer.provide(mockGitLayer),
    );

    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Layer.build(
        Layer.mergeAll(databaseLayer, aclLayer, registryLayer, accessSyncLayer),
      );
      const { db } = Context.get(ctx, Database);
      const acl = Context.get(ctx, Acl);
      const registry = Context.get(ctx, Registry);
      const accessSync = Context.get(ctx, AccessSync);

      yield* registry.register({ name: "tickets", url: "https://tickets.example.com/mcp" });
      yield* Effect.promise(() =>
        db.insert(platformUsers).values([
          { sub: "alice", name: "Alice", email: "alice@example.com" },
          { sub: "bob", name: "Bob", email: "bob@example.com" },
          { sub: "outsider", name: "Outsider", email: "outsider@example.com" },
        ])
      );

      // Users provide their GitHub handles (leading @ is stripped)
      yield* acl.updateUserAccounts("alice", { githubUsername: "@alice-gh" });
      yield* acl.updateUserAccounts("bob", { githubUsername: "bob-gh" });
      yield* acl.updateUserAccounts("outsider", { githubUsername: "not-in-org" });

      // Alice = admin, Bob = member, Outsider = member
      yield* acl.addMember("tickets", "alice", "admin");
      yield* acl.addMember("tickets", "bob", "member");
      yield* acl.addMember("tickets", "outsider", "member");

      const first = yield* accessSync.syncApp({ app: "tickets" });
      expect(first.github.enabled).toBe(true);
      expect(first.cloudflare.enabled).toBe(true);

      // GitHub: alice -> maintain, bob -> push, outsider -> skipped with warning
      expect(ghCollaborators.get("alice-gh")).toBe("maintain");
      expect(ghCollaborators.get("bob-gh")).toBe("push");
      expect(ghCollaborators.has("not-in-org")).toBe(false);
      expect(first.github.warnings.some((w) => w.includes("not-in-org"))).toBe(true);

      // Cloudflare: Resource Group scoped to worker tag, User Group has ONLY Alice (admin), NOT Bob (member)
      expect(state.createdResourceGroups).toHaveLength(1);
      expect(state.createdResourceGroups[0]?.scope).toEqual({
        key: "com.cloudflare.edge.worker.script.worker-tag-abc",
        objects: [{ key: "*" }],
      });
      expect(state.createdUserGroups).toHaveLength(1);
      expect(state.groupMembers.get("ug-1")).toEqual([{ id: "cf-alice" }]);
      expect(first.cloudflare.syncedEmails).toEqual(["alice@example.com"]);

      // Persisted CF resource IDs on registry_apps (including D1 UUID backfill)
      const persisted = yield* registry.get("tickets");
      expect(Option.isSome(persisted)).toBe(true);
      if (Option.isSome(persisted)) {
        expect(persisted.value.cfWorkerTag).toBe("worker-tag-abc");
        expect(persisted.value.d1DatabaseId).toBe("d1-uuid-456");
        expect(persisted.value.cfResourceGroupId).toBe("rg-1");
        expect(persisted.value.cfUserGroupId).toBe("ug-1");
      }

      // Demote Alice to member + promote Bob to admin + remove outsider
      yield* acl.addMember("tickets", "alice", "member");
      yield* acl.addMember("tickets", "bob", "admin");
      yield* acl.removeMember("tickets", "outsider");

      const second = yield* accessSync.syncApp({ app: "tickets", revokeGithubUsernames: ["not-in-org"] });
      expect(second.cloudflare.syncedEmails).toEqual(["bob@example.com"]);
      expect(ghCollaborators.get("alice-gh")).toBe("push");
      expect(ghCollaborators.get("bob-gh")).toBe("maintain");
      expect(ghRevoked).toContain("not-in-org");
      // Reused existing CF groups (no duplicates created)
      expect(state.createdResourceGroups).toHaveLength(1);
      expect(state.createdUserGroups).toHaveLength(1);
      expect(state.groupMembers.get("ug-1")).toEqual([{ id: "cf-bob" }]);

      // Teardown cleans up Cloudflare IAM groups
      yield* accessSync.cleanupApp("tickets");
      expect(state.deletedUserGroups).toEqual(["ug-1"]);
      expect(state.deletedResourceGroups).toEqual(["rg-1"]);
    })));
  }, 15_000);

  it("rejects invalid GitHub usernames and Cloudflare emails in updateUserAccounts", async () => {
    const databaseLayer = Database.pgliteLayer(tempDb());
    const aclLayer = Acl.layer().pipe(Layer.provide(databaseLayer));

    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const ctx = yield* Layer.build(Layer.mergeAll(databaseLayer, aclLayer));
      const acl = Context.get(ctx, Acl);

      const badGh = yield* acl.updateUserAccounts("u1", { githubUsername: "bad handle!" }).pipe(Effect.result);
      expect(badGh._tag).toBe("Failure");

      const badEmail = yield* acl.updateUserAccounts("u1", { cloudflareEmail: "not-an-email" }).pipe(Effect.result);
      expect(badEmail._tag).toBe("Failure");

      const ok = yield* acl.updateUserAccounts("u1", {
        githubUsername: "@valid-user-1",
        cloudflareEmail: "User@Example.COM",
      });
      expect(ok.user.githubUsername).toBe("valid-user-1");
      expect(ok.user.cloudflareEmail).toBe("user@example.com");
    })));
  }, 15_000);
});
