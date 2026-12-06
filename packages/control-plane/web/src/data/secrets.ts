import { ControlPlaneError, SecretsResponse } from "../api";
import { Command } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Query from "effect/ui/Query";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { retryQuery, useApi, withAuthBoundary } from "./common";

const SecretValue = Schema.Redacted(Schema.String);

/** Metadata only: secret values are never read back or stored in this query. */
export class Secrets extends Query.Service<Secrets>()("control-plane/Secrets", {
  args: { app: Schema.String },
  success: SecretsResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  persist: false,
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ app }) =>
    withAuthBoundary(retryQuery(api.secrets(app)), boundary)
  ));
}

export class PutSecret extends Command.Service<PutSecret>()("control-plane/PutSecret", {
  args: { reference: Schema.String, value: SecretValue, app: Schema.String },
  error: ControlPlaneError,
  invalidates: ({ app }) => [Secrets.entry({ app })],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ reference, value, app }) =>
    withAuthBoundary(api.putSecret({ reference, value, app }), boundary).pipe(
      Effect.ensuring(Effect.sync(() => Redacted.wipeUnsafe(value))),
      Effect.asVoid,
    )
  ));
}

export class DeleteSecret extends Command.Service<DeleteSecret>()("control-plane/DeleteSecret", {
  args: { reference: Schema.String, app: Schema.String },
  error: ControlPlaneError,
  invalidates: ({ app }) => [Secrets.entry({ app })],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ reference, app }) =>
    withAuthBoundary(api.deleteSecret(reference, app), boundary)
  ));
}
