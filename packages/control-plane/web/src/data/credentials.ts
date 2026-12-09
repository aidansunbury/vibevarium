import { Command } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";
import * as Schema from "effect/Schema";
import {
  ApiKeysResponse,
  ControlPlaneError,
  CreatedApiKeyView,
  MyOAuthGrantsResponse,
  MyTokensResponse,
  ServiceAccountView,
  ServiceAccountsResponse,
} from "../api";
import { AppAclQuery } from "./access";
import { AppTag, retryQuery, useApi, withAuthBoundary } from "./common";

export class AppServiceAccounts extends Query.Service<AppServiceAccounts>()("control-plane/AppServiceAccounts", {
  args: { name: Schema.String },
  success: ServiceAccountsResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [AppTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name }) =>
    withAuthBoundary(retryQuery(api.appServiceAccounts(name)), boundary)
  ));
}

export class CreateAppServiceAccount extends Command.Service<CreateAppServiceAccount>()(
  "control-plane/CreateAppServiceAccount",
  {
    args: {
      name: Schema.String,
      displayName: Schema.String,
      initialRole: Schema.optional(Schema.Literals(["admin", "member"])),
      appRoles: Schema.optional(Schema.Array(Schema.String)),
    },
    success: ServiceAccountView,
    error: ControlPlaneError,
    invalidates: ({ name }) => [AppServiceAccounts.entry({ name }), AppAclQuery.entry({ name })],
  },
) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, displayName, initialRole, appRoles }) =>
    withAuthBoundary(
      api.createAppServiceAccount(name, { name: displayName, initialRole, appRoles }),
      boundary,
    )
  ));
}

export class DeleteAppServiceAccount extends Command.Service<DeleteAppServiceAccount>()(
  "control-plane/DeleteAppServiceAccount",
  {
    args: { name: Schema.String, id: Schema.String },
    success: Schema.Unknown,
    error: ControlPlaneError,
    invalidates: ({ name }) => [AppServiceAccounts.entry({ name }), AppAclQuery.entry({ name })],
  },
) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, id }) =>
    withAuthBoundary(api.deleteAppServiceAccount(name, id), boundary)
  ));
}

export class PlatformServiceAccounts extends Query.Service<PlatformServiceAccounts>()(
  "control-plane/PlatformServiceAccounts",
  {
    success: ServiceAccountsResponse,
    error: ControlPlaneError,
    staleTime: "30 seconds",
  },
) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.platformServiceAccounts), boundary)
  ));
}

export class CreatePlatformServiceAccount extends Command.Service<CreatePlatformServiceAccount>()(
  "control-plane/CreatePlatformServiceAccount",
  {
    args: {
      name: Schema.String,
      slug: Schema.optional(Schema.String),
    },
    success: ServiceAccountView,
    error: ControlPlaneError,
    invalidates: () => [PlatformServiceAccounts],
  },
) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, slug }) =>
    withAuthBoundary(api.createPlatformServiceAccount({ name, slug }), boundary)
  ));
}

export class DeletePlatformServiceAccount extends Command.Service<DeletePlatformServiceAccount>()(
  "control-plane/DeletePlatformServiceAccount",
  {
    args: { id: Schema.String },
    success: Schema.Unknown,
    error: ControlPlaneError,
    invalidates: () => [PlatformServiceAccounts],
  },
) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ id }) =>
    withAuthBoundary(api.deletePlatformServiceAccount(id), boundary)
  ));
}

export class ServiceAccountKeys extends Query.Service<ServiceAccountKeys>()("control-plane/ServiceAccountKeys", {
  args: { id: Schema.String },
  success: ApiKeysResponse,
  error: ControlPlaneError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ id }) =>
    withAuthBoundary(retryQuery(api.serviceAccountKeys(id)), boundary)
  ));
}

export class CreateServiceAccountKey extends Command.Service<CreateServiceAccountKey>()(
  "control-plane/CreateServiceAccountKey",
  {
    args: {
      id: Schema.String,
      name: Schema.String,
      appName: Schema.optional(Schema.String),
      permissionCaps: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    },
    success: CreatedApiKeyView,
    error: ControlPlaneError,
    invalidates: ({ id, appName }) => [
      ServiceAccountKeys.entry({ id }),
      PlatformServiceAccounts,
      ...(appName !== undefined ? [AppServiceAccounts.entry({ name: appName })] : []),
    ],
  },
) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ id, name, permissionCaps }) =>
    withAuthBoundary(api.createServiceAccountKey(id, { name, permissionCaps }), boundary)
  ));
}

export class RevokeServiceAccountKey extends Command.Service<RevokeServiceAccountKey>()(
  "control-plane/RevokeServiceAccountKey",
  {
    args: {
      id: Schema.String,
      keyId: Schema.String,
      appName: Schema.optional(Schema.String),
    },
    success: Schema.Unknown,
    error: ControlPlaneError,
    invalidates: ({ id, appName }) => [
      ServiceAccountKeys.entry({ id }),
      PlatformServiceAccounts,
      ...(appName !== undefined ? [AppServiceAccounts.entry({ name: appName })] : []),
    ],
  },
) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ id, keyId }) =>
    withAuthBoundary(api.revokeServiceAccountKey(id, keyId), boundary)
  ));
}

export class MyTokens extends Query.Service<MyTokens>()("control-plane/MyTokens", {
  success: MyTokensResponse,
  error: ControlPlaneError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.myTokens), boundary)
  ));
}

export class CreateMyToken extends Command.Service<CreateMyToken>()("control-plane/CreateMyToken", {
  args: {
    name: Schema.String,
    appScopeMode: Schema.Literals(["all", "selected"]),
    allowedApps: Schema.Array(Schema.String),
    permissionCaps: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
    appPermissionCaps: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Array(Schema.String)))),
    allowControlPlane: Schema.optional(Schema.Boolean),
  },
  success: CreatedApiKeyView,
  error: ControlPlaneError,
  invalidates: () => [MyTokens],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => (input) =>
    withAuthBoundary(api.createMyToken(input), boundary)
  ));
}

export class RevokeMyToken extends Command.Service<RevokeMyToken>()("control-plane/RevokeMyToken", {
  args: { keyId: Schema.String },
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: () => [MyTokens],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ keyId }) =>
    withAuthBoundary(api.revokeMyToken(keyId), boundary)
  ));
}

export class MyOAuthGrants extends Query.Service<MyOAuthGrants>()("control-plane/MyOAuthGrants", {
  success: MyOAuthGrantsResponse,
  error: ControlPlaneError,
  staleTime: "15 seconds",
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.myOAuthGrants), boundary)
  ));
}

export class RevokeMyOAuthGrant extends Command.Service<RevokeMyOAuthGrant>()("control-plane/RevokeMyOAuthGrant", {
  args: { id: Schema.String },
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: () => [MyOAuthGrants],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ id }) =>
    withAuthBoundary(api.revokeMyOAuthGrant(id), boundary)
  ));
}
