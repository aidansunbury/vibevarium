/**
 * Centralized platform configuration — the single source of truth for every
 * runtime knob the control plane reads (docs/internal/provisioning.md §2).
 *
 * Productionized config in two parts:
 *
 * 1. **Parsing** — one `Config.Config<FlatConfig>` built with Effect's `Config`
 *    module: every env var is declared once, typed, defaulted, and validated at
 *    parse time. A malformed value (bad int, an enum outside its literals) is a
 *    single loud `ConfigError` at boot — not a silent `undefined` deep in a
 *    request handler. `makePlatformConfig` then assembles the flat leaves into
 *    the optional integration *blocks* the rest of the codebase consumes.
 *
 * 2. **Capability validation** — the config declares which provisioning options
 *    are *enabled* (deploy targets, database, features, auth server);
 *    `validateCapabilities` checks each enabled option actually has the
 *    credentials it needs (via the SecretsProvider seam: env locally, AWS
 *    Secrets Manager in prod). "We support PlanetScale Hyperdrive" is a claim
 *    the platform must *prove* with resolvable credentials — enabled-but-
 *    unbacked options are surfaced with their missing refs, never silently
 *    offered. Secrets are never stored or logged — only *which* references
 *    resolved.
 */
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as ContextT from "effect/Context";
import { SecretsProvider } from "../integrations/secrets.ts";
import { connectionsConfig } from "./connections.config.ts";
import { secretRef } from "./connections-schema.ts";

// ---------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------

export const DeployTarget = Schema.Literals(["cloudflare", "aws"]);
export type DeployTarget = typeof DeployTarget.Type;

export const DatabaseOption = Schema.Literals(["cf-d1", "planetscale-hyperdrive"]);
export type DatabaseOption = typeof DatabaseOption.Type;

export const Feature = Schema.Literals(["r2", "hyperdrive"]);
export type Feature = typeof Feature.Type;

export const AuthProvider = Schema.Literals(["casdoor", "workos"]);
export type AuthProvider = typeof AuthProvider.Type;

export const TelemetryProviderKind = Schema.Literals(["none", "axiom", "memory"]);
export type TelemetryProviderKind = typeof TelemetryProviderKind.Type;

/** Read `primary` (`VIBEVARIUM_*`), falling back to `legacy` (`TERRARIUM_*`) only when `primary` is unset. */
const envString = (primary: string, legacy: string) =>
  Config.String(primary).pipe(Config.orElse(() => Config.String(legacy)));

/** Read non-empty `primary`, falling back to `legacy` when `primary` is unset or empty. */
const envNonEmpty = (primary: string, legacy: string) =>
  Config.NonEmptyString(primary).pipe(Config.orElse(() => Config.NonEmptyString(legacy)));

/** Decode a schema from `primary` (falling back to `legacy` only when `primary` is unset). */
const envSchema = <A>(schema: Schema.Decoder<A>, primary: string, legacy: string) =>
  envString(primary, legacy).pipe(
    Config.mapEffect((raw) =>
      Schema.decodeUnknownEffect(schema)(raw).pipe(
        Effect.mapError((cause) =>
          new Config.ConfigError({
            _tag: "InvalidData",
            path: [primary],
            description: cause.message,
          } as never),
        ),
      ),
    ),
  );

/** Comma-separated env list decoded to trimmed non-empty strings, validated against `literals`. "none" yields []. */
const csvLiterals = <L extends string>(literals: ReadonlyArray<L>, primary: string, legacy: string) =>
  envString(primary, legacy).pipe(
    Config.map((raw) => {
      const trimmed = raw.trim();
      if (trimmed === "" || trimmed.toLowerCase() === "none") return [];
      return trimmed.split(",").map((part) => part.trim()).filter((part) => part.length > 0);
    }),
    Config.mapEffect((parts) => {
      const invalid = parts.filter((part) => !(literals as ReadonlyArray<string>).includes(part));
      return invalid.length === 0
        ? Effect.succeed(parts as Array<L>)
        : Effect.fail(
            new Config.ConfigError({
              _tag: "InvalidData",
              path: [primary],
              description: `invalid value(s): ${invalid.join(", ")} (expected ${literals.join(" | ")})`,
            } as never),
          );
    }),
  );

// ---------------------------------------------------------------------------
// The flat config leaves (every env var declared once, here)
// ---------------------------------------------------------------------------

