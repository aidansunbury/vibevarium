/**
 * Multi-worktree local-dev orchestrator: one command boots the full local GUI
 * + control plane + fake Casdoor (dev-issuer) + sample app with zero port
 * collisions across git worktrees.
 *
 *   pnpm dev
 *
 * Uses Portless (https://portless.sh) by default so every worktree gets stable,
 * isolated `.localhost` URLs with isolated cookies/storage and Vite HMR:
 *   - GUI + proxied API:  <scheme>://<branch>.vibevarium.localhost[:port]
 *   - Dev OIDC issuer:    <scheme>://<branch>.auth.vibevarium.localhost[:port]
 *
 * Set PORTLESS=0 to bypass Portless and bind directly on ephemeral 127.0.0.1 ports.
 *
 * Optional env knobs:
 *   APP_NAME (tickets)          sample app name
 *   DATABASE_PATH               PGlite dir (default packages/control-plane/.data/dev-control-plane)
 *   VIBEVARIUM_SUPERADMINS      comma-separated subs (default dev-admin; legacy TERRARIUM_SUPERADMINS)
 *   DEV_ALLOW_CLOUD_ENV=1       keep cloud env vars (CLOUDFLARE_*, AXIOM_*, etc.) from shell
 */
import { DEFAULT_DEV_USERS, startDevIssuer } from "@vibevarium/dev-issuer";
import assert from "node:assert/strict";
import { SHOWCASE_APPS, startDevShowcase, type DevShowcaseHandle } from "./dev-showcase.ts";
import { execFile as execFileCb, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as https from "node:https";
import { createServer } from "node:net";
import { join } from "node:path";
import * as tls from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const delay = promisify(setTimeout);
const execFile = promisify(execFileCb);

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const workspaceRoot = join(packageRoot, "..", "..");
const portlessBin = join(workspaceRoot, "node_modules", ".bin", "portless");

const USE_PORTLESS = process.env.PORTLESS !== "0" && existsSync(portlessBin);
const APP_NAME = process.env.APP_NAME ?? "tickets";
const DOMAIN = "vibevarium.local";
const CONTROL_AUDIENCE = `https://api.${DOMAIN}/mcp`;
const APP_AUDIENCE = `${APP_NAME}.${DOMAIN}`;
const GUI_APP_ID = "vibevarium-local-gui";
const APP_SECRET = process.env.APP_SECRET ?? "dev-tickets-secret";
const SUPERADMINS = process.env.VIBEVARIUM_SUPERADMINS ?? process.env.TERRARIUM_SUPERADMINS ?? "dev-admin";

const CLOUD_ENV_KEYS = [
  "DATABASE_URL",
  "RDS_HOST",
  "PGPASSWORD",
  "SECRETS_PROVIDER",
  "SECRETS_PREFIX",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_ZONE_ID",
  "CLOUDFLARE_WORKERS_SUBDOMAIN",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "GITHUB_APP_INSTALLATION_ID",
  "WORKOS_CLIENT_ID",
  "WORKOS_API_KEY",
  "AXIOM_API_TOKEN",
  "AXIOM_INGEST_TOKEN",
  "GITHUB_OAUTH_CLIENT_ID",
  "GITHUB_OAUTH_CLIENT_SECRET",
  "LINEAR_OAUTH_CLIENT_ID",
  "LINEAR_OAUTH_CLIENT_SECRET",
  "GUI_ORIGIN",
  "COOKIE_DOMAIN",
] as const;

interface DevSecrets {
  readonly guiAppSecret: string;
  readonly sessionEncryptionKey: string;
  readonly connectionsTokenEncryptionKey: string;
  readonly telemetrySigningSecret: string;
}

const loadOrCreateDevSecrets = async (dataDir: string): Promise<DevSecrets> => {
  await mkdir(dataDir, { recursive: true });
  const filePath = join(dataDir, "dev-secrets.json");
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as Partial<DevSecrets>;
    if (
      typeof parsed.guiAppSecret === "string" &&
      typeof parsed.sessionEncryptionKey === "string" &&
      typeof parsed.connectionsTokenEncryptionKey === "string" &&
      typeof parsed.telemetrySigningSecret === "string"
    ) {
      return parsed as DevSecrets;
    }
  } catch {
    // First boot in this worktree — generate stable local dev keys.
  }
  const secrets: DevSecrets = {
    guiAppSecret: `dev-gui-${randomBytes(24).toString("base64url")}`,
    sessionEncryptionKey: randomBytes(48).toString("base64"),
    connectionsTokenEncryptionKey: randomBytes(32).toString("base64"),
    telemetrySigningSecret: randomBytes(32).toString("base64url"),
  };
  await writeFile(filePath, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 });
  return secrets;
};

const allocatePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate a local TCP port")));
        return;
      }
      server.close((cause) => (cause ? reject(cause) : resolve(address.port)));
    });
  });

const sanitizedBaseEnv = (): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (process.env.DEV_ALLOW_CLOUD_ENV !== "1") {
    for (const key of CLOUD_ENV_KEYS) {
      delete env[key];
    }
  }
  return env;
};

const runPortless = async (args: ReadonlyArray<string>): Promise<string> => {
  const { stdout } = await execFile(portlessBin, [...args], {
    cwd: workspaceRoot,
    env: process.env,
  });
  return stdout.trim();
};

const ensurePortlessProxy = async (): Promise<{
  readonly guiUrl: string;
  readonly authUrl: string;
  readonly authAliasName: string;
  readonly extraCaCerts: string | undefined;
}> => {
  const doctorOut = await execFile(portlessBin, ["doctor"], {
    cwd: workspaceRoot,
    env: process.env,
  }).then((r) => `${r.stdout}\n${r.stderr}`, (e: { stdout?: string; stderr?: string }) => `${e.stdout ?? ""}\n${e.stderr ?? ""}`);

  if (doctorOut.includes("Proxy is not running")) {
    const proxyPort = process.env.PORTLESS_PORT ?? "1355";
    console.log(`[dev] starting portless proxy on port ${proxyPort}…`);
    await runPortless(["proxy", "start", "-p", proxyPort, "--no-tls"]);
  }

  const envJson = await runPortless([
    "env",
    "GUI_URL=vibevarium",
    "AUTH_URL=auth.vibevarium",
    "--json",
  ]);
  const resolved = JSON.parse(envJson) as {
    readonly GUI_URL: string;
    readonly AUTH_URL: string;
    readonly NODE_EXTRA_CA_CERTS?: string;
  };
  const authHost = new URL(resolved.AUTH_URL).hostname;
  const authAliasName = authHost.replace(/\.localhost$/i, "");
  return {
    guiUrl: resolved.GUI_URL.replace(/\/+$/, ""),
    authUrl: resolved.AUTH_URL.replace(/\/+$/, ""),
    authAliasName,
    extraCaCerts: resolved.NODE_EXTRA_CA_CERTS,
  };
};

const children: Array<{ name: string; child: ChildProcess }> = [];
let issuerHandle: { readonly close: () => Promise<void> } | undefined;
let showcaseHandle: DevShowcaseHandle | undefined;
let registeredAuthAlias: string | undefined;
let shuttingDown = false;

