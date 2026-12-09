/**
 * Internal Edge Gateway API — called exclusively by the platform-owned
 * Cloudflare Workers for Platforms Dispatch Worker (`packages/edge-gateway`).
 *
 * Authenticated with `Authorization: Bearer <EDGE_GATEWAY_SECRET>` (constant-time
 * comparison). Never exposed to apps or end users.
 *
 * Endpoints:
 * - `GET  /internal/edge/policy/:app`    — ACL, RBAC manifest/assignments, service
 *   principals, discovery systemSubs, and platform-managed `publicPaths`
 *   (follows preview `policyApp` lineage).
 * - `POST /internal/edge/verify-session` — resolves a `vibevarium_session` browser
 *   cookie via `GuiAuth` into a verified actor (with automatic refresh).
 * - `POST /internal/edge/introspect-key` — looks up `sha256(vv_sk_* | vv_pat_*)`
 *   via `Credentials` without transmitting raw secrets.
 */
import { timingSafeEqual } from "node:crypto";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Acl } from "../acl/index.ts";
import { GuiAuth } from "../auth-flow.ts";
import { Credentials } from "../credentials/index.ts";

const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const VerifySessionBody = Schema.Struct({
  cookie: Schema.String.check(Schema.isNonEmpty()),
});

const IntrospectKeyBody = Schema.Struct({
  keyHash: Schema.String.check(Schema.isNonEmpty()),
});

const constantTimeEqual = (a: string, b: string): boolean => {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
};

export interface EdgeRoutesOptions {
  /** Shared secret authenticating the platform Edge Dispatch Worker. Unset disables the routes (503). */
  readonly edgeSecret: string | undefined;
}

export const edgeRoutes = (options: EdgeRoutesOptions) =>
  HttpRouter.use((router) =>
    Effect.gen(function*() {
      const acl = yield* Acl;
      const guiAuth = yield* GuiAuth;
      const credentials = yield* Credentials;

      const requireEdgeAuth = Effect.gen(function*() {
        const expected = options.edgeSecret;
        if (expected === undefined || expected.length === 0) {
          return {
            ok: false as const,
            response: HttpServerResponse.jsonUnsafe(
              { error: "edge_gateway_unconfigured" },
              { status: 503, headers: { "cache-control": "no-store" } },
            ),
          };
        }
        const request = yield* HttpServerRequest;
        const token = request.headers.authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
        if (token === undefined || !constantTimeEqual(token, expected)) {
          return {
            ok: false as const,
            response: HttpServerResponse.jsonUnsafe(
              { error: "unauthorized", error_description: "Invalid edge gateway credential" },
              { status: 401, headers: { "cache-control": "no-store" } },
            ),
          };
        }
        return { ok: true as const };
      });

      yield* router.add("GET", "/internal/edge/policy/:app", Effect.gen(function*() {
        const auth = yield* requireEdgeAuth;
        if (!auth.ok) return auth.response;
        const { app } = yield* HttpRouter.params;
        if (app === undefined || !dnsLabel.test(app)) {
          return HttpServerResponse.jsonUnsafe(
            { error: "invalid_app_name" },
            { status: 400, headers: { "cache-control": "no-store" } },
          );
        }
        const policy = yield* acl.getRuntimePolicy(app);
        if (Option.isNone(policy)) {
          return HttpServerResponse.jsonUnsafe(
            { error: "app_not_found", error_description: `No registered app named ${app}` },
            { status: 404, headers: { "cache-control": "no-store" } },
          );
        }
        return yield* HttpServerResponse.json(policy.value, {
          headers: { "cache-control": "no-store" },
        });
      }));

      yield* router.add("POST", "/internal/edge/verify-session", Effect.gen(function*() {
        const auth = yield* requireEdgeAuth;
        if (!auth.ok) return auth.response;
        const request = yield* HttpServerRequest;
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(VerifySessionBody)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return HttpServerResponse.jsonUnsafe(
            { error: "invalid_body", error_description: "Expected { cookie }" },
            { status: 400, headers: { "cache-control": "no-store" } },
          );
        }
        const resolved = yield* Effect.result(guiAuth.getSession(decoded.success.cookie));
        if (resolved._tag === "Failure") {
          return HttpServerResponse.jsonUnsafe(
            { error: "session_refresh_unavailable" },
            { status: 503, headers: { "cache-control": "no-store" } },
          );
        }
        const session = resolved.success;
        if (session === undefined) {
          return HttpServerResponse.jsonUnsafe(
            { active: false },
            { headers: { "cache-control": "no-store" } },
          );
        }
        return HttpServerResponse.jsonUnsafe(
          {
            active: true,
            actor: {
              sub: session.sub,
              name: session.name,
              ...(session.email === undefined ? {} : { email: session.email }),
            },
            expiresAt: session.accessTokenExpiresAt,
          },
          { headers: { "cache-control": "no-store" } },
        );
      }));

      yield* router.add("POST", "/internal/edge/introspect-key", Effect.gen(function*() {
        const auth = yield* requireEdgeAuth;
        if (!auth.ok) return auth.response;
        const request = yield* HttpServerRequest;
        const body = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = yield* Schema.decodeUnknownEffect(IntrospectKeyBody)(body).pipe(Effect.result);
        if (Result.isFailure(decoded)) {
          return HttpServerResponse.jsonUnsafe(
            { error: "invalid_body", error_description: "Expected { keyHash }" },
            { status: 400, headers: { "cache-control": "no-store" } },
          );
        }
        const result = yield* credentials.introspectKeyHash(decoded.success.keyHash);
        return HttpServerResponse.jsonUnsafe(result, {
          headers: { "cache-control": "no-store" },
        });
      }));
    }),
  );