const flatConfig = Config.all({
  port: Config.Int("PORT").pipe(Config.withDefault(4100)),
  host: Config.String("HOST").pipe(Config.withDefault("127.0.0.1")),
  baseUrl: Config.String("CONTROL_PLANE_BASE_URL").pipe(Config.withDefault("")),
  domain: envNonEmpty("VIBEVARIUM_DOMAIN", "TERRARIUM_DOMAIN").pipe(Config.withDefault("vibevarium.local")),
  guiDir: Config.option(Config.NonEmptyString("GUI_DIR")),
  /** Public GUI origin when it differs from the API origin (SPA on CloudFront). Unset → same origin. */
  guiOrigin: Config.option(Config.NonEmptyString("GUI_ORIGIN")),
  /** Cookie domain scope for the session cookie, e.g. `.example.com` (cross-subdomain). Unset → host-only. */
  cookieDomain: Config.option(Config.NonEmptyString("COOKIE_DOMAIN")),

  databaseUrl: Config.option(Config.NonEmptyString("DATABASE_URL")),
  databasePath: Config.option(Config.NonEmptyString("DATABASE_PATH")),

  discoveryIntervalMs: Config.Int("DISCOVERY_INTERVAL_MS").pipe(Config.withDefault(30_000)),
  discoveryTimeoutMs: Config.Int("DISCOVERY_TIMEOUT_MS").pipe(Config.withDefault(3_000)),
  callTimeoutMs: Config.Int("CALL_TIMEOUT_MS").pipe(Config.withDefault(3_000)),
  discoveryToken: Config.option(Config.NonEmptyString("DISCOVERY_TOKEN")),

  deployTargets: csvLiterals(["cloudflare", "aws"], "VIBEVARIUM_DEPLOY_TARGETS", "TERRARIUM_DEPLOY_TARGETS").pipe(
    Config.withDefault(["cloudflare"] as Array<DeployTarget>),
  ),
  database: envSchema(DatabaseOption, "VIBEVARIUM_DATABASE", "TERRARIUM_DATABASE").pipe(
    Config.withDefault("cf-d1" as DatabaseOption),
  ),
  features: csvLiterals(["r2", "hyperdrive"], "VIBEVARIUM_FEATURES", "TERRARIUM_FEATURES").pipe(
    Config.withDefault([] as Array<Feature>),
  ),
  authProvider: envSchema(AuthProvider, "VIBEVARIUM_AUTH_PROVIDER", "TERRARIUM_AUTH_PROVIDER").pipe(
    Config.withDefault("casdoor" as AuthProvider),
  ),

  startupTimeoutMs: Config.Int("APP_START_TIMEOUT_MS").pipe(Config.withDefault(20_000)),
  appsRoot: Config.option(envNonEmpty("VIBEVARIUM_APPS_ROOT", "TERRARIUM_APPS_ROOT")),
  issuer: Config.option(envNonEmpty("VIBEVARIUM_ISSUER", "TERRARIUM_ISSUER")),
  connectionsRefreshSkewMs: Config.option(Config.Int("CONNECTIONS_REFRESH_SKEW_MS")),
  guiSessionTtlMs: Config.Int("GUI_SESSION_TTL_MS").pipe(Config.withDefault(7 * 24 * 60 * 60_000)),
  guiSessionRefreshSkewMs: Config.Int("GUI_SESSION_REFRESH_SKEW_MS").pipe(Config.withDefault(60_000)),

  // Block marker keys (presence turns a whole optional block on).
  casdoorIssuer: Config.String("CASDOOR_ISSUER").pipe(Config.withDefault("")),
  casdoorOrganization: Config.String("CASDOOR_ORGANIZATION").pipe(Config.withDefault("vibevarium")),
  platformAudience: Config.option(Config.NonEmptyString("PLATFORM_OIDC_AUDIENCE")),
  controlPlaneIssuer: Config.option(Config.NonEmptyString("CONTROL_PLANE_ISSUER")),
  controlPlaneAudience: Config.option(Config.NonEmptyString("CONTROL_PLANE_AUDIENCE")),
  guiAppId: Config.option(Config.NonEmptyString("GUI_APP_ID")),
  guiAppSecret: Config.option(Config.NonEmptyString("GUI_APP_SECRET")),
  discoveryClientId: Config.option(Config.NonEmptyString("DISCOVERY_CLIENT_ID")),
  discoveryClientSecret: Config.option(Config.NonEmptyString("DISCOVERY_CLIENT_SECRET")),
  discoveryScope: Config.option(Config.String("DISCOVERY_SCOPE")),

  cloudflareAccountId: Config.option(Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID")),
  cloudflareZoneId: Config.option(Config.NonEmptyString("CLOUDFLARE_ZONE_ID")),
  cloudflareWorkersSubdomain: Config.option(Config.NonEmptyString("CLOUDFLARE_WORKERS_SUBDOMAIN")),
  cloudflareDispatchNamespace: Config.option(Config.NonEmptyString("CLOUDFLARE_DISPATCH_NAMESPACE")),
  edgeGatewaySecret: Config.option(Config.NonEmptyString("EDGE_GATEWAY_SECRET")),
  oauthBrokerSigningKey: Config.option(Config.NonEmptyString("OAUTH_BROKER_SIGNING_KEY")),
  alchemyHome: Config.option(Config.NonEmptyString("ALCHEMY_HOME")),
  awsRegion: Config.String("AWS_REGION").pipe(Config.withDefault("us-east-1")),

  planetscaleHost: Config.option(Config.NonEmptyString("PLANETSCALE_HOST")),
  planetscaleUsername: Config.option(Config.NonEmptyString("PLANETSCALE_USERNAME")),
  planetscalePassword: Config.option(Config.NonEmptyString("PLANETSCALE_PASSWORD")),
  planetscaleDatabase: Config.option(Config.NonEmptyString("PLANETSCALE_DATABASE")),
  cloudflareHyperdriveId: Config.option(Config.NonEmptyString("CLOUDFLARE_HYPERDRIVE_ID")),

  gitProvider: Config.String("GIT_PROVIDER").pipe(Config.withDefault("local")),
  githubAppId: Config.option(Config.NonEmptyString("GITHUB_APP_ID")),
  githubAppPrivateKeyPath: Config.option(Config.NonEmptyString("GITHUB_APP_PRIVATE_KEY_PATH")),
  githubAppPrivateKey: Config.option(Config.NonEmptyString("GITHUB_APP_PRIVATE_KEY")),
  githubAppInstallationId: Config.option(Config.Int("GITHUB_APP_INSTALLATION_ID")),
  githubOrg: Config.option(Config.NonEmptyString("GITHUB_ORG")),

  workosClientId: Config.option(Config.NonEmptyString("WORKOS_CLIENT_ID")),
  workosApiKey: Config.option(Config.NonEmptyString("WORKOS_API_KEY")),
  workosIssuer: Config.String("WORKOS_ISSUER").pipe(Config.withDefault("https://api.workos.com")),

  eventsMaxAttempts: Config.Int("EVENTS_MAX_ATTEMPTS").pipe(Config.withDefault(8)),
  eventsRetrySchedule: Config.String("EVENTS_RETRY_SCHEDULE").pipe(
    Config.withDefault("30s,2m,10m,30m,2h,8h"),
  ),
  eventsPollMs: Config.Int("EVENTS_POLL_MS").pipe(Config.withDefault(5_000)),

  // Observability / OTel (docs/observability.md):
  // - TELEMETRY_PROVIDER omitted → auto-enables "axiom" when AXIOM_API_TOKEN is
  //   present, otherwise "none".
  // - TELEMETRY_SIGNING_SECRET derives per-app HMAC ingest tokens.
  telemetryProvider: Config.option(Config.schema(TelemetryProviderKind, "TELEMETRY_PROVIDER")),
  telemetrySigningSecret: Config.option(Config.NonEmptyString("TELEMETRY_SIGNING_SECRET")),
  telemetryRateLimitPerMin: Config.Int("TELEMETRY_RATE_LIMIT_PER_MIN").pipe(Config.withDefault(600)),
  telemetryMaxBodyBytes: Config.Int("TELEMETRY_MAX_BODY_BYTES").pipe(Config.withDefault(1_048_576)),
  axiomUrl: Config.String("AXIOM_URL").pipe(Config.withDefault("https://us-east-1.aws.edge.axiom.co")),
  axiomApiToken: Config.option(Config.NonEmptyString("AXIOM_API_TOKEN")),
  axiomIngestToken: Config.option(Config.NonEmptyString("AXIOM_INGEST_TOKEN")),
  axiomOrgId: Config.option(Config.NonEmptyString("AXIOM_ORG_ID")),
  axiomLogsDataset: Config.String("AXIOM_LOGS_DATASET").pipe(Config.withDefault("vibevarium-logs")),
  axiomTracesDataset: Config.String("AXIOM_TRACES_DATASET").pipe(Config.withDefault("vibevarium-traces")),
  axiomMetricsDataset: Config.option(Config.NonEmptyString("AXIOM_METRICS_DATASET")),
  axiomPreviewsLogsDataset: Config.option(Config.NonEmptyString("AXIOM_PREVIEWS_LOGS_DATASET")),
  axiomPreviewsTracesDataset: Config.option(Config.NonEmptyString("AXIOM_PREVIEWS_TRACES_DATASET")),
  axiomControlPlaneLogsDataset: Config.option(Config.NonEmptyString("AXIOM_CONTROL_PLANE_LOGS_DATASET")),
  axiomControlPlaneTracesDataset: Config.option(Config.NonEmptyString("AXIOM_CONTROL_PLANE_TRACES_DATASET")),
  otelRelayUpstreamUrl: Config.option(Config.NonEmptyString("OTEL_RELAY_UPSTREAM_URL")),
  otelRelayUpstreamHeaders: Config.option(Config.NonEmptyString("OTEL_RELAY_UPSTREAM_HEADERS")),
});

export type FlatConfig = typeof flatConfig extends Config.Config<infer A> ? A : never;

// ---------------------------------------------------------------------------
// The assembled platform config (optional blocks built from the leaves)
// ---------------------------------------------------------------------------

export interface PlatformConfig {
  readonly port: number;
  readonly host: string;
  readonly baseUrl: string;
  readonly domain: string;
  readonly guiDir: string | undefined;

  readonly databaseUrl: string | undefined;
  readonly databasePath: string | undefined;

  readonly discoveryIntervalMs: number;
  readonly discoveryTimeoutMs: number;
  readonly callTimeoutMs: number;
  readonly discoveryToken: string | undefined;
  readonly discoveryM2M:
    | {
        readonly issuer: string;
        readonly clientId: string;
        readonly clientSecret: string;
        readonly resource: string;
        readonly scope: string;
      }
    | undefined;

  readonly oidc: { readonly issuer: string; readonly audience: string } | undefined;
  readonly guiAuth:
    | {
        readonly issuer: string;
        readonly clientId: string;
        readonly clientSecret: string;
        readonly baseUrl: string;
        readonly guiOrigin: string | undefined;
        readonly cookieDomain: string | undefined;
        readonly resource: string;
        readonly sessionTtlMs: number;
        readonly refreshSkewMs: number;
      }
    | undefined;

  readonly deployTargets: ReadonlyArray<DeployTarget>;
  readonly defaultDeployTarget: DeployTarget;
  readonly database: DatabaseOption;
  readonly features: ReadonlyArray<Feature>;
  readonly authProvider: AuthProvider;

  readonly cloudflare:
    | {
        readonly accountId: string;
        readonly alchemyHome: string;
        readonly workersSubdomain: string;
        readonly dispatchNamespace?: string | undefined;
        readonly zoneId: string;
      }
    | undefined;
  readonly edgeGatewaySecret: string | undefined;
  readonly oauthBrokerSigningKey: string | undefined;
  readonly aws: { readonly region: string; readonly credentialsPresent: boolean } | undefined;
  readonly planetscale:
    | {
        readonly host: string;
        readonly username: string;
        readonly password: Redacted.Redacted<string>;
        readonly database: string;
        readonly hyperdriveId: string;
      }
    | undefined;

  readonly github:
    | {
        readonly appId: string;
        readonly privateKeyPath: string | undefined;
        readonly privateKey: string | undefined;
        readonly installationId: number;
        readonly org: string;
      }
    | undefined;
  readonly appsRoot: string | undefined;
  readonly startupTimeoutMs: number;

  readonly casdoor:
    | {
        readonly issuer: string;
        readonly organization: string;
        readonly platformAudience: string;
      }
    | undefined;
  readonly workos:
    | {
        readonly issuer: string;
        readonly clientId: string;
        readonly apiKey: Redacted.Redacted<string>;
      }
    | undefined;

  readonly appSecrets: Readonly<Record<string, string>>;
  readonly connectionsRefreshSkewMs: number | undefined;
  readonly issuer: string | undefined;

  /**
   * Events feature (docs/internal/events.md). Webhook sources are enabled by their presence in connections.config.ts;
   * these are only worker retry/polling settings.
   */
  readonly events: {
    readonly maxAttempts: number;
    /** Comma-separated backoff delays (e.g. "30s,2m,10m,30m,2h,8h"), parsed to ms. */
    readonly retryScheduleMs: ReadonlyArray<number>;
    readonly pollMs: number;
  };
  readonly telemetry: {
    readonly provider: TelemetryProviderKind;
    readonly signingSecret: string | undefined;
    readonly rateLimitPerMin: number;
    readonly maxBodyBytes: number;
    readonly axiom:
      | {
          readonly url: string;
          readonly apiToken: string;
          readonly ingestToken: string;
          readonly orgId: string | undefined;
          readonly logsDataset: string;
          readonly tracesDataset: string;
          readonly metricsDataset: string | undefined;
          readonly previewsLogsDataset: string;
          readonly previewsTracesDataset: string;
          readonly controlPlaneLogsDataset: string;
          readonly controlPlaneTracesDataset: string;
        }
      | undefined;
    readonly upstream:
      | {
          readonly url: string;
          readonly headers: Readonly<Record<string, string>>;
        }
      | undefined;
  };
}

const normalizeIssuer = (issuer: string) => issuer.replace(/\/+$/, "");

const hasAwsCredentials = () =>
  process.env.AWS_ACCESS_KEY_ID !== undefined ||
  process.env.AWS_PROFILE !== undefined ||
  process.env.AWS_ROLE_ARN !== undefined ||
  process.env.AWS_WEB_IDENTITY_TOKEN_FILE !== undefined ||
  process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI !== undefined ||
  process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI !== undefined ||
  process.env.AWS_EC2_METADATA_DISABLED !== "true";

/** APP_SECRETS JSON object, or APP_SECRET_<NAME> env vars (legacy). */
const parseAppSecrets = (): Record<string, string> => {
  const fromJson = process.env.APP_SECRETS;
  if (fromJson !== undefined) {
    try {
      return JSON.parse(fromJson) as Record<string, string>;
    } catch {
      throw new Error("APP_SECRETS must be a JSON object mapping app names to shared secrets");
    }
  }
  const collected: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (name.startsWith("APP_SECRET_") && value !== undefined) {
      collected[name.slice("APP_SECRET_".length).toLowerCase().replaceAll("_", "-")] = value;
    }
  }
  return collected;
};

