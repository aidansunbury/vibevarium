import { ControlPlaneError, PlatformUsersResponse, UserAccounts, type AccountsPatch } from "../api";
import { Command } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";
import * as Schema from "effect/Schema";
import { retryQuery, useApi, withAuthBoundary } from "./common";

export class PlatformUsers extends Query.Service<PlatformUsers>()("control-plane/PlatformUsers", {
  success: PlatformUsersResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.platformUsers), boundary)
  ));
}

export class UpdateUserAccounts extends Command.Service<UpdateUserAccounts>()("control-plane/UpdateUserAccounts", {
  args: {
    sub: Schema.String,
    githubUsername: Schema.optional(Schema.NullOr(Schema.String)),
    cloudflareEmail: Schema.optional(Schema.NullOr(Schema.String)),
  },
  success: UserAccounts,
  error: ControlPlaneError,
  invalidates: () => [PlatformUsers],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ sub, ...patch }) =>
    withAuthBoundary(api.updateUserAccounts(sub, patch satisfies AccountsPatch), boundary)
  ));
}

export class GrantSuperadmin extends Command.Service<GrantSuperadmin>()("control-plane/GrantSuperadmin", {
  args: { sub: Schema.String },
  success: Schema.Struct({ granted: Schema.String }),
  error: ControlPlaneError,
  invalidates: () => [PlatformUsers],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ sub }) =>
    withAuthBoundary(api.grantSuperadmin(sub), boundary)
  ));
}
