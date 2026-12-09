/**
 * The control-plane API client — typed, Effect-generated, no raw fetch strings.
 *
 * The control plane's routes are HAND-WRITTEN (HttpRouter in src/server.ts,
 * src/scaffold, src/integrations, src/connections), not a domain `HttpApi` —
 * so unlike the app template (which vendors the domain `HttpApi` for
 * `HttpApiClient`), there's no server-side declaration to reuse. Instead this
 * module declares the exact request/response surface as a typed `HttpApi`
 * (Schema-validated) and hands it to `effect/http-api/HttpApiClient`, which
 * derives the client. The endpoint shapes below mirror the hand-written
 * routes one-to-one; when a route changes, update its endpoint here (the
 * routes are the source of truth — there is no OpenAPI doc on the control
 * plane, unlike the app's /openapi.json).
 *
 * Auth: a first-party session cookie set by the server's /auth/callback — no
 * token is held in JS; every call is `credentials: "include"`. A 401 maps
 * to `UnauthenticatedError` and the router bounces to /auth/login.
 */
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import * as HttpApiSchema from "effect/http-api/HttpApiSchema";
import * as HttpClient from "effect/http/HttpClient";
import * as Layer from "effect/Layer";
import * as Context from "effect/Context";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

/** The request was rejected as unauthenticated; the auth boundary bounces to /auth/login. */
export class UnauthenticatedError extends Schema.TaggedError<UnauthenticatedError>()(
  "UnauthenticatedError",
  { message: Schema.String },
) {}

export const isUnauthenticated = (error: unknown): error is UnauthenticatedError =>
  error instanceof UnauthenticatedError ||
  (typeof error === "object" && error !== null && (error as { _tag?: string })._tag === "UnauthenticatedError");

/** An HTTP failure with the original status and a JSON-safe error body. */
export class ApiError extends Schema.TaggedError<ApiError>()("ApiError", {
  status: Schema.Number,
  body: Schema.Unknown,
  message: Schema.String,
}) {}

/** A transport, response-decoding, or request-encoding failure. */
export class ApiClientError extends Schema.TaggedError<ApiClientError>()("ApiClientError", {
  message: Schema.String,
}) {}

export type ControlPlaneError = UnauthenticatedError | ApiError | ApiClientError;
export const ControlPlaneError = Schema.Union([UnauthenticatedError, ApiError, ApiClientError]);

const safeErrorBody = (body: unknown): unknown => {
  try {
    const encoded: unknown = JSON.parse(JSON.stringify(body ?? null));
    return encoded;
  } catch {
    return null;
  }
};

const serverErrorMessage = (body: object): string | undefined => {
  if ("error_description" in body && typeof body.error_description === "string") {
    return body.error_description;
  }
  if ("error" in body && typeof body.error === "string") return body.error;
};

const apiError = (status: number, body: unknown): ApiError =>
  new ApiError({
    status,
    body: safeErrorBody(body),
    message: typeof body === "object" && body !== null
      ? serverErrorMessage(body) ?? `HTTP ${status}`
      : `HTTP ${status}`,
  });

export const errorMessage = (error: unknown): string => {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error && typeof error.message === "string") {
    return error.message;
  }
  if (typeof error === "object" && error !== null) return serverErrorMessage(error) ?? JSON.stringify(error);
  return String(error);
};

// --- response schemas (mirror the hand-written routes) ------------------------

export const Actor = Schema.Struct({ sub: Schema.String, name: Schema.optional(Schema.String) });
export type Actor = typeof Actor.Type;