const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n[dev] ${signal} — stopping…`);
  await Promise.all(children.map(({ name, child }) =>
    new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", () => resolve());
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        resolve();
      }, 3_000).unref();
      console.log(`[dev] stopping ${name}`);
    })
  ));
  if (issuerHandle !== undefined) {
    await issuerHandle.close().catch(() => undefined);
  }
  if (showcaseHandle !== undefined) {
    await showcaseHandle.close().catch(() => undefined);
  }
  if (registeredAuthAlias !== undefined) {
    await runPortless(["alias", "--remove", registeredAuthAlias]).catch(() => undefined);
  }
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

const probeOk = async (url: string, caPath?: string): Promise<boolean> => {
  if (url.startsWith("https://") && caPath !== undefined && existsSync(caPath)) {
    const ca = [...tls.rootCertificates, readFileSync(caPath, "utf8")];
    return await new Promise<boolean>((resolve) => {
      const req = https.get(url, { ca, timeout: 1_000 }, (res) => {
        res.resume();
        resolve((res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300);
      });
      req.on("error", () => resolve(false));
      req.on("timeout", () => {
        req.destroy();
        resolve(false);
      });
    });
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
  return response.ok;
};

const waitFor = async (name: string, url: string, options?: { readonly caPath?: string | undefined; readonly child?: ChildProcess | undefined; readonly timeoutMs?: number | undefined }) => {
  const deadline = Date.now() + (options?.timeoutMs ?? 25_000);
  while (Date.now() < deadline) {
    if (options?.child && (options.child.exitCode !== null || options.child.signalCode !== null)) {
      throw new Error(`${name} exited early (${options.child.exitCode ?? options.child.signalCode})`);
    }
    try {
      if (await probeOk(url, options?.caPath)) return;
    } catch {
      // not up yet
    }
    await delay(100);
  }
  throw new Error(`${name} did not become healthy at ${url}`);
};

const mintToken = async (issuerBaseUrl: string, audience: string, sub: string, name: string, email?: string) => {
  const url = new URL("/dev/token", issuerBaseUrl);
  url.searchParams.set("sub", sub);
  url.searchParams.set("name", name);
  if (email !== undefined) url.searchParams.set("email", email);
  url.searchParams.set("aud", audience);
  const response = await fetch(url);
  const body = await response.json() as { access_token?: string };
  assert.ok(response.ok && body.access_token, `mintToken failed: ${response.status}`);
  return body.access_token;
};

/**
 * Seed default local personas into `platform_users` by completing a real PKCE
 * login + immediate logout against the control plane. Zero DB backdoors and
 * proves the full OIDC callback loop works on startup.
 */
const seedDevUsers = async (controlLocalUrl: string, authLocalUrl: string, authPublicUrl: string) => {
  for (const user of DEFAULT_DEV_USERS) {
    const loginRes = await fetch(`${controlLocalUrl}/auth/login`, { redirect: "manual" });
    if (loginRes.status !== 302) continue;
    const pendingCookie = loginRes.headers.get("set-cookie")?.split(";", 1)[0];
    const location = loginRes.headers.get("location");
    if (!pendingCookie || !location) continue;

    // Hit dev-issuer directly over loopback (avoiding TLS CA mismatch in this
    // parent process) with the explicit `sub` to bypass the interactive picker.
    const authorizePublic = new URL(location);
    const authorizeLocal = new URL(`${authorizePublic.pathname}${authorizePublic.search}`, authLocalUrl);
    authorizeLocal.searchParams.set("sub", user.sub);
    authorizeLocal.searchParams.set("name", user.name);
    if (user.email !== undefined) authorizeLocal.searchParams.set("email", user.email);

    const authRes = await fetch(authorizeLocal, { redirect: "manual" });
    if (authRes.status !== 302) continue;
    const callbackLocation = authRes.headers.get("location");
    if (!callbackLocation) continue;

    const callbackPublic = new URL(callbackLocation);
    const callbackLocal = new URL(`${callbackPublic.pathname}${callbackPublic.search}`, controlLocalUrl);
    const cbRes = await fetch(callbackLocal, {
      headers: { cookie: pendingCookie },
      redirect: "manual",
    });
    const sessionCookie = cbRes.headers.get("set-cookie")?.split(";", 1)[0];
    if (sessionCookie) {
      await fetch(`${controlLocalUrl}/auth/logout`, {
        method: "POST",
        headers: { cookie: sessionCookie },
        redirect: "manual",
      }).catch(() => undefined);
    }
  }
  void authPublicUrl;
};

// 0. Prepare per-worktree secrets + Portless URLs (or ephemeral 127.0.0.1 fallback).
const dataDir = join(packageRoot, ".data");
const devSecrets = await loadOrCreateDevSecrets(dataDir);
const databasePath = process.env.DATABASE_PATH ?? join(dataDir, "dev-control-plane");
await mkdir(databasePath, { recursive: true });

const [controlPort, appPort, directGuiPort] = await Promise.all([
  process.env.CONTROL_PORT ? Promise.resolve(Number(process.env.CONTROL_PORT)) : allocatePort(),
  process.env.APP_PORT ? Promise.resolve(Number(process.env.APP_PORT)) : allocatePort(),
  process.env.PORT ? Promise.resolve(Number(process.env.PORT)) : allocatePort(),
]);

let guiUrl: string;
let authUrl: string;
let extraCaCerts: string | undefined;
let authAliasName: string | undefined;

if (USE_PORTLESS) {
  const portless = await ensurePortlessProxy();
  guiUrl = portless.guiUrl;
  authUrl = portless.authUrl;
  authAliasName = portless.authAliasName;
  extraCaCerts = portless.extraCaCerts;
} else {
  guiUrl = `http://127.0.0.1:${directGuiPort}`;
  authUrl = ""; // resolved once dev-issuer binds its ephemeral port
}

