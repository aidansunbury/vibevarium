import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Effect, Exit, Scope } from "effect";
import { fromWeb, HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { afterEach, describe, expect, it } from "vitest";
import { makeAppTelemetry } from "../src/server/platform/telemetry.ts";

describe("app telemetry", () => {
  let server: Server | undefined;
  let scope: Scope.Closeable | undefined;

  afterEach(async () => {
    if (scope !== undefined) await Effect.runPromise(Scope.close(scope, Exit.void));
    if (server !== undefined) await new Promise<void>((resolve, reject) =>
      server!.close((error) => error ? reject(error) : resolve())
    );
  });

  it("exports an Effect log entry with the request's OTLP logger set", async () => {
    const requests: Array<{ url: string; body: string }> = [];
    server = createServer(async (request, response) => {
      const chunks: Array<Buffer> = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      requests.push({ url: request.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    scope = await Effect.runPromise(Scope.make());

    const telemetry = await Effect.runPromise(
      makeAppTelemetry({
        endpoint: `http://127.0.0.1:${port}`,
        headers: {},
        serviceName: "folio-test",
      }).pipe(Effect.provideService(Scope.Scope, scope)),
    );
    expect(telemetry.enabled).toBe(true);

    await Effect.runPromise(
      telemetry.traceRequest(
        Effect.gen(function*() {
          yield* Effect.logInfo("OTLP logger registration probe");
          return HttpServerResponse.text("ok");
        }),
        (flush) => flush,
      ).pipe(
        Effect.provideService(
          HttpServerRequest,
          fromWeb(new Request("https://folio.test/health")),
        ),
      ),
    );

    const logs = requests.filter((request) => request.url === "/v1/logs");
    expect(logs).toHaveLength(1);
    expect(logs[0]!.body).toContain("OTLP logger registration probe");
    expect(logs[0]!.body).toContain("folio-test");
  });
});