export const AppRow = Schema.Struct({
  name: Schema.String,
  url: Schema.String,
  siteUrl: Schema.optional(Schema.String),
  repoUrl: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.Literals(["unknown", "up", "down"]),
  lastSeenAt: Schema.NullOr(Schema.String),
  lastCheckedAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
  previewOf: Schema.NullOr(Schema.String),
  previewPr: Schema.NullOr(Schema.String),
  visibility: Schema.optional(Schema.Literals(["internal", "restricted"])),
  memberCount: Schema.optional(Schema.Number),
  toolCount: Schema.optional(Schema.Number),
  displayTitle: Schema.optional(Schema.NullOr(Schema.String)),
  description: Schema.optional(Schema.NullOr(Schema.String)),
  iconUrl: Schema.optional(Schema.NullOr(Schema.String)),
  metadataScrapedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
export type AppRow = typeof AppRow.Type;

export const PreviewRow = Schema.Struct({
  name: Schema.String,
  previewOf: Schema.String,
  previewPr: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  status: Schema.Literals(["deploying", "tearing_down", "failed", "unknown", "up", "down"]),
  jobId: Schema.optional(Schema.String),
  runUrl: Schema.optional(Schema.String),
  error: Schema.optional(Schema.NullOr(Schema.String)),
});
export type PreviewRow = typeof PreviewRow.Type;

export const AppSettingsResponse = Schema.Struct({
  name: Schema.String,
  settings: Schema.Struct({
    autoPreviewDeploys: Schema.optional(Schema.Boolean),
    autoPushDeploys: Schema.optional(Schema.Boolean),
  }),
});
export type AppSettingsResponse = typeof AppSettingsResponse.Type;

export const DirectoryTool = Schema.Struct({
  appName: Schema.String,
  appUrl: Schema.String,
  appStatus: Schema.Literals(["unknown", "up", "down"]),
  remoteName: Schema.String,
  gatewayName: Schema.String,
  descriptor: Schema.Struct({ description: Schema.optional(Schema.String) }),
  discoveredAt: Schema.String,
  stale: Schema.Boolean,
});
export type DirectoryTool = typeof DirectoryTool.Type;

export const IntegrationView = Schema.Struct({
  name: Schema.String,
  displayName: Schema.String,
  logoUrl: Schema.optional(Schema.String),
  secret: Schema.String,
  baseUrl: Schema.String,
  tokenEnv: Schema.String,
  authHeader: Schema.String,
  timeoutMs: Schema.Number,
  tokenConfigured: Schema.Boolean,
  createdAt: Schema.String,
});
export type IntegrationView = typeof IntegrationView.Type;

export const AuditRow = Schema.Struct({
  id: Schema.String,
  at: Schema.String,
  callerKind: Schema.String,
  caller: Schema.String,
  app: Schema.String,
  integration: Schema.String,
  method: Schema.String,
  path: Schema.String,
  status: Schema.String,
  durationMs: Schema.String,
});
export type AuditRow = typeof AuditRow.Type;

export const GrantPair = Schema.Struct({ app: Schema.String, integration: Schema.String });

export const EventSourceView = Schema.Struct({
  name: Schema.String,
  displayName: Schema.String,
  logoUrl: Schema.optional(Schema.String),
  secret: Schema.String,
  verification: Schema.String,
  eventTypeHeader: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  secretConfigured: Schema.Boolean,
  createdAt: Schema.String,
});
export type EventSourceView = typeof EventSourceView.Type;

export const EventSubscriptionView = Schema.Struct({
  id: Schema.String,
  app: Schema.String,
  source: Schema.String,
  eventTypes: Schema.Array(Schema.String),
  scopes: Schema.Array(Schema.String),
  filter: Schema.NullOr(Schema.Array(Schema.Unknown)),
  status: Schema.String,
  deliveryConfigured: Schema.Boolean,
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type EventSubscriptionView = typeof EventSubscriptionView.Type;

export const EventDeliveryView = Schema.Struct({
  id: Schema.String,
  subscriptionId: Schema.String,
  eventId: Schema.NullOr(Schema.String),
  source: Schema.String,
  eventType: Schema.String,
  status: Schema.String,
  attempts: Schema.String,
  lastError: Schema.NullOr(Schema.String),
  lastStatus: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type EventDeliveryView = typeof EventDeliveryView.Type;
export type GrantPair = typeof GrantPair.Type;

export const ProviderView = Schema.Struct({
  name: Schema.String,
  displayName: Schema.String,
  logoUrl: Schema.optional(Schema.String),
  defaultScopes: Schema.Array(Schema.String),
  configured: Schema.Boolean,
});
export type ProviderView = typeof ProviderView.Type;

export const ConnectionView = Schema.Struct({
  connection_id: Schema.String,
  user_sub: Schema.String,
  provider: Schema.String,
  provider_account: Schema.Struct({ sub: Schema.String, label: Schema.String }),
  granted_scopes: Schema.Array(Schema.String),
  expires_at: Schema.NullOr(Schema.String),
  status: Schema.String,
});
export type ConnectionView = typeof ConnectionView.Type;

export const GrantView = Schema.Struct({
  grant_id: Schema.String,
  app_id: Schema.String,
  provider: Schema.String,
  connection_id: Schema.NullOr(Schema.String),
  owner_sub: Schema.NullOr(Schema.String),
  access: Schema.optional(Schema.Literals(["read-only", "full"])),
  scopes: Schema.Array(Schema.String),
  status: Schema.String,
  created_at: Schema.String,
});
export type GrantView = typeof GrantView.Type;

// --- Set-only secrets (docs/redeployment-plan.md §3) --------------------------

/** A secret's name + provenance — never its value (the set-only trust model). */
export const SecretMeta = Schema.Struct({
  name: Schema.String,
  description: Schema.optional(Schema.String),
  lastChangedDate: Schema.optional(Schema.String),
});
export type SecretMeta = typeof SecretMeta.Type;

// --- App ACLs (docs/previews-and-acl.md Part 2) -------------------------------

export const AclMember = Schema.Struct({
  app: Schema.String,
  userSub: Schema.String,
  principalType: Schema.optional(Schema.Literals(["user", "service"])),
  userName: Schema.optional(Schema.NullOr(Schema.String)),
  userEmail: Schema.optional(Schema.NullOr(Schema.String)),
  githubUsername: Schema.optional(Schema.NullOr(Schema.String)),
  cloudflareEmail: Schema.optional(Schema.NullOr(Schema.String)),
  role: Schema.Literals(["admin", "member"]),
  appRoles: Schema.optional(Schema.Array(Schema.String)),
  source: Schema.Literals(["local", "external"]),
  createdAt: Schema.String,
});
export type AclMember = typeof AclMember.Type;

export const AuthzManifest = Schema.Struct({
  roles: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  defaultInternalRole: Schema.optional(Schema.NullOr(Schema.String)),
  platformRoleMap: Schema.optional(Schema.Struct({
    admin: Schema.optional(Schema.String),
    member: Schema.optional(Schema.String),
  })),
});
export type AuthzManifest = typeof AuthzManifest.Type;

export const PublicPathMethod = Schema.Literals(["*", "GET", "POST", "PUT", "PATCH", "DELETE"]);
export type PublicPathMethod = typeof PublicPathMethod.Type;

export const PublicPathView = Schema.Struct({
  id: Schema.String,
  app: Schema.String,
  method: PublicPathMethod,
  pathPattern: Schema.String,
  createdBy: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type PublicPathView = typeof PublicPathView.Type;

export const ServiceAccountView = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  sub: Schema.String,
  name: Schema.String,
  ownerApp: Schema.NullOr(Schema.String),
  createdBy: Schema.NullOr(Schema.String),
  disabledAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  apps: Schema.Array(Schema.Struct({
    app: Schema.String,
    role: Schema.Literals(["admin", "member"]),
    appRoles: Schema.Array(Schema.String),
  })),
  activeKeyCount: Schema.Number,
});
export type ServiceAccountView = typeof ServiceAccountView.Type;

export const ApiKeyView = Schema.Struct({
  id: Schema.String,
  principalType: Schema.Literals(["user", "service"]),
  principalSub: Schema.String,
  name: Schema.String,
  prefix: Schema.String,
  appScopeMode: Schema.Literals(["all", "selected"]),
  allowedApps: Schema.Array(Schema.String),
  permissionCaps: Schema.NullOr(Schema.Array(Schema.String)),
  appPermissionCaps: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Array(Schema.String)))),
  allowControlPlane: Schema.optional(Schema.Boolean),
  expiresAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Schema.String),
  lastUsedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
});
export type ApiKeyView = typeof ApiKeyView.Type;

export const CreatedApiKeyView = Schema.Struct({
  key: ApiKeyView,
  rawToken: Schema.String,
});
export type CreatedApiKeyView = typeof CreatedApiKeyView.Type;

export const OAuthGrantView = Schema.Struct({
  id: Schema.String,
  userSub: Schema.String,
  clientId: Schema.String,
  clientName: Schema.String,
  appScopeMode: Schema.Literals(["all", "selected"]),
  allowedApps: Schema.Array(Schema.String),
  allowControlTools: Schema.Boolean,
  permissionCaps: Schema.NullOr(Schema.Array(Schema.String)),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  revokedAt: Schema.NullOr(Schema.String),
});
export type OAuthGrantView = typeof OAuthGrantView.Type;

export const AppAcl = Schema.Struct({
  app: Schema.String,
  policyApp: Schema.optional(Schema.NullOr(Schema.String)),
  visibility: Schema.Literals(["internal", "restricted"]),
  createdBy: Schema.NullOr(Schema.String),
  createdByName: Schema.optional(Schema.NullOr(Schema.String)),
  createdByEmail: Schema.optional(Schema.NullOr(Schema.String)),
  members: Schema.Array(AclMember),
  authzManifest: Schema.optional(Schema.NullOr(AuthzManifest)),
  publicPaths: Schema.optional(Schema.Array(PublicPathView)),
  caller: Schema.Struct({
    sub: Schema.NullOr(Schema.String),
    isAdmin: Schema.Boolean,
    isSuperadmin: Schema.Boolean,
  }),
  cloudflareLinks: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        workerUrl: Schema.String,
        d1DatabaseName: Schema.String,
        d1Url: Schema.NullOr(Schema.String),
        r2BucketName: Schema.NullOr(Schema.String),
        r2Url: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});
export type AppAcl = typeof AppAcl.Type;

export const PlatformUser = Schema.Struct({
  sub: Schema.String,
  name: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  githubUsername: Schema.optional(Schema.NullOr(Schema.String)),
  cloudflareEmail: Schema.optional(Schema.NullOr(Schema.String)),
  isSuperadmin: Schema.Boolean,
  superadminSource: Schema.NullOr(Schema.Literals(["env", "db"])),
  firstSeenAt: Schema.NullOr(Schema.String),
  lastSeenAt: Schema.NullOr(Schema.String),
});
export type PlatformUser = typeof PlatformUser.Type;

export const UserAccounts = Schema.Struct({
  sub: Schema.String,
  name: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  githubUsername: Schema.NullOr(Schema.String),
  cloudflareEmail: Schema.NullOr(Schema.String),
  connectedGithubUsername: Schema.NullOr(Schema.String),
});
export type UserAccounts = typeof UserAccounts.Type;

// The scaffold result has optional/loose fields; keep it typed but permissive.
export const ScaffoldResult = Schema.Struct({
  name: Schema.String,
  url: Schema.String,
  audience: Schema.String,
  repoUrl: Schema.String,
  processId: Schema.Number,
});
export type ScaffoldResult = typeof ScaffoldResult.Type;

// --- provisioning (docs/provisioning.md) -------------------------------------

export const CapabilityStatus = Schema.Struct({
  enabled: Schema.Boolean,
  credentialsValid: Schema.Boolean,
  missing: Schema.Array(Schema.String),
  reason: Schema.optional(Schema.String),
});
export type CapabilityStatus = typeof CapabilityStatus.Type;

export const ProvisioningOptions = Schema.Struct({
  defaultTarget: Schema.Literals(["cloudflare", "aws"]),
  defaultDatabase: Schema.Literals(["cf-d1", "planetscale-hyperdrive"]),
  authProvider: Schema.Literals(["casdoor", "workos"]),
  deployTargets: Schema.Struct({ cloudflare: CapabilityStatus, aws: CapabilityStatus }),
  database: Schema.Struct({
    "cf-d1": CapabilityStatus,
    "planetscale-hyperdrive": CapabilityStatus,
  }),
  features: Schema.Struct({ r2: CapabilityStatus, hyperdrive: CapabilityStatus }),
  authProviders: Schema.Struct({ casdoor: CapabilityStatus, workos: CapabilityStatus }),
});
export type ProvisioningOptions = typeof ProvisioningOptions.Type;

export const ProvisionRequirements = Schema.Struct({
  available: Schema.Boolean,
  checks: Schema.Array(Schema.Struct({
    id: Schema.Literals(["registry", "repository", "domain"]),
    label: Schema.String,
    available: Schema.Boolean,
    detail: Schema.String,
  })),
});
export type ProvisionRequirements = typeof ProvisionRequirements.Type;

export const ProvisionSpec = Schema.Struct({
  name: Schema.String,
  target: Schema.optional(Schema.Literals(["cloudflare", "aws"])),
  database: Schema.optional(Schema.Literals(["cf-d1", "planetscale-hyperdrive"])),
  features: Schema.optional(Schema.Array(Schema.Literals(["r2", "hyperdrive"]))),
});
export type ProvisionSpec = typeof ProvisionSpec.Type;

export const ProvisionStep = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  state: Schema.Literals(["pending", "running", "done", "failed", "skipped"]),
  detail: Schema.optional(Schema.String),
});
export type ProvisionStep = typeof ProvisionStep.Type;

