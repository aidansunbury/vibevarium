import { createServer } from "node:http";
import { once } from "node:events";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as HttpServer from "effect/http/HttpServer";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, describe, expect, it } from "vitest";
import { Acl } from "./index.ts";
import { Registry } from "../registry/index.ts";
import { controlPlaneServer } from "../server.ts";
import { Database } from "../store/database.ts";

const savedSuperadmins = process.env.TERRARIUM_SUPERADMINS;
afterEach(() => {
  if (savedSuperadmins === undefined) delete process.env.TERRARIUM_SUPERADMINS;
  else process.env.TERRARIUM_SUPERADMINS = savedSuperadmins;
});

describe("GET /internal/authz/policy runtime ACL endpoint", () => {
  it("authenticates apps via M2M credentials, resolves preview lineage, and includes superadmins + discovery system subs", async () => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = { ...await exportJWK(publicKey), kid: "acl-fixture" };
    let issuer = "";
    const upstream = createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/.well-known/openid-configuration") {
        response.end(JSON.stringify({ issuer, jwks_uri: `${issuer}/jwks` }));
      } else if (request.url === "/jwks") {
        response.end(JSON.stringify({ keys: [jwk] }));
      } else {
        response.statusCode = 404;
        response.end(JSON.stringify({ error: "not_found" }));
      }
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address();
    if (address === null || typeof address === "string") throw new Error("Missing upstream port");
    issuer = `http://127.0.0.1:${address.port}`;

    process.env.TERRARIUM_SUPERADMINS = "env-superadmin";
    const scope = await Effect.runPromise(Scope.make());
    try {
      const audience = "https://api.example.test/mcp";
      const context = await Effect.runPromise(Effect.provideService(Layer.build(controlPlaneServer({
        discoveryIntervalMs: 0,
        oidc: { issuer, audience },
        discoveryM2M: {
          issuer,
          clientId: "discovery-client-id",
          clientSecret: "discovery-secret",
          resource: audience,
          scope: "",
        },
      })), Scope.Scope, scope));

      const base = HttpServer.formatAddress(Context.get(context, HttpServer.HttpServer).address).replace(/\/$/, "");
      const database = Context.get(context, Database);

      const mint = (sub: string, aud: string, azp?: string) =>
        new SignJWT({ ...(azp === undefined ? {} : { azp }), tokenType: "access-token" })
          .setProtectedHeader({ alg: "RS256", kid: "acl-fixture" })
          .setIssuer(issuer)
          .setAudience(aud)
          .setSubject(sub)
          .setExpirationTime("1h")
          .sign(privateKey);

      const appClientId = "tickets-m2m-client";
      const previewClientId = "tickets-pr-7-m2m-client";
      const unknownClientId = "unregistered-m2m-client";

      const appBearer = `Bearer ${await mint(`admin/vibevarium-m2m-${appClientId}`, `${audience}/app`, appClientId)}`;
      const previewBearer = `Bearer ${await mint(`admin/vibevarium-m2m-${previewClientId}`, `${audience}/app`, previewClientId)}`;
      const unknownBearer = `Bearer ${await mint(`admin/vibevarium-m2m-${unknownClientId}`, `${audience}/app`, unknownClientId)}`;
      const aliceBearer = `Bearer ${await mint("alice", audience)}`;
      const superBearer = `Bearer ${await mint("env-superadmin", audience)}`;

      const registryEffect = <A>(run: (registry: Registry["Service"]) => Effect.Effect<A>) =>
        Effect.runPromise(Effect.flatMap(Registry, run).pipe(
          Effect.provide(Registry.layer),
          Effect.provideService(Database, database),
        ));

      const aclEffect = <A, E>(run: (acl: Acl["Service"]) => Effect.Effect<A, E>) =>
        Effect.runPromise(Effect.flatMap(Acl, run).pipe(
          Effect.provide(Acl.layer({ superadmins: ["env-superadmin"] })),
          Effect.provideService(Database, database),
        ));

      // 1. Unauthenticated, user tokens, and unknown M2M clients are rejected with 401.
      expect((await fetch(`${base}/internal/authz/policy`)).status).toBe(401);
      expect((await fetch(`${base}/internal/authz/policy`, { headers: { authorization: aliceBearer } })).status).toBe(401);
      expect((await fetch(`${base}/internal/authz/policy`, { headers: { authorization: unknownBearer } })).status).toBe(401);

      // 2. Register parent app (created by alice) and preview app.
      await registryEffect((registry) => registry.register(
        { name: "tickets", url: "https://tickets.example.test/mcp" },
        { m2mClientId: appClientId, oidcRegistrationToken: "tickets-reg-token" },
        "alice",
      ));
      await registryEffect((registry) => registry.register(
        { name: "tickets-pr-7", url: "https://tickets-pr-7.example.test/mcp", previewOf: "tickets", previewPr: "7" },
        { m2mClientId: previewClientId, oidcRegistrationToken: "tickets-pr-7-reg-token" },
        "bob",
      ));

      // 3. Default visibility is internal; allowedSubs includes creator + env superadmin; systemSubs includes discovery.
      const initialRes = await fetch(`${base}/internal/authz/policy`, {
        headers: { authorization: appBearer },
      });
      expect(initialRes.status).toBe(200);
      expect(initialRes.headers.get("cache-control")).toBe("no-store");
      expect(await initialRes.json()).toMatchObject({
        app: "tickets",
        policyApp: "tickets",
        visibility: "internal",
        allowedSubs: ["alice", "env-superadmin"],
        systemSubs: ["admin/vibevarium-discovery", "discovery-client-id"],
      });

      // 4. Flip parent to restricted, add charlie, and grant DB superadmin to dana.
      const visRes = await fetch(`${base}/apps/tickets/acl/visibility`, {
        method: "PUT",
        headers: { authorization: aliceBearer, "content-type": "application/json" },
        body: JSON.stringify({ visibility: "restricted" }),
      });
      expect(visRes.status).toBe(200);

      const addRes = await fetch(`${base}/apps/tickets/acl/members`, {
        method: "POST",
        headers: { authorization: aliceBearer, "content-type": "application/json" },
        body: JSON.stringify({ sub: "charlie", role: "member" }),
      });
      expect(addRes.status).toBe(201);

      const promoteRes = await fetch(`${base}/platform/superadmins`, {
        method: "POST",
        headers: { authorization: superBearer, "content-type": "application/json" },
        body: JSON.stringify({ sub: "dana" }),
      });
      expect(promoteRes.status).toBe(201);

      const restrictedRes = await fetch(`${base}/internal/authz/policy`, {
        headers: { authorization: appBearer },
      });
      expect(restrictedRes.status).toBe(200);
      expect(await restrictedRes.json()).toMatchObject({
        app: "tickets",
        policyApp: "tickets",
        visibility: "restricted",
        allowedSubs: ["alice", "charlie", "dana", "env-superadmin"],
        systemSubs: ["admin/vibevarium-discovery", "discovery-client-id"],
      });

      // 5. Preview app inherits parent's restricted visibility + member list (does NOT include preview creator bob).
      const previewRes = await fetch(`${base}/internal/authz/policy`, {
        headers: { authorization: previewBearer },
      });
      expect(previewRes.status).toBe(200);
      expect(await previewRes.json()).toMatchObject({
        app: "tickets-pr-7",
        policyApp: "tickets",
        visibility: "restricted",
        allowedSubs: ["alice", "charlie", "dana", "env-superadmin"],
        systemSubs: ["admin/vibevarium-discovery", "discovery-client-id"],
      });

      // 6. Removing charlie removes them from allowedSubs immediately.
      await aclEffect((acl) => acl.removeMember("tickets", "charlie"));
      const afterRemoveRes = await fetch(`${base}/internal/authz/policy`, {
        headers: { authorization: appBearer },
      });
      expect(afterRemoveRes.status).toBe(200);
      const afterRemove = await afterRemoveRes.json() as { allowedSubs: ReadonlyArray<string> };
      expect(afterRemove.allowedSubs).toEqual(["alice", "dana", "env-superadmin"]);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await new Promise<void>((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve()));
    }
  }, 30_000);
});
