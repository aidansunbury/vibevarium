import { Effect, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";
import { errorMessage, type GrantView } from "../../api";
import {
  Connections,
  Grants,
  Providers,
  RevokeConnection,
  RevokeGrant,
  StartConnection,
} from "../../data/connections";
import { IntegrationAudit } from "../../data/integrations";
import { AppRoute } from "../../routes";
import { Badge, type BadgeVariant } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Separator } from "@vibevarium/ui/components/separator";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@vibevarium/ui/components/table";
import { LinkIcon } from "@vibevarium/ui/lib/icons";
import { ConnectionLogo, queryError } from "./connection-logo";

const statusVariant = (status: string): BadgeVariant =>
  status === "active" || status === "approved" ? "success" : status === "revoked" ? "destructive" : "secondary";

const emptyProviders = <M>(h: Html.H<M>) =>
  h.p.class("text-sm text-muted-foreground").children(
    "No OAuth providers registered. Add one under ",
    h.code("oauthProviders"),
    " in ",
    h.code("connections.config.ts"),
    ".",
  );

// --- platform-wide provider catalog ------------------------------------------

export const OAuthProvidersCatalog = Html.component({
  name: "OAuthProvidersCatalog",
  model: Schema.Null,
  message: Schema.Never,
  queries: { providers: { query: Providers, args: () => ({}) } },
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    Card(h).children(
      CardHeader(h).children(
        CardTitle(h, { className: "flex items-center gap-2" }).children(
          LinkIcon(h).class("size-5 text-muted-foreground"),
          " OAuth providers",
        ),
        CardDescription(h).children(
          "Platform-wide OAuth providers configured in ",
          h.code("connections.config.ts"),
          ". Connect your own accounts in ",
          h.a
            .attr("href", AppRoute.Profile.href())
            .class("font-medium text-foreground underline underline-offset-4")
            .children("Profile"),
          ".",
        ),
      ),
      CardContent(h, { className: "flex flex-col gap-4" }).children(
        AsyncResult.match(h.queries.providers, {
          onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading…"),
          onFailure: ({ cause }) => h.p.class("text-sm text-destructive").children(`⚠ ${queryError(cause)}`),
          onSuccess: ({ value }) =>
            value.providers.length === 0
              ? emptyProviders(h)
              : Table(h).children(
                  TableHeader(h).children(
                    TableRow(h).children(
                      TableHead(h).children("Provider"),
                      TableHead(h).children("Status"),
                      TableHead(h).children("Default scopes"),
                    ),
                  ),
                  TableBody(h).children(
                    value.providers.map((provider) =>
                      TableRow(h).key(provider.name).children(
                        TableCell(h, { className: "font-medium" }).children(
                          h.div.class("flex items-center gap-2").children(
                            ConnectionLogo(h, provider),
                            h.span(provider.displayName),
                          ),
                        ),
                        TableCell(h).children(
                          Badge(h, { variant: provider.configured ? "success" : "secondary" })
                            .children(provider.configured ? "configured" : "missing credentials"),
                        ),
                        TableCell(h, { className: "font-mono text-xs text-muted-foreground" })
                          .children(provider.defaultScopes.join(" ") || "—"),
                      )
                    ),
                  ),
                ),
        }),
      ),
    ),
}).pipe(Component.provide(Providers.layer));

// --- personal OAuth connections ----------------------------------------------

const OAuthMessage = UiSchema.TaggedEnum({
  ClickedConnect: { provider: Schema.String },
  ClickedRevokeConnection: { connectionId: Schema.String },
  ClickedRevokeGrant: { grantId: Schema.String },
  ClickedAudit: { provider: Schema.String },
  StartedConnection: { url: Schema.String },
  RevokedConnection: {},
  RevokedGrant: {},
  FailedAudit: { reason: Schema.String },
  FailedMutation: { reason: Schema.String },
});

const failed = (error: unknown) => OAuthMessage.FailedMutation({ reason: errorMessage(error) });