export const ProvisionStatus = Schema.Struct({
  jobId: Schema.String,
  kind: Schema.optional(Schema.String),
  name: Schema.String,
  status: Schema.Literals(["pending", "running", "succeeded", "failed", "dead"]),
  steps: Schema.Array(ProvisionStep),
  result: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  error: Schema.optional(Schema.String),
  spec: Schema.Record(Schema.String, Schema.Unknown),
  createdAt: Schema.optional(Schema.String),
});
export type ProvisionStatus = typeof ProvisionStatus.Type;

export const TeardownStart = Schema.Struct({
  jobId: Schema.String,
  name: Schema.String,
  status: Schema.Literals(["pending", "running"]),
});
export type TeardownStart = typeof TeardownStart.Type;

export const DeleteAppResult = Schema.Struct({
  jobId: Schema.String,
  name: Schema.String,
  deleted: Schema.Boolean,
  pending: Schema.optional(Schema.Boolean),
  repoDeleted: Schema.optional(Schema.Boolean),
  repoKept: Schema.optional(Schema.String),
  workerDeleted: Schema.optional(Schema.Boolean),
  d1Deleted: Schema.optional(Schema.Boolean),
  r2Deleted: Schema.optional(Schema.Boolean),
  customDomainsDeleted: Schema.optional(Schema.Number),
  previewsDeleted: Schema.optional(Schema.Array(Schema.String)),
  warnings: Schema.optional(Schema.Array(Schema.String)),
});
export type DeleteAppResult = typeof DeleteAppResult.Type;

export const Me = Schema.Struct({
  actor: Schema.NullOr(Actor),
  auth: Schema.Literals(["on", "off"]),
  isSuperadmin: Schema.optional(Schema.Boolean),
});
export type Me = typeof Me.Type;

export const AppsResponse = Schema.Struct({ apps: Schema.Array(AppRow) });
export const DirectoryResponse = Schema.Struct({
  apps: Schema.Array(AppRow),
  tools: Schema.Array(DirectoryTool),
});
export const PreviewsResponse = Schema.Struct({ previews: Schema.Array(PreviewRow) });
export const HistoryResponse = Schema.Struct({ history: Schema.Array(ProvisionStatus) });
export const PlatformUsersResponse = Schema.Struct({ users: Schema.Array(PlatformUser) });
export const IntegrationsResponse = Schema.Struct({ integrations: Schema.Array(IntegrationView) });
export const IntegrationGrantsResponse = Schema.Struct({ grants: Schema.Array(GrantPair) });
export const IntegrationAuditResponse = Schema.Struct({ audit: Schema.Array(AuditRow) });
export const ProvidersResponse = Schema.Struct({ providers: Schema.Array(ProviderView) });
export const ConnectionsResponse = Schema.Struct({ connections: Schema.Array(ConnectionView) });
export const GrantsResponse = Schema.Struct({ grants: Schema.Array(GrantView) });
export const EventSourcesResponse = Schema.Struct({ sources: Schema.Array(EventSourceView) });
export const EventSubscriptionsResponse = Schema.Struct({ subscriptions: Schema.Array(EventSubscriptionView) });
export const EventDeliveriesResponse = Schema.Struct({ deliveries: Schema.Array(EventDeliveryView) });
export const SecretsResponse = Schema.Struct({ secrets: Schema.Array(SecretMeta), app: Schema.String });
export const ServiceAccountsResponse = Schema.Struct({ serviceAccounts: Schema.Array(ServiceAccountView) });
export const ApiKeysResponse = Schema.Struct({ keys: Schema.Array(ApiKeyView) });
export const MyTokensResponse = Schema.Struct({ tokens: Schema.Array(ApiKeyView) });
export const MyOAuthGrantsResponse = Schema.Struct({ grants: Schema.Array(OAuthGrantView) });

// --- Observability / telemetry (docs/observability.md) -----------------------

export const TelemetryLogLevel = Schema.Literals(["debug", "info", "warn", "error"]);
export type TelemetryLogLevel = typeof TelemetryLogLevel.Type;

