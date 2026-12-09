# `@vibevarium/cli`

Two entrypoints exist in this package:

1. **Dynamic CLI (`src/dynamic.ts` — the real published `vibevarium` binary):**
   Discovers apps and MCP tools dynamically from the control plane (`/directory`,
   `/apps`, `/provisioning`, `/previews`). Built into standalone release binaries
   by `scripts/build.ts`.
2. **Composed CLI (`src/composed.ts` / `src/main.ts` — local workspace dev/test fixture):**
   Statically imports the local `@vibevarium/template` tickets fixture to exercise
   compile-time `toCli` composition in `scripts/demo.ts`. It is never shipped in
   release binaries.

## Authentication

Run `vibevarium login` for interactive OIDC/PKCE SSO, `whoami` to inspect the
active identity without revealing its token, and `logout` to revoke and remove
the cached SSO session.

For headless automation, set `VIBEVARIUM_TOKEN` to a personal access token or
service-account key. It is sent as `Authorization: Bearer …`, takes precedence
over cached SSO, is not cached or refreshed, and has no local expiry (the API
enforces expiry and revocation). `whoami` reports the environment-token source
without printing its value. Interactive `login` and `logout` still manage only
the cached SSO session.

Create a PAT with `vibevarium control credentials tokens create <name>`; use
`--json` for app scopes, permission caps, `allowControlPlane`, and `expiresAt`.
Set `VIBEVARIUM_CONTROL_PLANE_URL` to select a non-production control plane.

## Control commands

Commands print concise summaries; use `--json` where supported for raw API JSON.
Run `vibevarium control <command> --help` for full flag
usage. Highlights:

- **Apps and jobs:** `apps list`, `apps delete <app> [--delete-repo]`,
  `job <jobId>`, `previews`, and `history <app>`.
- **Provisioning and discovery:** `provision-options`,
  `provision-requirements <name>`, and the existing `provision <name>`;
  `discover` runs server-side `POST /discover` (unlike local cache `sync`).
- **Deployment settings:** `settings <app>` and
  `settings-set <app> --auto-preview-deploys true|false`
  and/or `--auto-push-deploys true|false`.
- **App access:** `acl get|visibility|members add|members remove|members roles`,
  `acl authz manifest`, `acl public-paths list|add|delete`, `acl sync`, and
  `acl users`. Member roles and the authz manifest accept JSON via `--json`.
- **Worker secrets:** `secrets list <app>`,
  `secrets set <app> <reference>`, and `secrets delete <app> <reference>`.
- **Shared integrations:** `integrations definitions`, `integrations grants
  list|grant|revoke`, and `integrations audit <integration> [--limit N]`.
- **Credentials:** `credentials service-accounts list|create|delete`,
  `credentials service-account-keys list|create|revoke`, and
  `credentials tokens list|create|revoke`. Creation accepts additional API
  fields in a JSON `--json` object.
- **Events and telemetry:** the existing `events`, `logs`, `errors`, `trace`,
  `platform-logs`, and `rotate-telemetry-token` commands, plus
  `telemetry-status` and `platform-errors`.

## Safety boundaries

- `apps delete --delete-repo` permanently deletes the source repository as
  well as app resources. Omit it to preserve the repository.
- Secret values are accepted **only on stdin**, never flags; for example:
  `printf %s "$VALUE" | vibevarium control secrets set my-app api/token`. The
  CLI prints only the API response, never the submitted secret.
- Creating a service-account key or PAT returns plaintext once by design; save
  it securely. Token/key creation is a deliberate **CLI-only** capability and
  is not exposed through control-plane MCP tools.
- ACL/RBAC/public-path, service-account, integration grant/revoke, and secret
  mutations are also CLI-only. The CLI has no platform-wide superadmin grant
  or cross-user admin commands.