const get = <A>(option: Option.Option<A>): A | undefined => Option.getOrUndefined(option);

/** Parse a human delay like "30s" / "2m" / "1h" to milliseconds. */
const parseDelayMs = (raw: string): number | undefined => {
  const match = /^(\d+)\s*(ms|s|m|h)?$/.exec(raw.trim());
  if (match === null) return undefined;
  const n = Number.parseInt(match[1]!, 10);
  const unit = match[2] ?? "s";
  if (unit === "ms") return n;
  if (unit === "s") return n * 1_000;
  if (unit === "m") return n * 60_000;
  return n * 3_600_000;
};

const parseRetrySchedule = (raw: string): ReadonlyArray<number> =>
  raw.split(",").map(parseDelayMs).filter((n): n is number => n !== undefined && n > 0);

/** Assemble the flat leaves into the final config with optional blocks. */
export const makePlatformConfig = (flat: FlatConfig): PlatformConfig => {
  const domain = flat.domain;
  const baseUrl = flat.baseUrl !== "" ? normalizeIssuer(flat.baseUrl) : `http://127.0.0.1:${flat.port}`;
  const authProvider = flat.authProvider;
  // The issuer every auth flow (GUI, discovery M2M, scaffold) derives from.
  // WorkOS: the AuthKit domain (https://<subdomain>.authkit.app, custom domain
  // later). Casdoor: CASDOOR_ISSUER / the auth origin root default.
  const workosIssuer = normalizeIssuer(flat.workosIssuer);
  const issuer =
    authProvider === "workos"
      ? workosIssuer
      : normalizeIssuer(flat.casdoorIssuer !== "" ? flat.casdoorIssuer : `https://auth.${domain}`);
  const platformAudience = get(flat.platformAudience) ?? `https://mcp.${domain}`;

  const guiAppSecret = get(flat.guiAppSecret);
  const guiAppId = get(flat.guiAppId);
  // GUI client id: Casdoor uses the GUI_APP_ID of the app registered in the
  // console (or via DCR). WorkOS AuthKit is a public client — the env's client
  // id, no secret needed.
  const guiClientId =
    authProvider === "workos" ? (guiAppId ?? get(flat.workosClientId) ?? "") : (guiAppId ?? "");
  const guiAuth =
    authProvider === "workos"
      ? guiClientId === ""
        ? undefined
        : {
            issuer,
            clientId: guiClientId,
            clientSecret: guiAppSecret ?? "",
            baseUrl,
            guiOrigin: get(flat.guiOrigin),
            cookieDomain: get(flat.cookieDomain),
            resource: platformAudience,
            sessionTtlMs: flat.guiSessionTtlMs,
            refreshSkewMs: flat.guiSessionRefreshSkewMs,
          }
      : guiAppSecret === undefined
        ? undefined
        : {
            issuer,
            clientId: guiClientId,
            clientSecret: guiAppSecret,
            baseUrl,
            guiOrigin: get(flat.guiOrigin),
            cookieDomain: get(flat.cookieDomain),
            resource: platformAudience,
            sessionTtlMs: flat.guiSessionTtlMs,
            refreshSkewMs: flat.guiSessionRefreshSkewMs,
          };

  const controlPlaneIssuer = get(flat.controlPlaneIssuer);
  const oidc =
    controlPlaneIssuer !== undefined
      ? {
          issuer: normalizeIssuer(controlPlaneIssuer),
          audience: get(flat.controlPlaneAudience) ?? "control.vibevarium.local",
        }
      : guiAuth !== undefined
        ? { issuer: guiAuth.issuer, audience: platformAudience }
        : undefined;

  const discoveryClientId = get(flat.discoveryClientId);
  const discoveryM2M =
    discoveryClientId === undefined
      ? undefined
      : {
          issuer,
          clientId: discoveryClientId,
          clientSecret: get(flat.discoveryClientSecret) ?? "",
          resource: platformAudience,
          scope: get(flat.discoveryScope) ?? (authProvider === "casdoor" ? "" : "member"),
        };

  const cloudflareAccountId = get(flat.cloudflareAccountId);
  const cloudflare =
    cloudflareAccountId === undefined
      ? undefined
      : {
          accountId: cloudflareAccountId,
          alchemyHome: get(flat.alchemyHome) ?? "",
          workersSubdomain: get(flat.cloudflareWorkersSubdomain) ?? "",
          dispatchNamespace: get(flat.cloudflareDispatchNamespace),
          zoneId: get(flat.cloudflareZoneId) ?? "",
        };

  const aws = hasAwsCredentials() ? { region: flat.awsRegion, credentialsPresent: true } : undefined;

  const planetscaleHost = get(flat.planetscaleHost);
  const planetscale =
    planetscaleHost === undefined
      ? undefined
      : {
          host: planetscaleHost,
          username: get(flat.planetscaleUsername) ?? "",
          password: Redacted.make(get(flat.planetscalePassword) ?? ""),
          database: get(flat.planetscaleDatabase) ?? "",
          hyperdriveId: get(flat.cloudflareHyperdriveId) ?? "",
        };

  const githubAppId = get(flat.githubAppId);
  const githubOrg = get(flat.githubOrg);
  const github =
    flat.gitProvider !== "github" || githubAppId === undefined || githubOrg === undefined
      ? undefined
      : {
          appId: githubAppId,
          privateKeyPath: get(flat.githubAppPrivateKeyPath),
          privateKey: get(flat.githubAppPrivateKey),
          installationId: get(flat.githubAppInstallationId) ?? 0,
          org: githubOrg,
        };

  // Casdoor per-app OIDC client registration uses Dynamic Client Registration
  // (RFC 7591), which is unauthenticated — the block needs only the issuer and
  // the organization dynamically-registered clients land in. Presence of the
  // issuer turns the block on.
  const casdoor =
    authProvider === "casdoor"
      ? {
          issuer,
          organization: flat.casdoorOrganization,
          platformAudience,
        }
      : undefined;

  const workosClientId = get(flat.workosClientId);
  const workos =
    workosClientId === undefined
      ? undefined
      : {
          issuer: workosIssuer,
          clientId: workosClientId,
          apiKey: Redacted.make(get(flat.workosApiKey) ?? ""),
        };

  return {
    port: flat.port,
    host: flat.host,
    baseUrl,
    domain,
    guiDir: get(flat.guiDir),
    databaseUrl: get(flat.databaseUrl),
    databasePath: get(flat.databasePath),
    discoveryIntervalMs: flat.discoveryIntervalMs,
    discoveryTimeoutMs: flat.discoveryTimeoutMs,
    callTimeoutMs: flat.callTimeoutMs,
    discoveryToken: get(flat.discoveryToken),
    discoveryM2M,
    oidc,
    guiAuth,
    deployTargets: flat.deployTargets,
    defaultDeployTarget: flat.deployTargets[0] ?? "cloudflare",
    database: flat.database,
    features: flat.features,
    authProvider: flat.authProvider,
    cloudflare,
    edgeGatewaySecret: get(flat.edgeGatewaySecret),
    oauthBrokerSigningKey: get(flat.oauthBrokerSigningKey),
    aws,
    planetscale,
    github,
    appsRoot: get(flat.appsRoot),
    startupTimeoutMs: flat.startupTimeoutMs,
    casdoor,
    workos,
    appSecrets: parseAppSecrets(),
    connectionsRefreshSkewMs: get(flat.connectionsRefreshSkewMs),
    issuer: get(flat.issuer),
    events: {
      maxAttempts: flat.eventsMaxAttempts,
      retryScheduleMs: parseRetrySchedule(flat.eventsRetrySchedule),
      pollMs: flat.eventsPollMs,
    },
    telemetry: (() => {
      const axiomApiToken = get(flat.axiomApiToken);
      const axiomIngestToken = get(flat.axiomIngestToken) ?? axiomApiToken;
      const explicitProvider = get(flat.telemetryProvider);
      const provider: TelemetryProviderKind =
        explicitProvider ?? (axiomApiToken !== undefined ? "axiom" : "none");
      const axiom =
        provider === "axiom" && axiomApiToken !== undefined && axiomIngestToken !== undefined
          ? {
              url: flat.axiomUrl.replace(/\/+$/, ""),
              apiToken: axiomApiToken,
              ingestToken: axiomIngestToken,
              orgId: get(flat.axiomOrgId),
              logsDataset: flat.axiomLogsDataset,
              tracesDataset: flat.axiomTracesDataset,
              metricsDataset: get(flat.axiomMetricsDataset),
              previewsLogsDataset: get(flat.axiomPreviewsLogsDataset) ?? flat.axiomLogsDataset,
              previewsTracesDataset: get(flat.axiomPreviewsTracesDataset) ?? flat.axiomTracesDataset,
              controlPlaneLogsDataset: get(flat.axiomControlPlaneLogsDataset) ?? flat.axiomLogsDataset,
              controlPlaneTracesDataset: get(flat.axiomControlPlaneTracesDataset) ?? flat.axiomTracesDataset,
            }
          : undefined;
      const upstreamUrl = get(flat.otelRelayUpstreamUrl);
      const upstreamHeadersRaw = get(flat.otelRelayUpstreamHeaders);
      const upstreamHeaders: Record<string, string> = {};
      if (upstreamHeadersRaw !== undefined) {
        for (const pair of upstreamHeadersRaw.split(",")) {
          const idx = pair.indexOf("=");
          if (idx > 0) {
            const k = pair.slice(0, idx).trim();
            const v = pair.slice(idx + 1).trim();
            if (k.length > 0) {
              try {
                upstreamHeaders[k] = decodeURIComponent(v);
              } catch {
                upstreamHeaders[k] = v;
              }
            }
          }
        }
      }
      return {
        provider,
        signingSecret: get(flat.telemetrySigningSecret),
        rateLimitPerMin: flat.telemetryRateLimitPerMin,
        maxBodyBytes: flat.telemetryMaxBodyBytes,
        axiom,
        upstream: upstreamUrl === undefined
          ? undefined
          : { url: upstreamUrl.replace(/\/+$/, ""), headers: upstreamHeaders },
      };
    })(),
  };
};

