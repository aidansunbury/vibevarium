# Customizing your vibevarium

Everything here is config, not code — vibevarium is built around swappable
providers behind fixed interfaces. This is the reference for the knobs.

## The domain knob

One variable re-roots the whole instance:

```bash
VIBEVARIUM_DOMAIN=internal.yourcompany.com   # legacy alias: TERRARIUM_DOMAIN
```

Every hostname derives from it: `auth.$VIBEVARIUM_DOMAIN` (the OIDC issuer),
`api.$VIBEVARIUM_DOMAIN` (the control plane API), `platform.$VIBEVARIUM_DOMAIN`
(the control plane GUI), and every app at `<name>.$VIBEVARIUM_DOMAIN`. Change it
and re-run `pnpm --dir packages/infra deploy` — DNS, ALB host rules, CloudFront,
OIDC issuer, and app hostnames all follow.

## Auth providers

The auth boundary is **OIDC-only** — no vendor SDKs anywhere. Swapping the
identity provider is issuer + audience config:

```bash
# .env / Secrets Manager (legacy TERRARIUM_* aliases are also accepted)
VIBEVARIUM_AUTH_PROVIDER=casdoor        # or workos, or any OIDC issuer
VIBEVARIUM_ISSUER=https://auth.$VIBEVARIUM_DOMAIN/orgs/vibevarium
PLATFORM_OIDC_AUDIENCE=https://api.$VIBEVARIUM_DOMAIN/mcp
```

| Provider | Notes |
|---|---|
| **Casdoor** (default) | Self-hosted, Apache-2.0, supports RFC 7591 dynamic client registration — per-app OIDC clients are created with one DCR call. Runs beside the control plane in the same ECS Fargate cluster. |
| **WorkOS AuthKit** | Managed; set `WORKOS_CLIENT_ID` + `WORKOS_API_KEY` in Secrets Manager. Enable CIMD + DCR in the WorkOS dashboard. |
| **Keycloak / Authentik / your SSO** | Anything that speaks OIDC with DCR works; point `VIBEVARIUM_ISSUER` at it. |

The rule that makes this safe: **apps accept tokens by audience, and the
issuer is config** — so a provider swap touches nothing in app code.

## Secrets

All secrets live in **AWS Secrets Manager** under a prefix (default
`/vibevarium/prod/`), read at boot by the control plane's instance profile.
Zero secret env vars on the box.

### The naming convention

Secrets Manager names match the environment variables they populate:

```
/vibevarium/prod/<ENV_VAR_NAME>   # UPPER_SNAKE_CASE
```

`AWS_BOOT_SECRETS` in `packages/control-plane/src/secrets/boot.ts` is the
source-aware mapping from Secrets Manager names (relative to the prefix) to
runtime environment variables.

### What the control plane reads at boot

| SM name | Env var it fills | What it's for |
|---|---|---|
| `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` | Same names | The GitHub App that creates app repos |
| `CLOUDFLARE_API_TOKEN` | Same name | Deploying app Workers + DNS |
| `GUI_APP_ID` / `GUI_APP_SECRET` | Same names | The control plane GUI's own OIDC client |
| `SESSION_ENCRYPTION_KEY` | Same name | Stable AES-256-GCM key for GUI tokens and PKCE verifiers; also derives cookie-signing and lookup keys |
| `GITHUB_OAUTH_CLIENT_ID` / `GITHUB_OAUTH_CLIENT_SECRET` | Same names | The GitHub **connection** (below) |
| `LINEAR_OAUTH_CLIENT_ID` / `LINEAR_OAUTH_CLIENT_SECRET` | Same names | The Linear connection |
| `CONNECTIONS_TOKEN_ENCRYPTION_KEY` | Same name | AES-256-GCM key for provider tokens at rest |
| `DATABASE_URL` | Same name | The RDS `postgres://…` URL |
| `CASDOOR_ADMIN_PASSWORD` | (deploy-time) | Casdoor's bootstrap admin password |

### Adding a secret

1. Put it in SM under the prefix:
   `aws secretsmanager create-secret --name /vibevarium/prod/STRIPE_SECRET_KEY --secret-string …`
2. If it's **boot config**, add a row to `AWS_BOOT_SECRETS` in
   `packages/control-plane/src/secrets/boot.ts` and redeploy.
3. If it's an **integration or webhook token**, add a named reference to
   `secrets` in `packages/control-plane/src/config/connections.config.ts` and
   point the consumer at its stable slug. Values resolve on demand with a 60s
   cache; only the metadata change needs a redeploy.

Verify what's resolving (names only, never values):
`curl https://api.$VIBEVARIUM_DOMAIN/config-check`

## Connections

Connect a provider (GitHub, Linear, …) once; apps get per-app grants and the
control plane brokers tokens through one credential-holding proxy.

### Registering a provider's OAuth app

