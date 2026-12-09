# Production deployment

The production stack is `VibevariumEcs`, deployed to your chosen Alchemy stage
(`ALCHEMY_STAGE`, e.g. `prod`):

- **API + auth:** ECS Fargate behind an ALB, with PostgreSQL on RDS. Casdoor and
  the control plane use separate logical databases on the same RDS instance.
- **GUI:** the Vite SPA built by `AWS.Website.Vite`, uploaded to a private S3
  bucket and served through CloudFront. SPA fallback is enabled for client-side
  routes such as `/connections`.
- **DNS + certificates:** ACM, with validation and alias records published to
  the existing Cloudflare zone through `Cloudflare.DNS.Adapter`.
- **State:** Alchemy's shared `AWS.state()` store, so local and CI deploys use
  the same state.

## One-time setup

Bootstrap the deployment assets bucket and remote state store:

```bash
pnpm --dir packages/infra exec alchemy provider aws bootstrap
pnpm --dir packages/infra exec alchemy state bootstrap \
  --config ./src/main-ecs.ts --backend aws
```

Set the domain, stage, GitHub org/installation, Cloudflare account/zone/subdomain,
certificate, secret ARN, and Secrets Manager policy variables required by
`packages/infra/src/main-ecs.ts` and `packages/infra/src/github.ts`
(`GITHUB_REPOSITORY_OWNER`, `GITHUB_REPOSITORY_NAME`, `ALCHEMY_STAGE`,
`VIBEVARIUM_DOMAIN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`,
`CLOUDFLARE_WORKERS_SUBDOMAIN`, `VIBEVARIUM_GITHUB_ORG` (or `GITHUB_ORG`),
`VIBEVARIUM_GITHUB_APP_INSTALLATION_ID` (or `GITHUB_APP_INSTALLATION_ID`),
`ACM_CERTIFICATE_ARN`, `CASDOOR_ADMIN_PASSWORD_ARN`, `CLOUDFLARE_API_TOKEN_ARN`,
`SECRETS_POLICY_ARN`), then provision the GitHub OIDC role, scoped Cloudflare
token, and Actions configuration:

```bash
pnpm --dir packages/infra deploy:ci --stage "$ALCHEMY_STAGE" --yes
```

The CI stack must be run with an AWS identity allowed to create IAM roles and
an account-scoped Cloudflare credential allowed to create API tokens. It uses
the current `gh` login to write the repository variables and the
`CLOUDFLARE_API_TOKEN` Actions secret.

## GitHub Actions deploys for new app repositories

The scaffold installs a small caller workflow in new GitHub-backed Cloudflare
apps after the credential setup below. Initial provisioning creates the app's
Casdoor clients and bootstraps its Worker and state. Subsequent pushes to
`main` deploy in GitHub Actions. Enable automatic previews in the app settings
to deploy non-draft, same-repository PRs against `main`. Closing a PR tears down
its preview even if automatic previews were disabled after creation.

GitHub issues the OIDC JWT automatically through the caller workflow's
`id-token: write` permission. Enable Actions for the app organization, allow the
reusable workflow and its setup actions if the organization restricts Actions,
and grant the provisioning GitHub App **Workflows: write** on the installation
so it can commit the caller. Grant **Pull requests: Read & write** (or
**Issues: Read & write**) on the same GitHub App so the control plane can post
and update the sticky preview-URL comment once a PR preview is live (and mark it
torn down on PR close). The control plane verifies GitHub's signature,
the audience, the app organization and repository, and the exact reusable
workflow ref. The default is
`aidansunbury/vibevarium/.github/workflows/deploy-app.yml@refs/heads/main`.
The app flow uses the control plane as its OIDC relying party and requires no
AWS IAM or Casdoor identity-provider setup.

Use an account-owned token for the production control plane's existing
`CLOUDFLARE_API_TOKEN`. It needs the app provisioning permissions and
**Account API Tokens Write** to mint and revoke short-lived runner tokens.
Provisioning checks that the token can issue and revoke a runner token before
adding the workflow. If Cloudflare denies token issuance, the app uses the
webhook deploy path.