// ---------------------------------------------------------------------------
// Capability validation — enabled options must have resolvable credentials.
// ---------------------------------------------------------------------------

export interface CapabilityStatus {
  readonly enabled: boolean;
  /** Every required secret reference resolved (env or Secrets Manager). */
  readonly credentialsValid: boolean;
  /** Why an enabled option can't be used (undefined when usable). */
  readonly reason?: string | undefined;
  /** Required secret/config references that are missing. Names only. */
  readonly missing: ReadonlyArray<string>;
}

export interface CapabilityReport {
  readonly deployTargets: Readonly<Record<DeployTarget, CapabilityStatus>>;
  readonly database: Readonly<Record<DatabaseOption, CapabilityStatus>>;
  readonly features: Readonly<Record<Feature, CapabilityStatus>>;
  readonly authProviders: Readonly<Record<AuthProvider, CapabilityStatus>>;
}

/** The SecretsProvider service shape — `Context.Service.Shape` extracts the
 *  service interface from a class-style service key. */
type Secrets = ContextT.Service.Shape<typeof SecretsProvider>;

/**
 * A reference is "resolvable" if EITHER the boot-injected env var is set
 * (config-check's provenance — works in both env and aws modes, since
 * loadBootSecrets injects SM values into process.env at boot) OR the
 * SecretsProvider resolves it. Checking the environment first keeps local
 * overrides and boot-injected values authoritative; direct AWS resolution
 * remains the fallback for references not populated at boot.
 */
