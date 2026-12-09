# Observability (OpenTelemetry + Axiom)

Vibevarium ships compute-agnostic OpenTelemetry instrumentation for both the
control plane and every scaffolded app, with **control-plane-proxied, ACL-gated
read access** over the meta-MCP and `vibevarium control` CLI.

Agents and humans already authenticated with Vibevarium never need Axiom, AWS,
or Cloudflare credentials to debug production or PR preview deployments.

---

## Architecture

```
  [Apps: CF Workers / Lambda / Node]          [Control Plane: ECS Fargate]
  Effect v4 OtlpTracer + OtlpLogger           Effect v4 OtlpTracer + OtlpLogger
  (@alchemy.run/domain auto-spans)            (service.name=vibevarium-control-plane)
            |                                                |
            | POST /otel/v1/{logs,traces,metrics}            |
            | Authorization: Bearer vv_otel.<app>.<ver>.<mac>|
            v                                                |
  +-----------------------------------+                      |
  | Control Plane OTLP Ingest Relay   |                      |
  | - 60s cached HMAC + version check |                      |
  | - Stamps service.name & env       |                      |
  | - Scrubs secrets / caps size      |                      |
  | - Per-app rate limiting           |                      |
  +-----------------------------------+                      |
            |                                                |
            v                                                v
  +------------------------------------------------------------------+
  | Pluggable OTLP Backend (Axiom reference; or any OTel SaaS /      |
  | self-hosted collector like VictoriaLogs, OpenObserve, Grafana)   |
  |   - vibevarium-prod     (e.g. 14–30 day retention)               |
  |   - vibevarium-previews (e.g. 1–3 day retention; auto-expires)   |
  +------------------------------------------------------------------+
                                   ^
                                   | TelemetryProvider (read seam)
  +------------------------------------------------------------------+
  | Control Plane Read Proxy (/telemetry/* + meta-MCP control_*)     |
  | - OIDC auth + App ACL enforcement (previews inherit parent ACL)  |
  | - Superadmin-only for control-plane logs                         |
  | - Trace lookups redact unauthorized services                     |
  +------------------------------------------------------------------+
                                   ^
                 Agents (meta-MCP) & Humans (vibevarium CLI)
```

### Per-App Write-Only HMAC Ingest Tokens

Each app receives standard OpenTelemetry environment variables at deploy time
(never committed to git, stored as an encrypted Worker secret on Cloudflare):

- `OTEL_EXPORTER_OTLP_ENDPOINT=https://api.<domain>/otel`
- `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20vv_otel.<app>.<version>.<hmac>`

The token is derived deterministically from `TELEMETRY_SIGNING_SECRET` and the
app's `registry_apps.telemetry_key_version` integer (default `1`). To rotate a
single app's token without affecting any other app:

```bash
vibevarium control rotate-telemetry-token <app>
```

That increments `telemetry_key_version`, evicts the relay cache immediately
(invalidating old tokens right away), and pushes the updated Worker secret on
Cloudflare.

---

## Axiom Setup (Reference Provider)