// 1. Dev OIDC issuer (in-process fake Casdoor with interactive persona picker).
const issuerPort = process.env.OIDC_PORT ? Number(process.env.OIDC_PORT) : 0;
const issuer = await startDevIssuer({
  port: issuerPort,
  ...(authUrl === "" ? {} : { issuer: authUrl }),
  audiences: [CONTROL_AUDIENCE, APP_AUDIENCE],
  clients: [{ clientId: GUI_APP_ID, clientSecret: devSecrets.guiAppSecret }],
  users: DEFAULT_DEV_USERS,
  interactiveLogin: true,
});
issuerHandle = issuer;
const authLocalUrl = `http://127.0.0.1:${issuer.port}`;
if (authUrl === "") authUrl = issuer.issuer;

if (USE_PORTLESS && authAliasName !== undefined) {
  await runPortless(["alias", authAliasName, String(issuer.port)]);
  registeredAuthAlias = authAliasName;
}
console.log(`[dev] dev-issuer    ${authUrl} (local ${authLocalUrl})`);

// 2. Spawn control plane, sample app, and Vite GUI HMR server in parallel.
const baseEnv = sanitizedBaseEnv();
if (extraCaCerts !== undefined) {
  baseEnv.NODE_EXTRA_CA_CERTS = extraCaCerts;
}
const controlLocalUrl = `http://127.0.0.1:${controlPort}`;
const appLocalUrl = `http://127.0.0.1:${appPort}`;
const discoveryToken = await mintToken(authLocalUrl, APP_AUDIENCE, "discovery-service", "Discovery service");

const controlPlane = spawn(
  process.execPath,
  ["--experimental-strip-types", join(packageRoot, "src/main.ts")],
  {
    cwd: workspaceRoot,
    env: {
      ...baseEnv,
      PORT: String(controlPort),
      HOST: "127.0.0.1",
      CONTROL_PLANE_BASE_URL: guiUrl,
      DATABASE_PATH: databasePath,
      DISCOVERY_INTERVAL_MS: "0",
      DISCOVERY_TIMEOUT_MS: "10000",
      CALL_TIMEOUT_MS: "10000",
      DISCOVERY_TOKEN: discoveryToken,
      VIBEVARIUM_DOMAIN: DOMAIN,
      VIBEVARIUM_AUTH_PROVIDER: "casdoor",
      VIBEVARIUM_DEPLOY_TARGETS: "none",
      GIT_PROVIDER: "local",
      CASDOOR_ISSUER: authUrl,
      VIBEVARIUM_ISSUER: authUrl,
      PLATFORM_OIDC_AUDIENCE: CONTROL_AUDIENCE,
      GUI_APP_ID,
      GUI_APP_SECRET: devSecrets.guiAppSecret,
      SESSION_ENCRYPTION_KEY: devSecrets.sessionEncryptionKey,
      CONNECTIONS_TOKEN_ENCRYPTION_KEY: devSecrets.connectionsTokenEncryptionKey,
      TELEMETRY_PROVIDER: "memory",
      TELEMETRY_SIGNING_SECRET: devSecrets.telemetrySigningSecret,
      VIBEVARIUM_SUPERADMINS: SUPERADMINS,
      APP_SECRETS: JSON.stringify({ [APP_NAME]: APP_SECRET }),
    },
    stdio: ["ignore", "inherit", "inherit"],
  },
);
children.push({ name: "control-plane", child: controlPlane });

const app = spawn(
  process.execPath,
  ["--experimental-strip-types", join(workspaceRoot, "packages/template/src/main.ts")],
  {
    cwd: join(workspaceRoot, "packages/template"),
    env: {
      ...baseEnv,
      APP_NAME,
      PORT: String(appPort),
      VIBEVARIUM_AUTH: "on",
      VIBEVARIUM_ISSUER: authUrl,
      VIBEVARIUM_AUDIENCE: APP_AUDIENCE,
    },
    stdio: ["ignore", "inherit", "inherit"],
  },
);
children.push({ name: APP_NAME, child: app });

const viteCmd = USE_PORTLESS ? portlessBin : "pnpm";
const viteArgs = USE_PORTLESS
  ? ["run", "--name", "vibevarium", "--force", "--", "pnpm", "--dir", join(packageRoot, "web"), "dev"]
  : ["--dir", join(packageRoot, "web"), "dev"];

