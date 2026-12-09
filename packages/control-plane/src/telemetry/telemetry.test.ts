import { fetchDevToken } from "@vibevarium/auth";
import { PlatformMcpProtocol } from "@vibevarium/auth/mcp";
import { startDevIssuer } from "@vibevarium/dev-issuer";
import { McpClient } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Scope from "effect/Scope";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startControlPlane } from "../server.ts";
import {
  axiomTelemetryLayer,
  CONTROL_PLANE_SERVICE_NAME,
  formatOtlpAuthHeader,
  mintTelemetryToken,
  parseTelemetryToken,
  sanitizeOtlpPayload,
  telemetryEnvForApp,
  TelemetryProvider,
  verifyTelemetryToken,
} from "./index.ts";

const SIGNING_SECRET = "test-telemetry-signing-secret-32bytes-minimum";
const AUDIENCE = "https://mcp.vibevarium.test";

const sampleOtlpLogs = (options: {
  readonly spoofedService?: string;
  readonly body: string;
  readonly severity?: string;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly extraAttrs?: ReadonlyArray<{ key: string; value: { stringValue: string } }>;
}) => ({
  resourceLogs: [{
    resource: {
      attributes: [
        { key: "service.name", value: { stringValue: options.spoofedService ?? "spoofed-service" } },
        { key: "deployment.environment", value: { stringValue: "spoofed-env" } },
      ],
    },
    scopeLogs: [{
      scope: { name: "effect", version: "4.1.5" },
      logRecords: [{
        timeUnixNano: String(BigInt(Date.now()) * 1_000_000n),
        severityText: options.severity ?? "INFO",
        severityNumber: (options.severity ?? "INFO") === "ERROR" ? 17 : 9,
        body: { stringValue: options.body },
        ...(options.traceId ? { traceId: options.traceId } : {}),
        ...(options.spanId ? { spanId: options.spanId } : {}),
        attributes: options.extraAttrs ?? [],
      }],
    }],
  }],
});

const sampleOtlpTrace = (options: {
  readonly spoofedService?: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly name: string;
  readonly isError?: boolean;
  readonly statusMessage?: string;
}) => {
  const nowNano = BigInt(Date.now()) * 1_000_000n;
  return {
    resourceSpans: [{
      resource: {
        attributes: [
          { key: "service.name", value: { stringValue: options.spoofedService ?? "spoofed-service" } },
        ],
      },
      scopeSpans: [{
        scope: { name: "effect", version: "4.1.5" },
        spans: [{
          traceId: options.traceId,
          spanId: options.spanId,
          name: options.name,
          startTimeUnixNano: String(nowNano - 25_000_000n),
          endTimeUnixNano: String(nowNano),
          status: options.isError
            ? { code: 2, message: options.statusMessage ?? "boom" }
            : { code: 1 },
          attributes: [
            { key: "http.request.method", value: { stringValue: "POST" } },
            { key: "authorization", value: { stringValue: "Bearer super-secret-jwt" } },
          ],
        }],
      }],
    }],
  };
};

describe("telemetry HMAC tokens", () => {
  it("deterministically mints, parses, and verifies versioned tokens", () => {
    const t1 = mintTelemetryToken(SIGNING_SECRET, "tickets", 1);
    const t1Again = mintTelemetryToken(SIGNING_SECRET, "tickets", 1);
    expect(t1).toBe(t1Again);
    expect(t1.startsWith("vv_otel.tickets.1.")).toBe(true);

    const parsed = parseTelemetryToken(t1);
    expect(parsed).toEqual({
      app: "tickets",
      version: 1,
      signature: expect.any(String),
    });

    expect(verifyTelemetryToken(SIGNING_SECRET, t1, 1)).toEqual({ ok: true, app: "tickets", version: 1 });
    // Bumped version immediately rejects v1
    expect(verifyTelemetryToken(SIGNING_SECRET, t1, 2)).toEqual({ ok: false, reason: "invalid_version" });
    // Tampering version in-place fails signature check
    const tampered = t1.replace(".1.", ".2.");
    expect(verifyTelemetryToken(SIGNING_SECRET, tampered, 2)).toEqual({ ok: false, reason: "invalid_signature" });
    // Wrong signing key fails
    expect(verifyTelemetryToken("wrong-secret", t1, 1)).toEqual({ ok: false, reason: "invalid_signature" });
    // Malformed strings fail
    expect(verifyTelemetryToken(SIGNING_SECRET, "not-a-token", 1)).toEqual({ ok: false, reason: "malformed" });
  });

  it("formats standard OTEL_EXPORTER_OTLP_* env vars", () => {
    const env = telemetryEnvForApp({
      controlPlaneBaseUrl: "https://api.vibevarium.com/",
      signingSecret: SIGNING_SECRET,
      app: "tickets-pr-42",
      keyVersion: 3,
    });
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("https://api.vibevarium.com/otel");
    const expectedToken = mintTelemetryToken(SIGNING_SECRET, "tickets-pr-42", 3);
    expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBe(formatOtlpAuthHeader(expectedToken));
    expect(decodeURIComponent(env.OTEL_EXPORTER_OTLP_HEADERS.replace("Authorization=", ""))).toBe(`Bearer ${expectedToken}`);
  });
});

