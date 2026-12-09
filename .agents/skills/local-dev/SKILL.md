---
name: local-dev
description: Spin up and work with Vibevarium's isolated multi-worktree local dev stack (Portless, Vite HMR GUI, control plane, and fake Casdoor OIDC issuer). Use when starting local dev, testing GUI changes, or running multiple worktrees concurrently.
---

# Local Dev (Multi-Worktree)

Start the entire local stack from the repo root with zero cloud credentials:

```bash
pnpm dev
```

## What It Boots (~2s)

- **GUI (Vite HMR + proxied control-plane API):** `http://<branch>.vibevarium.localhost:1355` (or `https://<branch>.vibevarium.localhost` if the privileged Portless HTTPS proxy is running).
- **Fake Casdoor (`@vibevarium/dev-issuer`):** `http://<branch>.auth.vibevarium.localhost:1355` — real RS256 OIDC + PKCE with a 1-click persona picker on login (`dev-admin` Super admin, `dev-member` Member, `dev-outsider` External, or custom).
- **Control plane + PGlite + sample `tickets` app:** bound on ephemeral internal ports, automatically registered and discovered, with per-worktree state in `packages/control-plane/.data/` (`dev-control-plane/` DB and auto-generated `dev-secrets.json`).
- **Telemetry:** `TELEMETRY_PROVIDER=memory` (no Axiom/AWS/Cloudflare writes).

## Multiple Worktrees

Run `pnpm dev` in as many worktrees as you want at once — [Portless](https://portless.sh/) gives each branch its own `.localhost` subdomain with isolated cookies/storage and ephemeral internal ports. Inspect active routes with `pnpm exec portless list`.

## Useful Knobs

- `PORTLESS=0 pnpm dev` — bypass Portless and bind directly on ephemeral `127.0.0.1` ports.
- `VIBEVARIUM_SUPERADMINS=dev-admin,other-sub` — customize local superadmin subjects.
- `DEV_ALLOW_CLOUD_ENV=1 pnpm dev` — opt into inheriting cloud env vars (`CLOUDFLARE_*`, `AXIOM_*`, etc.) instead of stripping them.
- Programmatic auth without clicking the picker: pass `?sub=dev-admin` to `/authorize`, or mint a bearer token directly from `<auth-url>/dev/token?sub=dev-admin&aud=https://api.vibevarium.local/mcp`.