export const TelemetryStatus = Schema.Struct({
  provider: Schema.String,
  configured: Schema.Boolean,
  relayEnabled: Schema.Boolean,
  datasets: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
export type TelemetryStatus = typeof TelemetryStatus.Type;

export const LogEntry = Schema.Struct({
  timestamp: Schema.String,
  service: Schema.String,
  environment: Schema.optional(Schema.String),
  level: Schema.String,
  message: Schema.String,
  traceId: Schema.optional(Schema.String),
  spanId: Schema.optional(Schema.String),
  attributes: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type LogEntry = typeof LogEntry.Type;

export const ErrorGroup = Schema.Struct({
  fingerprint: Schema.String,
  service: Schema.String,
  kind: Schema.Literals(["log", "span"]),
  message: Schema.String,
  count: Schema.Number,
  lastSeen: Schema.String,
  sampleTraceId: Schema.optional(Schema.String),
});
export type ErrorGroup = typeof ErrorGroup.Type;

export const TraceSpan = Schema.Struct({
  traceId: Schema.String,
  spanId: Schema.String,
  parentSpanId: Schema.optional(Schema.String),
  service: Schema.String,
  name: Schema.String,
  startTime: Schema.String,
  durationMs: Schema.Number,
  status: Schema.Literals(["ok", "error", "unset"]),
  statusMessage: Schema.optional(Schema.String),
  attributes: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});
export type TraceSpan = typeof TraceSpan.Type;

export const AppLogsResponse = Schema.Struct({
  app: Schema.String,
  environment: Schema.Literals(["prod", "preview"]),
  logs: Schema.Array(LogEntry),
});
export type AppLogsResponse = typeof AppLogsResponse.Type;

export const AppErrorsResponse = Schema.Struct({
  app: Schema.String,
  environment: Schema.Literals(["prod", "preview"]),
  errors: Schema.Array(ErrorGroup),
});
export type AppErrorsResponse = typeof AppErrorsResponse.Type;

export const TraceViewResponse = Schema.Struct({
  traceId: Schema.String,
  spans: Schema.Array(TraceSpan),
  logs: Schema.Array(LogEntry),
  redactedCount: Schema.optional(Schema.Number),
});
export type TraceViewResponse = typeof TraceViewResponse.Type;

export interface AppLogsFilter {
  readonly since?: string | undefined;
  readonly level?: TelemetryLogLevel | undefined;
  readonly search?: string | undefined;
  readonly traceId?: string | undefined;
  readonly limit?: number | undefined;
}

export interface AppErrorsFilter {
  readonly since?: string | undefined;
  readonly limit?: number | undefined;
}

export interface CreateServiceAccountInput {
  readonly name: string;
  readonly slug?: string | undefined;
  readonly initialRole?: AclRole | undefined;
  readonly appRoles?: ReadonlyArray<string> | undefined;
}

export interface CreateKeyInput {
  readonly name: string;
  readonly appScopeMode?: "all" | "selected" | undefined;
  readonly allowedApps?: ReadonlyArray<string> | undefined;
  readonly permissionCaps?: ReadonlyArray<string> | null | undefined;
  readonly appPermissionCaps?: Readonly<Record<string, ReadonlyArray<string>>> | null | undefined;
  readonly allowControlPlane?: boolean | undefined;
  readonly expiresAt?: string | null | undefined;
}

export const AppUser = Schema.Struct({
  sub: Schema.String,
  name: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
});
export type AppUser = typeof AppUser.Type;
export const UserSearchResponse = Schema.Struct({ users: Schema.Array(AppUser) });
export const SyncAppAccessResponse = Schema.Struct({ app: Schema.String, queued: Schema.Boolean });
export const JobStarted = Schema.Struct({ jobId: Schema.String });
export type JobStarted = typeof JobStarted.Type;

export type Visibility = "internal" | "restricted";
export type AclRole = "admin" | "member";
export interface AppSettingsPatch {
  readonly autoPreviewDeploys?: boolean | undefined;
  readonly autoPushDeploys?: boolean | undefined;
}
export interface AccountsPatch {
  readonly githubUsername?: string | null | undefined;
  readonly cloudflareEmail?: string | null | undefined;
}
export interface EventSubscriptionsFilter {
  readonly app?: string | undefined;
  readonly source?: string | undefined;
}
export interface EventDeliveriesFilter {
  readonly subscriptionId?: string | undefined;
  readonly status?: string | undefined;
}
export interface EventSubscriptionInput {
  readonly app: string;
  readonly source: string;
  readonly eventTypes?: ReadonlyArray<string> | undefined;
  readonly scopes?: ReadonlyArray<string> | undefined;
}
export interface SecretInput {
  readonly reference: string;
  readonly value: Redacted.Redacted<string>;
  readonly app: string;
}

// --- the typed HttpApi surface -------------------------------------------------

const OpsApi = HttpApi.make("ControlPlane")
  .add(
    HttpApiGroup.make("ops", { topLevel: true })
      .add(HttpApiEndpoint.get("me", "/auth/me", {
        success: Schema.Struct({
          actor: Schema.NullOr(Actor),
          auth: Schema.Literals(["on", "off"]),
          isSuperadmin: Schema.optional(Schema.Boolean),
        }),
      }))
      .add(HttpApiEndpoint.get("apps", "/apps", {
        success: Schema.Struct({ apps: Schema.Array(AppRow) }),
      }))
      .add(HttpApiEndpoint.get("directory", "/directory", {
        success: Schema.Struct({ apps: Schema.Array(AppRow), tools: Schema.Array(DirectoryTool) }),
      }))
      .add(HttpApiEndpoint.post("discover", "/discover", { success: Schema.Unknown }))
      .add(HttpApiEndpoint["delete"]("deleteApp", "/apps/:name", {
        params: { name: Schema.String },
        query: Schema.Struct({ deleteRepo: Schema.optional(Schema.String) }),
        success: TeardownStart.pipe(HttpApiSchema.status(202)),
      }))
      .add(HttpApiEndpoint.get("jobStatus", "/jobs/:jobId", {
        params: { jobId: Schema.String },
        success: ProvisionStatus,
      }))
      .add(HttpApiEndpoint.get("provisioningOptions", "/provisioning/options", {
        success: ProvisioningOptions,
      }))
      .add(HttpApiEndpoint.post("provision", "/provisioning", {
        payload: ProvisionSpec,
        success: Schema.Struct({ jobId: Schema.String }).pipe(HttpApiSchema.status(202)),
      }))
      .add(HttpApiEndpoint.get("provisionRequirements", "/provisioning/requirements/:name", {
        params: { name: Schema.String },
        success: ProvisionRequirements,
      }))
      .add(HttpApiEndpoint.get("provisionStatus", "/provisioning/:jobId", {
        params: { jobId: Schema.String },
        success: ProvisionStatus,
      }))
      .add(HttpApiEndpoint.post("createPreview", "/apps/:name/previews", {
        params: { name: Schema.String },
        payload: Schema.Struct({ pr: Schema.String }),
        success: Schema.Struct({ jobId: Schema.String }).pipe(HttpApiSchema.status(202)),
      }))
      .add(HttpApiEndpoint.get("previews", "/previews", {
        success: Schema.Struct({ previews: Schema.Array(PreviewRow) }),
      }))
      .add(HttpApiEndpoint.get("appSettings", "/apps/:name/settings", {
        params: { name: Schema.String },
        success: AppSettingsResponse,
      }))
      .add(HttpApiEndpoint.patch("updateAppSettings", "/apps/:name/settings", {
        params: { name: Schema.String },
        payload: Schema.Struct({
          autoPreviewDeploys: Schema.optional(Schema.Boolean),
          autoPushDeploys: Schema.optional(Schema.Boolean),
        }),
        success: AppSettingsResponse,
      }))
      .add(HttpApiEndpoint.get("appHistory", "/apps/:name/history", {
        params: { name: Schema.String },
        success: Schema.Struct({ history: Schema.Array(ProvisionStatus) }),
      }))
      .add(HttpApiEndpoint.get("appAcl", "/apps/:name/acl", {
        params: { name: Schema.String },
        success: AppAcl,
      }))
      .add(HttpApiEndpoint.put("setVisibility", "/apps/:name/acl/visibility", {
        params: { name: Schema.String },
        payload: Schema.Struct({ visibility: Schema.Literals(["internal", "restricted"]) }),
        success: Schema.Unknown,
      }))
      .add(HttpApiEndpoint.post("addAclMember", "/apps/:name/acl/members", {
        params: { name: Schema.String },
        payload: Schema.Struct({ sub: Schema.String, role: Schema.Literals(["admin", "member"]) }),
        success: Schema.Unknown.pipe(HttpApiSchema.status(201)),
      }))
      .add(HttpApiEndpoint["delete"]("removeAclMember", "/apps/:name/acl/members/:sub", {
        params: { name: Schema.String, sub: Schema.String },
        success: Schema.Unknown,
      }))
      .add(HttpApiEndpoint.put("setMemberAppRoles", "/apps/:name/acl/members/:sub/roles", {
        params: { name: Schema.String, sub: Schema.String },
        payload: Schema.Struct({ roles: Schema.Array(Schema.String) }),
        success: Schema.Struct({ app: Schema.String, sub: Schema.String, roles: Schema.Array(Schema.String) }),
      }))
      .add(HttpApiEndpoint.post("addPublicPath", "/apps/:name/public-paths", {
        params: { name: Schema.String },
        payload: Schema.Struct({
          method: Schema.optional(PublicPathMethod),
          pathPattern: Schema.String,
        }),
        success: PublicPathView.pipe(HttpApiSchema.status(201)),
      }))
      .add(HttpApiEndpoint["delete"]("removePublicPath", "/apps/:name/public-paths/:id", {
        params: { name: Schema.String, id: Schema.String },
        success: Schema.Unknown,
      }))
      .add(HttpApiEndpoint.get("searchAppUsers", "/apps/:name/acl/users", {
        params: { name: Schema.String },
        query: Schema.Struct({ q: Schema.String }),
        success: Schema.Struct({
          users: Schema.Array(Schema.Struct({
            sub: Schema.String,
            name: Schema.NullOr(Schema.String),
            email: Schema.NullOr(Schema.String),
          })),
        }),
      }))
      .add(HttpApiEndpoint.post("syncAppAccess", "/apps/:name/acl/sync", {
        params: { name: Schema.String },
        success: Schema.Struct({ app: Schema.String, queued: Schema.Boolean }).pipe(HttpApiSchema.status(202)),
      }))
      .add(HttpApiEndpoint.get("myAccounts", "/me/accounts", {
        success: UserAccounts,
      }))
      .add(HttpApiEndpoint.put("updateMyAccounts", "/me/accounts", {
        payload: Schema.Struct({
          githubUsername: Schema.optional(Schema.NullOr(Schema.String)),
          cloudflareEmail: Schema.optional(Schema.NullOr(Schema.String)),
        }),
        success: UserAccounts,
      }))
      .add(HttpApiEndpoint.get("platformUsers", "/platform/users", {
        success: Schema.Struct({ users: Schema.Array(PlatformUser) }),
      }))
      .add(HttpApiEndpoint.put("updateUserAccounts", "/platform/users/:sub/accounts", {
        params: { sub: Schema.String },
        payload: Schema.Struct({
          githubUsername: Schema.optional(Schema.NullOr(Schema.String)),
          cloudflareEmail: Schema.optional(Schema.NullOr(Schema.String)),
        }),
        success: UserAccounts,
      }))
      .add(HttpApiEndpoint.post("grantSuperadmin", "/platform/superadmins", {
        payload: Schema.Struct({ sub: Schema.String }),
        success: Schema.Struct({ granted: Schema.String }).pipe(HttpApiSchema.status(201)),
      })),
  )
  .add(
    HttpApiGroup.make("integrations", { topLevel: true })
      .add(HttpApiEndpoint.get("integrations", "/integrations", {
        success: Schema.Struct({ integrations: Schema.Array(IntegrationView) }),
      }))
      .add(HttpApiEndpoint.get("integrationGrants", "/integrations/grants", {
        success: Schema.Struct({ grants: Schema.Array(GrantPair) }),
      }))
      .add(HttpApiEndpoint.post("grantIntegration", "/integrations/:integration/grants", {
        params: { integration: Schema.String },
        payload: Schema.Struct({ app: Schema.String }),
        success: Schema.Unknown.pipe(HttpApiSchema.status(201)),
      }))
      .add(HttpApiEndpoint["delete"]("revokeIntegration", "/integrations/:integration/grants/:app", {
        params: { integration: Schema.String, app: Schema.String },
        success: Schema.Unknown,
      }))
      .add(HttpApiEndpoint.get("integrationAudit", "/integrations/:integration/audit", {
        params: { integration: Schema.String },
        success: Schema.Struct({ audit: Schema.Array(AuditRow) }),
      })),
  )
  .add(
    HttpApiGroup.make("connections", { topLevel: true })
      .add(HttpApiEndpoint.get("providers", "/connections/providers", {
        success: Schema.Struct({ providers: Schema.Array(ProviderView) }),
      }))
      .add(HttpApiEndpoint.get("connections", "/connections", {
        success: Schema.Struct({ connections: Schema.Array(ConnectionView) }),
      }))
      .add(HttpApiEndpoint.post("startConnection", "/connections/start", {
        payload: Schema.Struct({ provider: Schema.String, scopes: Schema.optional(Schema.Array(Schema.String)) }),
        success: Schema.Struct({ authorization_url: Schema.String }),
      }))
      .add(HttpApiEndpoint.post("revokeConnection", "/connections/revoke", {
        payload: Schema.Struct({ connectionId: Schema.String }),
        success: Schema.Unknown,
      }))
      .add(HttpApiEndpoint.get("grants", "/grants", {
        success: Schema.Struct({ grants: Schema.Array(GrantView) }),
      }))
      .add(HttpApiEndpoint.post("revokeGrant", "/grants/revoke", {
        payload: Schema.Struct({ grantId: Schema.String }),
        success: Schema.Unknown,
      })),
  )
  .add(
    HttpApiGroup.make("events", { topLevel: true })
      .add(HttpApiEndpoint.get("eventSources", "/events/sources", {
        success: Schema.Struct({ sources: Schema.Array(EventSourceView) }),
      }))
      .add(HttpApiEndpoint.get("eventSubscriptions", "/events/subscriptions", {
        query: Schema.Struct({ app: Schema.optional(Schema.String), source: Schema.optional(Schema.String) }),
        success: Schema.Struct({ subscriptions: Schema.Array(EventSubscriptionView) }),
      }))
      .add(HttpApiEndpoint.post("subscribeEvent", "/events/subscriptions", {
        payload: Schema.Struct({
          app: Schema.String,
          source: Schema.String,
          eventTypes: Schema.optional(Schema.Array(Schema.String)),
          scopes: Schema.optional(Schema.Array(Schema.String)),
        }),
        success: EventSubscriptionView.pipe(HttpApiSchema.status(201)),
      }))
      .add(HttpApiEndpoint["delete"]("unsubscribeEvent", "/events/subscriptions/:id", {
        params: { id: Schema.String },
        success: Schema.Unknown,
      }))
      .add(HttpApiEndpoint.get("eventDeliveries", "/events/deliveries", {
        query: Schema.Struct({
          subscriptionId: Schema.optional(Schema.String),
          status: Schema.optional(Schema.String),
        }),
        success: Schema.Struct({ deliveries: Schema.Array(EventDeliveryView) }),
      })),
  )
  .add(
    HttpApiGroup.make("secrets", { topLevel: true })
      .add(HttpApiEndpoint.get("secrets", "/secrets", {
        query: Schema.Struct({ app: Schema.String }),
        success: Schema.Struct({ secrets: Schema.Array(SecretMeta), app: Schema.String }),
      }))
      .add(HttpApiEndpoint.put("putSecret", "/secrets", {
        payload: Schema.Struct({
          reference: Schema.String,
          value: Schema.RedactedFromValue(Schema.String),
          app: Schema.String,
        }),
        success: Schema.Unknown,
      }))
      .add(HttpApiEndpoint["delete"]("deleteSecret", "/secrets", {
        payload: Schema.Struct({
          reference: Schema.String,
          app: Schema.String,
        }),
        success: Schema.Unknown,
      })),
  )
  .add(
    HttpApiGroup.make("credentials", { topLevel: true })
      .add(HttpApiEndpoint.get("appServiceAccounts", "/apps/:name/service-accounts", {
        params: { name: Schema.String },
        success: ServiceAccountsResponse,
      }))
      .add(HttpApiEndpoint.post("createAppServiceAccount", "/apps/:name/service-accounts", {
        params: { name: Schema.String },
        payload: Schema.Struct({
          name: Schema.String,
          slug: Schema.optional(Schema.String),
          initialRole: Schema.optional(Schema.Literals(["admin", "member"])),
          appRoles: Schema.optional(Schema.Array(Schema.String)),
        }),
        success: ServiceAccountView.pipe(HttpApiSchema.status(201)),
      }))
      .add(HttpApiEndpoint["delete"]("deleteAppServiceAccount", "/apps/:name/service-accounts/:id", {
        params: { name: Schema.String, id: Schema.String },
        success: Schema.Unknown,
      }))
      .add(HttpApiEndpoint.get("platformServiceAccounts", "/platform/service-accounts", {
        success: ServiceAccountsResponse,
      }))
      .add(HttpApiEndpoint.post("createPlatformServiceAccount", "/platform/service-accounts", {
        payload: Schema.Struct({
          name: Schema.String,
          slug: Schema.optional(Schema.String),
          initialRole: Schema.optional(Schema.Literals(["admin", "member"])),
          appRoles: Schema.optional(Schema.Array(Schema.String)),
        }),
        success: ServiceAccountView.pipe(HttpApiSchema.status(201)),
      }))
      .add(HttpApiEndpoint["delete"]("deletePlatformServiceAccount", "/platform/service-accounts/:id", {
        params: { id: Schema.String },
        success: Schema.Unknown,
      }))
      .add(HttpApiEndpoint.get("serviceAccountKeys", "/service-accounts/:id/keys", {
        params: { id: Schema.String },
        success: ApiKeysResponse,
      }))
      .add(HttpApiEndpoint.post("createServiceAccountKey", "/service-accounts/:id/keys", {
        params: { id: Schema.String },
        payload: Schema.Struct({
          name: Schema.String,
          appScopeMode: Schema.optional(Schema.Literals(["all", "selected"])),
          allowedApps: Schema.optional(Schema.Array(Schema.String)),
          permissionCaps: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
          appPermissionCaps: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Array(Schema.String)))),
          allowControlPlane: Schema.optional(Schema.Boolean),
          expiresAt: Schema.optional(Schema.NullOr(Schema.String)),
        }),
        success: CreatedApiKeyView.pipe(HttpApiSchema.status(201)),
      }))
      .add(HttpApiEndpoint["delete"]("revokeServiceAccountKey", "/service-accounts/:id/keys/:keyId", {
        params: { id: Schema.String, keyId: Schema.String },
        success: Schema.Unknown,
      }))
      .add(HttpApiEndpoint.get("myTokens", "/me/tokens", {
        success: MyTokensResponse,
      }))
      .add(HttpApiEndpoint.post("createMyToken", "/me/tokens", {
        payload: Schema.Struct({
          name: Schema.String,
          appScopeMode: Schema.optional(Schema.Literals(["all", "selected"])),
          allowedApps: Schema.optional(Schema.Array(Schema.String)),
          permissionCaps: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
          appPermissionCaps: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Array(Schema.String)))),
          allowControlPlane: Schema.optional(Schema.Boolean),
          expiresAt: Schema.optional(Schema.NullOr(Schema.String)),
        }),
        success: CreatedApiKeyView.pipe(HttpApiSchema.status(201)),
      }))
      .add(HttpApiEndpoint["delete"]("revokeMyToken", "/me/tokens/:keyId", {
        params: { keyId: Schema.String },
        success: Schema.Unknown,
      }))
      .add(HttpApiEndpoint.get("myOAuthGrants", "/me/oauth-grants", {
        success: MyOAuthGrantsResponse,
      }))
      .add(HttpApiEndpoint["delete"]("revokeMyOAuthGrant", "/me/oauth-grants/:id", {
        params: { id: Schema.String },
        success: Schema.Unknown,
      })),
  )
  .add(
    HttpApiGroup.make("telemetry", { topLevel: true })
      .add(HttpApiEndpoint.get("telemetryStatus", "/telemetry/status", {
        success: TelemetryStatus,
      }))
      .add(HttpApiEndpoint.get("appLogs", "/telemetry/apps/:app/logs", {
        params: { app: Schema.String },
        query: Schema.Struct({
          since: Schema.optional(Schema.String),
          level: Schema.optional(TelemetryLogLevel),
          search: Schema.optional(Schema.String),
          traceId: Schema.optional(Schema.String),
          limit: Schema.optional(Schema.String),
        }),
        success: AppLogsResponse,
      }))
      .add(HttpApiEndpoint.get("appErrors", "/telemetry/apps/:app/errors", {
        params: { app: Schema.String },
        query: Schema.Struct({
          since: Schema.optional(Schema.String),
          limit: Schema.optional(Schema.String),
        }),
        success: AppErrorsResponse,
      }))
      .add(HttpApiEndpoint.get("appTrace", "/telemetry/apps/:app/traces/:traceId", {
        params: { app: Schema.String, traceId: Schema.String },
        success: TraceViewResponse,
      })),
  );

