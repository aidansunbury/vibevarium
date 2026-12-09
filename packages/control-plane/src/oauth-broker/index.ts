/**
 * Control-Plane MCP OAuth 2.1 Authorization Server (Broker).
 *
 * Federates human login to the configured upstream IdP (Casdoor / WorkOS / Okta)
 * via the existing GUI session flow, then presents Vibevarium's own consent
 * screen where the user chooses:
 * - App scope: `all` (all apps I have access to) OR `selected` (specific apps)
 * - Platform control tools (`control_*`): allow or deny
 * - Optional permission cap (e.g. `["*:read"]` for read-only)
 *
 * Issues short-lived (15 min) EdDSA (Ed25519) JWT access tokens signed by the
 * control plane's deterministic signing key, verifiable via `/.well-known/jwks.json`
 * by both the meta-MCP gateway and the Cloudflare Workers for Platforms Edge
 * Dispatch Worker.
 */
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  type KeyObject,
} from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { exportJWK, jwtVerify, SignJWT, type JWK } from "jose";
import { Database } from "../store/database.ts";
import { oauthAuthCodes, oauthClients, oauthGrants, type AppScopeMode } from "../store/schema.ts";

/** RFC 8410 ASN.1 PKCS#8 prefix for a raw 32-byte Ed25519 private seed. */
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
const AUTH_CODE_TTL_MS = 5 * 60_000;
const CONSENT_TX_TTL_MS = 10 * 60_000;

export class OAuthBrokerError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "OAuthBrokerError";
    this.status = status;
    this.code = code;
  }
}

export interface BrokerTokenClaims {
  readonly sub: string;
  readonly name?: string | undefined;
  readonly grantId: string;
  readonly clientId: string;
  readonly appScope: {
    readonly mode: AppScopeMode;
    readonly apps: ReadonlyArray<string>;
  };
  readonly allowControlTools: boolean;
  readonly permissionCaps: ReadonlyArray<string> | null;
}

export interface OAuthGrantView {
  readonly id: string;
  readonly userSub: string;
  readonly clientId: string;
  readonly clientName: string;
  readonly appScopeMode: AppScopeMode;
  readonly allowedApps: ReadonlyArray<string>;
  readonly allowControlTools: boolean;
  readonly permissionCaps: ReadonlyArray<string> | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revokedAt: string | null;
}

export interface ConsentTransactionPayload {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly codeChallenge: string;
  readonly resource: string;
  readonly state: string | null;
  readonly userSub: string;
  readonly expiresAt: number;
}

export interface OAuthBrokerOptions {
  /** Public control-plane issuer origin (e.g. `https://api.vibevarium.com`). */
  readonly issuer: string;
  /** Default resource indicator / audience (`https://api.vibevarium.com/mcp`). */
  readonly defaultResource: string;
  /** Secret material used to derive the Ed25519 signing key + consent HMAC key. */
  readonly signingSecret: string;
}

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");
const sha256Base64url = (value: string): string => createHash("sha256").update(value).digest("base64url");

const deriveSigningKeys = (secret: string): { privateKey: KeyObject; publicKey: KeyObject; kid: string } => {
  const seed = createHmac("sha256", secret).update("vibevarium-oauth-broker-ed25519-v1").digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey(privateKey);
  const kid = createHash("sha256").update(seed).digest("base64url").slice(0, 16);
  return { privateKey, publicKey, kid };
};