The default runner policy grants Workers Scripts, D1, and R2 write access in
the configured account and Workers Routes write access in the configured zone.
The default excludes token administration. Self-hosted operators can override
it with the Cloudflare token API's JSON `policies` array in the control plane's
`GITHUB_DEPLOY_CLOUDFLARE_POLICIES` environment variable.

`SESSION_ENCRYPTION_KEY` encrypts per-app Casdoor secrets and Alchemy state
snapshots in Postgres. Each runner restores the target's snapshot, and the
control plane retains updated state after the run.

Cloudflare deployment permissions can cover multiple Workers in an account.
Use a token with minting permission only for repositories you trust with the
configured policy. A reusable workflow and a short expiry do not isolate
Cloudflare resources from the code that runs in that workflow. Casdoor
provisioning credentials stay on the control plane. Each deploy gets the
target's own OIDC and M2M credentials.

The credential setup applies to newly provisioned apps. Existing apps keep
their webhook deploy path. GitHub Actions logs are linked from Deploy History
and Previews once a run starts its deploy. Builds that fail before then are
visible in GitHub Actions.

## Durable GUI session rollout

Provision the stable session key **before** deploying an auth layer that requires it.
Generate it once; do not regenerate it during later deploys:

```bash
aws secretsmanager create-secret \
  --name /vibevarium/prod/SESSION_ENCRYPTION_KEY \
  --secret-string "$(openssl rand -base64 48)"
```

The existing task role reads this through `AWS_BOOT_SECRETS`; no task-definition
secret ARN is needed. The automatic deployment workflow performs the same
creation idempotently and never rotates an existing key. Boot creates the
`sessions` and `session_transactions`
tables idempotently. Existing in-memory sessions cannot be migrated, so the
first deployment with durable sessions causes one final login. Later ECS
restarts preserve both authenticated sessions and in-progress PKCE logins.

GUI logins have an independent absolute lifetime, configured by
`GUI_SESSION_TTL_MS` (default `604800000`, seven days). The session cookie uses
the same lifetime. `GUI_SESSION_REFRESH_SKEW_MS` controls early access-token
refresh (default `60000`). Changing the encryption key invalidates existing
cookies and encrypted rows; plan a key-rotation migration instead of replacing
it casually.

Verify login, refresh, logout, and restart continuity after rollout. To revoke
sessions manually, an operator with database access can run:

```sql
DELETE FROM sessions WHERE user_sub = 'the-oidc-subject'; -- one user
DELETE FROM sessions;                                    -- all users
DELETE FROM session_transactions;                        -- pending logins
```

## Database credential rotation

ECS injects the password from the RDS-managed Secrets Manager secret into the
control plane, Casdoor, and the database initialization task. Both services
configure their own database name. When Secrets Manager moves the secret's
`AWSCURRENT` label, an Alchemy-managed EventBridge rule invokes a Lambda that
starts a new deployment of each service. Replacement tasks load the new
password. New database connections can fail during the rollout while old tasks
still have the previous password.

The production check exercises `/auth/login`, which writes a pending session
to Postgres before redirecting to Casdoor.

## Deploy manually

```bash
export ALCHEMY_STAGE=prod   # or your existing stage name
pnpm --dir packages/infra deploy --stage "$ALCHEMY_STAGE" --yes
node --experimental-strip-types packages/infra/scripts/bootstrap-database.ts
bash packages/infra/scripts/casdoor-bootstrap.sh
node --experimental-strip-types packages/infra/scripts/verify-production.ts
```

Set `DEPLOYED_GIT_SHA=$(git rev-parse HEAD)` before deployment so
`/config-check` reports the running commit.

## Automatic deploys

`.github/workflows/deploy-production.yml` runs on pushes to `main` and through
**Run workflow**. It validates the repo, assumes the AWS role through GitHub
OIDC, checks provider credentials, deploys the ECS/RDS/CloudFront stack,
bootstraps Casdoor idempotently, and verifies the public API, auth, MCP
metadata, required OAuth configuration, and GUI deep links.

The recurring workflow does **not** use `--adopt`. Adoption is only for the
one-time migration of existing resources into remote state.