const resolveMissing = (secrets: Secrets, refs: ReadonlyArray<string>) =>
  Effect.forEach(refs, (ref) =>
    Effect.flatMap(Effect.sync(() => Option.fromUndefinedOr(process.env[ref])), (fromEnv) =>
      Option.isSome(fromEnv) ? Effect.succeed(fromEnv) : secrets.resolve(ref),
    ),
  ).pipe(
    Effect.map((results) => refs.filter((_, index) => !Option.isSome(results[index]!))),
  );

const status = (
  enabled: boolean,
  missing: ReadonlyArray<string>,
  reason?: string,
): CapabilityStatus => ({
  enabled,
  credentialsValid: missing.length === 0,
  missing,
  ...(reason !== undefined && missing.length > 0 ? { reason } : {}),
});

/**
 * Check each enabled capability against resolvable credentials. The report is
 * what `GET /provisioning/options` serves the wizard — an option is offered
 * only when `enabled && credentialsValid`.
 */
export const validateCapabilities = (
  config: PlatformConfig,
  secrets: Secrets,
): Effect.Effect<CapabilityReport> =>
  Effect.gen(function*() {
    const enabledIn = <T>(list: ReadonlyArray<T>, value: T) => list.includes(value);

    // Cloudflare deploy target (also backs D1 + R2).
    const cfMissing: Array<string> = [];
    if (config.cloudflare === undefined) cfMissing.push("CLOUDFLARE_ACCOUNT_ID");
    else {
      if (config.cloudflare.alchemyHome === "") cfMissing.push("ALCHEMY_HOME");
      if (config.cloudflare.workersSubdomain === "") cfMissing.push("CLOUDFLARE_WORKERS_SUBDOMAIN");
      if (config.cloudflare.zoneId === "") cfMissing.push("CLOUDFLARE_ZONE_ID");
    }
    const cfTokenMissing = yield* resolveMissing(secrets, ["CLOUDFLARE_API_TOKEN"]);
    const cfAllMissing = [...cfMissing, ...cfTokenMissing];
    const cloudflare = status(
      enabledIn(config.deployTargets, "cloudflare"),
      cfAllMissing,
      "Cloudflare config/credentials incomplete",
    );

    const aws = status(
      enabledIn(config.deployTargets, "aws"),
      config.aws === undefined ? ["AWS credentials (AWS_ACCESS_KEY_ID / AWS_PROFILE / IMDS)"] : [],
      "No AWS credentials discoverable",
    );

    // Database options. D1 only applies to the Cloudflare target, so it is
    // "enabled" whenever the Cloudflare target is — its credentials are the
    // Cloudflare target's. PlanetScale Hyperdrive is the cross-target option.
    const d1 = status(true, cloudflare.missing, cloudflare.reason);
    const psMissing: Array<string> = [];
    if (config.planetscale === undefined) psMissing.push("PLANETSCALE_HOST");
    else {
      if (config.planetscale.username === "") psMissing.push("PLANETSCALE_USERNAME");
      if (Redacted.value(config.planetscale.password) === "") psMissing.push("PLANETSCALE_PASSWORD");
      if (config.planetscale.database === "") psMissing.push("PLANETSCALE_DATABASE");
      if (config.planetscale.hyperdriveId === "") psMissing.push("CLOUDFLARE_HYPERDRIVE_ID");
    }
    const hyperdriveDb = status(
      config.database === "planetscale-hyperdrive" || enabledIn(config.features, "hyperdrive"),
      psMissing,
      "PlanetScale/Hyperdrive config incomplete",
    );

    // Features.
    const r2 = status(enabledIn(config.features, "r2"), cloudflare.missing, cloudflare.reason);
    const hyperdrive = status(
      enabledIn(config.features, "hyperdrive"),
      hyperdriveDb.missing,
      hyperdriveDb.reason,
    );

    const casdoorMissing = config.authProvider === "casdoor" && enabledIn(config.deployTargets, "cloudflare")
      ? yield* resolveMissing(secrets, ["CASDOOR_PROVISIONER_CLIENT_ID", "CASDOOR_PROVISIONER_CLIENT_SECRET"])
      : [];
    const casdoorCap = status(config.authProvider === "casdoor", casdoorMissing, "Casdoor provisioning credentials incomplete");

    const workosMissing: Array<string> = [];
    if (config.workos === undefined) workosMissing.push("WORKOS_CLIENT_ID");
    else if (Redacted.value(config.workos.apiKey) === "") workosMissing.push("WORKOS_API_KEY");
    const workosCap = status(config.authProvider === "workos", workosMissing, "WorkOS credentials incomplete");

    return {
      deployTargets: { cloudflare, aws },
      database: { "cf-d1": d1, "planetscale-hyperdrive": hyperdriveDb },
      features: { r2, hyperdrive },
      authProviders: { casdoor: casdoorCap, workos: workosCap },
    };
  });

