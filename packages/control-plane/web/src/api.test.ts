import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Query from "effect/ui/Query";

const runApi = async <A>(use: (api: import("./api").ControlPlaneApi["Service"]) => Effect.Effect<A, unknown>) => {
  const { ControlPlaneApi, transport } = await import("./api");
  const program = Effect.flatMap(ControlPlaneApi, use);
  return Effect.runPromise(program.pipe(Effect.provide(Layer.provide(ControlPlaneApi.layer, transport))));
};

const fetchMock = vi.fn<typeof fetch>();
vi.stubGlobal("fetch", fetchMock);
vi.stubEnv("VITE_API_ORIGIN", "http://api.test");

beforeEach(() => {
  fetchMock.mockReset();
});

afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("control-plane API", () => {
  it("surfaces the server's secrets permission error for a 403", async () => {
    fetchMock.mockResolvedValue(Response.json({
      error: "forbidden",
      error_description: "App secrets for tickets require an app admin or superadmin",
    }, { status: 403 }));
    const { errorMessage } = await import("./api");

    const error = await runApi((api) => api.secrets("tickets")).then(
      () => { throw new Error("Expected the request to fail"); },
      (cause: unknown) => cause,
    );

    expect(errorMessage(error)).toBe("App secrets for tickets require an app admin or superadmin");
  });

  it("decodes provider logos", async () => {

    const providers = [{
      name: "github",
      displayName: "GitHub",
      logoUrl: "/provider-logos/github.svg",
      defaultScopes: ["read:user"],
      configured: true,
    }];
    fetchMock.mockResolvedValue(Response.json({ providers }));


    await expect(runApi((api) => api.providers)).resolves.toEqual({ providers });
  });

  it("decodes proxied-secret and webhook logos", async () => {
    const integrations = [{
      name: "openai",
      displayName: "OpenAI",
      logoUrl: "https://example.com/openai.svg",
      secret: "open-ai-api",
      baseUrl: "https://api.openai.com",
      tokenEnv: "OPENAI_API_KEY",
      authHeader: "authorization_bearer",
      timeoutMs: 10_000,
      tokenConfigured: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    }];
    const sources = [{
      name: "github",
      displayName: "GitHub",
      logoUrl: "/provider-logos/github.svg",
      secret: "github-webhook-ingress",
      verification: "hmac-sha256",
      eventTypeHeader: "x-github-event",
      enabled: true,
      secretConfigured: true,
      createdAt: "2026-01-01T00:00:00.000Z",
    }];
    fetchMock
      .mockResolvedValueOnce(Response.json({ integrations }))
      .mockResolvedValueOnce(Response.json({ sources }));


    await expect(runApi((api) => api.integrations)).resolves.toEqual({ integrations });
    await expect(runApi((api) => api.eventSources)).resolves.toEqual({ sources });
  });

  it("surfaces missing webhook delivery mappings", async () => {
    fetchMock.mockResolvedValue(Response.json({
      error: "delivery_credential_not_configured",
      error_description: "App tickets has no webhook delivery credential in connections.config.ts",
    }, { status: 400 }));
    const { errorMessage } = await import("./api");

    const error = await runApi((api) => api.subscribeEvent({ app: "tickets", source: "github" })).then(
      () => { throw new Error("Expected the request to fail"); },
      (cause: unknown) => cause,
    );
    expect(errorMessage(error)).toContain("no webhook delivery credential");
  });

  it("accepts successful 201 grant and subscription responses", async () => {
    const subscription = {
      id: "sub-1",
      app: "tickets",
      source: "github",
      eventTypes: ["push"],
      scopes: [],
      filter: null,
      status: "active",
      deliveryConfigured: true,
      createdBy: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    fetchMock
      .mockResolvedValueOnce(Response.json({ granted: true }, { status: 201 }))
      .mockResolvedValueOnce(Response.json(subscription, { status: 201 }));


    await runApi((api) => api.grantIntegration("openai", "tickets"));
    await expect(runApi((api) => api.subscribeEvent({ app: "tickets", source: "github" }))).resolves.toEqual(subscription);
  });

  it("accepts successful 201 app member and 202 async teardown responses", async () => {
    const member = { app: "tickets", userSub: "user-1", role: "member" };
    const teardown = { jobId: "job-teardown-1", name: "tickets", status: "pending" as const };
    fetchMock
      .mockResolvedValueOnce(Response.json(member, { status: 201 }))
      .mockResolvedValueOnce(Response.json(teardown, { status: 202 }));

    await expect(runApi((api) => api.addAclMember("tickets", "user-1", "member"))).resolves.toEqual(member);
    await expect(runApi((api) => api.deleteApp("tickets"))).resolves.toEqual(teardown);
  });

  it("preserves the message and status of API errors", async () => {
    const body = { error: "Preview access is managed on tickets" };
    fetchMock.mockResolvedValue(Response.json(body, { status: 409 }));


    await expect(runApi((api) => api.setVisibility("tickets-pr-1", "restricted"))).rejects.toMatchObject({
      status: 409,
      body,
      message: body.error,
    });
  });

  it("handles a non-JSON gateway failure as an HTTP error", async () => {
    fetchMock.mockResolvedValue(new Response("<h1>Bad Gateway</h1>", { status: 502 }));


    await expect(runApi((api) => api.apps)).rejects.toMatchObject({ status: 502, message: "HTTP 502" });
  });

  it("maps a 401 to an expired session before decoding its body", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }));
    const { isUnauthenticated } = await import("./api");

    const error = await runApi((api) => api.me).catch((cause: unknown) => cause);
    expect(isUnauthenticated(error)).toBe(true);
  });

  it("decodes platform users and superadmin grants", async () => {
    const users = [{
      sub: "user-1",
      name: "Ada",
      email: "ada@example.com",
      isSuperadmin: false,
      superadminSource: null,
      firstSeenAt: "2026-01-01T00:00:00.000Z",
      lastSeenAt: "2026-01-02T00:00:00.000Z",
    }];
    fetchMock
      .mockResolvedValueOnce(Response.json({ users }))
      .mockResolvedValueOnce(Response.json({ granted: "user-1" }, { status: 201 }));


    await expect(runApi((api) => api.platformUsers)).resolves.toEqual({ users });
    await expect(runApi((api) => api.grantSuperadmin("user-1"))).resolves.toEqual({ granted: "user-1" });
  });

  it("decodes app siteUrl/repoUrl and ACL member display names", async () => {
    const apps = [{
      name: "test10",
      url: "https://test10.vibevarium.com/mcp",
      siteUrl: "https://test10.vibevarium.com",
      repoUrl: "https://github.com/vibevarium-sandbox/test10",
      status: "up",
      lastSeenAt: "2026-11-30T15:22:59.306Z",
      lastCheckedAt: "2026-11-30T15:22:59.306Z",
      lastError: null,
      previewOf: null,
      previewPr: null,
    }];
    const acl = {
      app: "test10",
      visibility: "restricted",
      createdBy: "user-1",
      createdByName: "Ada Lovelace",
      createdByEmail: "ada@example.com",
      members: [{
        app: "test10",
        userSub: "user-1",
        userName: "Ada Lovelace",
        userEmail: "ada@example.com",
        role: "admin",
        source: "local",
        createdAt: "2026-11-30T15:00:00.000Z",
      }],
      caller: { sub: "user-1", isAdmin: true, isSuperadmin: false },
    };
    fetchMock
      .mockResolvedValueOnce(Response.json({ apps }))
      .mockResolvedValueOnce(Response.json(acl));


    await expect(runApi((api) => api.apps)).resolves.toEqual({ apps });
    await expect(runApi((api) => api.appAcl("test10"))).resolves.toEqual(acl);
  });

  it("keeps the configured API origin and includes the session cookie", async () => {
    fetchMock.mockResolvedValue(Response.json({ actor: null, auth: "on" }));
    await runApi((api) => api.me);

    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url instanceof URL ? url.href : url).toBe("http://api.test/auth/me");
    expect(init?.credentials).toBe("include");
  });

  it("encodes Redacted secret values only at the HTTP boundary", async () => {
    fetchMock.mockResolvedValue(Response.json({}));
    const value = Redacted.make("do-not-log");
    await runApi((api) => api.putSecret({ reference: "OPENAI_API_KEY", value, app: "tickets" }));

    const request = fetchMock.mock.calls[0]![1]!;
    const body = typeof request.body === "string"
      ? request.body
      : request.body instanceof Uint8Array
      ? new TextDecoder().decode(request.body)
      : "{}";
    expect(JSON.parse(body)).toEqual({
      reference: "OPENAI_API_KEY",
      value: "do-not-log",
      app: "tickets",
    });
    expect(Redacted.value(value)).toBe("do-not-log");
  });

  it("retries a query twice after non-401 failures", async () => {
    fetchMock
      .mockResolvedValueOnce(Response.json({ error: "temporary" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ error: "temporary" }, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ apps: [] }));
    const { ControlPlaneApi, ControlPlaneAuthBoundary, transport } = await import("./api");
    const { Apps } = await import("./data/apps");
    const dependencies = Layer.merge(ControlPlaneApi.layer, ControlPlaneAuthBoundary.layer).pipe(
      Layer.provide(transport),
    );
    const layer = Layer.merge(Apps.layer, Query.layer()).pipe(Layer.provide(dependencies));

    const result = await Effect.runPromise(Effect.scoped(Apps.get({}).pipe(Effect.provide(layer))));
    expect(result).toEqual({ apps: [] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry a 401 and invokes the auth boundary", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }));
    const { ControlPlaneApi, ControlPlaneAuthBoundary, transport } = await import("./api");
    const { Apps } = await import("./data/apps");
    const unauthenticated = vi.fn(() => Effect.void);
    const dependencies = Layer.merge(
      ControlPlaneApi.layer,
      Layer.succeed(ControlPlaneAuthBoundary, { unauthenticated }),
    ).pipe(Layer.provide(transport));
    const layer = Layer.merge(Apps.layer, Query.layer()).pipe(Layer.provide(dependencies));

    const error = await Effect.runPromise(Effect.scoped(Apps.get({}).pipe(
      Effect.provide(layer),
      Effect.flip,
    )));
    expect(error._tag).toBe("UnauthenticatedError");
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(unauthenticated).toHaveBeenCalledOnce();
  });

  it("bootstraps anonymous, authenticated, and auth-off sessions", async () => {
    const { loadSessionEffect } = await import("./session");
    const { ControlPlaneApi, transport } = await import("./api");
    const provide = Layer.provide(ControlPlaneApi.layer, transport);

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(Effect.runPromise(loadSessionEffect.pipe(Effect.provide(provide)))).resolves.toEqual({
      authOn: true,
      actor: null,
      isSuperadmin: false,
    });

    fetchMock.mockResolvedValueOnce(Response.json({
      actor: { sub: "user-1", name: "Ada" },
      auth: "on",
      isSuperadmin: false,
    }));
    await expect(Effect.runPromise(loadSessionEffect.pipe(Effect.provide(provide)))).resolves.toEqual({
      authOn: true,
      actor: { sub: "user-1", name: "Ada" },
      isSuperadmin: false,
    });

    fetchMock.mockResolvedValueOnce(Response.json({ actor: null, auth: "off" }));
    await expect(Effect.runPromise(loadSessionEffect.pipe(Effect.provide(provide)))).resolves.toEqual({
      authOn: false,
      actor: null,
      isSuperadmin: true,
    });
  });

  it("decodes telemetry status, app logs, error groups, and traces", async () => {
    const status = {
      provider: "memory",
      configured: true,
      relayEnabled: true,
    };
    const logs = {
      app: "tickets-pr-42",
      environment: "preview" as const,
      logs: [{
        timestamp: "2026-12-09T11:00:00.000Z",
        service: "tickets-pr-42",
        environment: "preview",
        level: "error",
        message: "Database query timed out",
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        attributes: { "http.status_code": 504 },
      }],
    };
    const errors = {
      app: "tickets-pr-42",
      environment: "preview" as const,
      errors: [{
        fingerprint: "log:Database query timed out",
        service: "tickets-pr-42",
        kind: "log" as const,
        message: "Database query timed out",
        count: 3,
        lastSeen: "2026-12-09T11:00:00.000Z",
        sampleTraceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      }],
    };
    const trace = {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spans: [{
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        service: "tickets-pr-42",
        name: "GET /tickets",
        startTime: "2026-12-09T11:00:00.000Z",
        durationMs: 42.5,
        status: "error" as const,
        statusMessage: "timeout",
      }],
      logs: logs.logs,
      redactedCount: 1,
    };

    fetchMock
      .mockResolvedValueOnce(Response.json(status))
      .mockResolvedValueOnce(Response.json(logs))
      .mockResolvedValueOnce(Response.json(errors))
      .mockResolvedValueOnce(Response.json(trace));

    await expect(runApi((api) => api.telemetryStatus)).resolves.toEqual(status);
    await expect(
      runApi((api) => api.appLogs("tickets-pr-42", { since: "1h", level: "error", search: "timed out", limit: 50 })),
    ).resolves.toEqual(logs);
    await expect(runApi((api) => api.appErrors("tickets-pr-42", { since: "24h", limit: 25 }))).resolves.toEqual(errors);
    await expect(
      runApi((api) => api.appTrace("tickets-pr-42", "4bf92f3577b34da6a3ce929d0e0e4736")),
    ).resolves.toEqual(trace);

    const logsUrl = String(fetchMock.mock.calls[1]![0]);
    expect(logsUrl).toContain("/telemetry/apps/tickets-pr-42/logs");
    expect(logsUrl).toContain("since=1h");
    expect(logsUrl).toContain("level=error");
    expect(logsUrl).toContain("search=timed+out");
    expect(logsUrl).toContain("limit=50");
  });

  it("does not retry AppLogs when telemetry is unconfigured (503 telemetry_not_configured)", async () => {
    fetchMock.mockResolvedValue(Response.json({
      error: "telemetry_not_configured",
      error_description: "No telemetry provider is configured",
    }, { status: 503 }));
    const { ControlPlaneApi, ControlPlaneAuthBoundary, transport } = await import("./api");
    const { AppLogs } = await import("./data/telemetry");
    const dependencies = Layer.merge(ControlPlaneApi.layer, ControlPlaneAuthBoundary.layer).pipe(
      Layer.provide(transport),
    );
    const layer = Layer.merge(AppLogs.layer, Query.layer()).pipe(Layer.provide(dependencies));

    const error = await Effect.runPromise(Effect.scoped(
      AppLogs.get({ app: "tickets", since: "1h" }).pipe(Effect.provide(layer), Effect.flip),
    ));
    expect(error._tag).toBe("ApiError");
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
