import * as CliError from "effect/cli/CliError";
import * as Argument from "effect/cli/Argument";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Schema from "effect/Schema";
import { requireSession } from "./auth.ts";
import { controlPlaneUrl } from "./config.ts";

export const userError = (message: string, cause: unknown = message) =>
  new CliError.UserError({ cause, userMessage: message });

/** Authenticated JSON request against the control plane. */
export const controlRequest = Effect.fnUntraced(function* (
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: Record<string, unknown>,
) {
  const client = yield* HttpClient.HttpClient;
  let request = HttpClientRequest.make(method)(`${controlPlaneUrl}${path}`);
  if (process.env.VIBEVARIUM_AUTH_MODE !== "none") {
    const session = yield* requireSession;
    request = HttpClientRequest.setHeader(
      request,
      "Authorization",
      `${session.tokenType} ${session.accessToken}`,
    );
  }
  const resolved = body === undefined
    ? request
    : yield* HttpClientRequest.bodyJson(request, body).pipe(
        Effect.mapError((cause) => userError(`Could not encode request body: ${String(cause)}`)),
      );
  const response = yield* client.execute(resolved).pipe(
    Effect.mapError((cause) => userError(`Control plane request failed: ${String(cause)}`)),
  );
  const text = yield* response.text.pipe(
    Effect.mapError((cause) => userError(`Could not read control plane response: ${String(cause)}`)),
  );
  let json: unknown;
  try {
    json = text === "" ? undefined : JSON.parse(text);
  } catch {
    return yield* userError(`Control plane returned non-JSON (HTTP ${response.status}): ${text.slice(0, 200)}`);
  }
  if (response.status >= 400) {
    const detail =
      typeof json === "object" && json !== null && "error_description" in json
        ? String((json as { error_description: unknown }).error_description)
        : typeof json === "object" && json !== null && "error" in json
          ? String((json as { error: unknown }).error)
          : `HTTP ${response.status}`;
    return yield* userError(`Control plane error (${method} ${path}): ${detail}`);
  }
  return json;
});

export const printJson = (value: unknown) => Console.log(JSON.stringify(value, null, 2));

export const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export const appNameArg = Argument.String("app").pipe(
  Argument.withSchema(Schema.String.check(Schema.isPattern(dnsLabel))),
  Argument.withDescription("App name (lower-kebab-case)"),
);

export const appNameFlag = () =>
  Flag.String("app").pipe(
    Flag.withSchema(Schema.String.check(Schema.isPattern(dnsLabel))),
  );

export const parseJson = (raw: string, label: string): Effect.Effect<unknown, CliError.UserError> =>
  Effect.try({
    try: () => JSON.parse(raw) as unknown,
    catch: (cause) =>
      userError(`Invalid JSON for ${label}: ${cause instanceof Error ? cause.message : String(cause)}`, cause),
  });

export const parseJsonObject = (raw: string, label: string) =>
  Effect.gen(function* () {
    const value = yield* parseJson(raw, label);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return yield* userError(`${label} must be a JSON object`);
    }
    return value as Record<string, unknown>;
  });

export const jsonDecodeError = (label: string) => (cause: { readonly message: string }) =>
  userError(`Invalid ${label}: ${cause.message}`, cause);
