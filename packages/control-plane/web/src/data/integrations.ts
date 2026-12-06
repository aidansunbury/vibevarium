import {
  ControlPlaneError,
  IntegrationAuditResponse,
  IntegrationGrantsResponse,
  IntegrationsResponse,
} from "../api";
import { Command } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";
import * as Schema from "effect/Schema";
import { IntegrationsTag, retryQuery, useApi, withAuthBoundary } from "./common";

export class Integrations extends Query.Service<Integrations>()("control-plane/Integrations", {
  success: IntegrationsResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [IntegrationsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.integrations), boundary)
  ));
}

export class IntegrationGrants extends Query.Service<IntegrationGrants>()("control-plane/IntegrationGrants", {
  success: IntegrationGrantsResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [IntegrationsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.integrationGrants), boundary)
  ));
}

export class IntegrationAudit extends Query.Service<IntegrationAudit>()("control-plane/IntegrationAudit", {
  args: { integration: Schema.String },
  success: IntegrationAuditResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [IntegrationsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ integration }) =>
    withAuthBoundary(retryQuery(api.integrationAudit(integration)), boundary)
  ));
}

export class GrantIntegration extends Command.Service<GrantIntegration>()("control-plane/GrantIntegration", {
  args: { integration: Schema.String, app: Schema.String },
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: () => [IntegrationsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ integration, app }) =>
    withAuthBoundary(api.grantIntegration(integration, app), boundary)
  ));
}

export class RevokeIntegration extends Command.Service<RevokeIntegration>()("control-plane/RevokeIntegration", {
  args: { integration: Schema.String, app: Schema.String },
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: () => [IntegrationsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ integration, app }) =>
    withAuthBoundary(api.revokeIntegration(integration, app), boundary)
  ));
}
