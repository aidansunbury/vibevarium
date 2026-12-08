# Effect-native control-plane data

The HTTP wire contract lives in `../api.ts`. Domain types continue to import from
there; route and component code should read/write data through the services here,
not through TanStack Query or another Promise-based query library.

## Root wiring and session bootstrap

```ts
import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { ControlPlaneApi, transport } from "./api";
import { ControlPlaneDataLive } from "./data/layers";
import { loadSessionEffect, type Session } from "./session";

const session: Session = await Effect.runPromise(
  loadSessionEffect.pipe(Effect.provide(Layer.provide(ControlPlaneApi.layer, transport))),
);

const main = BrowserHost.mount(App, { route, session }, rootElement).pipe(
  Layer.provide(ControlPlaneDataLive),
);
```

`ControlPlaneDataLive` includes all query/command implementations, the cookie
transport, `Query.layer()`, and `ControlPlaneAuthBoundary.layer`. If the entry
module instead provides the API/auth/transport itself, use
`ControlPlaneServicesLive` plus `Query.layer()` rather than providing the live
services twice.

`loadSessionEffect` calls `GET /auth/me`. Its result keeps the existing shape:

```ts
interface Session {
  readonly authOn: boolean;
  readonly actor: { readonly sub: string; readonly name?: string } | null;
  readonly isSuperadmin: boolean;
}
```

A bootstrap 401 returns `{ authOn: true, actor: null, isSuperadmin: false }`.
Auth-off mode is a superadmin. After mounting, a terminal 401 in a query or
command invokes `ControlPlaneAuthBoundary`, whose live implementation calls
`login()` outside `update` and `view`. The root App owns the anonymous-session
navigation policy. `login` and the cookie-preserving `logout` remain exported
from `../api.ts` for root use.

## Queries

Import exact query classes from `../data` (or their narrower files):

```ts
import { Apps, Directory, Previews, SearchAppUsers, ProvisionStatusQuery } from "../data";
import { USER_SEARCH_DEBOUNCE } from "../data";

// In an Html.component declaration:
queries: {
  apps: { query: Apps, args: () => ({}) },
  previews: { query: Previews, args: ({ props }) => ({ name: props.name }) },
  users: {
    query: SearchAppUsers,
    debounce: USER_SEARCH_DEBOUNCE, // exactly 200ms
    args: ({ model }) => ({ name: model.app, q: model.search.trim() }),
  },
  provisioning: {
    query: ProvisionStatusQuery,
    args: ({ props }) => props.jobId === undefined ? undefined : { jobId: props.jobId },
  },
}
```

All classes use `Query.Service`. Imperative Effect code can use `.get(args)`,
`.prefetch(args)`, `.changes(args)`, `.peek(args)`, `.invalidate(args)`, and
`.entry(args)`; no-argument queries use `{}`. Reads use `AsyncResult` from
`effect/reactivity` in component code. Queries retry up to **two** additional
attempts after non-401 failures; a 401 is never retried. Mutations do not retry.

The complete query names and arguments are:

| File | Query class | Arguments |
| --- | --- | --- |
| `apps.ts` | `Apps`, `Directory` | `{}` |
| | `Previews` | `{ name: string }` — filters/polls for this app, while preserving `GET /previews` |
| `provisioning.ts` | `ProvisioningOptionsQuery` | `{}` |
| | `ProvisionRequirementsQuery` | `{ name: string }` |
| | `ProvisionStatusQuery` | `{ jobId: string }` |
| | `AppSettings` | `{ name: string }` |
| | `AppHistory` | `{ name: string }` |
| `access.ts` | `AppAclQuery` | `{ name: string }` |
| | `SearchAppUsers` | `{ name: string, q: string }` |
| | `MyAccounts` | `{}` |
| `platform.ts` | `PlatformUsers` | `{}` |
| `connections.ts` | `Providers`, `Connections`, `Grants` | `{}` |
| `integrations.ts` | `Integrations`, `IntegrationGrants` | `{}` |
| | `IntegrationAudit` | `{ integration: string }` |
| `events.ts` | `EventSources` | `{}` |
| | `EventSubscriptions` | `{ app?: string, source?: string }` |
| | `EventDeliveries` | `{ subscriptionId?: string, status?: string }` |
| `secrets.ts` | `Secrets` | `{ app: string }`; metadata only, never values |

Polling is declared on the query services and runs only while watched:

- `ProvisionStatusQuery`: **2 seconds** until pending/running becomes terminal.
- `Previews`: **3 seconds** while that app has a deploying/tearing-down preview.
- `AppHistory`: **3 seconds** while any job is pending/running.

`pollProvisioning`, `pollHistory`, `PROVISIONING_POLL_INTERVAL`,
`PREVIEWS_POLL_INTERVAL`, `HISTORY_POLL_INTERVAL`, and `USER_SEARCH_DEBOUNCE`
are exported for tests or route-specific composition. `ProvisionStatusQuery`
invalidation of `Apps`/`Directory` on terminal success is intentionally left to
the provisioning page's `onChange`: the completion is UI state, not an HTTP
write. The page should invalidate `Apps` and `Directory` when its message sees
`status === "succeeded"`.

