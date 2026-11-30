import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as Effect from "effect/Effect";
import {
  AuthFlow,
  PENDING_COOKIE,
  SESSION_COOKIE,
  type Session,
  type SessionDatabase,
  type SessionPreparedStatement,
} from "./auth-flow.ts";

/** Minimal in-memory fake matching the D1 queries used by AuthFlow. */
const makeFakeD1 = (): { db: SessionDatabase<never>; rows: Map<string, Record<string, unknown>> } => {
  const rows = new Map<string, Record<string, unknown>>();
  const makeStmt = (sql: string, binds: ReadonlyArray<unknown> = []): SessionPreparedStatement<never> => ({
    bind: (...values) => makeStmt(sql, values),
    first: <T = unknown>() =>
      Effect.sync(() => {
        if (sql.includes("SELECT") && sql.includes("WHERE id = ?")) {
          return (rows.get(String(binds[0])) as T | undefined) ?? null;
        }
        return null;
      }),
    run: () =>
      Effect.sync(() => {
        if (sql.includes("CREATE TABLE")) return {};
        if (sql.includes("INSERT INTO")) {
          const [id, sub, name, ciphertext, expires_at, created_at] = binds;
          rows.set(String(id), { id, sub, name, ciphertext, expires_at, created_at });
          return {};
        }
        if (sql.includes("DELETE FROM") && sql.includes("WHERE id = ?")) {
          rows.delete(String(binds[0]));
          return {};
        }
        if (sql.includes("DELETE FROM") && sql.includes("WHERE expires_at <= ?")) {
          const cutoff = Number(binds[0]);
          for (const [id, row] of rows) {
            if (Number(row.expires_at) <= cutoff) rows.delete(id);
          }
          return {};
        }
        return {};
      }),
  });
  return { db: { prepare: (sql) => makeStmt(sql) }, rows };
};

describe("template-cloudflare D1-backed AuthFlow", () => {
  const config = {
    issuer: "https://auth.vibevarium.com/orgs/vibevarium",
    clientId: "test-client",
    clientSecret: "super-secret-client-secret-for-testing",
    resource: "https://api.vibevarium.com/mcp",
    appOrigin: "https://demo.vibevarium.com",
  };

  it("stores large Casdoor JWTs encrypted in D1 and returns a compact signed cookie", async () => {
    const { db, rows } = makeFakeD1();
    const flow = AuthFlow.make(config, db);
    // Simulate a ~3 KB Casdoor JWT (which previously overflowed the 4 KB browser cookie limit).
    const largeAccessToken = `eyJhbGciOiJSUzI1NiJ9.${"a".repeat(3200)}.signature`;
    const largeRefreshToken = `eyJhbGciOiJSUzI1NiJ9.${"b".repeat(1200)}.signature`;
    const expiresAt = Date.now() + 3600_000;

    const cookie = await Effect.runPromise(
      flow.createSession({
        sub: "user-123",
        name: "Aidan",
        accessToken: largeAccessToken,
        refreshToken: largeRefreshToken,
        expiresAt,
      }) as Effect.Effect<string, Error, never>,
    );

    // Cookie must be tiny (~76 bytes), well below the 4,096-byte browser limit.
    assert.ok(cookie.length < 120, `expected compact cookie, got ${cookie.length} bytes`);
    assert.equal(rows.size, 1);

    // Stored ciphertext must not contain plaintext tokens.
    const stored = [...rows.values()][0]!;
    assert.ok(!String(stored.ciphertext).includes(largeAccessToken));
    assert.ok(!String(stored.ciphertext).includes(largeRefreshToken));

    // Round-trip retrieval decrypts both tokens accurately.
    const loaded = await Effect.runPromise(
      flow.getSession(cookie) as Effect.Effect<Session | undefined, never, never>,
    );
    assert.deepEqual(loaded, {
      sub: "user-123",
      name: "Aidan",
      accessToken: largeAccessToken,
      refreshToken: largeRefreshToken,
      expiresAt,
    });

    // Tampered cookie is rejected without trusting it.
    const tampered = await Effect.runPromise(
      flow.getSession(`${cookie}x`) as Effect.Effect<Session | undefined, never, never>,
    );
    assert.equal(tampered, undefined);

    // Server-side logout deletes the D1 row so the old cookie stops working immediately.
    await Effect.runPromise(flow.destroySession(cookie) as Effect.Effect<void, never, never>);
    assert.equal(rows.size, 0);
    const afterLogout = await Effect.runPromise(
      flow.getSession(cookie) as Effect.Effect<Session | undefined, never, never>,
    );
    assert.equal(afterLogout, undefined);
  });

  it("uses app-scoped cookie names that do not collide with the control plane's .vibevarium.com cookies", () => {
    assert.notEqual(SESSION_COOKIE, "vibevarium_session");
    assert.notEqual(PENDING_COOKIE, "vibevarium_login");
  });

  it("evicts expired sessions on read", async () => {
    const { db, rows } = makeFakeD1();
    const flow = AuthFlow.make(config, db);
    const cookie = await Effect.runPromise(
      flow.createSession({
        sub: "user-expired",
        name: "Expired",
        accessToken: "token",
        expiresAt: Date.now() - 1000,
      }) as Effect.Effect<string, Error, never>,
    );

    const loaded = await Effect.runPromise(
      flow.getSession(cookie) as Effect.Effect<Session | undefined, never, never>,
    );
    assert.equal(loaded, undefined);
    assert.equal(rows.size, 0);
  });
});