const vite = spawn(viteCmd, viteArgs, {
  cwd: workspaceRoot,
  env: {
    ...baseEnv,
    ...(USE_PORTLESS ? {} : { PORT: String(directGuiPort), HOST: "127.0.0.1" }),
    CONTROL_PLANE_TARGET: controlLocalUrl,
  },
  stdio: ["ignore", "inherit", "inherit"],
});
children.push({ name: "gui (vite)", child: vite });

await Promise.all([
  waitFor("control-plane", `${controlLocalUrl}/health`, { child: controlPlane }),
  waitFor(APP_NAME, `${appLocalUrl}/health`, { child: app }),
  waitFor("gui (vite)", `${guiUrl}/`, { caPath: extraCaCerts, child: vite }),
]);

// 3. Register + discover sample app and seed local personas so Admin/ACL views are warm.
const adminToken = await mintToken(authLocalUrl, CONTROL_AUDIENCE, "dev-admin", "Ada Lovelace", "ada@vibevarium.local");
const adminHeaders = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };

const registered = await fetch(`${controlLocalUrl}/apps`, {
  method: "POST",
  headers: adminHeaders,
  body: JSON.stringify({ name: APP_NAME, url: `${appLocalUrl}/mcp` }),
});
assert.ok(registered.ok, `register failed: ${registered.status} ${await registered.text()}`);

// Seed public + private showcase apps with real HTML + SVG favicons so discovery scrapes them live.
if (process.env.SEED_GALLERY !== "0") {
  const showcase = await startDevShowcase(SHOWCASE_APPS);
  showcaseHandle = showcase;
  for (const demo of SHOWCASE_APPS) {
    const regRes = await fetch(`${controlLocalUrl}/apps`, {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        name: demo.name,
        url: showcase.appMcpUrl(demo.name),
        repoUrl: demo.repoUrl,
        ...(demo.previewOf === undefined ? {} : { previewOf: demo.previewOf }),
        ...(demo.previewPr === undefined ? {} : { previewPr: demo.previewPr }),
      }),
    });
    assert.ok(regRes.ok, `seed register ${demo.name} failed: ${regRes.status}`);

    if (demo.previewOf === undefined && demo.visibility === "restricted") {
      await fetch(`${controlLocalUrl}/apps/${encodeURIComponent(demo.name)}/acl/visibility`, {
        method: "PUT",
        headers: adminHeaders,
        body: JSON.stringify({ visibility: "restricted" }),
      });
    }
    if (demo.previewOf === undefined && demo.members !== undefined) {
      for (const member of demo.members) {
        await fetch(`${controlLocalUrl}/apps/${encodeURIComponent(demo.name)}/acl/members`, {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify(member),
        });
      }
    }
  }
  console.log(`[dev] showcase      ${showcaseHandle.baseUrl} (${SHOWCASE_APPS.length} seeded public/private apps)`);
}

const discovered = await fetch(`${controlLocalUrl}/discover`, {
  method: "POST",
  headers: adminHeaders,
  body: "{}",
});
const discovery = await discovered.json() as {
  results: Array<{ name: string; status: string; toolCount?: number }>;
};
console.log(`[dev] discovery     ${JSON.stringify(discovery.results)}`);

await seedDevUsers(controlLocalUrl, authLocalUrl, authUrl);

const cliConfigDir = join(dataDir, "cli-config");
console.log(`
[dev] Ready (${USE_PORTLESS ? "portless" : "direct loopback"})
  GUI (HMR):     ${guiUrl}
  Fake Casdoor:  ${authUrl}   (1-click persona picker on login)
  MCP gateway:   ${guiUrl}/mcp
  Sample app:    ${appLocalUrl}/mcp  (audience ${APP_AUDIENCE})
  Control API:   ${controlLocalUrl}  (proxied through Vite)
  PGlite DB:     ${databasePath}

[dev] Default local personas
  - Ada Lovelace   (sub: dev-admin)    Super admin
  - Grace Hopper   (sub: dev-member)   Member
  - Linus Torvalds (sub: dev-outsider) External user

[dev] Worktree-isolated CLI env (optional):
  VIBEVARIUM_CONFIG_DIR="${cliConfigDir}" \\
  PLATFORM_CONTROL_PLANE_URL="${guiUrl}" \\
  PLATFORM_OIDC_ISSUER="${authUrl}" \\
  PLATFORM_OIDC_AUDIENCE="${CONTROL_AUDIENCE}" \\
  PLATFORM_AUTH_MODE=dev

[dev] Ctrl+C stops everything cleanly.
`);
