import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { teardownCloudflareResources } from "./cloudflare-teardown.ts";
import { ScaffoldError } from "./errors.ts";
import { r2BucketName } from "./template.ts";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("teardownCloudflareResources", () => {
  it("deletes custom domain, worker, exact-matched D1 database, R2 bucket, and local directory in order", async () => {
    const calls: Array<string> = [];
    const bucket = r2BucketName("demo-pr-7");
    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const parsed = new URL(url);
      calls.push(`${method} ${parsed.pathname}${parsed.search}`);

      if (method === "GET" && parsed.pathname === "/client/v4/accounts/acct-1/workers/domains") {
        return jsonResponse({
          success: true,
          result: [
            { id: "dom-1", hostname: "demo-pr-7.vibevarium.com", service: "demo-pr-7" },
            { id: "dom-other", hostname: "other.vibevarium.com", service: "other" },
          ],
        });
      }
      if (method === "DELETE" && parsed.pathname === "/client/v4/accounts/acct-1/workers/domains/dom-1") {
        return jsonResponse({ success: true, result: null });
      }
      if (method === "DELETE" && parsed.pathname === "/client/v4/accounts/acct-1/workers/scripts/demo-pr-7") {
        return jsonResponse({ success: true, result: null });
      }
      if (method === "GET" && parsed.pathname === "/client/v4/accounts/acct-1/d1/database") {
        // Cloudflare's name filter is a substring match — verify we only delete exact matches.
        return jsonResponse({
          success: true,
          result: [
            { uuid: "db-exact", name: "demo-pr-7-data" },
            { uuid: "db-sibling", name: "demo-pr-7-data-extra" },
          ],
        });
      }
      if (method === "DELETE" && parsed.pathname === "/client/v4/accounts/acct-1/d1/database/db-exact") {
        return jsonResponse({ success: true, result: null });
      }
      if (method === "GET" && parsed.pathname === `/client/v4/accounts/acct-1/r2/buckets/${bucket}`) {
        return jsonResponse({ success: true, result: { name: bucket } });
      }
      if (method === "DELETE" && parsed.pathname === `/client/v4/accounts/acct-1/r2/buckets/${bucket}`) {
        return jsonResponse({ success: true, result: null });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const tempDir = await mkdtemp(join(tmpdir(), "vibevarium-teardown-"));
    await writeFile(join(tempDir, "marker.txt"), "hello");

    const result = await teardownCloudflareResources(
      { accountId: "acct-1", domain: "vibevarium.com", token: "cf-token", fetch: fakeFetch },
      { name: "demo-pr-7", directory: tempDir },
    );

    expect(result).toEqual({
      name: "demo-pr-7",
      customDomainsDeleted: 1,
      workerDeleted: true,
      d1Deleted: true,
      r2Deleted: true,
      warnings: [],
    });
    expect(existsSync(tempDir)).toBe(false);
    expect(calls).toEqual([
      "GET /client/v4/accounts/acct-1/workers/domains?hostname=demo-pr-7.vibevarium.com",
      "DELETE /client/v4/accounts/acct-1/workers/domains/dom-1",
      "DELETE /client/v4/accounts/acct-1/workers/scripts/demo-pr-7?force=true",
      "GET /client/v4/accounts/acct-1/d1/database?name=demo-pr-7-data",
      "DELETE /client/v4/accounts/acct-1/d1/database/db-exact",
      `GET /client/v4/accounts/acct-1/r2/buckets/${bucket}`,
      `DELETE /client/v4/accounts/acct-1/r2/buckets/${bucket}`,
    ]);
  });

  it("is idempotent when resources are already gone (404s) and directory does not exist", async () => {
    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const parsed = new URL(url);
      if (method === "GET" && parsed.pathname.endsWith("/workers/domains")) {
        return jsonResponse({ success: true, result: [] });
      }
      if (method === "DELETE" && parsed.pathname.includes("/workers/scripts/")) {
        return jsonResponse({ success: false, errors: [{ code: 10007, message: "script not found" }] }, 404);
      }
      if (method === "GET" && parsed.pathname.endsWith("/d1/database")) {
        return jsonResponse({ success: true, result: [] });
      }
      if (method === "GET" && parsed.pathname.includes("/r2/buckets/")) {
        return jsonResponse({ success: false, errors: [{ code: 10006, message: "bucket not found" }] }, 404);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const result = await teardownCloudflareResources(
      { accountId: "acct-1", domain: "vibevarium.com", token: "cf-token", fetch: fakeFetch },
      { name: "already-gone", directory: "/tmp/nonexistent-vibevarium-dir-12345" },
    );

    expect(result).toEqual({
      name: "already-gone",
      customDomainsDeleted: 0,
      workerDeleted: false,
      d1Deleted: false,
      r2Deleted: false,
      warnings: [],
    });
  });

  it("records a warning instead of failing when the optional R2 bucket is non-empty or lacks R2 permission", async () => {
    const bucket = r2BucketName("with-r2");
    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const parsed = new URL(url);
      if (method === "GET" && parsed.pathname.endsWith("/workers/domains")) {
        return jsonResponse({ success: true, result: [] });
      }
      if (method === "DELETE" && parsed.pathname.includes("/workers/scripts/")) {
        return jsonResponse({ success: true, result: null });
      }
      if (method === "GET" && parsed.pathname.endsWith("/d1/database")) {
        return jsonResponse({ success: true, result: [] });
      }
      if (method === "GET" && parsed.pathname.endsWith(`/r2/buckets/${bucket}`)) {
        return jsonResponse({ success: true, result: { name: bucket } });
      }
      if (method === "DELETE" && parsed.pathname.endsWith(`/r2/buckets/${bucket}`)) {
        return jsonResponse({ success: false, errors: [{ code: 10008, message: "Bucket is not empty" }] }, 409);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const result = await teardownCloudflareResources(
      { accountId: "acct-1", domain: "vibevarium.com", token: "cf-token", fetch: fakeFetch },
      { name: "with-r2" },
    );

    expect(result.workerDeleted).toBe(true);
    expect(result.r2Deleted).toBe(false);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("not empty");
  });

  it("propagates 403/502 errors as ScaffoldError so job retries behave properly", async () => {
    const fakeFetch: typeof globalThis.fetch = async () =>
      jsonResponse({ success: false, errors: [{ code: 9109, message: "Unauthorized" }] }, 403);

    await expect(
      teardownCloudflareResources(
        { accountId: "acct-1", domain: "vibevarium.com", token: "bad-token", fetch: fakeFetch },
        { name: "demo" },
      ),
    ).rejects.toSatisfy((error: unknown) => error instanceof ScaffoldError && error.status === 403);
  });

  it("skips already-completed resource steps when resuming with step hooks", async () => {
    const called: Array<string> = [];
    const done = new Set<"worker" | "d1" | "r2">(["worker"]);
    const started: Array<string> = [];
    const finished: Array<string> = [];
    const bucket = r2BucketName("resume-app");

    const fakeFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const parsed = new URL(url);
      called.push(`${method} ${parsed.pathname}`);
      if (method === "GET" && parsed.pathname.endsWith("/d1/database")) {
        return jsonResponse({ success: true, result: [{ uuid: "d1-uuid-9", name: "resume-app-data" }] });
      }
      if (method === "DELETE" && parsed.pathname.endsWith("/d1/database/d1-uuid-9")) {
        return jsonResponse({ success: true, result: {} });
      }
      if (method === "GET" && parsed.pathname.endsWith(`/r2/buckets/${bucket}`)) {
        return jsonResponse({ success: false, errors: [{ code: 10006, message: "not found" }] }, 404);
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    };

    const result = await teardownCloudflareResources(
      { accountId: "acct-1", domain: "example.com", token: "cf-token", fetch: fakeFetch },
      { name: "resume-app" },
      {
        isDone: (step) => done.has(step),
        onStart: async (step) => { started.push(step); },
        onDone: async (step) => {
          finished.push(step);
          done.add(step);
        },
      },
    );

    expect(started).toEqual(["d1", "r2"]);
    expect(finished).toEqual(["d1", "r2"]);
    expect(called.some((entry) => entry.includes("/workers/"))).toBe(false);
    expect(result.d1Deleted).toBe(true);
    expect(result.r2Deleted).toBe(false);
  });
});