describe("OTLP scrubber and identity stamper", () => {
  it("overwrites spoofed resource identity and redacts sensitive keys & inline tokens", () => {
    const payload = sampleOtlpLogs({
      spoofedService: "private-payroll",
      body: "Failed auth with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMSJ9.sig1234567890 and token xaat-abc123456789",
      extraAttrs: [
        { key: "http.request.header.authorization", value: { stringValue: "Bearer secret" } },
        { key: "cookie", value: { stringValue: "sid=abc" } },
        { key: "url.full", value: { stringValue: "https://app.vibevarium.com/auth/callback?code=abc123&state=xyz789&iss=https%3A%2F%2Fauth.vibevarium.com" } },
        { key: "url.query", value: { stringValue: "code=abc123&state=xyz789&iss=https%3A%2F%2Fauth.vibevarium.com" } },
        { key: "safe.key", value: { stringValue: "ok" } },
      ],
    });

    const sanitized = sanitizeOtlpPayload("logs", payload, {
      app: "tickets-pr-9",
      environment: "preview",
      previewOf: "tickets",
      previewPr: "9",
    });

    const rl = (sanitized.resourceLogs as Array<Record<string, unknown>>)[0]!;
    const resourceAttrs = ((rl.resource as Record<string, unknown>).attributes as Array<{ key: string; value: { stringValue?: string } }>);
    const byKey = Object.fromEntries(resourceAttrs.map((a) => [a.key, a.value.stringValue]));
    expect(byKey["service.name"]).toBe("tickets-pr-9");
    expect(byKey["deployment.environment"]).toBe("preview");
    expect(byKey["vibevarium.app"]).toBe("tickets-pr-9");
    expect(byKey["vibevarium.preview_of"]).toBe("tickets");

    const record = (((rl.scopeLogs as Array<Record<string, unknown>>)[0]!.logRecords as Array<Record<string, unknown>>)[0]!);
    const bodyStr = (record.body as { stringValue: string }).stringValue;
    expect(bodyStr).not.toContain("eyJhbGci");
    expect(bodyStr).not.toContain("xaat-abc123456789");
    expect(bodyStr).toContain("[REDACTED]");

    const attrs = record.attributes as Array<{ key: string; value: { stringValue?: string } }>;
    const attrMap = Object.fromEntries(attrs.map((a) => [a.key, a.value.stringValue]));
    expect(attrMap["http.request.header.authorization"]).toBe("[REDACTED]");
    expect(attrMap["cookie"]).toBe("[REDACTED]");
    expect(attrMap["url.full"]).toBe(
      "https://app.vibevarium.com/auth/callback?code=[REDACTED]&state=[REDACTED]&iss=https%3A%2F%2Fauth.vibevarium.com",
    );
    expect(attrMap["url.query"]).toBe(
      "code=[REDACTED]&state=[REDACTED]&iss=https%3A%2F%2Fauth.vibevarium.com",
    );
    expect(attrMap["safe.key"]).toBe("ok");
  });
});