// ---------------------------------------------------------------------------
// Required secrets — enabled features must be fully configured before boot.
// ---------------------------------------------------------------------------

export type SecretRequirement = {
  /** Feature whose configuration makes these secrets necessary. */
  readonly feature: string;
} & (
  | { readonly allOf: ReadonlyArray<string>; readonly anyOf?: never }
  | { readonly anyOf: ReadonlyArray<string>; readonly allOf?: never }
);

const allOf = (feature: string, ...refs: ReadonlyArray<string>): SecretRequirement => ({ feature, allOf: refs });
const anyOf = (feature: string, ...refs: ReadonlyArray<string>): SecretRequirement => ({ feature, anyOf: refs });

/**
 * Derive secret requirements from enabled features, not from the global list
 * of secrets the boot loader knows about. For example, disabling Linear means
 * its OAuth client may be absent without affecting startup.
 */
export const requiredSecretsForConfig = (flat: FlatConfig, env: NodeJS.ProcessEnv = process.env): ReadonlyArray<SecretRequirement> => {
  const requirements: Array<SecretRequirement> = [];

  if (flat.authProvider === "casdoor") {
    requirements.push(
      allOf("Casdoor GUI auth", "GUI_APP_ID", "GUI_APP_SECRET"),
      allOf("Durable GUI sessions", "SESSION_ENCRYPTION_KEY"),
    );
  } else {
    requirements.push(
      allOf("WorkOS auth", "WORKOS_CLIENT_ID", "WORKOS_API_KEY"),
      allOf("Durable GUI sessions", "SESSION_ENCRYPTION_KEY"),
    );
  }

  if (flat.deployTargets.includes("cloudflare")) {
    requirements.push(allOf("Cloudflare deploy target", "CLOUDFLARE_API_TOKEN"));
  }

  if (flat.gitProvider === "github") {
    requirements.push(
      allOf("GitHub App provisioning", "GITHUB_APP_ID", "GITHUB_ORG"),
      anyOf("GitHub App provisioning", "GITHUB_APP_PRIVATE_KEY", "GITHUB_APP_PRIVATE_KEY_PATH"),
    );
  }

  if (Option.isSome(flat.discoveryClientId) || Option.isSome(flat.discoveryClientSecret)) {
    requirements.push(allOf("Authenticated app discovery", "DISCOVERY_CLIENT_ID", "DISCOVERY_CLIENT_SECRET"));
  }

  const oauthCredentialRefs = Object.values(connectionsConfig.oauthProviders).flatMap((provider) => [
    provider.clientIdRef,
    secretRef(connectionsConfig, provider.clientSecret)!,
  ]);
  if (oauthCredentialRefs.some((ref) => env[ref] !== undefined && env[ref] !== "")) {
    requirements.push(allOf("Connections token encryption", secretRef(connectionsConfig, connectionsConfig.oauthTokenEncryption)!));
  }

  if (Option.isSome(flat.telemetryProvider) && flat.telemetryProvider.value === "axiom") {
    requirements.push(allOf("Axiom telemetry", "AXIOM_API_TOKEN"));
  }

  return requirements;
};

