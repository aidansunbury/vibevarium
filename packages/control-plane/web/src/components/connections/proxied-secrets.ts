import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";
import { errorMessage } from "../../api";
import {
  GrantIntegration,
  IntegrationAudit,
  IntegrationGrants,
  Integrations,
  RevokeIntegration,
} from "../../data/integrations";
import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Input } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { Separator } from "@vibevarium/ui/components/separator";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@vibevarium/ui/components/table";
import { PlugIcon } from "@vibevarium/ui/lib/icons";
import { ConnectionLogo, queryError } from "./connection-logo";

const ProxiedSecretsMessage = UiSchema.TaggedEnum({
  UpdatedIntegration: { value: Schema.String },
  UpdatedApp: { value: Schema.String },
  ClickedGrant: {},
  ClickedRevoke: { integration: Schema.String, app: Schema.String },
  ClickedAudit: { integration: Schema.String },
  Granted: { integration: Schema.String, app: Schema.String },
  Revoked: { integration: Schema.String, app: Schema.String },
  FailedAudit: { reason: Schema.String },
  FailedMutation: { reason: Schema.String },
});

const failed = (error: unknown) => ProxiedSecretsMessage.FailedMutation({ reason: errorMessage(error) });

export const ProxiedSecrets = Html.component({
  name: "ProxiedSecrets",
  model: Schema.Struct({
    integration: Schema.String,
    app: Schema.String,
    auditIntegration: Schema.NullOr(Schema.String),
  }),
  message: ProxiedSecretsMessage,
  queries: {
    integrations: { query: Integrations, args: () => ({}) },
    grants: { query: IntegrationGrants, args: () => ({}) },
    audit: {
      query: IntegrationAudit,
      args: ({ model }) => model.auditIntegration === null ? undefined : { integration: model.auditIntegration },
      onChange: (result) =>
        AsyncResult.isFailure(result)
          ? ProxiedSecretsMessage.FailedAudit({ reason: queryError(result.cause) })
          : undefined,
    },
  },
}).make({
  init: () => ({ integration: "", app: "", auditIntegration: null }),
  update: {
    UpdatedIntegration: ($, { value }) => $.evolve({ integration: value }),
    UpdatedApp: ($, { value }) => $.evolve({ app: value }),
    ClickedGrant: ($) => {
      const { integration, app } = $.model;
      return integration === "" || app === ""
        ? $.model
        : $.run(GrantIntegration.make({ integration, app }).pipe(Command.match({
            onSuccess: () => ProxiedSecretsMessage.Granted({ integration, app }),
            onFailure: failed,
          })));
    },
    ClickedRevoke: ($, { integration, app }) =>
      $.run(RevokeIntegration.make({ integration, app }).pipe(Command.match({
        onSuccess: () => ProxiedSecretsMessage.Revoked({ integration, app }),
        onFailure: failed,
      }))),
    ClickedAudit: ($, { integration }) => $.evolve({ auditIntegration: integration }),
    Granted: ($, { integration, app }) =>
      $.evolve({ integration: "", app: "" }).send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `integration-granted-${integration}-${app}`, title: `Granted ${app} access to ${integration}`, type: "success" },
      }),
    Revoked: ($, { integration, app }) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `integration-revoked-${integration}-${app}`, title: `Revoked ${app} from ${integration}`, type: "success" },
      }),
    FailedAudit: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `integration-audit-error-${reason}`, title: reason, type: "error", priority: "high" },
      }),
    FailedMutation: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `integration-error-${reason}`, title: reason, type: "error", priority: "high" },
      }),
  },
  view: (h, model) => {
    const granting = h.isRunning(GrantIntegration);
    const grantPairs = AsyncResult.isSuccess(h.queries.grants) ? h.queries.grants.value.grants : [];
    return Card(h).children(
      CardHeader(h).children(
        CardTitle(h, { className: "flex items-center gap-2" }).children(
          PlugIcon(h).class("size-5 text-muted-foreground"),
          " Proxied secrets",
        ),
        CardDescription(h).children(
          "Shared credentials registered in ",
          h.code("connections.config.ts"),
          ". Apps use them through the proxy without seeing their values.",
        ),
      ),
      CardContent(h, { className: "flex flex-col gap-4" }).children(
        AsyncResult.match(h.queries.integrations, {
          onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading…"),
          onFailure: ({ cause }) => h.p.class("text-sm text-destructive").children(`⚠ ${queryError(cause)}`),
          onSuccess: ({ value }) =>
            value.integrations.length === 0
              ? h.p.class("text-sm text-muted-foreground").children(
                  "No shared credentials registered. Add one under ",
                  h.code("proxiedSecrets"),
                  " in ",
                  h.code("connections.config.ts"),
                  ".",
                )
              : Table(h).children(
                  TableHeader(h).children(
                    TableRow(h).children(
                      TableHead(h).children("Name"),
                      TableHead(h).children("Base URL"),
                      TableHead(h).children("Secret"),
                      TableHead(h).children("Status"),
                      TableHead(h).children("Grants"),
                      TableHead(h, { className: "w-0" }),
                    ),
                  ),
                  TableBody(h).children(
                    value.integrations.map((integration) =>
                      TableRow(h).key(integration.name).children(
                        TableCell(h, { className: "font-medium" }).children(
                          h.div.class("flex items-center gap-2").children(
                            ConnectionLogo(h, integration),
                            integration.displayName,
                          ),
                        ),
                        TableCell(h, { className: "text-muted-foreground" }).children(integration.baseUrl),
                        TableCell(h).children(h.code.class("text-xs").children(integration.secret)),
                        TableCell(h).children(
                          Badge(h, { variant: integration.tokenConfigured ? "success" : "destructive" })
                            .children(integration.tokenConfigured ? "configured" : "missing"),
                        ),
                        TableCell(h).children(
                          h.span.class("flex flex-wrap gap-1").children(
                            grantPairs.filter((pair) => pair.integration === integration.name).map((pair) =>
                              Badge(h, { variant: "secondary", className: "gap-1" }).key(pair.app).children(
                                pair.app,
                                h.button
                                  .attrs({ type: "button", "aria-label": `revoke ${pair.app}` })
                                  .class("ml-0.5 rounded-full hover:text-destructive")
                                  .on("click", ProxiedSecretsMessage.ClickedRevoke({ integration: pair.integration, app: pair.app }))
                                  .children("×"),
                              )
                            ),
                          ),
                        ),
                        TableCell(h).children(
                          Button(h, {
                            variant: "ghost",
                            size: "sm",
                            onPress: ProxiedSecretsMessage.ClickedAudit({ integration: integration.name }),
                          }).children("audit"),
                        ),
                      )
                    ),
                  ),
                ),
        }),
        Separator(h),
        h.div.class("grid gap-3").children(
          h.h4.class("text-sm font-medium").children("Grant app access"),
          h.div.class("grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end").children(
            h.div.class("grid gap-1.5").children(
              Label(h, { attrs: { for: "grant-integration" } }).children("Proxied secret"),
              Input(h, {
                value: model.integration,
                onUpdate: (value) => ProxiedSecretsMessage.UpdatedIntegration({ value }),
                attrs: { id: "grant-integration", placeholder: "integration" },
              }),
            ),
            h.div.class("grid gap-1.5").children(
              Label(h, { attrs: { for: "grant-app" } }).children("App"),
              Input(h, {
                value: model.app,
                onUpdate: (value) => ProxiedSecretsMessage.UpdatedApp({ value }),
                attrs: { id: "grant-app", placeholder: "app" },
              }),
            ),
            Button(h, {
              disabled: granting || model.integration === "" || model.app === "",
              onPress: ProxiedSecretsMessage.ClickedGrant(),
            }).children("Grant"),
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
    Integrations.layer,
    IntegrationGrants.layer,
    IntegrationAudit.layer,
    GrantIntegration.layer,
    RevokeIntegration.layer,
  ]),
);
