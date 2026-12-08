import {
  ControlPlaneError,
  EventDeliveriesResponse,
  EventSourcesResponse,
  EventSubscriptionsResponse,
  EventSubscriptionView,
  type EventSubscriptionInput,
} from "../api";
import { Command } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";
import * as Schema from "effect/Schema";
import { EventsTag, retryQuery, useApi, withAuthBoundary } from "./common";

export class EventSources extends Query.Service<EventSources>()("control-plane/EventSources", {
  success: EventSourcesResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [EventsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.eventSources), boundary)
  ));
}

export class EventSubscriptions extends Query.Service<EventSubscriptions>()("control-plane/EventSubscriptions", {
  args: {
    app: Schema.optional(Schema.String),
    source: Schema.optional(Schema.String),
  },
  success: EventSubscriptionsResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [EventsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => (options) =>
    withAuthBoundary(retryQuery(api.eventSubscriptions(options)), boundary)
  ));
}

export class EventDeliveries extends Query.Service<EventDeliveries>()("control-plane/EventDeliveries", {
  args: {
    subscriptionId: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
  },
  success: EventDeliveriesResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [EventsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => (options) =>
    withAuthBoundary(retryQuery(api.eventDeliveries(options)), boundary)
  ));
}

export class SubscribeEvent extends Command.Service<SubscribeEvent>()("control-plane/SubscribeEvent", {
  args: {
    app: Schema.String,
    source: Schema.String,
    eventTypes: Schema.optional(Schema.Array(Schema.String)),
    scopes: Schema.optional(Schema.Array(Schema.String)),
  },
  success: EventSubscriptionView,
  error: ControlPlaneError,
  invalidates: () => [EventsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => (input: EventSubscriptionInput) =>
    withAuthBoundary(api.subscribeEvent(input), boundary)
  ));
}

export class UnsubscribeEvent extends Command.Service<UnsubscribeEvent>()("control-plane/UnsubscribeEvent", {
  args: { id: Schema.String },
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: () => [EventsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ id }) =>
    withAuthBoundary(api.unsubscribeEvent(id), boundary)
  ));
}
