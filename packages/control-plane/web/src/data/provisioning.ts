import {
  AppSettingsResponse,
  ControlPlaneError,
  HistoryResponse,
  JobStarted,
  ProvisionRequirements,
  ProvisionSpec,
  ProvisioningOptions,
  ProvisionStatus,
  type AppSettingsPatch,
} from "../api";
import { Command } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";
import * as Schema from "effect/Schema";
import { AppTag, AppsTag, DirectoryTag, PreviewsTag, PROVISIONING_POLL_INTERVAL, pollHistory, pollProvisioning, retryQuery, useApi, withAuthBoundary } from "./common";

export class ProvisioningOptionsQuery extends Query.Service<ProvisioningOptionsQuery>()(
  "control-plane/ProvisioningOptions",
  { success: ProvisioningOptions, error: ControlPlaneError, staleTime: "30 seconds" },
) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.provisioningOptions), boundary)
  ));
}

export class ProvisionRequirementsQuery extends Query.Service<ProvisionRequirementsQuery>()(
  "control-plane/ProvisionRequirements",
  {
    args: { name: Schema.String },
    success: ProvisionRequirements,
    error: ControlPlaneError,
    staleTime: "0 millis",
  },
) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name }) =>
    withAuthBoundary(retryQuery(api.provisionRequirements(name)), boundary)
  ));
}

export class ProvisionStatusQuery extends Query.Service<ProvisionStatusQuery>()(
  "control-plane/ProvisionStatus",
  {
    args: { jobId: Schema.String },
    success: ProvisionStatus,
    error: ControlPlaneError,
    staleTime: "2 seconds",
    refetchInterval: (result) =>
      result._tag === "Success" ? pollProvisioning(result.value.status) : PROVISIONING_POLL_INTERVAL,
  },
) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ jobId }) =>
    withAuthBoundary(retryQuery(api.provisionStatus(jobId)), boundary)
  ));
}

export class Provision extends Command.Service<Provision>()("control-plane/Provision", {
  args: ProvisionSpec,
  success: JobStarted,
  error: ControlPlaneError,
  invalidates: () => [AppsTag, DirectoryTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => (spec) =>
    withAuthBoundary(api.provision(spec), boundary)
  ));
}

export class Scaffold extends Command.Service<Scaffold>()("control-plane/Scaffold", {
  args: { name: Schema.String },
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: () => [AppsTag, DirectoryTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name }) =>
    withAuthBoundary(api.scaffold(name), boundary)
  ));
}

export class AppSettings extends Query.Service<AppSettings>()("control-plane/AppSettings", {
  args: { name: Schema.String },
  success: AppSettingsResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [AppTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name }) =>
    withAuthBoundary(retryQuery(api.appSettings(name)), boundary)
  ));
}

export class UpdateAppSettings extends Command.Service<UpdateAppSettings>()("control-plane/UpdateAppSettings", {
  args: {
    name: Schema.String,
    autoPreviewDeploys: Schema.optional(Schema.Boolean),
    autoPushDeploys: Schema.optional(Schema.Boolean),
  },
  success: AppSettingsResponse,
  error: ControlPlaneError,
  invalidates: () => [AppTag],
  writes: (updated, { name }) => [AppSettings.set({ name }, updated)],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, ...patch }) =>
    withAuthBoundary(api.updateAppSettings(name, patch satisfies AppSettingsPatch), boundary)
  ));
}

export class AppHistory extends Query.Service<AppHistory>()("control-plane/AppHistory", {
  args: { name: Schema.String },
  success: HistoryResponse,
  error: ControlPlaneError,
  staleTime: "3 seconds",
  refetchInterval: (result) =>
    result._tag === "Success" ? pollHistory(result.value.history) : undefined,
  tags: [AppTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name }) =>
    withAuthBoundary(retryQuery(api.appHistory(name)), boundary)
  ));
}

export class CreatePreview extends Command.Service<CreatePreview>()("control-plane/CreatePreview", {
  args: { name: Schema.String, pr: Schema.String },
  success: JobStarted,
  error: ControlPlaneError,
  invalidates: ({ name }) => [PreviewsTag, AppHistory.entry({ name })],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, pr }) =>
    withAuthBoundary(api.createPreview(name, pr), boundary)
  ));
}
