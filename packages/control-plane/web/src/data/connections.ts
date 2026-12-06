import {
  ConnectionsResponse,
  ControlPlaneError,
  GrantsResponse,
  ProvidersResponse,
} from "../api";
import { Command } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";
import * as Schema from "effect/Schema";
import { ConnectionsTag, retryQuery, useApi, withAuthBoundary } from "./common";

export class Providers extends Query.Service<Providers>()("control-plane/Providers", {
  success: ProvidersResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [ConnectionsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.providers), boundary)
  ));
}

export class Connections extends Query.Service<Connections>()("control-plane/Connections", {
  success: ConnectionsResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [ConnectionsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.connections), boundary)
  ));
}

export class Grants extends Query.Service<Grants>()("control-plane/Grants", {
  success: GrantsResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [ConnectionsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.grants), boundary)
  ));
}

export class StartConnection extends Command.Service<StartConnection>()("control-plane/StartConnection", {
  args: { provider: Schema.String },
  success: Schema.Struct({ authorization_url: Schema.String }),
  error: ControlPlaneError,
  // The browser navigates to the returned authorization URL. Any eventual
  // /connections callback refetches providers, connections and grants.
  invalidates: () => [ConnectionsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ provider }) =>
    withAuthBoundary(api.startConnection(provider), boundary)
  ));
}

export class RevokeConnection extends Command.Service<RevokeConnection>()("control-plane/RevokeConnection", {
  args: { connectionId: Schema.String },
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: () => [ConnectionsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ connectionId }) =>
    withAuthBoundary(api.revokeConnection(connectionId), boundary)
  ));
}

export class RevokeGrant extends Command.Service<RevokeGrant>()("control-plane/RevokeGrant", {
  args: { grantId: Schema.String },
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: () => [ConnectionsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ grantId }) =>
    withAuthBoundary(api.revokeGrant(grantId), boundary)
  ));
}
