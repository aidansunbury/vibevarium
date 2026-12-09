# Setting up your own vibevarium

vibevarium is **self-hosted** — there is no hosted service to sign up for. This
guide takes you from a fork to a running instance: a control plane on your own
infrastructure, an auth server you own, and your first app grown end-to-end.

There are two ways to run it, depending on what you're doing:

| Path | What it's for | What you need |
|---|---|---|
| **Local dev** | Hacking on vibevarium itself, trying the flows | Just this repo + Node |
| **AWS production** | A real instance for your company (ECS Fargate + RDS + CloudFront + Cloudflare Workers for Platforms) | AWS + Cloudflare + GitHub + a domain |

If you're evaluating, start with **local dev** — it's zero-infrastructure and
proves every flow (auth, scaffold, connections, the proxy) with emulators.

---

## Path 1 — Local dev

Everything runs on your machine with embedded databases and a dev OIDC issuer.
No cloud accounts needed.

### Prerequisites

- Node.js ≥ 22 (the repo uses `--experimental-strip-types`)
- pnpm 10 (`npm i -g pnpm` or `mise use pnpm@10.28.2`)

### Run it

```bash
git clone https://github.com/<you>/vibevarium.git
cd vibevarium
pnpm install
pnpm dev
```

That boots the full local stack with zero cloud accounts:

- **Vite HMR GUI + proxied control-plane API** at a worktree-scoped [Portless](https://portless.sh/) `.localhost` URL (for example `http://<branch>.vibevarium.localhost:1355`, or `https://<branch>.vibevarium.localhost` when the Portless HTTPS proxy is running)
- **PGlite** (embedded Postgres) for state — zero setup, isolated per worktree in `packages/control-plane/.data/dev-control-plane`
- A **local dev OIDC issuer** (fake Casdoor) at `<branch>.auth.vibevarium.localhost` that mints real RS256 JWTs and renders a 1-click persona picker (Super admin, Member, External, or custom user) on login
- A sample **template app** (`tickets`) automatically registered and discovered by the gateway
- In-memory **OpenTelemetry** (`TELEMETRY_PROVIDER=memory`) and auto-generated per-worktree local encryption keys in `.data/dev-secrets.json`

Set `PORTLESS=0` to bypass Portless and bind directly on ephemeral `127.0.0.1` ports.

### Prove the flows

```bash
# The meta-OAuth flow, end-to-end against the fake provider:
pnpm --dir packages/control-plane connections:demo

# The integration proxy (company-shared credentials):
pnpm --dir packages/control-plane proxy:demo
```

### Parallel development with T3 Code

The checked-in `t3.json` defaults new threads to isolated worktrees and defines
**Setup Worktree** and **Dev** actions. Import the repository actions once in
**Settings → Projects → Actions** if they are not already configured for your
checkout. The setup action runs `scripts/setup-worktree.sh`, which:

- links the main checkout's root `.env` into the worktree when one exists,
  without overwriting a worktree-specific file; and
- runs `pnpm install --frozen-lockfile`.

Each worktree has its own `node_modules`, PGlite database, local dev secrets
under `packages/control-plane/.data/`, and ephemeral internal ports. Running
`pnpm dev` in multiple worktrees concurrently gives every branch its own
Portless `.localhost` subdomain with isolated cookies and browser storage — no
manual port juggling required.

---

## Path 2 — AWS production

The reference deployment: the control plane and Casdoor on ECS Fargate,
Postgres on RDS, the GUI on S3 + CloudFront, secrets in AWS Secrets Manager,
and DNS + ACM validation in Cloudflare. See [deployment.md](./deployment.md)
for the current stack, manual commands, and GitHub Actions deployment.

### What you'll need

| Thing | Why |
|---|---|
| An **AWS account** + profile (`aws configure sso`) | ECS Fargate, RDS, S3/CloudFront, Secrets Manager, IAM |
| A **Cloudflare account** + zone for your domain | DNS + Workers for Platforms / per-app Workers |
| A **GitHub org** + a GitHub App | App repos are created here |
| A **domain** managed in Cloudflare | e.g. `internal.yourcompany.com` |

### 1. Configure

```bash
cp .env.example .env   # then edit
```

The knobs that matter:

```bash
VIBEVARIUM_DOMAIN=internal.yourcompany.com   # one knob re-domains everything (TERRARIUM_DOMAIN also supported as fallback)
ALCHEMY_STAGE=prod                           # Alchemy state stage name
CLOUDFLARE_ACCOUNT_ID=…                      # from the Cloudflare dashboard
CLOUDFLARE_ZONE_ID=…                         # from the Cloudflare dashboard
CLOUDFLARE_WORKERS_SUBDOMAIN=…               # your workers.dev subdomain
GITHUB_ORG=your-github-org                   # GitHub org where app repos are created
GITHUB_APP_INSTALLATION_ID=…                 # GitHub App installation ID for the org
AWS_PROFILE=your-sso-profile
AWS_REGION=us-east-1
```

### 2. Deploy the infrastructure

```bash
source .env
pnpm --dir packages/infra deploy --stage "$ALCHEMY_STAGE" --yes
node --experimental-strip-types packages/infra/scripts/bootstrap-database.ts
bash packages/infra/scripts/casdoor-bootstrap.sh
node --experimental-strip-types packages/infra/scripts/verify-production.ts
```

The ECS stack builds and publishes the control-plane image, updates the ECS
services and ALB, builds and publishes the GUI to S3 + CloudFront, deploys the
Cloudflare Workers for Platforms edge gateway, and manages ACM validation and
DNS records through the Cloudflare adapter. Verify with:

```bash
curl https://auth.$VIBEVARIUM_DOMAIN/.well-known/openid-configuration
curl https://api.$VIBEVARIUM_DOMAIN/health
curl https://api.$VIBEVARIUM_DOMAIN/config-check   # which config came from SM (names only)
curl https://platform.$VIBEVARIUM_DOMAIN/connections
```

### 3. Fill the secrets

Everything secret lives in **AWS Secrets Manager** under
`/vibevarium/prod/` (configurable via `SECRETS_PREFIX`). The control plane reads
them at boot via its ECS task IAM role (no static AWS keys anywhere). The full
list, and how to add your own, is in [customization.md](./customization.md#secrets).

### 4. Grow your first app

Sign in to `https://platform.$VIBEVARIUM_DOMAIN`, hit **scaffold** (or
`vibevarium grow my-app` from the CLI), and a few minutes later the app is
live: repo in your GitHub org, Cloudflare Worker + D1, its own hostname, its
own OIDC client, discovered by the gateway automatically.

---

## After setup

- **Customize**: [customization.md](./customization.md) — theming, auth
  providers, connections, secrets, the domain knob.
- **Deploy & operate**: [deployment.md](./deployment.md) — CI/CD, database
  credential rotation, durable sessions, and GitHub Actions app deploys.
- **The CLI**: `vibevarium` — `grow`, `ls`, and it composes every app's own
  CLI so humans and agents share one interface.
- **Connections**: connect GitHub/Linear once, vend per-app tokens through the
  credential proxy, revoke with a cascade.

## Getting help

- Issues: <https://github.com/aidansunbury/vibevarium/issues>
- The control plane's `/config-check` endpoint at `api.$VIBEVARIUM_DOMAIN` shows
  which config resolved and from where (names only, never values) — the first
  place to look when something's "unset".
