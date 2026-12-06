import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";
import { errorMessage } from "../../api";
import {
  EventDeliveries,
  EventSources,
  EventSubscriptions,
  SubscribeEvent,
  UnsubscribeEvent,
} from "../../data/events";
import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Input } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { Separator } from "@vibevarium/ui/components/separator";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@vibevarium/ui/components/table";
import { ZapIcon } from "@vibevarium/ui/lib/icons";
import { ConnectionLogo, queryError } from "./connection-logo";

const WebhooksMessage = UiSchema.TaggedEnum({
  UpdatedApp: { value: Schema.String },
  UpdatedSource: { value: Schema.String },
  UpdatedEventTypes: { value: Schema.String },
  UpdatedScopes: { value: Schema.String },
  ClickedSubscribe: {},
  ClickedUnsubscribe: { id: Schema.String },
  Subscribed: {},
  Unsubscribed: {},
  FailedMutation: { reason: Schema.String },
});

const failed = (error: unknown) => WebhooksMessage.FailedMutation({ reason: errorMessage(error) });
const csv = (value: string): ReadonlyArray<string> => value.split(",").map((entry) => entry.trim()).filter(Boolean);

export const Webhooks = Html.component({
  name: "Webhooks",
  model: Schema.Struct({
    app: Schema.String,
    source: Schema.String,
    eventTypes: Schema.String,
    scopes: Schema.String,
  }),
  message: WebhooksMessage,
  queries: {
    sources: { query: EventSources, args: () => ({}) },
    subscriptions: { query: EventSubscriptions, args: () => ({}) },
    deliveries: { query: EventDeliveries, args: () => ({}) },
  },
}).make({
  init: () => ({ app: "", source: "", eventTypes: "", scopes: "" }),
  update: {
    UpdatedApp: ($, { value }) => $.evolve({ app: value }),
    UpdatedSource: ($, { value }) => $.evolve({ source: value }),
    UpdatedEventTypes: ($, { value }) => $.evolve({ eventTypes: value }),
    UpdatedScopes: ($, { value }) => $.evolve({ scopes: value }),
    ClickedSubscribe: ($) => {
      const { app, source, eventTypes, scopes } = $.model;
      if (app === "" || source === "") return $.model;
      return $.run(SubscribeEvent.make({
        app,
        source,
        ...(eventTypes.trim() === "" ? {} : { eventTypes: csv(eventTypes) }),
        ...(scopes.trim() === "" ? {} : { scopes: csv(scopes) }),
      }).pipe(Command.match({
        onSuccess: () => WebhooksMessage.Subscribed(),
        onFailure: failed,
      })));
    },
    ClickedUnsubscribe: ($, { id }) =>
      $.run(UnsubscribeEvent.make({ id }).pipe(Command.match({
        onSuccess: () => WebhooksMessage.Unsubscribed(),
        onFailure: failed,
      }))),
    Subscribed: ($) =>
      $.evolve({ app: "", source: "", eventTypes: "", scopes: "" }).send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: "event-subscription-created", title: "Subscription created", type: "success" },
      }),
    Unsubscribed: ($) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: "event-subscription-removed", title: "Subscription removed", type: "success" },
      }),
    FailedMutation: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `events-error-${reason}`, title: reason, type: "error", priority: "high" },
      }),
  },
  view: (h, model) =>
    Card(h).children(
      CardHeader(h).children(
        CardTitle(h, { className: "flex items-center gap-2" }).children(
          ZapIcon(h).class("size-5 text-muted-foreground"),
          " Webhooks",
        ),
        CardDescription(h).children(
          "Providers POST once to the control plane; subscriptions fan verified events out to apps. Sources and credential mappings live in ",
          h.code("connections.config.ts"),
          ".",
        ),
      ),
      CardContent(h, { className: "flex flex-col gap-4" }).children(
        AsyncResult.match(h.queries.sources, {
          onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading…"),
          onFailure: ({ cause }) => h.p.class("text-sm text-destructive").children(`⚠ ${queryError(cause)}`),
          onSuccess: ({ value }) =>
            value.sources.length === 0
              ? h.p.class("text-sm text-muted-foreground").children(
                  "No webhook sources registered. Add one under ",
                  h.code("webhooks"),
                  " in ",
                  h.code("connections.config.ts"),
                  ".",
                )
              : Table(h).children(
                  TableHeader(h).children(
                    TableRow(h).children(
                      TableHead(h).children("Source"),
                      TableHead(h).children("Verification"),
                      TableHead(h).children("Type header"),
                      TableHead(h).children("Secret"),
                      TableHead(h).children("Status"),
                    ),
                  ),
                  TableBody(h).children(
                    value.sources.map((source) =>
                      TableRow(h).key(source.name).children(
                        TableCell(h, { className: "font-medium" }).children(
                          h.div.class("flex items-center gap-2").children(
                            ConnectionLogo(h, source),
                            `${source.displayName} `,
                            h.span.class("text-muted-foreground").children(`(${source.name})`),
                          ),
                        ),
                        TableCell(h, { className: "text-muted-foreground" }).children(source.verification),
                        TableCell(h, { className: "text-muted-foreground" }).children(source.eventTypeHeader ?? "—"),
                        TableCell(h).children(
                          h.span.class("flex items-center gap-2").children(
                            h.code.class("text-xs").children(source.secret),
                            Badge(h, { variant: source.secretConfigured ? "success" : "destructive" })
                              .children(source.secretConfigured ? "configured" : "missing"),
                          ),
                        ),
                        TableCell(h).children(
                          Badge(h, { variant: source.enabled ? "secondary" : "default" })
                            .children(source.enabled ? "enabled" : "disabled"),
                        ),
                      )
                    ),
                  ),
                ),
        }),
        Separator(h),
        h.div.class("grid gap-3").children(
          h.h4.class("text-sm font-medium").children("Subscriptions"),
          AsyncResult.match(h.queries.subscriptions, {
            onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading…"),
            onFailure: ({ cause }) => h.p.class("text-sm text-destructive").children(`⚠ ${queryError(cause)}`),
            onSuccess: ({ value }) =>
              value.subscriptions.length === 0
                ? h.p.class("text-sm text-muted-foreground").children("No subscriptions yet.")
                : Table(h).children(
                    TableHeader(h).children(
                      TableRow(h).children(
                        TableHead(h).children("App"),
                        TableHead(h).children("Source"),
                        TableHead(h).children("Event types"),
                        TableHead(h).children("Scopes"),
                        TableHead(h).children("Status"),
                        TableHead(h, { className: "w-0" }),
                      ),
                    ),
                    TableBody(h).children(
                      value.subscriptions.map((subscription) =>
                        TableRow(h).key(subscription.id).children(
                          TableCell(h, { className: "font-medium" }).children(subscription.app),
                          TableCell(h, { className: "text-muted-foreground" }).children(subscription.source),
                          TableCell(h, { className: "text-muted-foreground" })
                            .children(subscription.eventTypes.length === 0 ? "all" : subscription.eventTypes.join(", ")),
                          TableCell(h, { className: "text-muted-foreground" })
                            .children(subscription.scopes.length === 0 ? "all" : subscription.scopes.join(", ")),
                          TableCell(h).children(
                            h.span.class("flex gap-1").children(
                              Badge(h, { variant: subscription.status === "active" ? "success" : "secondary" })
                                .children(subscription.status),
                              !subscription.deliveryConfigured &&
                                Badge(h, { variant: "destructive" }).children("no secret"),
                            ),
                          ),
                          TableCell(h).children(
                            Button(h, {
                              variant: "ghost",
                              size: "sm",
                              onPress: WebhooksMessage.ClickedUnsubscribe({ id: subscription.id }),
                            }).children("remove"),
                          ),
                        )
                      ),
                    ),
                  ),
          }),
        ),
        h.div.class("grid gap-3").children(
          h.h4.class("text-sm font-medium").children("Subscribe an app"),
          h.div.class("grid gap-3 sm:grid-cols-[1fr_1fr_1fr_1fr_auto] sm:items-end").children(
            h.div.class("grid gap-1.5").children(
              Label(h, { attrs: { for: "sub-app" } }).children("App"),
              Input(h, {
                value: model.app,
                onUpdate: (value) => WebhooksMessage.UpdatedApp({ value }),
                attrs: { id: "sub-app", placeholder: "app" },
              }),
            ),
            h.div.class("grid gap-1.5").children(
              Label(h, { attrs: { for: "sub-source" } }).children("Source"),
              Input(h, {
                value: model.source,
                onUpdate: (value) => WebhooksMessage.UpdatedSource({ value }),
                attrs: { id: "sub-source", placeholder: "github" },
              }),
            ),
            h.div.class("grid gap-1.5").children(
              Label(h, { attrs: { for: "sub-types" } }).children("Event types"),
              Input(h, {
                value: model.eventTypes,
                onUpdate: (value) => WebhooksMessage.UpdatedEventTypes({ value }),
                attrs: { id: "sub-types", placeholder: "push, check_suite" },
              }),
            ),
            h.div.class("grid gap-1.5").children(
              Label(h, { attrs: { for: "sub-scopes" } }).children("Scopes"),
              Input(h, {
                value: model.scopes,
                onUpdate: (value) => WebhooksMessage.UpdatedScopes({ value }),
                attrs: { id: "sub-scopes", placeholder: "org/app-one" },
              }),
            ),
            Button(h, {
              disabled: h.isRunning(SubscribeEvent) || model.app === "" || model.source === "",
              onPress: WebhooksMessage.ClickedSubscribe(),
            }).children("Subscribe"),
          ),
        ),
        Separator(h),
        h.div.class("grid gap-3").children(
          h.h4.class("text-sm font-medium").children("Recent deliveries"),
          AsyncResult.match(h.queries.deliveries, {
            onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading…"),
            onFailure: ({ cause }) => h.p.class("text-sm text-destructive").children(`⚠ ${queryError(cause)}`),
            onSuccess: ({ value }) =>
              value.deliveries.length === 0
                ? h.p.class("text-sm text-muted-foreground").children("No deliveries yet.")
                : Table(h).children(
                    TableHeader(h).children(
                      TableRow(h).children(
                        TableHead(h).children("Source"),
                        TableHead(h).children("Type"),
                        TableHead(h).children("Status"),
                        TableHead(h).children("Attempts"),
                        TableHead(h).children("Last error"),
                      ),
                    ),
                    TableBody(h).children(
                      value.deliveries.map((delivery) =>
                        TableRow(h).key(delivery.id).children(
                          TableCell(h, { className: "font-medium" }).children(delivery.source),
                          TableCell(h, { className: "text-muted-foreground" }).children(delivery.eventType),
                          TableCell(h).children(
                            Badge(h, {
                              variant: delivery.status === "succeeded"
                                ? "success"
                                : delivery.status === "dead" || delivery.status === "failed"
                                ? "destructive"
                                : "secondary",
                            }).children(delivery.status),
                          ),
                          TableCell(h, { className: "text-muted-foreground" }).children(delivery.attempts),
                          TableCell(h, { className: "text-muted-foreground" }).children(delivery.lastError ?? "—"),
                        )
                      ),
                    ),
                  ),
          }),
        ),
      ),
    ),
}).pipe(
  Component.provide([
    EventSources.layer,
    EventSubscriptions.layer,
    EventDeliveries.layer,
    SubscribeEvent.layer,
    UnsubscribeEvent.layer,
  ]),
);
