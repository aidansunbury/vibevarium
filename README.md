<p align="center">
  <img src="assets/branding/logo.svg" alt="the vibevarium mark — a glass vibevarium with a code-bracket sprout" width="96" height="96" />
</p>

<h1 align="center">vibevarium</h1>

<p align="center">
  <em>the self-hostable home for your internal apps.</em>
</p>

<p align="center">
  Open-source infrastructure you run yourself — not a hosted product.<br/>
  Every app gets its own repo, its own isolated edge deploy, and edge-enforced auth,<br/>
  all raised from one control plane in <em>your</em> cloud. Your garden, your rules.
</p>

<p align="center">
  <a href="./docs/setup.md"><strong>Self-hosting guide</strong></a> ·
  <a href="./docs/deployment.md">Deployment</a> ·
  <a href="./docs/customization.md">Customization</a> ·
  <a href="./docs/observability.md">Observability</a> ·
  <a href="https://vibevarium.com">vibevarium.com</a>
</p>

---

## Demo

[![Watch the Vibevarium demo](https://img.youtube.com/vi/zJ6LSV3MbGc/maxresdefault.jpg)](https://youtu.be/zJ6LSV3MbGc)

[Watch the demo on YouTube →](https://youtu.be/zJ6LSV3MbGc)

---

## What grows here

One command (`vibevarium control provision <name>`), an MCP tool call
(`control_provision_app`), or the 3-step scaffold wizard in the control plane
grows a new app end-to-end via a durable job: GitHub repo in your org,
Cloudflare Worker in a Workers for Platforms dispatch namespace + D1 database
(+ optional R2 bucket), wildcard edge routing (`<name>.$VIBEVARIUM_DOMAIN`),
GitHub Actions CI/CD with automatic PR preview environments, built-in
OpenTelemetry observability, and automatic MCP tool discovery.

Every app grows from the standalone single-package `templates/app/` starter — an
Effect UI SPA (Vite + Tailwind v4) + Effect-native Cloudflare Worker + `/mcp`
endpoint — so the contract never varies, only the starting shape.

- **Control plane** (`platform.$VIBEVARIUM_DOMAIN` + `api.$VIBEVARIUM_DOMAIN`) —
  Effect UI SPA on S3 + CloudFront backed by an ECS Fargate + RDS Postgres API.
  Browse the app gallery, provision or tear down apps via durable jobs, track
  deploy history and PR previews (with sticky PR comments and auto-teardown on
  close), manage per-app access and Worker secrets, and inspect live logs and
  traces.
- **Edge auth, ACLs & credentials** — A Cloudflare Workers for Platforms Dynamic
  Dispatch Worker (`packages/edge-gateway`) enforces auth and coarse ACLs on
  `*.$VIBEVARIUM_DOMAIN/*` *before* requests ever reach an app Worker or static
  asset (unless explicitly matched by `publicPaths`). Upstream login is
  OIDC-only (self-hosted Casdoor by default, or WorkOS / Keycloak / your SSO via
  config). Supports `internal` vs `restricted` app visibility, custom app RBAC
  roles, GitHub/Cloudflare collaborator access sync, Personal Access Tokens
  (`vv_pat_*`), and app/platform Service Accounts & API keys (`vv_sk_*`).
- **Meta-MCP gateway** (`https://api.$VIBEVARIUM_DOMAIN/mcp`) — First-class
  OAuth 2.1-protected MCP server with a unified consent screen where users
  choose app scope (`all` vs `selected`), whether to allow `control_*` platform
  tools, and optional permission caps. Aggregates every app's MCP tools and
  control-plane operations behind one endpoint for Claude Code, Cursor, and
  other MCP clients.
- **Dynamic CLI** (`vibevarium`) — Standalone macOS/Linux binary with in-place
  `vibevarium upgrade`. Fetches your ACL-filtered apps and MCP tool schemas from
  `GET /directory` (no app code bundled), exposes each app's tools as
  `vibevarium <app> <tool>` subcommands, and includes the `vibevarium control`
  subtree (`provision`, `apps`, `previews`, `acl`, `secrets`, `credentials`,
  `integrations`, `events`, `logs`, `errors`, `trace`).
- **Connections, shared secrets & webhooks** — One validated TypeScript catalog
  (`packages/control-plane/src/config/connections.config.ts`) declaring per-user
  OAuth connections (GitHub, Linear, …), proxied company-shared secrets (e.g.
  AWS Bedrock / LLM API keys via M2M credentials), and HMAC-SHA256-verified
  inbound webhooks — with per-app grants, cascading revocation, and audit logs.
- **Observability** — Every provisioned app automatically receives a write-only
  HMAC OTLP ingest token and exports structured logs, errors, and traces through
  the control-plane relay to Axiom (reference provider) or any OTLP backend.
  Queryable in the GUI, CLI (`vibevarium control logs|errors|trace`), and
  meta-MCP with per-app ACL enforcement — no observability credentials needed in
  app repos or agent contexts.

## Run your own

There is no vibevarium cloud. The software is the product: fork the repo, bring
your own AWS + Cloudflare + GitHub, and deploy.

### Try it locally (zero infrastructure)

```bash
git clone https://github.com/aidansunbury/vibevarium.git
cd vibevarium
pnpm install
pnpm dev
```

`pnpm dev` boots the full local stack with no cloud accounts: worktree-scoped
[Portless](https://portless.sh/) `.localhost` URLs, embedded PGlite Postgres, a
local dev OIDC issuer with a 1-click persona picker, a fake OAuth provider,
in-memory OpenTelemetry, and a sample `tickets` app automatically discovered by
the gateway.

### Install the CLI & connect MCP

```bash
# Install the standalone vibevarium CLI (macOS arm64/x64, Linux x64)
curl -fsSL https://github.com/aidansunbury/vibevarium/releases/latest/download/install.sh | sh
vibevarium login
vibevarium apps

# Connect Claude Code to your instance's meta-MCP gateway
claude mcp add --transport http vibevarium https://api.$VIBEVARIUM_DOMAIN/mcp
```

### Guides

- **[docs/setup.md](./docs/setup.md)** — local dev (zero-infrastructure,
  emulators prove every flow) and AWS production (ECS Fargate + RDS +
  CloudFront + Secrets Manager + Cloudflare Workers for Platforms via Alchemy).
- **[docs/deployment.md](./docs/deployment.md)** — production stack layout,
  CI/CD, GitHub Actions app & PR preview deploys, durable sessions, and database
  rotation.
- **[docs/customization.md](./docs/customization.md)** — the `VIBEVARIUM_DOMAIN`
  knob, auth-provider swaps, connections catalog, secrets, theming, and
  templates.
- **[docs/observability.md](./docs/observability.md)** — OpenTelemetry ingest
  relay, Axiom setup, ACL-gated logs/errors/traces via CLI & MCP, and custom
  telemetry providers.

## Brand

The design system is **botanical print**: a field guide to your garden.
Fraunces serif display over Source Sans 3 and IBM Plex Mono, squared letterpress
edges, hairline + double rules, laid-paper grain — in the **Vellum** (light) /
**Graphite** (dark) palette pair, WCAG-audited to AA/AAA.

Components live in `@vibevarium/ui` (Effect UI + Tailwind v4), including the
`Logo` / `LogoLockup` glass apothecary jar mark with `</>` sprout leaves — see
[assets/branding/logo.svg](./assets/branding/logo.svg) and the brand notes in
[assets/branding/BRAND.md](./assets/branding/BRAND.md).

## Layout

```
apps/
  landing/             vibevarium.com landing page (prerendered Effect UI on Cloudflare Workers)
templates/
  app/                 standalone single-package starter seed every app grows from
packages/
  control-plane/       API, provisioning jobs, ACLs, meta-MCP gateway, OAuth broker, connections, OTel relay
    web/               control-plane GUI (Effect UI SPA, deployed to S3 + CloudFront)
  edge-gateway/        Cloudflare Workers for Platforms dynamic dispatch worker (edge access barrier)
  cli/                 the vibevarium binary (dynamic MCP-driven CLI + control subtree)
  infra/               AWS ECS Fargate + RDS + CloudFront + Cloudflare WfP stack (Alchemy)
  auth/                OIDC auth & JWT verification middleware
  ui/                  design system (Effect UI + Tailwind v4 botanical-print theme & components)
  template/            local Node test/dev fixture app (used by pnpm dev & integration tests)
  dev-issuer/          local fake Casdoor OIDC issuer for zero-infra development
  fake-oauth/          local fake OAuth provider for testing connection flows
  video/               Remotion promo video
docs/                  public guides (setup, deployment, customization, observability)
docs/internal/         working notes (git-ignored — stays local, not public)
assets/branding/       brand notes + logo mark (tracked, public)
```