const NavigateToAuthorization = Command.make(
  "control-plane/NavigateToOAuthAuthorization",
  { args: { url: Schema.String } },
  ({ url }) => Effect.sync(() => globalThis.location.assign(url)),
);

export const OAuthConnections = Html.component({
  name: "OAuthConnections",
  model: Schema.Struct({ auditProvider: Schema.NullOr(Schema.String) }),
  message: OAuthMessage,
  queries: {
    providers: { query: Providers, args: () => ({}) },
    connections: { query: Connections, args: () => ({}) },
    grants: { query: Grants, args: () => ({}) },
    audit: {
      query: IntegrationAudit,
      args: ({ model }) => model.auditProvider === null ? undefined : { integration: model.auditProvider },
      onChange: (result) =>
        AsyncResult.isFailure(result)
          ? OAuthMessage.FailedAudit({ reason: queryError(result.cause) })
          : undefined,
    },
  },
}).make({
  init: () => ({ auditProvider: null }),
  update: {
    ClickedConnect: ($, { provider }) =>
      $.run(StartConnection.make({ provider }).pipe(Command.match({
        onSuccess: ({ authorization_url }) => OAuthMessage.StartedConnection({ url: authorization_url }),
        onFailure: failed,
      }))),
    ClickedRevokeConnection: ($, { connectionId }) =>
      $.run(RevokeConnection.make({ connectionId }).pipe(Command.match({
        onSuccess: () => OAuthMessage.RevokedConnection(),
        onFailure: failed,
      }))),
    ClickedRevokeGrant: ($, { grantId }) =>
      $.run(RevokeGrant.make({ grantId }).pipe(Command.match({
        onSuccess: () => OAuthMessage.RevokedGrant(),
        onFailure: failed,
      }))),
    ClickedAudit: ($, { provider }) => $.evolve({ auditProvider: provider }),
    StartedConnection: ($, { url }) => $.run(NavigateToAuthorization.make({ url }).pipe(Command.asNoop)),
    RevokedConnection: ($) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: "oauth-connection-revoked", title: "Connection revoked (all its grants died with it)", type: "success" },
      }),
    RevokedGrant: ($) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: "oauth-grant-revoked", title: "Grant revoked", type: "success" },
      }),
    FailedAudit: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `oauth-audit-error-${reason}`, title: reason, type: "error", priority: "high" },
      }),
    FailedMutation: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `oauth-error-${reason}`, title: reason, type: "error", priority: "high" },
      }),
  },
  view: (h) => {
    const connectionRows = AsyncResult.isSuccess(h.queries.connections) ? h.queries.connections.value.connections : [];
    const grantRows = AsyncResult.isSuccess(h.queries.grants) ? h.queries.grants.value.grants : [];
    const grantsByApp = grantRows.reduce<Record<string, Array<GrantView>>>((acc, grant) => {
      (acc[grant.app_id] ??= []).push(grant);
      return acc;
    }, {});
    return Card(h).children(
      CardHeader(h).children(
        CardTitle(h, { className: "flex items-center gap-2" }).children(
          LinkIcon(h).class("size-5 text-muted-foreground"),
          " OAuth connections",
        ),
        CardDescription(h).children(
          "Connect your own account once, then grant apps access through the credential-holding proxy.",
        ),
      ),
      CardContent(h, { className: "flex flex-col gap-4" }).children(
        AsyncResult.match(h.queries.providers, {
          onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading…"),
          onFailure: ({ cause }) => h.p.class("text-sm text-destructive").children(`⚠ ${queryError(cause)}`),
          onSuccess: ({ value }) =>
            value.providers.length === 0
              ? emptyProviders(h)
              : Table(h).children(
                  TableHeader(h).children(
                    TableRow(h).children(
                      TableHead(h).children("Provider"),
                      TableHead(h).children("Account"),
                      TableHead(h).children("Status"),
                      TableHead(h).children("Scopes"),
                      TableHead(h, { className: "w-0" }),
                    ),
                  ),
                  TableBody(h).children(
                    value.providers.map((provider) => {
                      const connection = connectionRows.find((candidate) => candidate.provider === provider.name);
                      return TableRow(h).key(provider.name).children(
                        TableCell(h, { className: "font-medium" }).children(
                          h.div.class("flex items-center gap-2").children(
                            ConnectionLogo(h, provider),
                            provider.displayName,
                          ),
                        ),
                        TableCell(h, { className: "text-muted-foreground" })
                          .children(connection?.provider_account.label ?? "—"),
                        TableCell(h).children(
                          connection === undefined
                            ? Badge(h, { variant: "secondary" }).children("not connected")
                            : Badge(h, { variant: statusVariant(connection.status) }).children(connection.status),
                        ),
                        TableCell(h).children(
                          h.span.class("flex flex-wrap gap-1").children(
                            (connection?.granted_scopes ?? provider.defaultScopes).map((scope) =>
                              Badge(h, { variant: "secondary" }).key(scope).children(scope)
                            ),
                          ),
                        ),
                        TableCell(h).children(
                          h.span.class("flex gap-1").children(
                            connection === undefined || connection.status !== "active"
                              ? Button(h, {
                                  variant: "outline",
                                  size: "sm",
                                  disabled: !provider.configured || h.isRunning(StartConnection),
                                  onPress: OAuthMessage.ClickedConnect({ provider: provider.name }),
                                })
                                  .attr("title", provider.configured ? undefined : "Provider OAuth client not configured")
                                  .children("Connect")
                              : [
                                  Button(h, {
                                    variant: "ghost",
                                    size: "sm",
                                    onPress: OAuthMessage.ClickedAudit({ provider: provider.name }),
                                  }).children("audit"),
                                  Button(h, {
                                    variant: "ghost",
                                    size: "sm",
                                    onPress: OAuthMessage.ClickedRevokeConnection({ connectionId: connection.connection_id }),
                                  }).children("revoke"),
                                ],
                          ),
                        ),
                      );
                    }),
                  ),
                ),
        }),
        Separator(h),
        h.div.class("grid gap-3").children(
          h.h4.class("text-sm font-medium").children("OAuth grants per app"),
          Object.keys(grantsByApp).length === 0
            ? h.p.class("text-sm text-muted-foreground").children(
                "No grants yet. An app requests one via ",
                h.code("POST /grants/request"),
                " and you approve it on the consent screen.",
              )
            : Object.entries(grantsByApp).map(([app, appGrants]) =>
                h.div.key(app).class("rounded-md border p-3").children(
                  h.div.class("mb-2 text-sm font-medium").children(app),
                  h.div.class("flex flex-col gap-2").children(
                    appGrants.map((grant) =>
                      h.div.key(grant.grant_id).class("flex items-center gap-2 text-sm").children(
                        Badge(h, { variant: statusVariant(grant.status) }).children(grant.status),
                        h.span.class("text-muted-foreground").children(grant.provider),
                        grant.access !== undefined &&
                          Badge(h, { variant: grant.access === "read-only" ? "secondary" : "outline" })
                            .children(grant.access),
                        h.span.class("flex flex-wrap gap-1").children(
                          grant.scopes.map((scope) => Badge(h, { variant: "secondary" }).key(scope).children(scope)),
                        ),
                        grant.status === "approved" &&
                          Button(h, {
                            variant: "ghost",
                            size: "sm",
                            onPress: OAuthMessage.ClickedRevokeGrant({ grantId: grant.grant_id }),
                          }).children("revoke"),
                      )
                    ),
                  ),
                )
              ),
        ),
        AsyncResult.isSuccess(h.queries.audit) &&
          h.div.class("grid gap-2").children(
            h.h4.class("text-sm font-medium").children("Proxy audit"),
            h.pre.class("max-h-80 overflow-auto rounded-md bg-muted p-3 text-xs")
              .children(JSON.stringify(h.queries.audit.value.audit, null, 2)),
          ),
      ),
    );
  },
}).pipe(
  Component.provide([
    Providers.layer,
    Connections.layer,
    Grants.layer,
    IntegrationAudit.layer,
    StartConnection.layer,
    RevokeConnection.layer,
    RevokeGrant.layer,
  ]),
);
