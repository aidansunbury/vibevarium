import {
  ApiError,
  AppsResponse,
  ControlPlaneError,
  DeleteAppResult,
  DirectoryResponse,
  PreviewsResponse,
} from "../api";
import { Command, Query } from "effect/ui";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AppsTag, DirectoryTag, PreviewsTag, retryQuery, useApi, withAuthBoundary } from "./common";

export class Apps extends Query.Service<Apps>()("control-plane/Apps", {
  success: AppsResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [AppsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.apps), boundary)
  ));
}

export class Directory extends Query.Service<Directory>()("control-plane/Directory", {
  success: DirectoryResponse,
  error: ControlPlaneError,
  staleTime: "30 seconds",
  tags: [DirectoryTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.directory), boundary)
  ));
}

/** Poll only while this app has a preview deploying or tearing down. */
export class Previews extends Query.Service<Previews>()("control-plane/Previews", {
  args: { name: Schema.String },
  success: PreviewsResponse,
  error: ControlPlaneError,
  staleTime: "3 seconds",
  refetchInterval: (result, { name }) =>
    result._tag === "Success" && result.value.previews.some((preview) =>
      preview.previewOf === name && (preview.status === "deploying" || preview.status === "tearing_down")
    ) ? "3 seconds" : undefined,
  tags: [PreviewsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(retryQuery(api.previews), boundary)
  ));
}

export class Discover extends Command.Service<Discover>()("control-plane/Discover", {
  success: Schema.Unknown,
  error: ControlPlaneError,
  invalidates: () => [AppsTag, DirectoryTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => () =>
    withAuthBoundary(api.discover, boundary)
  ));
}

export class DeleteApp extends Command.Service<DeleteApp>()("control-plane/DeleteApp", {
  args: { name: Schema.String, deleteRepo: Schema.optional(Schema.Boolean) },
  success: DeleteAppResult,
  error: ControlPlaneError,
  invalidates: () => [AppsTag, DirectoryTag, PreviewsTag],
}) {
  static readonly layer = this.toLayer(Effect.map(useApi, ({ api, boundary }) => ({ name, deleteRepo }) =>
    withAuthBoundary(
      Effect.gen(function*() {
        const started = yield* api.deleteApp(name, { deleteRepo });
        // Poll the durable teardown job briefly so quick teardowns surface
        // completion/warnings immediately, while long teardowns continue safely in the background.
        for (let attempt = 0; attempt < 60; attempt++) {
          const status = yield* api.jobStatus(started.jobId);
          if (status.status === "succeeded") {
            const raw = (status.result ?? {}) as Record<string, unknown>;
            const warnings = Array.isArray(raw.warnings)
              ? raw.warnings.filter((item): item is string => typeof item === "string")
              : undefined;
            const previewsDeleted = Array.isArray(raw.previewsDeleted)
              ? raw.previewsDeleted.filter((item): item is string => typeof item === "string")
              : undefined;
            return {
              jobId: started.jobId,
              name,
              deleted: true,
              ...(typeof raw.repoDeleted === "boolean" ? { repoDeleted: raw.repoDeleted } : {}),
              ...(typeof raw.repoKept === "string" ? { repoKept: raw.repoKept } : {}),
              ...(typeof raw.workerDeleted === "boolean" ? { workerDeleted: raw.workerDeleted } : {}),
              ...(typeof raw.d1Deleted === "boolean" ? { d1Deleted: raw.d1Deleted } : {}),
              ...(typeof raw.r2Deleted === "boolean" ? { r2Deleted: raw.r2Deleted } : {}),
              ...(typeof raw.customDomainsDeleted === "number" ? { customDomainsDeleted: raw.customDomainsDeleted } : {}),
              ...(previewsDeleted === undefined ? {} : { previewsDeleted }),
              ...(warnings === undefined ? {} : { warnings }),
            } satisfies DeleteAppResult;
          }
          if (status.status === "failed" || status.status === "dead") {
            return yield* Effect.fail(new ApiError({
              status: 500,
              body: status,
              message: status.error ?? `Teardown job ${started.jobId} failed`,
            }));
          }
          yield* Effect.sleep("500 millis");
        }
        return {
          jobId: started.jobId,
          name,
          deleted: false,
          pending: true,
        } satisfies DeleteAppResult;
      }),
      boundary,
    )
  ));
}
