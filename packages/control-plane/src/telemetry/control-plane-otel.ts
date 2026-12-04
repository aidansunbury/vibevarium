/**
 * Effect v4 OTLP instrumentation layer for the control plane itself.
 *
 * Exports control-plane spans (`OtlpTracer`) and structured logs (`OtlpLogger`
 * with `mergeWithExisting: true`, so stdout / CloudWatch logs stay intact) to
 * Axiom or a custom OTLP endpoint as `service.name = "vibevarium-control-plane"`.
 * Completely a no-op when telemetry is unconfigured.
 */
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as OtlpExporter from "effect/observability/OtlpExporter";
import * as OtlpLogger from "effect/observability/OtlpLogger";
import * as OtlpSerialization from "effect/observability/OtlpSerialization";
import * as OtlpTracer from "effect/observability/OtlpTracer";
import type { PlatformConfig } from "../config/index.ts";
import { CONTROL_PLANE_SERVICE_NAME } from "./provider.ts";

export const controlPlaneTelemetryLayer = (
  telemetry: PlatformConfig["telemetry"],
  options?: { readonly serviceVersion?: string | undefined; readonly environment?: string | undefined },
): Layer.Layer<never> => {
  let endpoint: string | undefined;
  let traceHeaders: Record<string, string> | undefined;
  let logHeaders: Record<string, string> | undefined;

  if (telemetry.upstream !== undefined) {
    endpoint = telemetry.upstream.url;
    traceHeaders = { ...telemetry.upstream.headers };
    logHeaders = { ...telemetry.upstream.headers };
  } else if (telemetry.axiom !== undefined) {
    endpoint = telemetry.axiom.url;
    const baseHeaders: Record<string, string> = {
      authorization: `Bearer ${telemetry.axiom.ingestToken}`,
      ...(telemetry.axiom.orgId === undefined ? {} : { "x-axiom-org-id": telemetry.axiom.orgId }),
    };
    traceHeaders = { ...baseHeaders, "x-axiom-dataset": telemetry.axiom.controlPlaneTracesDataset };
    logHeaders = { ...baseHeaders, "x-axiom-dataset": telemetry.axiom.controlPlaneLogsDataset };
  }

  if (endpoint === undefined) {
    return Layer.empty;
  }

  const base = endpoint.replace(/\/+$/, "");
  const resource = {
    serviceName: CONTROL_PLANE_SERVICE_NAME,
    serviceVersion: options?.serviceVersion ?? process.env.DEPLOYED_GIT_SHA ?? "dev",
    attributes: {
      "deployment.environment": options?.environment ?? (process.env.SECRETS_PROVIDER === "aws" ? "prod" : "local"),
      "vibevarium.role": "control-plane",
    },
  };

  return Layer.mergeAll(
    OtlpTracer.layer({
      url: `${base}/v1/traces`,
      headers: traceHeaders,
      resource,
      exportInterval: "5 seconds",
    }),
    OtlpLogger.layer({
      url: `${base}/v1/logs`,
      headers: logHeaders,
      resource,
      exportInterval: "2 seconds",
      mergeWithExisting: true,
    }),
  ).pipe(
    Layer.provide(OtlpExporter.layerFlusher),
    Layer.provide(OtlpSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
  );
};