// --- the client ---------------------------------------------------------------

/**
 * The API origin. Same-origin in single-container dev (relative `/`). In the
 * split deployment the GUI is a Cloudflare SPA and the API is at
 * `api.<domain>` — baked in at build time via VITE_API_ORIGIN. The session
 * cookie is scoped `Domain=.<domain>` + SameSite=Lax, so it's sent same-site
 * across subdomains; fetches use `credentials: "include"` to carry it.
 */
export const API_ORIGIN: string = (import.meta.env?.VITE_API_ORIGIN as string | undefined) ?? "";

export const transport = FetchHttpClient.layer.pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit, { credentials: "include" })),
);

const client = Effect.gen(function*() {
  const fetchClient = yield* HttpClient.HttpClient;
  // Handle HTTP failures before endpoint decoding. Routers and upstream
  // proxies can return errors that aren't part of an endpoint's contract.
  const httpClient = HttpClient.transformResponse(fetchClient, (effect) =>
    Effect.flatMap(effect, (response) =>
      Effect.gen(function*() {
        if (response.status >= 200 && response.status < 300) return response;
        if (response.status === 401) {
          return yield* new UnauthenticatedError({ message: "the session is missing or expired" });
        }
        const body = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
        return yield* apiError(response.status, body);
      }),
    ),
  );
  return yield* HttpApiClient.makeWith(OpsApi, {
    httpClient,
    baseUrl: API_ORIGIN === "" ? undefined : API_ORIGIN,
  });
});

