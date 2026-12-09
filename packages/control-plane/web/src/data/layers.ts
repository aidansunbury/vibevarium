import { ControlPlaneApi, ControlPlaneAuthBoundary, transport } from "../api";
import * as Layer from "effect/Layer";
import * as Query from "effect/ui/Query";
import * as Access from "./access";
import * as Apps from "./apps";
import * as Connections from "./connections";
import * as Credentials from "./credentials";
import * as Events from "./events";
import * as Integrations from "./integrations";
import * as Platform from "./platform";
import * as Provisioning from "./provisioning";
import * as Secrets from "./secrets";
import * as Telemetry from "./telemetry";

export const QueriesLive = Layer.mergeAll(
  Apps.Apps.layer,
  Apps.Directory.layer,
  Apps.Previews.layer,
  Access.AppAclQuery.layer,
  Access.SearchAppUsers.layer,
  Access.MyAccounts.layer,
  Platform.PlatformUsers.layer,
  Provisioning.ProvisioningOptionsQuery.layer,
  Provisioning.ProvisionRequirementsQuery.layer,
  Provisioning.ProvisionStatusQuery.layer,
  Provisioning.AppSettings.layer,
  Provisioning.AppHistory.layer,
  Connections.Providers.layer,
  Connections.Connections.layer,
  Connections.Grants.layer,
  Integrations.Integrations.layer,
  Integrations.IntegrationGrants.layer,
  Integrations.IntegrationAudit.layer,
  Events.EventSources.layer,
  Events.EventSubscriptions.layer,
  Events.EventDeliveries.layer,
  Secrets.Secrets.layer,
  Credentials.AppServiceAccounts.layer,
  Credentials.PlatformServiceAccounts.layer,
  Credentials.ServiceAccountKeys.layer,
  Credentials.MyTokens.layer,
  Credentials.MyOAuthGrants.layer,
  Telemetry.TelemetryStatusQuery.layer,
  Telemetry.AppLogs.layer,
  Telemetry.AppErrors.layer,
  Telemetry.AppTrace.layer,
);

export const CommandsLive = Layer.mergeAll(
  Apps.Discover.layer,
  Apps.DeleteApp.layer,
  Access.SetVisibility.layer,
  Access.AddAclMember.layer,
  Access.RemoveAclMember.layer,
  Access.SetMemberAppRoles.layer,
  Access.AddPublicPath.layer,
  Access.RemovePublicPath.layer,
  Access.SyncAppAccess.layer,
  Access.UpdateMyAccounts.layer,
  Platform.UpdateUserAccounts.layer,
  Platform.GrantSuperadmin.layer,
  Provisioning.Provision.layer,
  Provisioning.Scaffold.layer,
  Provisioning.UpdateAppSettings.layer,
  Provisioning.CreatePreview.layer,
  Connections.StartConnection.layer,
  Connections.RevokeConnection.layer,
  Connections.RevokeGrant.layer,
  Integrations.GrantIntegration.layer,
  Integrations.RevokeIntegration.layer,
  Events.SubscribeEvent.layer,
  Events.UnsubscribeEvent.layer,
  Secrets.PutSecret.layer,
  Secrets.DeleteSecret.layer,
  Credentials.CreateAppServiceAccount.layer,
  Credentials.DeleteAppServiceAccount.layer,
  Credentials.CreatePlatformServiceAccount.layer,
  Credentials.DeletePlatformServiceAccount.layer,
  Credentials.CreateServiceAccountKey.layer,
  Credentials.RevokeServiceAccountKey.layer,
  Credentials.CreateMyToken.layer,
  Credentials.RevokeMyToken.layer,
  Credentials.RevokeMyOAuthGrant.layer,
);

/** API/auth are injected below every fetcher and command implementation. */
export const ControlPlaneServicesLive = Layer.mergeAll(QueriesLive, CommandsLive).pipe(
  Layer.provide(ControlPlaneApi.layer),
  Layer.provide(transport),
  Layer.provide(ControlPlaneAuthBoundary.layer),
);

/** Provide this at the root mount; BrowserHost supplies its own host services. */
export const ControlPlaneDataLive = Layer.merge(ControlPlaneServicesLive, Query.layer());
