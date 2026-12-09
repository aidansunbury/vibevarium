import { bigint, boolean, index, integer, jsonb, pgTable, primaryKey, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type * as McpSchema from "effect/ai/McpSchema";

export type AppStatus = "unknown" | "up" | "down";

export interface AppSettings {
  /** Opt-in automatic PR preview deploys via GitHub webhook (default false). */
  readonly autoPreviewDeploys?: boolean;
  /** Automatic production deploys on push to the default branch via GitHub webhook (default true). */
  readonly autoPushDeploys?: boolean;
}

export const apps = pgTable("registry_apps", {
  name: text("name").primaryKey(),
  url: text("url").notNull(),
  status: text("status").$type<AppStatus>().notNull().default("unknown"),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: "string" }),
  lastCheckedAt: timestamp("last_checked_at", { withTimezone: true, mode: "string" }),
  lastError: text("last_error"),
  /** The app's OIDC client id (set at scaffold via Casdoor DCR; deleted on teardown). */
  oidcClientId: text("oidc_client_id"),
  m2mClientId: text("m2m_client_id").unique(),
  /** Preview lineage: set on preview apps, the parent app name. Null on prod apps. */
  previewOf: text("preview_of"),
  /** The PR number this preview tracks (previews only). */
  previewPr: text("preview_pr"),
  /** Source repository URL (set at scaffold time). */
  repoUrl: text("repo_url"),
  /** Provisioned Cloudflare resource identifiers (for granular IAM sync & cleanup). */
  d1DatabaseId: text("d1_database_id"),
  r2BucketName: text("r2_bucket_name"),
  cfWorkerTag: text("cf_worker_tag"),
  cfResourceGroupId: text("cf_resource_group_id"),
  cfUserGroupId: text("cf_user_group_id"),
  /** Per-app configurable settings (e.g. opt-in auto preview deploys). */
  settings: jsonb("settings").$type<AppSettings>().notNull().default({}),
  /** Generation counter for HMAC-derived per-app OTLP ingest tokens (starts at 1; bump to rotate). */
  telemetryKeyVersion: integer("telemetry_key_version").notNull().default(1),
  /** Scraped site metadata & cached favicon for the app gallery. */
  displayTitle: text("display_title"),
  description: text("description"),
  iconData: text("icon_data"),
  iconContentType: text("icon_content_type"),
  iconHash: text("icon_hash"),
  iconSourceUrl: text("icon_source_url"),
  metadataScrapedAt: timestamp("metadata_scraped_at", { withTimezone: true, mode: "string" }),
});

export const appOidcRegistrations = pgTable("app_oidc_registrations", {
  app: text("app").primaryKey().references(() => apps.name, { onDelete: "cascade" }),
  accessToken: text("access_token").notNull(),
});

/**
 * Per-app encrypted deploy state for stateless GitHub Actions runners:
 * - OIDC/M2M client secrets (re-passed on redeploys so Worker bindings stay intact)
 * - `.alchemy/state/` snapshot (so stateless runners update existing Workers/D1)
 */