## Commands

Shared commands return their API result and typed `ControlPlaneError`, so issue
sites map both channels with `Command.match`:

```ts
import { Command } from "effect/ui";
import { CreatePreview, PutSecret } from "../data";
import { Redacted } from "effect";

const create = CreatePreview.make({ name: "tickets", pr: "42" }).pipe(
  Command.match({
    onSuccess: ({ jobId }) => Message.StartedPreview({ jobId }),
    onFailure: (error) => Message.FailedPreview({ message: error.message }),
  }),
);

const put = PutSecret.make({
  reference: "OPENAI_API_KEY",
  value: Redacted.make(secretFromPasswordInput),
  app: "tickets",
}).pipe(
  Command.match({
    onSuccess: () => Message.SavedSecret(),
    onFailure: (error) => Message.FailedSecret({ message: error.message }),
  }),
);
```

`PutSecret` and `DeleteSecret` omit `success`, so their runs are silent unless
the issue site maps a completion message. Because they declare a typed
`ControlPlaneError`, they still require `Command.match` (or a component-owned
implementation that handles the error with `Effect.match`). Cache invalidation
is declared on the command service, not repeated in route code.

The complete command names and arguments are:

| File | Command class | Arguments / cache effect |
| --- | --- | --- |
| `apps.ts` | `Discover` | `{}`; invalidates apps + directory |
| | `DeleteApp` | `{ name: string, deleteRepo?: boolean }`; apps + directory + previews |
| `provisioning.ts` | `Provision` | `ProvisionSpec`; apps + directory |
| | `Scaffold` | `{ name: string }`; apps + directory |
| | `UpdateAppSettings` | `{ name, autoPreviewDeploys?, autoPushDeploys? }`; writes settings and invalidates app |
| | `CreatePreview` | `{ name: string, pr: string }`; previews + this app's history |
| `access.ts` | `SetVisibility` | `{ name: string, visibility: "internal" \| "restricted" }`; this ACL |
| | `AddAclMember` | `{ name: string, sub: string, role: "admin" \| "member" }`; this ACL |
| | `RemoveAclMember` | `{ name: string, sub: string }`; this ACL |
| | `SyncAppAccess` | `{ name: string }`; this ACL |
| | `UpdateMyAccounts` | `{ githubUsername?: string \| null, cloudflareEmail?: string \| null }`; writes accounts |
| `platform.ts` | `UpdateUserAccounts` | `{ sub: string, ...AccountsPatch }`; platform users |
| | `GrantSuperadmin` | `{ sub: string }`; platform users |
| `connections.ts` | `StartConnection` | `{ provider: string }`; connections + grants |
| | `RevokeConnection` | `{ connectionId: string }`; connections + grants |
| | `RevokeGrant` | `{ grantId: string }`; connections + grants |
| `integrations.ts` | `GrantIntegration`, `RevokeIntegration` | `{ integration: string, app: string }`; integrations + grants |
| `events.ts` | `SubscribeEvent` | `{ app, source, eventTypes?, scopes? }`; sources + subscriptions + deliveries |
| | `UnsubscribeEvent` | `{ id: string }`; sources + subscriptions + deliveries |
| `secrets.ts` | `PutSecret` | `{ reference: string, value: Redacted<string>, app: string }`; this app's metadata |
| | `DeleteSecret` | `{ reference: string, app: string }`; this app's metadata |

Use `IntegrationAudit` as a query for the existing on-demand audit panels rather
than an audit mutation; pass `undefined` for its args until an audit is requested.

## Errors and secrets

Every operation fails with the serializable tagged union
`ControlPlaneError = UnauthenticatedError | ApiError | ApiClientError`.
`ApiError` keeps `status`, a safe `body`, and `message`; transport/decode failures
use `ApiClientError`. `errorMessage`, `isUnauthenticated`, and all existing
response/domain schemas and types remain exported from `../api.ts`.

Secret values use `Schema.Redacted` in `PutSecret.args` and
`Schema.RedactedFromValue` at the JSON request boundary. Wrap a password input
with `Redacted.make` immediately; never place its unwrapped string in a Model,
query args, or a query success. `PutSecret` is silent, wipes its wrapper after
execution, and the `Secrets` query stores only `SecretMeta` (no values and no
persistence). Normal logging/stringification of a `Redacted` displays
`<redacted>`, not its contents.

The low-level `ControlPlaneApi` service is also exported for non-component Effect
code and tests. It has Effect-valued no-argument operations (`api.apps`,
`api.me`, etc.) and function-valued parameterized operations (`api.secrets(app)`,
`api.provision(spec)`, etc.). It does **not** retry, invalidate, cache, or poll;
those concerns belong to the query/command services above.
