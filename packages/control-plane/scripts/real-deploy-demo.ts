import assert from "node:assert/strict";
import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "octokit";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const env = await readFile(`${root}/.env`, "utf8").catch(() => "");
for (const line of env.split(/\r?\n/)) {
  const match = /^([A-Z0-9_]+)=(.*)$/.exec(line);
  if (match && process.env[match[1]!] === undefined) process.env[match[1]!] = match[2];
}
const required = (key: string, fallback?: string): string => {
  const value = process.env[key] || (fallback ? process.env[fallback] : undefined);
  if (!value) throw new Error(`Missing required env var: ${fallback ? `${key} (or ${fallback})` : key}`);
  return value;
};

const name = process.env.DEMO_APP_NAME ?? "real-demo";
const base = (process.env.CONTROL_PLANE_URL ?? "http://127.0.0.1:4100").replace(/\/+$/, "");
const domain = required("VIBEVARIUM_DOMAIN", "TERRARIUM_DOMAIN");
const accountId = required("CLOUDFLARE_ACCOUNT_ID");
const token = required("CLOUDFLARE_API_TOKEN");
const org = required("GITHUB_ORG");
const installationId = Number.parseInt(required("GITHUB_APP_INSTALLATION_ID"), 10);
if (Number.isNaN(installationId)) throw new Error("GITHUB_APP_INSTALLATION_ID must be a number");

const octokit = new Octokit({
  authStrategy: createAppAuth,
  auth: {
    appId: required("GITHUB_APP_ID"),
    privateKey: await readFile(resolve(root, required("GITHUB_APP_PRIVATE_KEY_PATH")), "utf8"),
    installationId,
  },
});

const cloudflare = async (path: string) => {
  const response = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    headers: { authorization: `Bearer ${token}` },
  });
  return { status: response.status, body: await response.text() };
};

const jsonRequest = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
};

const waitForJob = async (jobId: string, timeoutAttempts = 180) => {
  for (let i = 0; i < timeoutAttempts; i++) {
    const res = await jsonRequest("GET", `/jobs/${encodeURIComponent(jobId)}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const status = res.body.status;
    if (status === "succeeded" || status === "failed" || status === "dead") {
      return res.body;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Timed out waiting for job ${jobId}`);
};

const retry = async <A>(fn: () => Promise<A>, predicate: (value: A) => boolean, attempts = 60) => {
  let last: A | undefined;
  for (let i = 0; i < attempts; i++) {
    last = await fn();
    if (predicate(last)) return last;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return last!;
};

console.log(`POST ${base}/provisioning { name: ${name} }`);
const started = await jsonRequest("POST", "/provisioning", { name });
assert.equal(started.status, 202, JSON.stringify(started.body));
const provisionJob = await waitForJob(String(started.body.jobId));
assert.equal(provisionJob.status, "succeeded", JSON.stringify(provisionJob));
console.log(JSON.stringify(provisionJob.result, null, 2));

const commits = await octokit.rest.repos.listCommits({ owner: org, repo: name });
assert.ok(commits.data.length >= 1);
const source = await octokit.rest.repos.getContent({ owner: org, repo: name, path: "src/server/worker.ts" });
assert.equal("content" in source.data && source.data.type, "file");
console.log(`GitHub: ${commits.data.length} commit(s), ${commits.data[0]?.sha}, ${commits.data[0]?.commit.message}; src/server/worker.ts exists`);

const appBase = `https://${name}.${domain}`;
const healthStatus = await retry(async () => {
  try {
    const response = await fetch(`${appBase}/health`);
    return response.status;
  } catch {
    return 0;
  }
}, (status) => status === 200);
assert.equal(healthStatus, 200, `Expected ${appBase}/health to return 200`);
console.log(`Health check passed at ${appBase}/health`);

if (process.env.SKIP_DELETE !== "1") {
  console.log(`DELETE ${base}/apps/${name}?deleteRepo=true`);
  const deletion = await jsonRequest("DELETE", `/apps/${name}?deleteRepo=true`);
  assert.equal(deletion.status, 202, JSON.stringify(deletion.body));
  const teardownJob = await waitForJob(String(deletion.body.jobId));
  assert.equal(teardownJob.status, "succeeded", JSON.stringify(teardownJob));
  console.log(JSON.stringify(teardownJob.result, null, 2));
  const repo = await octokit.rest.repos.get({ owner: org, repo: name }).then(
    () => "present",
    (error: { status?: number }) => (error.status === 404 ? "deleted" : `error ${error.status}`),
  );
  const worker = await cloudflare(`/accounts/${encodeURIComponent(accountId)}/workers/scripts/${name}`);
  const d1 = await cloudflare(`/accounts/${encodeURIComponent(accountId)}/d1/database`);
  console.log(JSON.stringify({ repo, workerStatus: worker.status, d1ContainsApp: d1.body.includes(`${name}-data`) }, null, 2));
  assert.equal(repo, "deleted");
  assert.equal(worker.status, 404);
  assert.equal(d1.body.includes(`${name}-data`), false);
} else {
  console.log("SKIP_DELETE=1: resources retained for manual checks.");
}
