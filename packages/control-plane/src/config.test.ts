import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { loadPlatformConfig, validateCapabilities } from "./config/index.ts";
import { SecretsProvider } from "./integrations/secrets.ts";

const ENV_KEYS = [
  "VIBEVARIUM_AUTH_PROVIDER",
  "VIBEVARIUM_DEPLOY_TARGETS",
  "VIBEVARIUM_DOMAIN",
  "VIBEVARIUM_FEATURES",
  "GIT_PROVIDER",
  "GITHUB_ORG",
  "GUI_APP_ID",
  "GUI_APP_SECRET",
  "SESSION_ENCRYPTION_KEY",
  "WORKOS_CLIENT_ID",
  "WORKOS_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_WORKERS_SUBDOMAIN",
  "CLOUDFLARE_ZONE_ID",
  "ALCHEMY_HOME",
  "GITHUB_APP_ID",
  "GITHUB_APP_PRIVATE_KEY",
  "GITHUB_APP_PRIVATE_KEY_PATH",
  "DISCOVERY_CLIENT_ID",
  "DISCOVERY_CLIENT_SECRET",
  "CONNECTIONS_TOKEN_ENCRYPTION_KEY",
  "GITHUB_OAUTH_CLIENT_ID",
  "GITHUB_OAUTH_CLIENT_SECRET",
  "LINEAR_OAUTH_CLIENT_ID",
  "LINEAR_OAUTH_CLIENT_SECRET",
] as const;

type EnvOverrides = Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

const BASE_ENV = {
  VIBEVARIUM_AUTH_PROVIDER: "casdoor",
  VIBEVARIUM_DEPLOY_TARGETS: "",
  GIT_PROVIDER: "local",
  GUI_APP_ID: "gui-client",
  GUI_APP_SECRET: "gui-secret",
  SESSION_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
  CLOUDFLARE_API_TOKEN: "cloudflare-token",
  CONNECTIONS_TOKEN_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef",
  GITHUB_OAUTH_CLIENT_ID: "github-id",
  GITHUB_OAUTH_CLIENT_SECRET: "github-secret",
  LINEAR_OAUTH_CLIENT_ID: "linear-id",
  LINEAR_OAUTH_CLIENT_SECRET: "linear-secret",
} satisfies EnvOverrides;

const withEnv = async <A>(overrides: EnvOverrides, run: () => Promise<A>): Promise<A> => {
  const previous = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries({ ...BASE_ENV, ...overrides })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const key of ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

const load = () => Effect.runPromise(Effect.result(loadPlatformConfig.pipe(
  Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnvRecord({ ...process.env })),
)));

const expectConfigError = async (overrides: EnvOverrides) => {
  const result = await withEnv(overrides, load);
  expect(result._tag).toBe("Failure");
  if (result._tag === "Success") throw new Error("Expected config validation to fail");
  return JSON.stringify(result.failure);
};