In Axiom, **OpenTelemetry logs and traces must live in separate datasets** (so
Axiom's native OpenTelemetry Trace waterfall UI and Correlation Groups work).

1. **Create two datasets in one Axiom organization (default layout):**
   - `vibevarium-logs` (Logs dataset — prod + previews, tagged with `deployment.environment`)
   - `vibevarium-traces` (OpenTelemetry Traces dataset — prod + previews)
   - *(Tip: link them in Axiom with a **Correlation Group** so clicking any trace jumps straight to its logs.)*
   - *(Optional shorter retention for previews: because Axiom configures retention per dataset, you can also create `vibevarium-previews-logs` + `vibevarium-previews-traces` with 1–3 day retention and set `AXIOM_PREVIEWS_LOGS_DATASET` + `AXIOM_PREVIEWS_TRACES_DATASET`.)*

2. **Create an Axiom API Token** (Settings → API Tokens → New API Token):
   - Grant **Ingest** + **Query** permissions on your Vibevarium datasets.
   - *(Optional least-privilege split: create a second write-only Ingest token and store it as `AXIOM_INGEST_TOKEN`; `AXIOM_API_TOKEN` will then be used only for queries.)*

3. **Store the secret in AWS Secrets Manager** (under your `SECRETS_PREFIX`, default `/vibevarium/prod/`):
   ```bash
   aws secretsmanager create-secret \
     --name /vibevarium/prod/AXIOM_API_TOKEN \
     --secret-string "xaat-..."
   ```
   *(Note: `/vibevarium/prod/TELEMETRY_SIGNING_SECRET` is auto-provisioned once by `.github/workflows/deploy-production.yml` alongside `SESSION_ENCRYPTION_KEY`. If deploying manually, create it with `openssl rand -base64 48`.)*

4. **Restart / deploy the control plane**:
   - When `AXIOM_API_TOKEN` is present and `TELEMETRY_PROVIDER` is unset, the control plane automatically enables the `axiom` provider.
   - Verify with `GET https://api.<domain>/config-check` and `GET https://api.<domain>/telemetry/status`.

### Environment Variables Reference

| Variable | Default | Description |
| :--- | :--- | :--- |
| `TELEMETRY_PROVIDER` | auto (`axiom` if `AXIOM_API_TOKEN` is set, else `none`) | `none`, `axiom`, or `memory` (in-memory ring buffer for local dev) |
| `TELEMETRY_SIGNING_SECRET` | — | 32+ byte HMAC master secret for deriving per-app write-only OTLP tokens |
| `AXIOM_API_TOKEN` | — | Axiom API token (Query + Ingest unless `AXIOM_INGEST_TOKEN` is set) |
| `AXIOM_INGEST_TOKEN` | `AXIOM_API_TOKEN` | Optional dedicated write-only Axiom ingest token |
| `AXIOM_URL` | `https://us-east-1.aws.edge.axiom.co` | Axiom regional edge domain (or `https://api.axiom.co`) |
| `AXIOM_ORG_ID` | — | Only required when using a Personal Access Token instead of an API Token |
| `AXIOM_LOGS_DATASET` | `vibevarium-logs` | Axiom dataset for OTel logs |
| `AXIOM_TRACES_DATASET` | `vibevarium-traces` | Axiom OpenTelemetry Traces dataset |
| `AXIOM_PREVIEWS_LOGS_DATASET` | `AXIOM_LOGS_DATASET` | Optional separate logs dataset for PR previews (for 1–3 day retention) |
| `AXIOM_PREVIEWS_TRACES_DATASET` | `AXIOM_TRACES_DATASET` | Optional separate traces dataset for PR previews (for 1–3 day retention) |
| `AXIOM_CONTROL_PLANE_LOGS_DATASET` | `AXIOM_LOGS_DATASET` | Optional separate logs dataset for `vibevarium-control-plane` |
| `AXIOM_CONTROL_PLANE_TRACES_DATASET` | `AXIOM_TRACES_DATASET` | Optional separate traces dataset for `vibevarium-control-plane` |
| `AXIOM_METRICS_DATASET` | — | Optional Axiom dataset for OTel metrics (dropped when unset) |
| `OTEL_RELAY_UPSTREAM_URL` | — | Optional raw OTLP/HTTP endpoint override (e.g. self-hosted OTel Collector) |
| `OTEL_RELAY_UPSTREAM_HEADERS` | — | Optional `Key=Val,Key2=Val2` headers for `OTEL_RELAY_UPSTREAM_URL` |
| `TELEMETRY_RATE_LIMIT_PER_MIN` | `600` | Max OTLP batches per app per minute |
| `TELEMETRY_MAX_BODY_BYTES` | `1048576` | Max OTLP batch payload size in bytes (1 MiB) |

---

## Agent (Meta-MCP) & CLI Usage

### Meta-MCP Tools

Every agent connected to `/mcp` can call:

- `control_app_logs` — recent structured logs (`app`, `since`, `level`, `search`, `traceId`, `limit`)
- `control_app_errors` — grouped errors & failed spans with sample `traceId` (`app`, `since`, `limit`)
- `control_trace` — spans + correlated logs for a single `traceId` (e.g. from an HTTP `x-trace-id` response header)
- `control_platform_logs` — control-plane logs (**superadmin only**)
- `control_platform_errors` — grouped control-plane errors (**superadmin only**)
- `control_telemetry_status` — provider/dataset configuration and relay status

Token/key creation and rotation stay out of MCP so credentials and minting
capabilities do not enter model context. Rotate an app's telemetry token from
the CLI or GUI instead.

### CLI Commands

```bash
vibevarium control logs tickets --since 30m --level error
vibevarium control errors tickets-pr-42 --since 24h
vibevarium control trace 4bf92f3577b34da6a3ce929d0e0e4736 --app tickets
vibevarium control platform-logs --since 1h --level warn
vibevarium control platform-errors --since 24h
vibevarium control telemetry-status
vibevarium control rotate-telemetry-token tickets
```

---

## Implementing Another Provider

Writes use standard OTLP/HTTP everywhere; only reads are provider-specific. To
add Grafana Cloud (Loki + Tempo), Honeycomb, Better Stack, VictoriaLogs, or
OpenObserve:

1. Copy [`packages/control-plane/src/telemetry/axiom.ts`](../packages/control-plane/src/telemetry/axiom.ts) to a sibling file (e.g. `victorialogs.ts`).
2. Implement `TelemetryProvider` (`info`, `ingest`, `queryLogs`, `queryErrors`, `getTrace`) from [`provider.ts`](../packages/control-plane/src/telemetry/provider.ts).
3. Add the provider literal to `TelemetryProviderKind` in [`packages/control-plane/src/config/index.ts`](../packages/control-plane/src/config/index.ts) and wire the layer in [`packages/control-plane/src/server.ts`](../packages/control-plane/src/server.ts).