export const appDeployState = pgTable("app_deploy_state", {
  app: text("app").primaryKey().references(() => apps.name, { onDelete: "cascade" }),
  oidcClientSecretEncrypted: text("oidc_client_secret_encrypted"),
  m2mClientSecretEncrypted: text("m2m_client_secret_encrypted"),
  alchemyStateEncrypted: text("alchemy_state_encrypted"),
  r2Enabled: boolean("r2_enabled").notNull().default(false),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

export const directoryTools = pgTable(
  "directory_tools",
  {
    appName: text("app_name")
      .notNull()
      .references(() => apps.name, { onDelete: "cascade" }),
    remoteName: text("remote_name").notNull(),
    gatewayName: text("gateway_name").notNull(),
    descriptor: jsonb("descriptor").$type<McpSchema.Tool>().notNull(),
    discoveredAt: timestamp("discovered_at", { withTimezone: true, mode: "string" }).notNull(),
    stale: boolean("stale").notNull().default(false),
  },
  (table) => [
    primaryKey({ columns: [table.appName, table.remoteName] }),
    unique("directory_tools_gateway_name_unique").on(table.gatewayName),
  ],
);

export const integrations = pgTable("integrations", {
  name: text("name").primaryKey(),
  baseUrl: text("base_url").notNull(),
  tokenEnv: text("token_env").notNull(),
  // authorization_bearer | authorization | x-api-key | none
  authHeader: text("auth_header").notNull().default("authorization_bearer"),
  timeoutMs: text("timeout_ms").notNull().default("10000"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

export const integrationGrants = pgTable(
  "integration_grants",
  {
    app: text("app").notNull(),
    integration: text("integration").notNull().references(() => integrations.name, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.app, table.integration] })],
);

export const proxyAudit = pgTable("proxy_audit", {
  id: text("id").primaryKey(),
  at: timestamp("at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  callerKind: text("caller_kind").notNull(), // user | app
  caller: text("caller").notNull(),
  app: text("app").notNull(),
  integration: text("integration").notNull(),
  method: text("method").notNull(),
  path: text("path").notNull(),
  status: text("status").notNull(),
  durationMs: text("duration_ms").notNull(),
});

// --- Connections (docs/connections.md): user ↔ provider credentials + app grants ---
// Provider OAuth client secrets are NEVER stored here — only a reference the
// SecretsProvider resolves (env var name locally, SM secret name in prod).

export const oauthProviders = pgTable("oauth_providers", {
  name: text("name").primaryKey(),
  displayName: text("display_name").notNull(),
  authorizeUrl: text("authorize_url").notNull(),
  tokenUrl: text("token_url").notNull(),
  userinfoUrl: text("userinfo_url").notNull(),
  apiBaseUrl: text("api_base_url").notNull(),
  clientIdRef: text("client_id_ref").notNull(),
  clientSecretRef: text("client_secret_ref").notNull(),
  defaultScopes: text("default_scopes").notNull(),
  responseMode: text("response_mode").notNull().default("query"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

export const connections = pgTable(
  "connections",
  {
    id: uuid("id").primaryKey(),
    userSub: text("user_sub").notNull(),
    provider: text("provider").notNull().references(() => oauthProviders.name, { onDelete: "cascade" }),
    providerAccountSub: text("provider_account_sub").notNull(),
    providerAccountLabel: text("provider_account_label").notNull(),
    accessToken: text("access_token").notNull(),
    refreshToken: text("refresh_token"),
    grantedScopes: text("granted_scopes").notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }),
    status: text("status").notNull().default("active"), // active | revoked | requires_reauth
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("connections_user_provider_unique").on(table.userSub, table.provider),
    index("connections_provider_status_idx").on(table.provider, table.status),
  ],
);

export type GrantAccessMode = "read-only" | "full";

export interface RequestedProviderAccess {
  readonly provider: string;
  readonly access: GrantAccessMode;
}

export const grantRequests = pgTable(
  "grant_requests",
  {
    id: uuid("id").primaryKey(),
    appId: text("app_id").notNull(),
    requests: jsonb("requests").$type<ReadonlyArray<RequestedProviderAccess>>().notNull(),
    redirectUri: text("redirect_uri"),
    state: text("state"),
    csrfToken: text("csrf_token").notNull(),
    status: text("status").notNull().default("pending"), // pending | approved | denied
    decidedBy: text("decided_by"),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [
    index("grant_requests_app_status_idx").on(table.appId, table.status),
    index("grant_requests_expiry_idx").on(table.expiresAt),
  ],
);

export const connectionGrants = pgTable(
  "connection_grants",
  {
    id: uuid("id").primaryKey(),
    appId: text("app_id").notNull(),
    provider: text("provider").notNull().references(() => oauthProviders.name, { onDelete: "cascade" }),
    connectionId: uuid("connection_id").references(() => connections.id, { onDelete: "cascade" }),
    grantRequestId: uuid("grant_request_id").references(() => grantRequests.id, { onDelete: "set null" }),
    ownerSub: text("owner_sub"),
    access: text("access").$type<GrantAccessMode>().notNull().default("full"),
    scopes: text("scopes").notNull().default(""),
    status: text("status").notNull().default("pending"), // pending | approved | revoked
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    approvedAt: timestamp("approved_at", { withTimezone: true, mode: "string" }),
  },
  (table) => [
    index("connection_grants_app_provider_status_idx").on(table.appId, table.provider, table.status),
    index("connection_grants_connection_status_idx").on(table.connectionId, table.status),
  ],
);

export const oauthSessions = pgTable(
  "oauth_sessions",
  {
    state: text("state").primaryKey(),
    userSub: text("user_sub").notNull(),
    provider: text("provider").notNull().references(() => oauthProviders.name, { onDelete: "cascade" }),
    pkceVerifier: text("pkce_verifier").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    requestedScopes: text("requested_scopes").notNull(),
    returnTo: text("return_to"),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [index("oauth_sessions_expiry_idx").on(table.expiresAt)],
);

export type OAuthProviderRow = typeof oauthProviders.$inferSelect;
export type ConnectionRow = typeof connections.$inferSelect;
export type GrantRequestRow = typeof grantRequests.$inferSelect;
export type ConnectionGrantRow = typeof connectionGrants.$inferSelect;
export type OAuthSessionRow = typeof oauthSessions.$inferSelect;

// --- Control-plane GUI auth ---------------------------------------------------
// Opaque browser cookies reference these durable rows by HMAC. Credentials and
// PKCE verifiers are AES-256-GCM encrypted before they reach the database.

export const sessions = pgTable(
  "sessions",
  {
    idHash: text("id_hash").primaryKey(),
    userSub: text("user_sub").notNull(),
    userName: text("user_name").notNull(),
    accessTokenEncrypted: text("access_token_encrypted").notNull(),
    idTokenEncrypted: text("id_token_encrypted").notNull(),
    refreshTokenEncrypted: text("refresh_token_encrypted"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true, mode: "string" }).notNull(),
    sessionExpiresAt: timestamp("session_expires_at", { withTimezone: true, mode: "string" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [
    index("sessions_expiry_idx").on(table.sessionExpiresAt),
    index("sessions_user_sub_idx").on(table.userSub),
  ],
);

export const sessionTransactions = pgTable(
  "session_transactions",
  {
    idHash: text("id_hash").primaryKey(),
    pkceVerifierEncrypted: text("pkce_verifier_encrypted").notNull(),
    stateHash: text("state_hash").notNull(),
    returnTo: text("return_to"),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [index("session_transactions_expiry_idx").on(table.expiresAt)],
);

export type SessionRow = typeof sessions.$inferSelect;
export type SessionTransactionRow = typeof sessionTransactions.$inferSelect;

// --- Jobs (docs/internal/jobs.md): the unified durable-async primitive ---------------
// One jobs row = one unit of durable background work (provision an app,
// deliver a webhook). The JobRunner drains due rows and dispatches on `kind`;
// a job's payload carries its input, and its job_steps rows checkpoint each
// step so a fresh process resumes where a dead one left off (survives redeploy).

export type JobStatus = "pending" | "running" | "succeeded" | "failed" | "dead";

export const jobs = pgTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    /** Discriminator the JobRunner routes on: "provision" | "deliver_webhook" | ... */
    kind: text("kind").notNull(),
    /** Human label (e.g. the app name) for history/CLI display. */
    name: text("name").notNull(),
    /** The job's input. For deliver_webhook: the envelope + target + signing ref. */
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").$type<JobStatus>().notNull().default("pending"),
    attempts: text("attempts").notNull().default("0"),
    /** When the job next becomes due — the scheduling + backoff column. */
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    /** Set at completion: the job's final output (provision result, delivery response). */
    result: jsonb("result").$type<Record<string, unknown>>(),
    /** Last failure detail (terminal or most-recent transient). */
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [
    index("jobs_drain_idx").on(table.status, table.nextAttemptAt),
    index("jobs_kind_idx").on(table.kind),
    index("jobs_name_idx").on(table.name),
  ],
);

export type JobStepState = "pending" | "running" | "done" | "failed" | "skipped";

/** One step in a multi-step job (provisioning's repo→oidc→deploy→…; a single-step job has one row). */
export const jobSteps = pgTable(
  "job_steps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    jobId: text("job_id").notNull().references(() => jobs.id, { onDelete: "cascade" }),
    /** Stable step id within the job ("repo" | "oidc" | "deploy" | "post" | ...). */
    stepId: text("step_id").notNull(),
    label: text("label").notNull(),
    /** Order within the job — the runner resumes at the first non-done step. */
    ordinal: text("ordinal").notNull(),
    state: text("state").$type<JobStepState>().notNull().default("pending"),
    /** What the step produced / its failure detail (deploy URL, webhook response status). */
    detail: text("detail"),
    attempt: text("attempt").notNull().default("0"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [index("job_steps_job_idx").on(table.jobId)],
);

export type JobRow = typeof jobs.$inferSelect;
export type JobStepRow = typeof jobSteps.$inferSelect;

// --- App ACLs (docs/previews-and-acl.md Part 2) ----------------------------
// The control plane OWNS the ACL policy as Tier 1/2 facts keyed by `sub`;
// enforcement at request time belongs to the app/router/gateway (each block
// authorizes itself). `source` makes the model sync-ready: a future external
// directory (Okta groups/SCIM) writes source='external' rows and never fights
// manual 'local' grants.

export type AppVisibility = "internal" | "restricted";
export type AclRole = "admin" | "member";
export type AclSource = "local" | "external";

export const appAcl = pgTable("app_acl", {
  app: text("app").primaryKey().references(() => apps.name, { onDelete: "cascade" }),
  visibility: text("visibility").$type<AppVisibility>().notNull().default("internal"),
  /** The creator's sub — the immutable admin seed from provision time. */
  createdBy: text("created_by"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

export const appAclMembers = pgTable(
  "app_acl_members",
  {
    app: text("app")
      .notNull()
      .references(() => apps.name, { onDelete: "cascade" }),
    userSub: text("user_sub").notNull(),
    role: text("role").$type<AclRole>().notNull(),
    /** 'local' = manual grant via the GUI/API; 'external' = synced from a directory (Okta/SCIM later). */
    source: text("source").$type<AclSource>().notNull().default("local"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.app, table.userSub] })],
);

export const platformRoles = pgTable("platform_roles", {
  userSub: text("user_sub").primaryKey(),
  /** Platform-wide role. 'superadmin' bypasses every ACL check + gates sensitive platform ops. */
  role: text("role").$type<"superadmin">().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

/** Durable record of users who have signed into the platform. */
export const platformUsers = pgTable("platform_users", {
  sub: text("sub").primaryKey(),
  name: text("name"),
  email: text("email"),
  /** User- or admin-provided GitHub handle for per-app repository access sync. */
  githubUsername: text("github_username"),
  /** Optional Cloudflare account email override (defaults to OIDC `email` when null). */
  cloudflareEmail: text("cloudflare_email"),
  firstSeenAt: timestamp("first_seen_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

export type AppAclRow = typeof appAcl.$inferSelect;
export type AppAclMemberRow = typeof appAclMembers.$inferSelect;
export type PlatformRoleRow = typeof platformRoles.$inferSelect;
export type PlatformUserRow = typeof platformUsers.$inferSelect;

// --- Events (docs/internal/events.md): provider webhook sources + per-app subscriptions ---
// The control plane owns a central ingress per source; providers POST their
// firehose there once, and the dispatcher fans each event out to every
// subscription whose structured match fits. Source secrets are NEVER stored
// here — only a reference the SecretsProvider resolves (same seam as OAuth
// providers / integration tokens).

/**
 * Payload predicate (Layer 2 filtering): an allowlisted predicate ANDed
 * against the event's indexable metadata + payload. `path` is a dotted string
 * (into the payload); ops are deliberately non-Turing-complete.
 */
export interface EventFilterClause {
  readonly path: string;
  readonly op: "eq" | "neq" | "prefix" | "in" | "exists";
  readonly value?: unknown;
}

export const webhookSources = pgTable("webhook_sources", {
  name: text("name").primaryKey(), // e.g. "github", "stripe"
  displayName: text("display_name").notNull(),
  /** SecretsProvider reference for the ingress verification secret (env var name locally, SM name in prod). */
  secretRef: text("secret_ref").notNull(),
  /** Verification scheme the ingress applies to incoming POSTs. */
  verification: text("verification").notNull().default("hmac-sha256"), // hmac-sha256 | bearer | none
  /** Header carrying the provider event type (e.g. X-GitHub-Event, Stripe passes it in the body). */
  eventTypeHeader: text("event_type_header"),
  enabled: boolean("enabled").notNull().default(true),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

export const eventSubscriptions = pgTable(
  "event_subscriptions",
  {
    id: uuid("id").primaryKey(),
    app: text("app").notNull().references(() => apps.name, { onDelete: "cascade" }),
    source: text("source").notNull().references(() => webhookSources.name, { onDelete: "cascade" }),
    /** Provider event types to receive (["push", "check_suite"]); empty = all types from the source. */
    eventTypes: jsonb("event_types").$type<ReadonlyArray<string>>().notNull().default([]),
    /** Structured narrowing (Layer 1): repos/accounts the subscription is scoped to; empty = all. */
    scopes: jsonb("scopes").$type<ReadonlyArray<string>>().notNull().default([]),
    /** Optional payload predicate (Layer 2); null = no payload filtering. */
    filter: jsonb("filter").$type<ReadonlyArray<EventFilterClause>>(),
    status: text("status").notNull().default("active"), // active | paused
    /** SecretsProvider reference for this app's delivery-signing secret (set at provisioning/scaffold). */
    deliverySecretRef: text("delivery_secret_ref"),
    /** Per-subscription retry overrides; null = platform default (env). */
    maxAttempts: text("max_attempts"),
    retrySchedule: text("retry_schedule"),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [
    index("event_subscriptions_source_idx").on(table.source, table.status),
    index("event_subscriptions_app_idx").on(table.app),
  ],
);

// NOTE: webhook DELIVERY rows are not a separate table. Each fan-out delivery
// is a `jobs` row (kind = "deliver_webhook") whose payload carries the envelope
// + target app + signing-secret reference; the JobRunner drains and signs it.
// This keeps the delivery outbox and provisioning on one durable-async engine.

export type WebhookSourceRow = typeof webhookSources.$inferSelect;
export type EventSubscriptionRow = typeof eventSubscriptions.$inferSelect;

// --- Edge Gateway Public Paths, Opt-in App RBAC, Service Accounts, API Keys & MCP OAuth Broker ---

export type PublicPathMethod = "*" | "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Platform-managed unauthenticated route exceptions evaluated at the Edge Gateway. */
export const appPublicPaths = pgTable(
  "app_public_paths",
  {
    id: text("id").primaryKey(),
    app: text("app").notNull().references(() => apps.name, { onDelete: "cascade" }),
    method: text("method").$type<PublicPathMethod>().notNull().default("*"),
    /** Exact path ("/webhook") or prefix wildcard ("/public/*"). */
    pathPattern: text("path_pattern").notNull(),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [index("app_public_paths_app_idx").on(table.app)],
);

export interface AppAuthzManifestData {
  readonly roles: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly defaultInternalRole?: string | null | undefined;
  readonly platformRoleMap?: {
    readonly admin?: string | undefined;
    readonly member?: string | undefined;
  } | undefined;
}

/** Opt-in app-defined RBAC role/permission manifest discovered from `GET /_vibevarium/authz`. */
export const appAuthzManifests = pgTable("app_authz_manifests", {
  app: text("app").primaryKey().references(() => apps.name, { onDelete: "cascade" }),
  roles: jsonb("roles").$type<Readonly<Record<string, ReadonlyArray<string>>>>().notNull().default({}),
  defaultInternalRole: text("default_internal_role"),
  platformRoleMap: jsonb("platform_role_map")
    .$type<{ readonly admin?: string | undefined; readonly member?: string | undefined }>()
    .notNull()
    .default({}),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

/** Per-app custom RBAC role assignments for humans and service accounts (`svc:<slug>`). */
export const appRoleAssignments = pgTable(
  "app_role_assignments",
  {
    app: text("app").notNull().references(() => apps.name, { onDelete: "cascade" }),
    principalSub: text("principal_sub").notNull(),
    role: text("role").notNull(),
    source: text("source").$type<AclSource>().notNull().default("local"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.app, table.principalSub, table.role] })],
);

/**
 * Unified service accounts (deny-by-default across all apps).
 * - `ownerApp !== null`: created/managed by that app's admins, cascades on app delete.
 * - `ownerApp === null`: platform/cross-app service account managed by superadmins.
 */
export const serviceAccounts = pgTable(
  "service_accounts",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    ownerApp: text("owner_app").references(() => apps.name, { onDelete: "cascade" }),
    createdBy: text("created_by"),
    disabledAt: timestamp("disabled_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [index("service_accounts_owner_app_idx").on(table.ownerApp)],
);

export type ApiKeyPrincipalType = "user" | "service";
export type AppScopeMode = "all" | "selected";

/** Unified API keys (`vv_sk_*` for service accounts, `vv_pat_*` for human PATs). SHA-256 hash only. */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    principalType: text("principal_type").$type<ApiKeyPrincipalType>().notNull(),
    principalSub: text("principal_sub").notNull(),
    name: text("name").notNull(),
    prefix: text("prefix").notNull(),
    keyHash: text("key_hash").notNull().unique(),
    appScopeMode: text("app_scope_mode").$type<AppScopeMode>().notNull().default("all"),
    allowedApps: jsonb("allowed_apps").$type<ReadonlyArray<string>>().notNull().default([]),
    permissionCaps: jsonb("permission_caps").$type<ReadonlyArray<string> | null>(),
    /** App-scoped arbitrary permission caps (`{ [appName]: string[] }`) so overlapping scope names across apps never collide. */
    appPermissionCaps: jsonb("app_permission_caps").$type<Readonly<Record<string, ReadonlyArray<string>>> | null>(),
    /** Whether a human PAT may call control-plane management REST APIs and `control_*` MCP tools (never true for app-selected PATs or service keys). */
    allowControlPlane: boolean("allow_control_plane").notNull().default(false),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "string" }),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: "string" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
  },
  (table) => [index("api_keys_principal_idx").on(table.principalType, table.principalSub)],
);

/** RFC 7591 dynamically registered MCP OAuth 2.1 clients. */
export const oauthClients = pgTable("oauth_clients", {
  clientId: text("client_id").primaryKey(),
  clientName: text("client_name").notNull(),
  redirectUris: jsonb("redirect_uris").$type<ReadonlyArray<string>>().notNull().default([]),
  tokenEndpointAuthMethod: text("token_endpoint_auth_method").notNull().default("none"),
  clientSecretHash: text("client_secret_hash"),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
});

/** Per-user revocable & editable MCP OAuth grants (all apps vs selected apps + control_* toggle). */
export const oauthGrants = pgTable(
  "oauth_grants",
  {
    id: text("id").primaryKey(),
    userSub: text("user_sub").notNull(),
    userName: text("user_name"),
    clientId: text("client_id").notNull().references(() => oauthClients.clientId, { onDelete: "cascade" }),
    appScopeMode: text("app_scope_mode").$type<AppScopeMode>().notNull().default("all"),
    allowedApps: jsonb("allowed_apps").$type<ReadonlyArray<string>>().notNull().default([]),
    allowControlTools: boolean("allow_control_tools").notNull().default(false),
    permissionCaps: jsonb("permission_caps").$type<ReadonlyArray<string> | null>(),
    refreshTokenHash: text("refresh_token_hash").unique(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "string" }),
  },
  (table) => [index("oauth_grants_user_idx").on(table.userSub)],
);

/** Short-lived PKCE S256 authorization codes for the MCP OAuth 2.1 Broker. */
export const oauthAuthCodes = pgTable("oauth_auth_codes", {
  codeHash: text("code_hash").primaryKey(),
  grantId: text("grant_id").notNull().references(() => oauthGrants.id, { onDelete: "cascade" }),
  clientId: text("client_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  resource: text("resource").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }).notNull(),
  consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "string" }),
});

export type AppPublicPathRow = typeof appPublicPaths.$inferSelect;
export type AppAuthzManifestRow = typeof appAuthzManifests.$inferSelect;
export type AppRoleAssignmentRow = typeof appRoleAssignments.$inferSelect;
export type ServiceAccountRow = typeof serviceAccounts.$inferSelect;
export type ApiKeyRow = typeof apiKeys.$inferSelect;
export type OAuthClientRow = typeof oauthClients.$inferSelect;
export type OAuthGrantRow = typeof oauthGrants.$inferSelect;
export type OAuthAuthCodeRow = typeof oauthAuthCodes.$inferSelect;

export type AppRow = typeof apps.$inferSelect;
export type DirectoryToolRow = typeof directoryTools.$inferSelect;
export type IntegrationRow = typeof integrations.$inferSelect;
export type IntegrationGrantRow = typeof integrationGrants.$inferSelect;
export type ProxyAuditRow = typeof proxyAudit.$inferSelect;