const clientError = (cause: unknown): ApiClientError =>
  new ApiClientError({ message: errorMessage(cause) });

/** Cookie-authenticated, schema-validated control-plane operations. */
export class ControlPlaneApi extends Context.Service<ControlPlaneApi, {
  readonly me: Effect.Effect<typeof Me.Type, ControlPlaneError>;
  readonly apps: Effect.Effect<typeof AppsResponse.Type, ControlPlaneError>;
  readonly directory: Effect.Effect<typeof DirectoryResponse.Type, ControlPlaneError>;
  readonly discover: Effect.Effect<unknown, ControlPlaneError>;
  readonly deleteApp: (name: string, options?: { readonly deleteRepo?: boolean | undefined }) => Effect.Effect<TeardownStart, ControlPlaneError>;
  readonly jobStatus: (jobId: string) => Effect.Effect<ProvisionStatus, ControlPlaneError>;
  readonly provisioningOptions: Effect.Effect<ProvisioningOptions, ControlPlaneError>;
  readonly provision: (spec: ProvisionSpec) => Effect.Effect<{ readonly jobId: string }, ControlPlaneError>;
  readonly provisionRequirements: (name: string) => Effect.Effect<ProvisionRequirements, ControlPlaneError>;
  readonly provisionStatus: (jobId: string) => Effect.Effect<ProvisionStatus, ControlPlaneError>;
  readonly createPreview: (name: string, pr: string) => Effect.Effect<{ readonly jobId: string }, ControlPlaneError>;
  readonly previews: Effect.Effect<typeof PreviewsResponse.Type, ControlPlaneError>;
  readonly appSettings: (name: string) => Effect.Effect<AppSettingsResponse, ControlPlaneError>;
  readonly updateAppSettings: (name: string, patch: AppSettingsPatch) => Effect.Effect<AppSettingsResponse, ControlPlaneError>;
  readonly appHistory: (name: string) => Effect.Effect<typeof HistoryResponse.Type, ControlPlaneError>;
  readonly appAcl: (name: string) => Effect.Effect<AppAcl, ControlPlaneError>;
  readonly setVisibility: (name: string, visibility: Visibility) => Effect.Effect<unknown, ControlPlaneError>;
  readonly addAclMember: (name: string, sub: string, role: AclRole) => Effect.Effect<unknown, ControlPlaneError>;
  readonly removeAclMember: (name: string, sub: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly setMemberAppRoles: (name: string, sub: string, roles: ReadonlyArray<string>) => Effect.Effect<{ readonly app: string; readonly sub: string; readonly roles: ReadonlyArray<string> }, ControlPlaneError>;
  readonly addPublicPath: (name: string, input: { readonly method?: PublicPathMethod | undefined; readonly pathPattern: string }) => Effect.Effect<PublicPathView, ControlPlaneError>;
  readonly removePublicPath: (name: string, id: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly syncAppAccess: (name: string) => Effect.Effect<typeof SyncAppAccessResponse.Type, ControlPlaneError>;
  readonly searchAppUsers: (name: string, q: string) => Effect.Effect<typeof UserSearchResponse.Type, ControlPlaneError>;
  readonly myAccounts: Effect.Effect<UserAccounts, ControlPlaneError>;
  readonly updateMyAccounts: (patch: AccountsPatch) => Effect.Effect<UserAccounts, ControlPlaneError>;
  readonly platformUsers: Effect.Effect<typeof PlatformUsersResponse.Type, ControlPlaneError>;
  readonly updateUserAccounts: (sub: string, patch: AccountsPatch) => Effect.Effect<UserAccounts, ControlPlaneError>;
  readonly grantSuperadmin: (sub: string) => Effect.Effect<{ readonly granted: string }, ControlPlaneError>;
  readonly integrations: Effect.Effect<typeof IntegrationsResponse.Type, ControlPlaneError>;
  readonly integrationGrants: Effect.Effect<typeof IntegrationGrantsResponse.Type, ControlPlaneError>;
  readonly grantIntegration: (integration: string, app: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly revokeIntegration: (integration: string, app: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly integrationAudit: (integration: string) => Effect.Effect<typeof IntegrationAuditResponse.Type, ControlPlaneError>;
  readonly providers: Effect.Effect<typeof ProvidersResponse.Type, ControlPlaneError>;
  readonly connections: Effect.Effect<typeof ConnectionsResponse.Type, ControlPlaneError>;
  readonly startConnection: (provider: string) => Effect.Effect<{ readonly authorization_url: string }, ControlPlaneError>;
  readonly revokeConnection: (connectionId: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly grants: Effect.Effect<typeof GrantsResponse.Type, ControlPlaneError>;
  readonly revokeGrant: (grantId: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly eventSources: Effect.Effect<typeof EventSourcesResponse.Type, ControlPlaneError>;
  readonly eventSubscriptions: (options?: EventSubscriptionsFilter) => Effect.Effect<typeof EventSubscriptionsResponse.Type, ControlPlaneError>;
  readonly subscribeEvent: (input: EventSubscriptionInput) => Effect.Effect<EventSubscriptionView, ControlPlaneError>;
  readonly unsubscribeEvent: (id: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly eventDeliveries: (options?: EventDeliveriesFilter) => Effect.Effect<typeof EventDeliveriesResponse.Type, ControlPlaneError>;
  readonly secrets: (app: string) => Effect.Effect<typeof SecretsResponse.Type, ControlPlaneError>;
  readonly putSecret: (input: SecretInput) => Effect.Effect<unknown, ControlPlaneError>;
  readonly deleteSecret: (reference: string, app: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly appServiceAccounts: (name: string) => Effect.Effect<typeof ServiceAccountsResponse.Type, ControlPlaneError>;
  readonly createAppServiceAccount: (name: string, input: CreateServiceAccountInput) => Effect.Effect<ServiceAccountView, ControlPlaneError>;
  readonly deleteAppServiceAccount: (name: string, id: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly platformServiceAccounts: Effect.Effect<typeof ServiceAccountsResponse.Type, ControlPlaneError>;
  readonly createPlatformServiceAccount: (input: CreateServiceAccountInput) => Effect.Effect<ServiceAccountView, ControlPlaneError>;
  readonly deletePlatformServiceAccount: (id: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly serviceAccountKeys: (id: string) => Effect.Effect<typeof ApiKeysResponse.Type, ControlPlaneError>;
  readonly createServiceAccountKey: (id: string, input: CreateKeyInput) => Effect.Effect<CreatedApiKeyView, ControlPlaneError>;
  readonly revokeServiceAccountKey: (id: string, keyId: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly myTokens: Effect.Effect<typeof MyTokensResponse.Type, ControlPlaneError>;
  readonly createMyToken: (input: CreateKeyInput) => Effect.Effect<CreatedApiKeyView, ControlPlaneError>;
  readonly revokeMyToken: (keyId: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly myOAuthGrants: Effect.Effect<typeof MyOAuthGrantsResponse.Type, ControlPlaneError>;
  readonly revokeMyOAuthGrant: (id: string) => Effect.Effect<unknown, ControlPlaneError>;
  readonly telemetryStatus: Effect.Effect<TelemetryStatus, ControlPlaneError>;
  readonly appLogs: (app: string, filter?: AppLogsFilter) => Effect.Effect<AppLogsResponse, ControlPlaneError>;
  readonly appErrors: (app: string, filter?: AppErrorsFilter) => Effect.Effect<AppErrorsResponse, ControlPlaneError>;
  readonly appTrace: (app: string, traceId: string) => Effect.Effect<TraceViewResponse, ControlPlaneError>;
}>()("@vibevarium/control-plane-web/ControlPlaneApi") {
  static readonly layer = Layer.effect(this, Effect.map(client, (client) => {
    const call = <A>(effect: Effect.Effect<A, unknown>): Effect.Effect<A, ControlPlaneError> =>
      effect.pipe(Effect.catch((cause) => {
        if (isUnauthenticated(cause) || cause instanceof ApiError || cause instanceof ApiClientError) {
          return Effect.fail(cause);
        }
        return Effect.fail(clientError(cause));
      }));
    return this.of({
      me: call(client.me()),
      apps: call(client.apps()),
      directory: call(client.directory()),
      discover: call(client.discover()),
      deleteApp: (name, options) => call(client.deleteApp({
        params: { name },
        query: options?.deleteRepo === true ? { deleteRepo: "true" } : {},
      })),
      jobStatus: (jobId) => call(client.jobStatus({ params: { jobId } })),
      provisioningOptions: call(client.provisioningOptions()),
      provision: (spec) => call(client.provision({ payload: spec })),
      provisionRequirements: (name) => call(client.provisionRequirements({ params: { name } })),
      provisionStatus: (jobId) => call(client.provisionStatus({ params: { jobId } })),
      createPreview: (name, pr) => call(client.createPreview({ params: { name }, payload: { pr } })),
      previews: call(client.previews()),
      appSettings: (name) => call(client.appSettings({ params: { name } })),
      updateAppSettings: (name, patch) => call(client.updateAppSettings({ params: { name }, payload: patch })),
      appHistory: (name) => call(client.appHistory({ params: { name } })),
      appAcl: (name) => call(client.appAcl({ params: { name } })),
      setVisibility: (name, visibility) => call(client.setVisibility({ params: { name }, payload: { visibility } })),
      addAclMember: (name, sub, role) => call(client.addAclMember({ params: { name }, payload: { sub, role } })),
      removeAclMember: (name, sub) => call(client.removeAclMember({ params: { name, sub } })),
      setMemberAppRoles: (name, sub, roles) => call(client.setMemberAppRoles({ params: { name, sub }, payload: { roles } })),
      addPublicPath: (name, input) => call(client.addPublicPath({ params: { name }, payload: input })),
      removePublicPath: (name, id) => call(client.removePublicPath({ params: { name, id } })),
      syncAppAccess: (name) => call(client.syncAppAccess({ params: { name } })),
      searchAppUsers: (name, q) => call(client.searchAppUsers({ params: { name }, query: { q } })),
      myAccounts: call(client.myAccounts()),
      updateMyAccounts: (patch) => call(client.updateMyAccounts({ payload: patch })),
      platformUsers: call(client.platformUsers()),
      updateUserAccounts: (sub, patch) => call(client.updateUserAccounts({ params: { sub }, payload: patch })),
      grantSuperadmin: (sub) => call(client.grantSuperadmin({ payload: { sub } })),
      integrations: call(client.integrations()),
      integrationGrants: call(client.integrationGrants()),
      grantIntegration: (integration, app) => call(client.grantIntegration({ params: { integration }, payload: { app } })),
      revokeIntegration: (integration, app) => call(client.revokeIntegration({ params: { integration, app } })),
      integrationAudit: (integration) => call(client.integrationAudit({ params: { integration } })),
      providers: call(client.providers()),
      connections: call(client.connections()),
      startConnection: (provider) => call(client.startConnection({ payload: { provider } })),
      revokeConnection: (connectionId) => call(client.revokeConnection({ payload: { connectionId } })),
      grants: call(client.grants()),
      revokeGrant: (grantId) => call(client.revokeGrant({ payload: { grantId } })),
      eventSources: call(client.eventSources()),
      eventSubscriptions: (options = {}) => call(client.eventSubscriptions({ query: options })),
      subscribeEvent: (input) => call(client.subscribeEvent({ payload: input })),
      unsubscribeEvent: (id) => call(client.unsubscribeEvent({ params: { id } })),
      eventDeliveries: (options = {}) => call(client.eventDeliveries({ query: options })),
      secrets: (app) => call(client.secrets({ query: { app } })),
      putSecret: (input) => call(client.putSecret({ payload: input })),
      deleteSecret: (reference, app) => call(client.deleteSecret({ payload: { reference, app } })),
      appServiceAccounts: (name) => call(client.appServiceAccounts({ params: { name } })),
      createAppServiceAccount: (name, input) => call(client.createAppServiceAccount({ params: { name }, payload: input })),
      deleteAppServiceAccount: (name, id) => call(client.deleteAppServiceAccount({ params: { name, id } })),
      platformServiceAccounts: call(client.platformServiceAccounts()),
      createPlatformServiceAccount: (input) => call(client.createPlatformServiceAccount({ payload: input })),
      deletePlatformServiceAccount: (id) => call(client.deletePlatformServiceAccount({ params: { id } })),
      serviceAccountKeys: (id) => call(client.serviceAccountKeys({ params: { id } })),
      createServiceAccountKey: (id, input) => call(client.createServiceAccountKey({ params: { id }, payload: input })),
      revokeServiceAccountKey: (id, keyId) => call(client.revokeServiceAccountKey({ params: { id, keyId } })),
      myTokens: call(client.myTokens()),
      createMyToken: (input) => call(client.createMyToken({ payload: input })),
      revokeMyToken: (keyId) => call(client.revokeMyToken({ params: { keyId } })),
      myOAuthGrants: call(client.myOAuthGrants()),
      revokeMyOAuthGrant: (id) => call(client.revokeMyOAuthGrant({ params: { id } })),
      telemetryStatus: call(client.telemetryStatus()),
      appLogs: (app, filter = {}) => call(client.appLogs({
        params: { app },
        query: {
          ...(filter.since !== undefined ? { since: filter.since } : {}),
          ...(filter.level !== undefined ? { level: filter.level } : {}),
          ...(filter.search !== undefined && filter.search.trim() !== "" ? { search: filter.search.trim() } : {}),
          ...(filter.traceId !== undefined && filter.traceId.trim() !== "" ? { traceId: filter.traceId.trim() } : {}),
          ...(filter.limit !== undefined ? { limit: String(filter.limit) } : {}),
        },
      })),
      appErrors: (app, filter = {}) => call(client.appErrors({
        params: { app },
        query: {
          ...(filter.since !== undefined ? { since: filter.since } : {}),
          ...(filter.limit !== undefined ? { limit: String(filter.limit) } : {}),
        },
      })),
      appTrace: (app, traceId) => call(client.appTrace({ params: { app, traceId } })),
    });
  }));
}

/** Start the login: full-page redirect to the API's /auth/login (which 302s to the issuer). */
export const login = () => {
  globalThis.location.assign(`${API_ORIGIN}/auth/login`);
};

export const logout = async () => {
  await fetch(`${API_ORIGIN}/auth/logout`, { method: "POST", credentials: "include", redirect: "manual" });
  globalThis.location.assign("/");
};

/** The browser's auth boundary. Replaced in tests and non-browser hosts. */
export class ControlPlaneAuthBoundary extends Context.Service<ControlPlaneAuthBoundary, {
  readonly unauthenticated: (error: UnauthenticatedError) => Effect.Effect<void>;
}>()("@vibevarium/control-plane-web/ControlPlaneAuthBoundary") {
  static readonly layer = Layer.succeed(this, {
    unauthenticated: () => Effect.sync(login),
  });
}