describe("Axiom telemetry provider", () => {
  it("routes prod vs preview OTLP ingest to separate Axiom datasets and runs scoped APL queries", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = typeof init?.body === "string" ? init.body : "";
      calls.push({ url, headers, body });

      if (url.includes("/v1/datasets/_apl")) {
        return new Response(
          JSON.stringify({
            matches: [{
              _time: "2026-12-04T20:00:00.000Z",
              data: {
                "service.name": "tickets",
                severity: "ERROR",
                body: "D1 constraint failed",
                trace_id: "0123456789abcdef0123456789abcdef",
                span_id: "0123456789abcdef",
              },
            }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };

    const layer = axiomTelemetryLayer({
      url: "https://api.axiom.co",
      apiToken: "xaat-query-token",
      ingestToken: "xaat-ingest-token",
      logsDataset: "vibevarium-logs",
      tracesDataset: "vibevarium-traces",
      previewsLogsDataset: "vibevarium-previews-logs",
      previewsTracesDataset: "vibevarium-previews-traces",
      fetch: mockFetch,
    });

    await Effect.runPromise(
      Effect.gen(function*() {
        const provider = yield* TelemetryProvider;
        yield* provider.ingest("logs", "prod", { resourceLogs: [] });
        yield* provider.ingest("traces", "preview", { resourceSpans: [] });
        const logs = yield* provider.queryLogs({
          service: "tickets",
          target: "prod",
          sinceMs: 3_600_000,
          level: "error",
          limit: 10,
        });
        expect(logs).toHaveLength(1);
        expect(logs[0]!.message).toBe("D1 constraint failed");
        expect(logs[0]!.level).toBe("error");
      }).pipe(Effect.provide(layer)),
    );

    expect(calls[0]!.url).toBe("https://api.axiom.co/v1/logs");
    expect(calls[0]!.headers["x-axiom-dataset"]).toBe("vibevarium-logs");
    expect(calls[0]!.headers["authorization"]).toBe("Bearer xaat-ingest-token");

    expect(calls[1]!.url).toBe("https://api.axiom.co/v1/traces");
    expect(calls[1]!.headers["x-axiom-dataset"]).toBe("vibevarium-previews-traces");

    expect(calls[2]!.url).toContain("/v1/datasets/_apl");
    expect(calls[2]!.headers["authorization"]).toBe("Bearer xaat-query-token");
    const aplBody = JSON.parse(calls[2]!.body) as { apl: string };
    expect(aplBody.apl).toContain("['vibevarium-logs']");
    expect(aplBody.apl).toContain("column_ifexists('service.name', '') == 'tickets'");
  });
});

describe("Control-plane OTLP relay + ACL-gated HTTP & meta-MCP reads + key rotation", () => {
  let issuer: Awaited<ReturnType<typeof startDevIssuer>>;
  let controlPlane: { url: string };
  let scope: Scope.Closeable;
  let aliceToken: string;
  let bobToken: string;
  let superToken: string;
  const previousSuperadmins = process.env.VIBEVARIUM_SUPERADMINS;

  const callMcpTool = (token: string, name: string, args: Record<string, unknown>) =>
    Effect.runPromise(
      Effect.gen(function*() {
        const client = yield* McpClient.McpClient;
        const tools = yield* client.listTools();
        const target = tools.find((tool) => tool.name === name);
        if (target === undefined) throw new Error(`MCP tool ${name} not found`);
        return yield* client.callTool({ tool: target, arguments: args });
      }).pipe(
        Effect.provide(
          McpClient.layerHttp({
            name: "telemetry-test-client",
            version: "0.0.1",
            url: `${controlPlane.url}/mcp`,
            protocol: PlatformMcpProtocol,
            headers: { authorization: `Bearer ${token}` },
          }),
        ),
        Effect.provide(FetchHttpClient.layer),
        Effect.scoped,
      ),
    );

  beforeAll(async () => {
    process.env.VIBEVARIUM_SUPERADMINS = "super-user";
    issuer = await startDevIssuer({ audiences: [AUDIENCE] });
    aliceToken = (await Effect.runPromise(fetchDevToken({ issuer: issuer.issuer, sub: "alice", audience: AUDIENCE }))).access_token;
    bobToken = (await Effect.runPromise(fetchDevToken({ issuer: issuer.issuer, sub: "bob", audience: AUDIENCE }))).access_token;
    superToken = (await Effect.runPromise(fetchDevToken({ issuer: issuer.issuer, sub: "super-user", audience: AUDIENCE }))).access_token;

    scope = await Effect.runPromise(Scope.make());
    controlPlane = await Effect.runPromise(
      Effect.provideService(
        startControlPlane({
          port: 0,
          host: "127.0.0.1",
          discoveryIntervalMs: 60_000,
          oidc: { issuer: issuer.issuer, audience: AUDIENCE },
          telemetry: {
            provider: "memory",
            signingSecret: SIGNING_SECRET,
            rateLimitPerMin: 20,
            maxBodyBytes: 16_384,
          },
        }),
        Scope.Scope,
        scope,
      ),
    );

    // Register a private app owned by alice + a PR preview of it + an internal app.
    const regPrivate = await fetch(`${controlPlane.url}/apps`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ name: "secret-app", url: "https://secret-app.example.test/mcp" }),
    });
    expect(regPrivate.status).toBe(201);

    // Restrict secret-app so only alice (and superadmin) can access it.
    const restrict = await fetch(`${controlPlane.url}/apps/secret-app/acl/visibility`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ visibility: "restricted" }),
    });
    expect(restrict.status).toBe(200);

    const regPreview = await fetch(`${controlPlane.url}/apps`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({
        name: "secret-app-pr-7",
        url: "https://secret-app-pr-7.example.test/mcp",
        previewOf: "secret-app",
        previewPr: "7",
      }),
    });
    expect(regPreview.status).toBe(201);

    const regPublic = await fetch(`${controlPlane.url}/apps`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${aliceToken}` },
      body: JSON.stringify({ name: "public-app", url: "https://public-app.example.test/mcp" }),
    });
    expect(regPublic.status).toBe(201);
  }, 30_000);

  afterAll(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await issuer.close();
    if (previousSuperadmins === undefined) {
      delete process.env.VIBEVARIUM_SUPERADMINS;
    } else {
      process.env.VIBEVARIUM_SUPERADMINS = previousSuperadmins;
    }
  });

  it("rejects unauthorized, malformed, and unknown-app OTLP ingest requests", async () => {
    const noAuth = await fetch(`${controlPlane.url}/otel/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(noAuth.status).toBe(401);

    const unknownToken = mintTelemetryToken(SIGNING_SECRET, "ghost-app", 1);
    const unknownApp = await fetch(`${controlPlane.url}/otel/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${unknownToken}` },
      body: "{}",
    });
    expect(unknownApp.status).toBe(401);

    const badSig = await fetch(`${controlPlane.url}/otel/v1/logs`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${mintTelemetryToken("wrong-key", "secret-app", 1)}`,
      },
      body: "{}",
    });
    expect(badSig.status).toBe(401);

    const validToken = mintTelemetryToken(SIGNING_SECRET, "public-app", 1);
    const wrongContentType = await fetch(`${controlPlane.url}/otel/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/x-protobuf", authorization: `Bearer ${validToken}` },
      body: "binary",
    });
    expect(wrongContentType.status).toBe(415);

    const tooLarge = await fetch(`${controlPlane.url}/otel/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${validToken}` },
      body: JSON.stringify({ pad: "x".repeat(20_000) }),
    });
    expect(tooLarge.status).toBe(413);
  });

  it("ingests app logs/traces, stamps real service identity, and enforces per-app & preview ACLs across HTTP and MCP", async () => {
    const secretTraceId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const previewTraceId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const publicTraceId = "cccccccccccccccccccccccccccccccc";

    const secretToken = mintTelemetryToken(SIGNING_SECRET, "secret-app", 1);
    const previewToken = mintTelemetryToken(SIGNING_SECRET, "secret-app-pr-7", 1);
    const publicToken = mintTelemetryToken(SIGNING_SECRET, "public-app", 1);

    // Even if secret-app tries to spoof service.name="public-app", relay stamps "secret-app".
    const postSecretLog = await fetch(`${controlPlane.url}/otel/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secretToken}` },
      body: JSON.stringify(sampleOtlpLogs({
        spoofedService: "public-app",
        severity: "ERROR",
        body: "Secret payroll crash Bearer tok_1234567890",
        traceId: secretTraceId,
        spanId: "1111111111111111",
      })),
    });
    expect(postSecretLog.status).toBe(200);

    const postSecretTrace = await fetch(`${controlPlane.url}/otel/v1/traces`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secretToken}` },
      body: JSON.stringify(sampleOtlpTrace({
        spoofedService: "public-app",
        traceId: secretTraceId,
        spanId: "1111111111111111",
        name: "Domain.decide Payroll.Run",
        isError: true,
        statusMessage: "Insufficient balance",
      })),
    });
    expect(postSecretTrace.status).toBe(200);

    const postPreviewLog = await fetch(`${controlPlane.url}/otel/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${previewToken}` },
      body: JSON.stringify(sampleOtlpLogs({
        severity: "ERROR",
        body: "Preview PR 7 error",
        traceId: previewTraceId,
        spanId: "2222222222222222",
      })),
    });
    expect(postPreviewLog.status).toBe(200);

    const postPublicLog = await fetch(`${controlPlane.url}/otel/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${publicToken}` },
      body: JSON.stringify(sampleOtlpLogs({
        severity: "INFO",
        body: "Public app healthy",
        traceId: publicTraceId,
        spanId: "3333333333333333",
      })),
    });
    expect(postPublicLog.status).toBe(200);

    // 1. Alice (owner/admin of secret-app) CAN read secret-app and its preview via HTTP.
    const aliceLogsRes = await fetch(`${controlPlane.url}/telemetry/apps/secret-app/logs`, {
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(aliceLogsRes.status).toBe(200);
    const aliceLogs = await aliceLogsRes.json() as { app: string; environment: string; logs: Array<{ service: string; message: string }> };
    expect(aliceLogs.app).toBe("secret-app");
    expect(aliceLogs.environment).toBe("prod");
    expect(aliceLogs.logs).toHaveLength(1);
    expect(aliceLogs.logs[0]!.service).toBe("secret-app");
    expect(aliceLogs.logs[0]!.message).toContain("Bearer [REDACTED]");

    const alicePreviewRes = await fetch(`${controlPlane.url}/telemetry/apps/secret-app-pr-7/logs`, {
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(alicePreviewRes.status).toBe(200);
    const alicePreview = await alicePreviewRes.json() as { environment: string; logs: Array<{ message: string }> };
    expect(alicePreview.environment).toBe("preview");
    expect(alicePreview.logs[0]!.message).toBe("Preview PR 7 error");

    // 2. Bob (NOT a member of secret-app) is BLOCKED from secret-app, its preview, AND bare traceId!
    const bobSecretLogs = await fetch(`${controlPlane.url}/telemetry/apps/secret-app/logs`, {
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(bobSecretLogs.status).toBe(403);

    const bobPreviewLogs = await fetch(`${controlPlane.url}/telemetry/apps/secret-app-pr-7/logs`, {
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(bobPreviewLogs.status).toBe(403);

    const bobBareTrace = await fetch(`${controlPlane.url}/telemetry/traces/${secretTraceId}`, {
      headers: { authorization: `Bearer ${bobToken}` },
    });
    // Returns 404 (not 403) so Bob cannot probe whether a private app's trace exists.
    expect(bobBareTrace.status).toBe(404);

    // 3. Bob CAN read the internal public-app logs (and never sees secret-app's spoofed logs!).
    const bobPublicLogsRes = await fetch(`${controlPlane.url}/telemetry/apps/public-app/logs`, {
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(bobPublicLogsRes.status).toBe(200);
    const bobPublicLogs = await bobPublicLogsRes.json() as { logs: Array<{ message: string }> };
    expect(bobPublicLogs.logs).toHaveLength(1);
    expect(bobPublicLogs.logs[0]!.message).toBe("Public app healthy");

    // 4. Control-plane logs are superadmin-only.
    const alicePlatform = await fetch(`${controlPlane.url}/telemetry/control-plane/logs`, {
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(alicePlatform.status).toBe(403);

    const superPlatform = await fetch(`${controlPlane.url}/telemetry/control-plane/logs`, {
      headers: { authorization: `Bearer ${superToken}` },
    });
    expect(superPlatform.status).toBe(200);
    const superPlatformJson = await superPlatform.json() as { service: string; logs: unknown[] };
    expect(superPlatformJson.service).toBe(CONTROL_PLANE_SERVICE_NAME);

    // 5. Same ACL enforcement through meta-MCP tools!
    const mcpAliceErrors = await callMcpTool(aliceToken, "control_app_errors", { app: "secret-app" });
    expect(mcpAliceErrors.isError).toBe(false);
    const errorsPayload = mcpAliceErrors.structuredContent as { errors: Array<{ sampleTraceId?: string }> };
    expect(errorsPayload.errors.length).toBeGreaterThanOrEqual(1);
    expect(errorsPayload.errors[0]!.sampleTraceId).toBe(secretTraceId);

    const mcpAliceTrace = await callMcpTool(aliceToken, "control_trace", { traceId: secretTraceId });
    expect(mcpAliceTrace.isError).toBe(false);
    const tracePayload = mcpAliceTrace.structuredContent as { spans: Array<{ name: string; attributes?: Record<string, unknown> }>; logs: unknown[] };
    expect(tracePayload.spans).toHaveLength(1);
    expect(tracePayload.spans[0]!.name).toBe("Domain.decide Payroll.Run");
    expect(tracePayload.spans[0]!.attributes?.["authorization"]).toBe("[REDACTED]");
    expect(tracePayload.logs).toHaveLength(1);

    const mcpBobDenied = await callMcpTool(bobToken, "control_app_logs", { app: "secret-app" });
    expect(mcpBobDenied.isError).toBe(true);

    const mcpBobTraceDenied = await callMcpTool(bobToken, "control_trace", { traceId: secretTraceId });
    expect(mcpBobTraceDenied.isError).toBe(true);

    const mcpAlicePlatformDenied = await callMcpTool(aliceToken, "control_platform_logs", {});
    expect(mcpAlicePlatformDenied.isError).toBe(true);

    const mcpSuperPlatformOk = await callMcpTool(superToken, "control_platform_logs", {});
    expect(mcpSuperPlatformOk.isError).toBe(false);
  });

  it("rotates an app's telemetry key version, immediately invalidating old tokens", async () => {
    const v1Token = mintTelemetryToken(SIGNING_SECRET, "secret-app", 1);

    // Non-admin Bob cannot rotate secret-app's token
    const bobRotate = await fetch(`${controlPlane.url}/telemetry/apps/secret-app/rotate-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${bobToken}` },
    });
    expect(bobRotate.status).toBe(403);

    // Admin Alice rotates secret-app: version 1 → 2
    const aliceRotate = await fetch(`${controlPlane.url}/telemetry/apps/secret-app/rotate-token`, {
      method: "POST",
      headers: { authorization: `Bearer ${aliceToken}` },
    });
    expect(aliceRotate.status).toBe(200);
    const rotated = await aliceRotate.json() as { telemetryKeyVersion: number };
    expect(rotated.telemetryKeyVersion).toBe(2);

    // Old v1 token is rejected IMMEDIATELY (cache invalidated)
    const v1Attempt = await fetch(`${controlPlane.url}/otel/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${v1Token}` },
      body: JSON.stringify(sampleOtlpLogs({ body: "stale token" })),
    });
    expect(v1Attempt.status).toBe(401);

    // New v2 token is accepted immediately
    const v2Token = mintTelemetryToken(SIGNING_SECRET, "secret-app", 2);
    const v2Attempt = await fetch(`${controlPlane.url}/otel/v1/logs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${v2Token}` },
      body: JSON.stringify(sampleOtlpLogs({ body: "fresh v2 token log" })),
    });
    expect(v2Attempt.status).toBe(200);
  });

  it("enforces per-app OTLP ingest rate limiting", async () => {
    const token = mintTelemetryToken(SIGNING_SECRET, "public-app", 1);
    let saw429 = false;
    for (let i = 0; i < 25; i++) {
      const res = await fetch(`${controlPlane.url}/otel/v1/logs`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ resourceLogs: [] }),
      });
      if (res.status === 429) {
        expect(res.headers.get("retry-after")).toBeTruthy();
        saw429 = true;
        break;
      }
    }
    expect(saw429).toBe(true);
  });
});