export class OAuthBroker extends Context.Service<OAuthBroker, {
  readonly issuer: string;
  readonly defaultResource: string;
  readonly publicJwks: () => Effect.Effect<{ readonly keys: ReadonlyArray<JWK> }>;
  readonly registerClient: (input: {
    readonly clientName: string;
    readonly redirectUris: ReadonlyArray<string>;
    readonly tokenEndpointAuthMethod?: string | undefined;
  }) => Effect.Effect<{
    readonly client_id: string;
    readonly client_secret?: string | undefined;
    readonly client_name: string;
    readonly redirect_uris: ReadonlyArray<string>;
    readonly grant_types: ReadonlyArray<string>;
    readonly response_types: ReadonlyArray<string>;
    readonly token_endpoint_auth_method: string;
  }, OAuthBrokerError>;
  readonly getClient: (clientId: string) => Effect.Effect<typeof oauthClients.$inferSelect | undefined>;
  readonly sealConsentTx: (payload: Omit<ConsentTransactionPayload, "expiresAt">) => string;
  readonly openConsentTx: (token: string) => ConsentTransactionPayload | undefined;
  readonly createGrantAndCode: (input: {
    readonly userSub: string;
    readonly userName?: string | undefined;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly codeChallenge: string;
    readonly resource: string;
    readonly appScopeMode: AppScopeMode;
    readonly allowedApps: ReadonlyArray<string>;
    readonly allowControlTools: boolean;
    readonly permissionCaps: ReadonlyArray<string> | null;
  }) => Effect.Effect<{ readonly code: string; readonly grantId: string }, OAuthBrokerError>;
  readonly exchangeAuthorizationCode: (input: {
    readonly code: string;
    readonly clientId: string;
    readonly clientSecret?: string | undefined;
    readonly redirectUri: string;
    readonly codeVerifier: string;
  }) => Effect.Effect<{
    readonly access_token: string;
    readonly token_type: "Bearer";
    readonly expires_in: number;
    readonly refresh_token: string;
  }, OAuthBrokerError>;
  readonly exchangeRefreshToken: (input: {
    readonly refreshToken: string;
    readonly clientId: string;
    readonly clientSecret?: string | undefined;
    readonly resource?: string | undefined;
  }) => Effect.Effect<{
    readonly access_token: string;
    readonly token_type: "Bearer";
    readonly expires_in: number;
    readonly refresh_token: string;
  }, OAuthBrokerError>;
  readonly verifyAccessToken: (token: string) => Effect.Effect<BrokerTokenClaims, OAuthBrokerError>;
  readonly listUserGrants: (userSub: string) => Effect.Effect<ReadonlyArray<OAuthGrantView>>;
  readonly updateUserGrant: (
    userSub: string,
    grantId: string,
    patch: {
      readonly appScopeMode?: AppScopeMode | undefined;
      readonly allowedApps?: ReadonlyArray<string> | undefined;
      readonly allowControlTools?: boolean | undefined;
      readonly permissionCaps?: ReadonlyArray<string> | null | undefined;
    },
  ) => Effect.Effect<OAuthGrantView, OAuthBrokerError>;
  readonly revokeUserGrant: (userSub: string, grantId: string) => Effect.Effect<void, OAuthBrokerError>;
}>()("@vibevarium/control-plane/oauth-broker/OAuthBroker") {
  static readonly layer = (options: OAuthBrokerOptions) =>
    Layer.effect(OAuthBroker)(Effect.gen(function*() {
      const { db } = yield* Database;
      const issuer = options.issuer.replace(/\/+$/, "");
      const defaultResource = options.defaultResource.replace(/\/+$/, "");
      const { privateKey, publicKey, kid } = deriveSigningKeys(options.signingSecret);
      const consentHmacKey = createHmac("sha256", options.signingSecret)
        .update("vibevarium-oauth-consent-tx-v1")
        .digest();
      const publicJwk = yield* Effect.promise(async () => ({
        ...(await exportJWK(publicKey)),
        kid,
        use: "sig",
        alg: "EdDSA",
      }));
      const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

      const sealConsentTx = (payload: Omit<ConsentTransactionPayload, "expiresAt">): string => {
        const encoded = Buffer.from(JSON.stringify({ ...payload, expiresAt: Date.now() + CONSENT_TX_TTL_MS }), "utf8")
          .toString("base64url");
        const sig = createHmac("sha256", consentHmacKey).update(encoded).digest("base64url");
        return `${encoded}.${sig}`;
      };

      const openConsentTx = (token: string): ConsentTransactionPayload | undefined => {
        const dot = token.lastIndexOf(".");
        if (dot <= 0) return undefined;
        const encoded = token.slice(0, dot);
        const providedSig = token.slice(dot + 1);
        const expectedSig = createHmac("sha256", consentHmacKey).update(encoded).digest("base64url");
        const a = Buffer.from(providedSig, "utf8");
        const b = Buffer.from(expectedSig, "utf8");
        if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
        try {
          const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as ConsentTransactionPayload;
          if (typeof parsed.expiresAt !== "number" || parsed.expiresAt <= Date.now()) return undefined;
          return parsed;
        } catch {
          return undefined;
        }
      };

      const mintAccessToken = async (grant: typeof oauthGrants.$inferSelect, resource: string): Promise<string> =>
        new SignJWT({
          ...(grant.userName ? { name: grant.userName } : {}),
          grant_id: grant.id,
          client_id: grant.clientId,
          actor_type: "user",
          app_scope: {
            mode: grant.appScopeMode,
            apps: grant.appScopeMode === "selected" ? grant.allowedApps : [],
          },
          control_tools: grant.allowControlTools,
          permission_caps: grant.permissionCaps ?? null,
        })
          .setProtectedHeader({ alg: "EdDSA", kid, typ: "at+jwt" })
          .setIssuer(issuer)
          .setAudience(resource)
          .setSubject(grant.userSub)
          .setIssuedAt()
          .setExpirationTime(`${ACCESS_TOKEN_TTL_SECONDS}s`)
          .sign(privateKey);

      const validateRedirectUri = (uri: string): boolean => {
        try {
          const parsed = new URL(uri);
          if (parsed.protocol === "https:") return true;
          if (
            parsed.protocol === "http:" &&
            (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]")
          ) {
            return true;
          }
          // Custom URI schemes used by native MCP desktop clients (cursor://, claude://, etc.)
          return /^[a-z][a-z0-9+.-]*:$/.test(parsed.protocol) && parsed.protocol !== "javascript:" && parsed.protocol !== "data:";
        } catch {
          return false;
        }
      };

      const registerClient = Effect.fnUntraced(function*(input: {
        readonly clientName: string;
        readonly redirectUris: ReadonlyArray<string>;
        readonly tokenEndpointAuthMethod?: string | undefined;
      }) {
        const clientName = input.clientName.trim();
        if (clientName.length === 0 || clientName.length > 120) {
          return yield* Effect.fail(new OAuthBrokerError(400, "invalid_client_metadata", "client_name must be 1–120 characters"));
        }
        if (input.redirectUris.length === 0 || !input.redirectUris.every(validateRedirectUri)) {
          return yield* Effect.fail(new OAuthBrokerError(400, "invalid_redirect_uri", "All redirect_uris must be valid URLs"));
        }
        const authMethod = input.tokenEndpointAuthMethod ?? "none";
        if (authMethod !== "none" && authMethod !== "client_secret_post" && authMethod !== "client_secret_basic") {
          return yield* Effect.fail(new OAuthBrokerError(400, "invalid_client_metadata", `Unsupported token_endpoint_auth_method: ${authMethod}`));
        }
        const clientId = `mcp_${randomBytes(12).toString("base64url")}`;
        const clientSecret = authMethod === "none" ? undefined : `mcs_${randomBytes(24).toString("base64url")}`;
        yield* Effect.promise(() =>
          db.insert(oauthClients).values({
            clientId,
            clientName,
            redirectUris: [...input.redirectUris],
            tokenEndpointAuthMethod: authMethod,
            clientSecretHash: clientSecret === undefined ? null : sha256Hex(clientSecret),
          })
        );
        return {
          client_id: clientId,
          ...(clientSecret === undefined ? {} : { client_secret: clientSecret }),
          client_name: clientName,
          redirect_uris: [...input.redirectUris],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: authMethod,
        };
      });

      const getClient = (clientId: string) =>
        Effect.promise(async () => {
          const [row] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId)).limit(1);
          return row;
        });

      const verifyClientSecret = (client: typeof oauthClients.$inferSelect, providedSecret: string | undefined): boolean => {
        if (client.tokenEndpointAuthMethod === "none") return true;
        if (client.clientSecretHash === null || providedSecret === undefined) return false;
        const actual = Buffer.from(sha256Hex(providedSecret), "utf8");
        const expected = Buffer.from(client.clientSecretHash, "utf8");
        return actual.length === expected.length && timingSafeEqual(actual, expected);
      };

      const createGrantAndCode = Effect.fnUntraced(function*(input: {
        readonly userSub: string;
        readonly userName?: string | undefined;
        readonly clientId: string;
        readonly redirectUri: string;
        readonly codeChallenge: string;
        readonly resource: string;
        readonly appScopeMode: AppScopeMode;
        readonly allowedApps: ReadonlyArray<string>;
        readonly allowControlTools: boolean;
        readonly permissionCaps: ReadonlyArray<string> | null;
      }) {
        const grantId = `gr_${randomBytes(12).toString("base64url")}`;
        const allowedApps = input.appScopeMode === "selected"
          ? Array.from(new Set(input.allowedApps.map((a) => a.trim()).filter(Boolean))).sort()
          : [];
        const permissionCaps = input.permissionCaps === null
          ? null
          : Array.from(new Set(input.permissionCaps.map((p) => p.trim()).filter(Boolean))).sort();
        const rawCode = `vv_code_${randomBytes(24).toString("base64url")}`;
        const expiresAt = new Date(Date.now() + AUTH_CODE_TTL_MS).toISOString();

        yield* Effect.promise(async () => {
          await db.insert(oauthGrants).values({
            id: grantId,
            userSub: input.userSub,
            userName: input.userName ?? null,
            clientId: input.clientId,
            appScopeMode: input.appScopeMode,
            allowedApps,
            allowControlTools: input.allowControlTools,
            permissionCaps,
          });
          await db.insert(oauthAuthCodes).values({
            codeHash: sha256Hex(rawCode),
            grantId,
            clientId: input.clientId,
            redirectUri: input.redirectUri,
            codeChallenge: input.codeChallenge,
            resource: input.resource,
            expiresAt,
          });
        });

        return { code: rawCode, grantId };
      });

      const exchangeAuthorizationCode = Effect.fnUntraced(function*(input: {
        readonly code: string;
        readonly clientId: string;
        readonly clientSecret?: string | undefined;
        readonly redirectUri: string;
        readonly codeVerifier: string;
      }) {
        const client = yield* getClient(input.clientId);
        if (client === undefined || !verifyClientSecret(client, input.clientSecret)) {
          return yield* Effect.fail(new OAuthBrokerError(401, "invalid_client", "Invalid OAuth client credentials"));
        }
        const codeHash = sha256Hex(input.code);
        const [codeRow] = yield* Effect.promise(() =>
          db.select().from(oauthAuthCodes).where(eq(oauthAuthCodes.codeHash, codeHash)).limit(1)
        );
        const now = yield* nowIso;
        const expiresAtMs = codeRow === undefined ? 0 : Date.parse(codeRow.expiresAt);
        if (
          codeRow === undefined ||
          codeRow.consumedAt !== null ||
          Number.isNaN(expiresAtMs) ||
          expiresAtMs <= Date.now() ||
          codeRow.clientId !== input.clientId ||
          codeRow.redirectUri !== input.redirectUri
        ) {
          return yield* Effect.fail(new OAuthBrokerError(400, "invalid_grant", "Invalid or expired authorization code"));
        }
        const expectedChallenge = sha256Base64url(input.codeVerifier);
        const a = Buffer.from(expectedChallenge, "utf8");
        const b = Buffer.from(codeRow.codeChallenge, "utf8");
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          return yield* Effect.fail(new OAuthBrokerError(400, "invalid_grant", "PKCE code_verifier mismatch"));
        }

        const [grant] = yield* Effect.promise(() =>
          db.select().from(oauthGrants).where(eq(oauthGrants.id, codeRow.grantId)).limit(1)
        );
        if (grant === undefined || grant.revokedAt !== null) {
          return yield* Effect.fail(new OAuthBrokerError(400, "invalid_grant", "OAuth grant has been revoked"));
        }

        const refreshToken = `vv_rt_${randomBytes(32).toString("base64url")}`;
        yield* Effect.promise(() =>
          Promise.all([
            db.update(oauthAuthCodes).set({ consumedAt: now }).where(eq(oauthAuthCodes.codeHash, codeHash)),
            db.update(oauthGrants).set({ refreshTokenHash: sha256Hex(refreshToken), updatedAt: now })
              .where(eq(oauthGrants.id, grant.id)),
          ])
        );

        const accessToken = yield* Effect.promise(() => mintAccessToken(grant, codeRow.resource || defaultResource));
        return {
          access_token: accessToken,
          token_type: "Bearer" as const,
          expires_in: ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: refreshToken,
        };
      });

      const exchangeRefreshToken = Effect.fnUntraced(function*(input: {
        readonly refreshToken: string;
        readonly clientId: string;
        readonly clientSecret?: string | undefined;
        readonly resource?: string | undefined;
      }) {
        const client = yield* getClient(input.clientId);
        if (client === undefined || !verifyClientSecret(client, input.clientSecret)) {
          return yield* Effect.fail(new OAuthBrokerError(401, "invalid_client", "Invalid OAuth client credentials"));
        }
        const [grant] = yield* Effect.promise(() =>
          db.select().from(oauthGrants)
            .where(and(eq(oauthGrants.refreshTokenHash, sha256Hex(input.refreshToken)), eq(oauthGrants.clientId, input.clientId)))
            .limit(1)
        );
        if (grant === undefined || grant.revokedAt !== null) {
          return yield* Effect.fail(new OAuthBrokerError(400, "invalid_grant", "Invalid or revoked refresh token"));
        }
        const nextRefresh = `vv_rt_${randomBytes(32).toString("base64url")}`;
        const now = yield* nowIso;
        yield* Effect.promise(() =>
          db.update(oauthGrants)
            .set({ refreshTokenHash: sha256Hex(nextRefresh), updatedAt: now })
            .where(eq(oauthGrants.id, grant.id))
        );
        const accessToken = yield* Effect.promise(() => mintAccessToken(grant, input.resource || defaultResource));
        return {
          access_token: accessToken,
          token_type: "Bearer" as const,
          expires_in: ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: nextRefresh,
        };
      });

      const verifyAccessToken = Effect.fnUntraced(function*(token: string) {
        const verified = yield* Effect.tryPromise({
          try: () => jwtVerify(token, publicKey, { issuer, algorithms: ["EdDSA"], requiredClaims: ["sub", "exp"] }),
          catch: () => new OAuthBrokerError(401, "invalid_token", "Invalid or expired OAuth broker access token"),
        });
        const payload = verified.payload;
        const sub = typeof payload.sub === "string" ? payload.sub : "";
        const grantId = typeof payload["grant_id"] === "string" ? payload["grant_id"] : "";
        const clientId = typeof payload["client_id"] === "string" ? payload["client_id"] : "";
        if (!sub || !grantId) {
          return yield* Effect.fail(new OAuthBrokerError(401, "invalid_token", "Malformed OAuth broker token claims"));
        }
        // Check live revocation + live appScope edits on the grant row!
        const [grant] = yield* Effect.promise(() =>
          db.select().from(oauthGrants).where(eq(oauthGrants.id, grantId)).limit(1)
        );
        if (grant === undefined || grant.revokedAt !== null) {
          return yield* Effect.fail(new OAuthBrokerError(401, "invalid_token", "OAuth grant has been revoked"));
        }
        return {
          sub,
          name: typeof payload["name"] === "string" ? payload["name"] : grant.userName ?? undefined,
          grantId,
          clientId,
          appScope: {
            mode: grant.appScopeMode,
            apps: grant.appScopeMode === "selected" ? grant.allowedApps : [],
          },
          allowControlTools: grant.allowControlTools,
          permissionCaps: grant.permissionCaps ?? null,
        } satisfies BrokerTokenClaims;
      });

      const listUserGrants = Effect.fnUntraced(function*(userSub: string) {
        const [grantRows, clientRows] = yield* Effect.promise(() =>
          Promise.all([
            db.select().from(oauthGrants).where(eq(oauthGrants.userSub, userSub)).orderBy(desc(oauthGrants.createdAt)),
            db.select({ clientId: oauthClients.clientId, clientName: oauthClients.clientName }).from(oauthClients),
          ])
        );
        const clientNames = new Map(clientRows.map((c) => [c.clientId, c.clientName]));
        return grantRows.map((g): OAuthGrantView => ({
          id: g.id,
          userSub: g.userSub,
          clientId: g.clientId,
          clientName: clientNames.get(g.clientId) ?? g.clientId,
          appScopeMode: g.appScopeMode,
          allowedApps: g.allowedApps,
          allowControlTools: g.allowControlTools,
          permissionCaps: g.permissionCaps ?? null,
          createdAt: g.createdAt,
          updatedAt: g.updatedAt,
          revokedAt: g.revokedAt,
        }));
      });

      const updateUserGrant = Effect.fnUntraced(function*(
        userSub: string,
        grantId: string,
        patch: {
          readonly appScopeMode?: AppScopeMode | undefined;
          readonly allowedApps?: ReadonlyArray<string> | undefined;
          readonly allowControlTools?: boolean | undefined;
          readonly permissionCaps?: ReadonlyArray<string> | null | undefined;
        },
      ) {
        const [existing] = yield* Effect.promise(() =>
          db.select().from(oauthGrants)
            .where(and(eq(oauthGrants.id, grantId), eq(oauthGrants.userSub, userSub)))
            .limit(1)
        );
        if (existing === undefined) {
          return yield* Effect.fail(new OAuthBrokerError(404, "not_found", `Grant ${grantId} not found`));
        }
        const now = yield* nowIso;
        const nextMode = patch.appScopeMode ?? existing.appScopeMode;
        const nextApps = nextMode === "selected"
          ? Array.from(new Set((patch.allowedApps ?? existing.allowedApps).map((a) => a.trim()).filter(Boolean))).sort()
          : [];
        const [updated] = yield* Effect.promise(() =>
          db.update(oauthGrants).set({
            appScopeMode: nextMode,
            allowedApps: nextApps,
            ...(patch.allowControlTools === undefined ? {} : { allowControlTools: patch.allowControlTools }),
            ...(patch.permissionCaps === undefined ? {} : { permissionCaps: patch.permissionCaps }),
            updatedAt: now,
          }).where(eq(oauthGrants.id, grantId)).returning()
        );
        const client = yield* getClient(existing.clientId);
        return {
          id: updated!.id,
          userSub: updated!.userSub,
          clientId: updated!.clientId,
          clientName: client?.clientName ?? updated!.clientId,
          appScopeMode: updated!.appScopeMode,
          allowedApps: updated!.allowedApps,
          allowControlTools: updated!.allowControlTools,
          permissionCaps: updated!.permissionCaps ?? null,
          createdAt: updated!.createdAt,
          updatedAt: updated!.updatedAt,
          revokedAt: updated!.revokedAt,
        } satisfies OAuthGrantView;
      });

      const revokeUserGrant = Effect.fnUntraced(function*(userSub: string, grantId: string) {
        const now = yield* nowIso;
        const [updated] = yield* Effect.promise(() =>
          db.update(oauthGrants)
            .set({ revokedAt: now, updatedAt: now })
            .where(and(eq(oauthGrants.id, grantId), eq(oauthGrants.userSub, userSub)))
            .returning()
        );
        if (updated === undefined) {
          return yield* Effect.fail(new OAuthBrokerError(404, "not_found", `Grant ${grantId} not found`));
        }
      });

      return OAuthBroker.of({
        issuer,
        defaultResource,
        publicJwks: () => Effect.succeed({ keys: [publicJwk] }),
        registerClient,
        getClient,
        sealConsentTx,
        openConsentTx,
        createGrantAndCode,
        exchangeAuthorizationCode,
        exchangeRefreshToken,
        verifyAccessToken,
        listUserGrants,
        updateUserGrant,
        revokeUserGrant,
      });
    }));
}