export interface MissingSecretRequirement {
  readonly feature: string;
  readonly refs: ReadonlyArray<string>;
}

/** Names only — never include secret values in validation errors. */
export const missingRequiredSecrets = (
  flat: FlatConfig,
  env: NodeJS.ProcessEnv = process.env,
): ReadonlyArray<MissingSecretRequirement> => {
  const present = (ref: string) => env[ref] !== undefined && env[ref] !== "";
  return requiredSecretsForConfig(flat, env).flatMap((requirement) => {
    if (requirement.allOf !== undefined) {
      const missing = requirement.allOf.filter((ref) => !present(ref));
      return missing.length === 0 ? [] : [{ feature: requirement.feature, refs: missing }];
    }
    return requirement.anyOf.some(present) ? [] : [{ feature: requirement.feature, refs: requirement.anyOf }];
  });
};

const validatedPlatformConfig: Effect.Effect<PlatformConfig, Config.ConfigError> = Effect.gen(function*() {
  const flat = yield* flatConfig;
  const missing = missingRequiredSecrets(flat);
  if (missing.length > 0) {
    const description = missing.map(({ feature, refs }) => `${feature}: ${refs.join(" | ")}`).join("; ");
    return yield* Effect.fail(new Config.ConfigError({
      _tag: "MissingData",
      path: ["secrets"],
      description: `Missing required secrets for enabled features — ${description}`,
    } as never));
  }
  return makePlatformConfig(flat);
});

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

export class PlatformConfigService extends Context.Service<PlatformConfigService, PlatformConfig>()(
  "@vibevarium/control-plane/config/PlatformConfig",
) {
  /** Parse the declarative config and assemble the full PlatformConfig. A
   *  `Config` IS an `Effect<T, ConfigError>` that reads the ambient provider
   *  (process env by default), so we map it straight into the service. */
  static readonly layer: Layer.Layer<PlatformConfigService, Config.ConfigError> = Layer.effect(
    PlatformConfigService,
  )(Effect.map(flatConfig, makePlatformConfig));
}

/** Parse and validate the full PlatformConfig once at boot (used by main.ts before layers). */
export const loadPlatformConfig: Effect.Effect<PlatformConfig, Config.ConfigError> = validatedPlatformConfig;