describe("configuration-dependent required secrets", () => {
  it("allows local startup while external provider credentials are missing", async () => {
    const result = await withEnv({
      CONNECTIONS_TOKEN_ENCRYPTION_KEY: undefined,
      GITHUB_OAUTH_CLIENT_ID: undefined,
      GITHUB_OAUTH_CLIENT_SECRET: undefined,
      LINEAR_OAUTH_CLIENT_ID: undefined,
      LINEAR_OAUTH_CLIENT_SECRET: undefined,
    }, load);
    expect(result._tag).toBe("Success");
  });

  it("requires token encryption whenever OAuth credentials are present", async () => {
    const error = await expectConfigError({ CONNECTIONS_TOKEN_ENCRYPTION_KEY: undefined });
    expect(error).toContain("CONNECTIONS_TOKEN_ENCRYPTION_KEY");
  });

  it("accepts a fully configured provider catalog", async () => {
    const result = await withEnv({}, load);
    expect(result._tag).toBe("Success");
  });

  it("requires durable-session encryption for Casdoor and WorkOS GUI auth", async () => {
    const casdoorError = await expectConfigError({ SESSION_ENCRYPTION_KEY: undefined });
    expect(casdoorError).toContain("Durable GUI sessions");
    expect(casdoorError).toContain("SESSION_ENCRYPTION_KEY");

    const workosError = await expectConfigError({
      VIBEVARIUM_AUTH_PROVIDER: "workos",
      WORKOS_CLIENT_ID: "workos-client",
      WORKOS_API_KEY: "workos-key",
      SESSION_ENCRYPTION_KEY: undefined,
    });
    expect(workosError).toContain("SESSION_ENCRYPTION_KEY");
  });

  it("requires Cloudflare credentials only when its deploy target is enabled", async () => {
    const error = await expectConfigError({ VIBEVARIUM_DEPLOY_TARGETS: "cloudflare", CLOUDFLARE_API_TOKEN: undefined });
    expect(error).toContain("Cloudflare deploy target");
    expect(error).toContain("CLOUDFLARE_API_TOKEN");

    const disabled = await withEnv({ VIBEVARIUM_DEPLOY_TARGETS: "none", CLOUDFLARE_API_TOKEN: undefined }, load);
    expect(disabled._tag).toBe("Success");
    if (disabled._tag === "Success") {
      expect(disabled.success.deployTargets).toEqual([]);
    }
  });

  it("offers direct Cloudflare deployments without a router KV namespace", async () => {
    await withEnv({
      VIBEVARIUM_DEPLOY_TARGETS: "cloudflare",
      CLOUDFLARE_ACCOUNT_ID: "account",
      CLOUDFLARE_WORKERS_SUBDOMAIN: "workers",
      CLOUDFLARE_ZONE_ID: "zone",
      ALCHEMY_HOME: "/data/alchemy-home",
    }, async () => {
      const result = await load();
      if (result._tag === "Failure") throw result.failure;
      const config = result.success;
      const report = await Effect.runPromise(Effect.gen(function*() {
        return yield* validateCapabilities(config, yield* SecretsProvider);
      }).pipe(Effect.provide(SecretsProvider.envLayer)));
      expect(report.deployTargets).toEqual({
        cloudflare: {
          enabled: true,
          credentialsValid: true,
          missing: [],
        },
      });
      expect(report.database).toEqual({
        "cf-d1": {
          enabled: true,
          credentialsValid: true,
          missing: [],
        },
      });
      expect(report.features).toEqual({
        r2: {
          enabled: false,
          credentialsValid: true,
          missing: [],
        },
      });
    });
  });

  it("rejects unsupported AWS deploy target and Hyperdrive feature overrides", async () => {
    const awsError = await expectConfigError({ VIBEVARIUM_DEPLOY_TARGETS: "aws" });
    expect(awsError).toContain("VIBEVARIUM_DEPLOY_TARGETS");

    const hyperdriveError = await expectConfigError({ VIBEVARIUM_FEATURES: "hyperdrive" });
    expect(hyperdriveError).toContain("VIBEVARIUM_FEATURES");
  });

  it("requires WorkOS credentials only when WorkOS auth is enabled", async () => {
    const error = await expectConfigError({ VIBEVARIUM_AUTH_PROVIDER: "workos" });
    expect(error).toContain("WorkOS auth");
    expect(error).toContain("WORKOS_CLIENT_ID");
    expect(error).toContain("WORKOS_API_KEY");
    expect(error).not.toContain("GUI_APP_SECRET");
  });

  it("requires GITHUB_ORG when GitHub App provisioning is enabled and allows private key path", async () => {
    const missingOrg = await expectConfigError({
      GIT_PROVIDER: "github",
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY_PATH: "/run/secrets/github-app-key.pem",
    });
    expect(missingOrg).toContain("GITHUB_ORG");

    const result = await withEnv({
      GIT_PROVIDER: "github",
      GITHUB_ORG: "acme-internal",
      GITHUB_APP_ID: "12345",
      GITHUB_APP_PRIVATE_KEY_PATH: "/run/secrets/github-app-key.pem",
    }, load);
    expect(result._tag).toBe("Success");
    if (result._tag === "Success") {
      expect(result.success.github?.org).toBe("acme-internal");
    }
  });

  it("reads VIBEVARIUM_* domain and feature overrides", async () => {
    const result = await withEnv({
      VIBEVARIUM_DOMAIN: "primary.example.com",
      VIBEVARIUM_FEATURES: "r2",
    }, load);
    expect(result._tag).toBe("Success");
    if (result._tag === "Success") {
      expect(result.success.domain).toBe("primary.example.com");
      expect(result.success.features).toEqual(["r2"]);
    }
  });
});
