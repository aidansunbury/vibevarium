import {
  AppAcl,
  ControlPlaneError,
  PublicPathMethod,
  PublicPathView,
  SyncAppAccessResponse,
  UserAccounts,
  UserSearchResponse,
  type AccountsPatch,
  type AclRole,
  type Visibility,
} from "../api";
import { Command } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";
import * as Schema from "effect/Schema";
import { AppTag, retryQuery, useApi, withAuthBoundary } from "./common";

export class AppAclQuery extends Query.Service<AppAclQuery>()("control-plane/AppAcl", {
  args: { name: Schema.String },
  success: AppAcl,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [AppTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name }) =>
    withAuthBoundary(retryQuery(api.appAcl(name)), boundary)
  ));
}

export class SearchAppUsers extends Query.Service<SearchAppUsers>()("control-plane/SearchAppUsers", {
  args: { name: Schema.String, q: Schema.String },
  success: UserSearchResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, q }) =>
    withAuthBoundary(retryQuery(api.searchAppUsers(name, q)), boundary)
  ));
}

export class SetVisibility extends Command.Service<SetVisibility>()("control-plane/SetVisibility", {
  args: { name: Schema.String, visibility: Schema.Literals(["internal", "restricted"]) },
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: ({ name }) => [AppAclQuery.entry({ name })],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, visibility }) =>
    withAuthBoundary(api.setVisibility(name, visibility as Visibility), boundary)
  ));
}

export class AddAclMember extends Command.Service<AddAclMember>()("control-plane/AddAclMember", {
  args: {
    name: Schema.String,
    sub: Schema.String,
    role: Schema.Literals(["admin", "member"]),
  },
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: ({ name }) => [AppAclQuery.entry({ name })],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, sub, role }) =>
    withAuthBoundary(api.addAclMember(name, sub, role as AclRole), boundary)
  ));
}

export class RemoveAclMember extends Command.Service<RemoveAclMember>()("control-plane/RemoveAclMember", {
  args: { name: Schema.String, sub: Schema.String },
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: ({ name }) => [AppAclQuery.entry({ name })],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, sub }) =>
    withAuthBoundary(api.removeAclMember(name, sub), boundary)
  ));
}

export class SetMemberAppRoles extends Command.Service<SetMemberAppRoles>()("control-plane/SetMemberAppRoles", {
  args: { name: Schema.String, sub: Schema.String, roles: Schema.Array(Schema.String) },
  success: Schema.Struct({ app: Schema.String, sub: Schema.String, roles: Schema.Array(Schema.String) }),
  error: ControlPlaneError,
  invalidates: ({ name }) => [AppAclQuery.entry({ name })],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, sub, roles }) =>
    withAuthBoundary(api.setMemberAppRoles(name, sub, roles), boundary)
  ));
}

export class AddPublicPath extends Command.Service<AddPublicPath>()("control-plane/AddPublicPath", {
  args: {
    name: Schema.String,
    method: Schema.optional(PublicPathMethod),
    pathPattern: Schema.String,
  },
  success: PublicPathView,
  error: ControlPlaneError,
  invalidates: ({ name }) => [AppAclQuery.entry({ name })],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, method, pathPattern }) =>
    withAuthBoundary(api.addPublicPath(name, { method, pathPattern }), boundary)
  ));
}

export class RemovePublicPath extends Command.Service<RemovePublicPath>()("control-plane/RemovePublicPath", {
  args: { name: Schema.String, id: Schema.String },
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: ({ name }) => [AppAclQuery.entry({ name })],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, id }) =>
    withAuthBoundary(api.removePublicPath(name, id), boundary)
  ));
}

export class SyncAppAccess extends Command.Service<SyncAppAccess>()("control-plane/SyncAppAccess", {
  args: { name: Schema.String },
  success: SyncAppAccessResponse,
  error: ControlPlaneError,
  invalidates: ({ name }) => [AppAclQuery.entry({ name })],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name }) =>
    withAuthBoundary(api.syncAppAccess(name), boundary)
  ));
}

export class MyAccounts extends Query.Service<MyAccounts>()("control-plane/MyAccounts", {
  success: UserAccounts,
  error: ControlPlaneError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.myAccounts), boundary)
  ));
}

export class UpdateMyAccounts extends Command.Service<UpdateMyAccounts>()("control-plane/UpdateMyAccounts", {
  args: {
    githubUsername: Schema.optional(Schema.NullOr(Schema.String)),
    cloudflareEmail: Schema.optional(Schema.NullOr(Schema.String)),
  },
  success: UserAccounts,
  error: ControlPlaneError,
  invalidates: () => [MyAccounts],
  writes: (updated) => [MyAccounts.set({}, updated)],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => (patch: AccountsPatch) =>
    withAuthBoundary(api.updateMyAccounts(patch), boundary)
  ));
}
