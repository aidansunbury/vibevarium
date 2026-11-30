import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import * as Effect from "effect/Effect";
import { appDeployState } from "../store/schema.ts";
import type { DrizzleDb } from "../store/database.ts";

class DeployStateCipher {
  readonly #key: Buffer | undefined;

  constructor(secret: string | undefined) {
    this.#key = secret === undefined || secret.length === 0
      ? undefined
      : createHash("sha256").update(secret).digest();
  }

  seal(value: string): string {
    if (this.#key === undefined) throw new Error("Deploy state encryption is not configured");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, iv);
    const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return `v1:${iv.toString("base64url")}:${cipher.getAuthTag().toString("base64url")}:${encrypted.toString("base64url")}`;
  }

  open(value: string): string {
    if (this.#key === undefined || !value.startsWith("v1:")) throw new Error("Cannot decrypt deploy state");
    const [, iv, tag, encrypted] = value.split(":");
    if (iv === undefined || tag === undefined || encrypted === undefined) {
      throw new Error("Invalid encrypted deploy state record");
    }
    const decipher = createDecipheriv("aes-256-gcm", this.#key, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8");
  }
}

export interface DecryptedDeployState {
  readonly oidcClientSecret: string | undefined;
  readonly m2mClientSecret: string | undefined;
  readonly alchemyState: string | undefined;
  readonly r2Enabled: boolean;
}

export const makeDeployStateStore = (db: DrizzleDb, encryptionKey: string | undefined) => {
  const cipher = new DeployStateCipher(encryptionKey);

  const read = (app: string): Effect.Effect<DecryptedDeployState | undefined> =>
    Effect.promise(async () => {
      const rows = await db.select().from(appDeployState).where(eq(appDeployState.app, app)).limit(1);
      const row = rows[0];
      if (row === undefined) return undefined;
      return {
        oidcClientSecret: row.oidcClientSecretEncrypted === null ? undefined : cipher.open(row.oidcClientSecretEncrypted),
        m2mClientSecret: row.m2mClientSecretEncrypted === null ? undefined : cipher.open(row.m2mClientSecretEncrypted),
        r2Enabled: row.r2Enabled,
        alchemyState: row.alchemyStateEncrypted === null ? undefined : cipher.open(row.alchemyStateEncrypted),
      };
    });

  const upsert = (
    app: string,
    patch: {
      readonly oidcClientSecret?: string | undefined;
      readonly m2mClientSecret?: string | undefined;
      readonly alchemyState?: string | undefined;
      readonly r2Enabled?: boolean | undefined;
    },
  ): Effect.Effect<void> =>
    Effect.promise(async () => {
      const patchValues = {
        ...(patch.oidcClientSecret === undefined ? {} : { oidcClientSecretEncrypted: cipher.seal(patch.oidcClientSecret) }),
        ...(patch.m2mClientSecret === undefined ? {} : { m2mClientSecretEncrypted: cipher.seal(patch.m2mClientSecret) }),
        ...(patch.alchemyState === undefined ? {} : { alchemyStateEncrypted: cipher.seal(patch.alchemyState) }),
        ...(patch.r2Enabled === undefined ? {} : { r2Enabled: patch.r2Enabled }),
        updatedAt: new Date().toISOString(),
      };
      await db.insert(appDeployState).values({ app, ...patchValues }).onConflictDoUpdate({
        target: appDeployState.app,
        set: patchValues,
      });
    });

  return { read, upsert };
};