Create the OAuth app in the provider's dashboard with **one shared callback**:

```
https://api.$VIBEVARIUM_DOMAIN/connections/callback
```

- **GitHub**: Settings → Developer settings → OAuth Apps → New.
- **Linear**: Settings → API → OAuth applications → New. Scopes are
  comma-separated (`read,write`); identity is GraphQL.

Put the client id/secret in Secrets Manager (table above), then register the
provider in `packages/control-plane/src/config/connections.config.ts`. Presence
in the file enables it; there is no separate provider-enable environment list.
Providers with missing external values appear as **not configured** in the UI
and cannot start an OAuth flow; they do not prevent zero-infrastructure local
development from booting. `CONNECTIONS_TOKEN_ENCRYPTION_KEY` is required as soon
as any OAuth client credential resolves, and token writes are rejected without it.

### One validated connection catalog

The same TypeScript file declares OAuth providers, shared proxied secrets,
webhook sources, and app-to-webhook-delivery credential mappings. Effect Schema
validates its shape and every credential-slug reference before the server starts.

```ts
secrets: {
  "slack-oauth-client": { ref: "SLACK_OAUTH_CLIENT_SECRET" },
  "open-ai-api": { ref: "OPENAI_API_KEY" },
  "oauth-token-encryption": { ref: "CONNECTIONS_TOKEN_ENCRYPTION_KEY" },
  "github-webhook-ingress": { ref: "GITHUB_WEBHOOK_SECRET" },
},
oauthTokenEncryption: "oauth-token-encryption",
oauthProviders: {
  slack: {
    displayName: "Slack",
    logoUrl: "/provider-logos/slack.svg", // local GUI asset or remote URL
    authorizeUrl: "https://slack.com/oauth/v2/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.access",
    userinfoUrl: "https://slack.com/api/auth.test",
    apiBaseUrl: "https://slack.com/api",
    clientIdRef: "SLACK_OAUTH_CLIENT_ID",
    clientSecret: "slack-oauth-client",
    defaultScopes: ["channels:read"],
    responseMode: "query",
  },
},
proxiedSecrets: {
  openai: {
    displayName: "OpenAI",
    logoUrl: "https://example.com/openai.svg",
    baseUrl: "https://api.openai.com",
    secret: "open-ai-api",
    authHeader: "authorization_bearer",
  },
},
webhooks: {
  github: {
    displayName: "GitHub",
    logoUrl: "/provider-logos/github.svg",
    secret: "github-webhook-ingress",
    verification: "hmac-sha256",
    eventTypeHeader: "x-github-event",
  },
},
```

The config contains **references, never secret values**. Runtime DB records use
the stable object-key slugs for grants and subscriptions. Static definitions
cannot be created or changed through the UI/API; the Connections page manages
only OAuth connections, app grants, webhook subscriptions, and audit state.

Per-app Worker secrets are different: manage those from the app's own detail
page under **Access**. There is no global platform-secret UI or API.

## Theming

The design system is **botanical print** — Fraunces serif display over Source
Sans 3, in a light/dark palette pair (**Vellum** / **Graphite**), WCAG-audited
to AA/AAA. The spec: [assets/branding/BRAND.md](../assets/branding/BRAND.md).

- **Design tokens**: `packages/ui/src/styles/globals.css` (CSS custom
  properties; the landing page inlines the same tokens to stay self-contained).
- **Components**: `@vibevarium/ui` — shadcn + Base UI, Tailwind v4.
- **The mark**: `assets/branding/logo.svg` — also as `Logo` / `LogoLockup`
  components in `@vibevarium/ui`.

To re-skin your instance, edit the token values in `globals.css`; every app and
the control-plane GUI picks them up from the same source.

## The CLI

```bash
vibevarium grow my-app     # scaffold a new app
vibevarium ls              # what's growing
```

The CLI composes each app's own CLI (and dynamically imports MCP tool schemas)
so humans and agents share one interface. Rename the binary with
`VIBEVARIUM_CLI_NAME` (or legacy `TERRARIUM_CLI_NAME`) if `vibevarium` collides
with something on your PATH.

## Templates

Every app grows from `templates/app/` (a standalone single-package project
excluded from the root pnpm workspace): an Effect UI SPA + typed Effect backend
on Cloudflare Worker + D1. Templates vary the **starting
shape**, never the contract — a domain package, an Api declaration, auth
middleware, a deploy stack. Options are feature flags inside a template, not
new templates. Set `VIBEVARIUM_FEATURES=r2` (or legacy `TERRARIUM_FEATURES=r2`)
on the control plane to offer per-app R2 buckets in the provisioning wizard. Selected apps get a private R2 bucket
and a read/write Worker binding named `Bucket`; Cloudflare R2 must also
be activated on the account. To change what "a new app" means for your org,
fork the template.
