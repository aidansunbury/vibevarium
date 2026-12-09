import { fetchDevToken } from "@vibevarium/auth";
import { startDevIssuer } from "@vibevarium/dev-issuer";
import { startTicketsServer } from "@vibevarium/template/server";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startControlPlane } from "./server.ts";

const execFileAsync = promisify(execFile);
const dynamicCli = fileURLToPath(new URL("../../cli/src/dynamic.ts", import.meta.url));
const AUDIENCE = "https://mcp.vibevarium.test";

const runCli = (env: NodeJS.ProcessEnv, args: ReadonlyArray<string>) =>
  execFileAsync(process.execPath, ["--experimental-strip-types", dynamicCli, ...args], {
    env,
    encoding: "utf8",
  });

describe("dynamic discovery CLI", () => {
  let issuer: Awaited<ReturnType<typeof startDevIssuer>>;
  let controlPlane: { url: string };
  let scope: Scope.Closeable;
  let configDir: string;
  let adminHeaders: Record<string, string>;
  const previousSuperadmins = process.env.VIBEVARIUM_SUPERADMINS;

  beforeAll(async () => {
    process.env.VIBEVARIUM_SUPERADMINS = "admin-1";
    issuer = await startDevIssuer({ audiences: [AUDIENCE] });
    scope = await Effect.runPromise(Scope.make());
    configDir = await mkdtemp(join(tmpdir(), "vibevarium-cli-dynamic-"));

    const ticketsApp = await Effect.runPromise(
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

    const adminToken = (
      await Effect.runPromise(fetchDevToken({ issuer: issuer.issuer, sub: "admin-1", audience: AUDIENCE, name: "Admin" }))
    ).access_token;

    adminHeaders = {
      "content-type": "application/json",
      authorization: `Bearer ${adminToken}`,
    };

    const r1 = await fetch(`${controlPlane.url}/apps`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "tickets", url: `${ticketsApp.url}/mcp` }),
    });
    expect(r1.status).toBe(201);

    const r2 = await fetch(`${controlPlane.url}/apps`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ name: "secret-tickets", url: `${secretApp.url}/mcp` }),
    });
    expect(r2.status).toBe(201);

    const disc = await fetch(`${controlPlane.url}/discover`, { method: "POST", headers: adminHeaders });
    expect(disc.status).toBe(200);

    const restrict = await fetch(`${controlPlane.url}/apps/secret-tickets/acl/visibility`, {
      method: "PUT",
      headers: adminHeaders,
      body: JSON.stringify({ visibility: "restricted" }),
    });
    expect(restrict.status).toBe(200);

    const addAlice = await fetch(`${controlPlane.url}/apps/secret-tickets/acl/members`, {
      method: "POST",
      headers: adminHeaders,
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
    await rm(configDir, { recursive: true, force: true });
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await issuer.close();
  });

  const envFor = (sub: string, name: string): NodeJS.ProcessEnv => ({
    ...process.env,
    VIBEVARIUM_CONFIG_DIR: configDir,
    VIBEVARIUM_AUTH_MODE: "dev",
    VIBEVARIUM_OIDC_ISSUER: issuer.issuer,
    VIBEVARIUM_OIDC_AUDIENCE: AUDIENCE,
    VIBEVARIUM_CONTROL_PLANE_URL: controlPlane.url,
    VIBEVARIUM_DEV_SUB: sub,
    VIBEVARIUM_DEV_NAME: name,
  });

  it("discovers only authorized apps, formats whoami/apps/tools/connections, executes tools via /mcp, and wipes cache on logout", async () => {
    const bobEnv = envFor("bob", "Bob");

    await runCli(bobEnv, ["login"]);

    // whoami: human-readable by default, structured with --json, verified with --verify.
    const whoamiText = await runCli(bobEnv, ["whoami", "--verify"]);
    expect(whoamiText.stdout).toContain("User:");
    expect(whoamiText.stdout).toContain("Bob");
    expect(whoamiText.stdout).toContain("verified");
    expect(whoamiText.stdout).not.toContain('"claims"');

    const whoamiJson = JSON.parse((await runCli(bobEnv, ["whoami", "--json"])).stdout) as {
      user: string;
      subject: string;
      controlPlaneUrl: string;
    };
    expect(whoamiJson.user).toBe("Bob");
    expect(whoamiJson.subject).toBe("bob");
    expect(whoamiJson.controlPlaneUrl).toBe(controlPlane.url);

    // apps: lists only authorized apps in human table and --json.
    const appsTable = await runCli(bobEnv, ["apps"]);
    expect(appsTable.stdout).toContain("APP");
    expect(appsTable.stdout).toContain("tickets");
    expect(appsTable.stdout).not.toContain("secret-tickets");

    const appsJson = JSON.parse((await runCli(bobEnv, ["apps", "--json"])).stdout) as {
      apps: Array<{ name: string; toolCount: number }>;
    };
    expect(appsJson.apps.map((a) => a.name)).toEqual(["tickets"]);
    expect(appsJson.apps[0]?.toolCount).toBeGreaterThan(0);

    // tools: lists exact CLI invocations and supports app & --search filters.
    const toolsTable = await runCli(bobEnv, ["tools"]);
    expect(toolsTable.stdout).toContain("COMMAND");
    expect(toolsTable.stdout).toContain("vibevarium tickets tickets-api-open-ticket-send");
    expect(toolsTable.stdout).not.toContain("secret-tickets");

    const searchedTools = JSON.parse(
      (await runCli(bobEnv, ["tools", "tickets", "--search", "open-ticket", "--json"])).stdout,
    ) as { tools: Array<{ app: string; name: string; command: string }> };
    expect(searchedTools.tools.length).toBeGreaterThan(0);
    expect(searchedTools.tools.every((t) => t.app === "tickets")).toBe(true);

    // connections + grants: gracefully renders empty state and --json.
    const connsText = await runCli(bobEnv, ["connections"]);
    expect(connsText.stdout).toContain("No third-party OAuth accounts connected.");
    const grantsJson = JSON.parse((await runCli(bobEnv, ["connections", "grants", "--json"])).stdout) as {
      grants: ReadonlyArray<unknown>;
    };
    expect(grantsJson.grants).toEqual([]);

    // sync: human summary by default, JSON with --json.
    const syncText = await runCli(bobEnv, ["sync"]);
    expect(syncText.stdout).toContain("Synced 1 app");

    const syncRes = await runCli(bobEnv, ["sync", "--json"]);
    const syncBody = JSON.parse(syncRes.stdout) as {
      apps: Array<{ name: string; toolCount: number }>;
      toolCount: number;
    };
    expect(syncBody.apps.map((a) => a.name)).toEqual(["tickets"]);
    expect(syncBody.toolCount).toBeGreaterThan(0);

    const directoryPath = join(configDir, "directory.json");
    const mode = (await stat(directoryPath)).mode & 0o777;
    expect(mode).toBe(0o600);

    // control apps list: human table by default, raw JSON with --json.
    const controlAppsTable = await runCli(bobEnv, ["control", "apps", "list"]);
    expect(controlAppsTable.stdout).toContain("tickets");
    expect(controlAppsTable.stdout).not.toContain("oidcClientId");
    const controlAppsJson = JSON.parse((await runCli(bobEnv, ["control", "apps", "list", "--json"])).stdout) as {
      apps: Array<{ name: string }>;
    };
    expect(controlAppsJson.apps.map((a) => a.name)).toEqual(["tickets"]);

    // Invoke OpenTicket using hoisted input flags (--title, --reporter).
    const openedRes = await runCli(bobEnv, [
      "tickets",
      "tickets-api-open-ticket-send",
      "--title",
      "Dynamic CLI ticket",
      "--reporter",
      "bob",
    ]);
    const opened = JSON.parse(openedRes.stdout) as { stream: string; version: number };
    expect(opened.stream).toMatch(/^Ticket\/[0-9a-f-]{36}$/);
    expect(opened.version).toBe(1);

    const ticketId = opened.stream.slice("Ticket/".length);
    const atLeast = JSON.stringify({ stream: opened.stream, version: opened.version });

    // Invoke TicketById.get with JSON flag (--at-least).
    const getRes = await runCli(bobEnv, [
      "tickets",
      "tickets-api-ticket-by-id-get",
      "--key",
      ticketId,
      "--at-least",
      atLeast,
    ]);
    const fetched = JSON.parse(getRes.stdout) as {
      value: { id: string; title: string; reporter: string; status: string };
    };
    expect(fetched.value.id).toBe(ticketId);
    expect(fetched.value.title).toBe("Dynamic CLI ticket");
    expect(fetched.value.reporter).toBe("bob");
    expect(fetched.value.status).toBe("open");

    // Invoke CloseTicket (zero-field input: {} should be auto-populated).
    const closedRes = await runCli(bobEnv, [
      "tickets",
      "tickets-api-close-ticket-send",
      "--target",
      ticketId,
    ]);
    const closed = JSON.parse(closedRes.stdout) as { stream: string; version: number };
    expect(closed.stream).toBe(opened.stream);
    expect(closed.version).toBe(2);

    // Bob cannot see or invoke the restricted app.
    const helpRes = await runCli(bobEnv, ["--help"]);
    expect(helpRes.stdout).toContain("tickets");
    expect(helpRes.stdout).not.toContain("secret-tickets");
    await expect(
      runCli(bobEnv, ["secret-tickets", "tickets-api-open-ticket-send", "--title", "Nope", "--reporter", "bob"]),
    ).rejects.toThrow();

    // Logout removes both auth.json and directory.json.
    await runCli(bobEnv, ["logout"]);
    await expect(stat(directoryPath)).rejects.toThrow();
  }, 30_000);

  it("shows restricted apps when logged in as an authorized member", async () => {
    const aliceEnv = envFor("alice", "Alice");

    await runCli(aliceEnv, ["login"]);
    const syncRes = await runCli(aliceEnv, ["sync", "--json"]);
    const syncBody = JSON.parse(syncRes.stdout) as {
      apps: Array<{ name: string }>;
    };
    expect(syncBody.apps.map((a) => a.name).toSorted()).toEqual(["secret-tickets", "tickets"]);

    const cached = JSON.parse(await readFile(join(configDir, "directory.json"), "utf8")) as {
      subject: string;
    };
    expect(cached.subject).toBe("alice");

    // Alice can invoke tools on the restricted app.
    const openedRes = await runCli(aliceEnv, [
      "secret-tickets",
      "tickets-api-open-ticket-send",
      "--title",
      "Secret ticket",
      "--reporter",
      "alice",
    ]);
    const opened = JSON.parse(openedRes.stdout) as { stream: string };
    expect(opened.stream).toMatch(/^Ticket\/[0-9a-f-]{36}$/);

    await runCli(aliceEnv, ["logout"]);
  }, 30_000);

  it("rejects registering apps whose names collide with reserved CLI commands", async () => {
    for (const reserved of ["control", "apps", "tools", "connections", "upgrade"]) {
      const response = await fetch(`${controlPlane.url}/apps`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ name: reserved, url: "https://example.com/mcp" }),
      });
      expect(response.status).toBe(400);
    }
  });
});
