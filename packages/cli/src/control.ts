/**
 * The `control` CLI subtree: platform administration and observability commands
 * against the control plane HTTP API using the cached SSO bearer token.
 */
import * as CliError from "effect/cli/CliError";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { controlPlaneUrl } from "./config.ts";
import {
  formatKeyValues,
  formatTable,
  formatTimestamp,
  jsonFlag,
  printJson,
  truncate,
} from "./format.ts";
import { cliName } from "./name.ts";
import { acl } from "./control-acl.ts";
import { credentials } from "./control-credentials.ts";
import { integrations } from "./control-integrations.ts";
import { secrets } from "./control-secrets.ts";
import {
  appNameArg,
  appNameFlag,
  controlRequest,
  dnsLabel,
  userError,
} from "./control-shared.ts";

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const asArray = (value: unknown): ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(value) ? value.map(asRecord) : [];

const optStr = (value: unknown): string | undefined => {
  if (typeof value === "string") return value === "" ? undefined : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return undefined;
};

const str = (value: unknown, fallback = "-"): string => optStr(value) ?? fallback;

const optTimestamp = (value: unknown): string | number | undefined =>
  typeof value === "string" || typeof value === "number" ? value : undefined;

// ---------------------------------------------------------------------------
// control apps …
// ---------------------------------------------------------------------------
const appsList = Command.make("list", { json: jsonFlag }, ({ json }) =>
  Effect.gen(function* () {
    const payload = yield* controlRequest("GET", "/apps");
    if (json) {
      yield* printJson(payload);
      return;
    }
    const apps = asArray(asRecord(payload).apps);
    if (apps.length === 0) {
      yield* Console.log("No registered apps.");
      return;
    }
    yield* Console.log(
      formatTable(
        ["APP", "STATUS", "TOOLS", "VISIBILITY", "URL"],
        apps.map((app) => [
          str(app.name),
          str(app.status, "unknown"),
          str(app.toolCount, "0"),
          str(app.visibility, "internal"),
          str(app.siteUrl, str(app.url).replace(/\/mcp\/?$/, "")),
        ]),
      ),
    );
  }),
).pipe(Command.withDescription("List registered apps on the control plane"));

const appsAcl = Command.make("acl", { app: appNameArg, json: jsonFlag }, ({ app, json }) =>
  Effect.gen(function* () {
    const payload = yield* controlRequest("GET", `/apps/${encodeURIComponent(app)}/acl`);
    if (json) {
      yield* printJson(payload);
      return;
    }
    const rec = asRecord(payload);
    const createdByName = optStr(rec.createdByName);
    const createdBy = optStr(rec.createdBy);
    yield* Console.log(
      formatKeyValues([
        ["App", str(rec.app, app)],
        ["Visibility", str(rec.visibility, "internal")],
        ["Created by", createdByName !== undefined && createdBy !== undefined ? `${createdByName} (${createdBy})` : createdBy],
      ]),
    );
    const members = asArray(rec.members);
    if (members.length > 0) {
      yield* Console.log(
        `\n${formatTable(
          ["MEMBER", "ROLE", "EMAIL", "ADDED"],
          members.map((member) => [
            str(member.name, str(member.sub)),
            str(member.role),
            str(member.email),
            formatTimestamp(optTimestamp(member.createdAt)),
          ]),
        )}`,
      );
    }
  }),
).pipe(Command.withDescription("Show visibility and member access policy for an app"));

const appsDelete = Command.make(
  "delete",
  {
    app: appNameArg,
    deleteRepo: Flag.Boolean("delete-repo").pipe(
      Flag.withDefault(false),
      Flag.withDescription("Also delete the app's GitHub repository (ignored for PR previews)"),
    ),
    json: jsonFlag,
  },
  ({ app, deleteRepo, json }) =>
    Effect.gen(function* () {
      const query = deleteRepo ? "?deleteRepo=true" : "";
      const payload = yield* controlRequest("DELETE", `/apps/${encodeURIComponent(app)}${query}`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const rec = asRecord(payload);
      const jobId = optStr(rec.jobId);
      yield* Console.log(
        jobId !== undefined
          ? `Deletion queued for ${app} (job ${jobId}).`
          : `Deleted ${app}.`,
      );
    }),
).pipe(Command.withDescription("Delete an app or PR preview and its cloud resources"));

const apps = Command.make("apps").pipe(
  Command.withSubcommands([appsList, appsAcl, appsDelete]),
  Command.withDescription("Manage apps registered on the control plane"),
);

// ---------------------------------------------------------------------------
// control discover
// ---------------------------------------------------------------------------
const discover = Command.make("discover", { json: jsonFlag }, ({ json }) =>
  Effect.gen(function* () {
    const payload = yield* controlRequest("POST", "/discover");
    if (json) {
      yield* printJson(payload);
      return;
    }
    const results = asArray(asRecord(payload).results);
    if (results.length === 0) {
      yield* Console.log("Discovery finished (0 apps).");
      return;
    }
    yield* Console.log(
      formatTable(
        ["APP", "STATUS", "TOOLS", "ERROR"],
        results.map((entry) => {
          const errorText = optStr(entry.error);
          return [
            str(entry.name),
            str(entry.status),
            str(entry.toolCount, "0"),
            errorText !== undefined ? truncate(errorText, 60) : "-",
          ];
        }),
      ),
    );
  }),
).pipe(Command.withDescription("Trigger immediate MCP tool discovery across all registered apps"));

// ---------------------------------------------------------------------------
// control provision …
// ---------------------------------------------------------------------------
const provisionOptions = Command.make("provision-options", { json: jsonFlag }, ({ json }) =>
  Effect.gen(function* () {
    const payload = yield* controlRequest("GET", "/provisioning/options");
    if (json) {
      yield* printJson(payload);
      return;
    }
    const rec = asRecord(payload);
    yield* Console.log(
      formatKeyValues([
        ["Default target", optStr(rec.defaultTarget)],
        ["Default database", optStr(rec.defaultDatabase)],
        ["Auth provider", optStr(rec.authProvider)],
        ["Capabilities", Object.keys(rec).filter((key) => !key.startsWith("default") && key !== "authProvider").join(", ")],
      ]),
    );
  }),
).pipe(Command.withDescription("Inspect available provisioning targets, databases, and features"));

const provisionRequirements = Command.make(
  "provision-requirements",
  { name: appNameArg, json: jsonFlag },
  ({ name, json }) =>
    Effect.gen(function* () {
      const payload = yield* controlRequest("GET", `/provisioning/requirements/${encodeURIComponent(name)}`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const rec = asRecord(payload);
      yield* Console.log(
        formatKeyValues([
          ["App", name],
          ["Available", rec.available === true ? "yes" : "no"],
          ["Checks", asArray(rec.checks).map((check) => `${str(check.name)}: ${str(check.available, "unknown")}`).join("\n")],
        ]),
      );
    }),
).pipe(Command.withDescription("Check name and resource requirements before provisioning an app"));

const provision = Command.make(
  "provision",
  {
    name: Argument.String("name").pipe(
      Argument.withSchema(Schema.String.check(Schema.isPattern(dnsLabel))),
      Argument.withDescription("DNS-label-safe lower-kebab-case app name"),
    ),
    target: Flag.optional(
      Flag.ChoiceWithValue("target", [
        ["cloudflare", "cloudflare"],
        ["aws", "aws"],
      ] as const),
    ).pipe(Flag.withDescription("Deploy target (default: control plane default)")),
    database: Flag.optional(
      Flag.ChoiceWithValue("database", [
        ["cf-d1", "cf-d1"],
        ["planetscale-hyperdrive", "planetscale-hyperdrive"],
      ] as const),
    ).pipe(Flag.withDescription("Database option (default: control plane default)")),
    feature: Flag.optional(Flag.String("feature")).pipe(
      Flag.withDescription("Optional features, e.g. r2 or hyperdrive (comma-separated)"),
    ),
    json: jsonFlag,
  },
  ({ name, target, database, feature, json }) =>
    Effect.gen(function* () {
      const features = Option.match(feature, {
        onNone: () => [] as ReadonlyArray<string>,
        onSome: (value) => value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== ""),
      });
      const body: Record<string, unknown> = { name, features };
      if (Option.isSome(target)) body["target"] = target.value;
      if (Option.isSome(database)) body["database"] = database.value;
      const payload = yield* controlRequest("POST", "/provisioning", body);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const rec = asRecord(payload);
      const jobId = str(rec.jobId);
      yield* Console.log(
        formatKeyValues([
          ["App", name],
          ["Job ID", jobId],
          ["Status", str(rec.status, "queued")],
          ["Next", `Poll progress with \`${cliName} control job ${jobId}\``],
        ]),
      );
    }),
).pipe(
  Command.withDescription("Provision a new app and return its job ID"),
);

// ---------------------------------------------------------------------------
// control previews / history / job …
// ---------------------------------------------------------------------------
const previews = Command.make(
  "previews",
  {
    app: Flag.optional(appNameFlag()).pipe(
      Flag.withDescription("Parent app name (omit for all previews)"),
    ),
    json: jsonFlag,
  },
  ({ app, json }) =>
    Effect.gen(function* () {
      const query = Option.isSome(app) ? `?app=${encodeURIComponent(app.value)}` : "";
      const payload = yield* controlRequest("GET", `/previews${query}`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const list = asArray(asRecord(payload).previews);
      if (list.length === 0) {
        yield* Console.log("No active preview apps.");
        return;
      }
      yield* Console.log(
        formatTable(
          ["PREVIEW", "APP", "PR", "STATUS", "URL"],
          list.map((preview) => {
            const pr = optStr(preview.previewPr);
            return [
              str(preview.name),
              str(preview.previewOf),
              pr !== undefined ? `#${pr}` : "-",
              str(preview.status, "unknown"),
              str(preview.siteUrl, str(preview.url).replace(/\/mcp\/?$/, "")),
            ];
          }),
        ),
      );
    }),
).pipe(Command.withDescription("List PR preview apps"));

const history = Command.make(
  "history",
  { app: appNameArg, json: jsonFlag },
  ({ app, json }) =>
    Effect.gen(function* () {
      const payload = yield* controlRequest("GET", `/apps/${encodeURIComponent(app)}/history`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const entries = asArray(asRecord(payload).history);
      if (entries.length === 0) {
        yield* Console.log(`No deploy history for ${app}.`);
        return;
      }
      yield* Console.log(
        formatTable(
          ["JOB", "STATUS", "STARTED", "FINISHED"],
          entries.map((entry) => [
            str(entry.jobId, str(entry.id)),
            str(entry.status),
            formatTimestamp(optTimestamp(entry.startedAt ?? entry.createdAt)),
            formatTimestamp(optTimestamp(entry.finishedAt)),
          ]),
        ),
      );
    }),
).pipe(Command.withDescription("Show deploy and provisioning history for an app"));

const job = Command.make(
  "job",
  {
    jobId: Argument.String("jobId").pipe(Argument.withDescription("Control-plane job ID")),
    json: jsonFlag,
  },
  ({ jobId, json }) =>
    Effect.gen(function* () {
      const payload = yield* controlRequest("GET", `/jobs/${encodeURIComponent(jobId)}`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const rec = asRecord(payload);
      yield* Console.log(
        formatKeyValues([
          ["Job", str(rec.jobId, jobId)],
          ["App", optStr(rec.name)],
          ["Status", str(rec.status)],
          ["Error", optStr(rec.error)],
          ["Updated", formatTimestamp(optTimestamp(rec.updatedAt ?? rec.finishedAt ?? rec.createdAt))],
        ]),
      );
      const steps = asArray(rec.steps);
      if (steps.length > 0) {
        yield* Console.log(
          `\n${formatTable(
            ["STEP", "STATUS", "DETAIL"],
            steps.map((step) => {
              const detail = optStr(step.detail);
              return [
                str(step.id, str(step.name)),
                str(step.status),
                detail !== undefined ? truncate(detail, 72) : "-",
              ];
            }),
          )}`,
        );
      }
    }),
).pipe(Command.withDescription("Inspect any provision, deploy, sync, or teardown job"));

const settings = Command.make("settings", { app: appNameArg, json: jsonFlag }, ({ app, json }) =>
  Effect.gen(function* () {
    const payload = yield* controlRequest("GET", `/apps/${encodeURIComponent(app)}/settings`);
    if (json) {
      yield* printJson(payload);
      return;
    }
    const current = asRecord(asRecord(payload).settings);
    yield* Console.log(
      formatKeyValues([
        ["App", app],
        ["Auto preview deploys", str(current.autoPreviewDeploys, "default")],
        ["Auto push deploys", str(current.autoPushDeploys, "default")],
      ]),
    );
  }),
).pipe(Command.withDescription("Read automatic preview and push deployment settings for an app"));

const settingsSet = Command.make(
  "settings-set",
  {
    app: appNameArg,
    autoPreviewDeploys: Flag.optional(
      Flag.ChoiceWithValue("auto-preview-deploys", [["true", true], ["false", false]] as const),
    ).pipe(Flag.withDescription("Enable (true) or disable (false) automatic PR preview deploys")),
    autoPushDeploys: Flag.optional(
      Flag.ChoiceWithValue("auto-push-deploys", [["true", true], ["false", false]] as const),
    ).pipe(Flag.withDescription("Enable (true) or disable (false) automatic default-branch push deploys")),
    json: jsonFlag,
  },
  ({ app, autoPreviewDeploys, autoPushDeploys, json }) =>
    Effect.gen(function* () {
      const body: Record<string, unknown> = {
        ...(Option.isSome(autoPreviewDeploys) ? { autoPreviewDeploys: autoPreviewDeploys.value } : {}),
        ...(Option.isSome(autoPushDeploys) ? { autoPushDeploys: autoPushDeploys.value } : {}),
      };
      if (Object.keys(body).length === 0) {
        yield* userError("Set at least one of --auto-preview-deploys or --auto-push-deploys");
        return;
      }
      const payload = yield* controlRequest("PATCH", `/apps/${encodeURIComponent(app)}/settings`, body);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const updated = asRecord(asRecord(payload).settings);
      yield* Console.log(
        `Updated ${app}: auto previews=${str(updated.autoPreviewDeploys, "default")}, auto push=${str(updated.autoPushDeploys, "default")}.`,
      );
    }),
).pipe(Command.withDescription("Update automatic deployment settings for an app"));

// ---------------------------------------------------------------------------
// control events …
// ---------------------------------------------------------------------------
const eventsSources = Command.make("sources", { json: jsonFlag }, ({ json }) =>
  Effect.gen(function* () {
    const payload = yield* controlRequest("GET", "/events/sources");
    if (json) {
      yield* printJson(payload);
      return;
    }
    const sources = asArray(asRecord(payload).sources);
    if (sources.length === 0) {
      yield* Console.log("No webhook sources configured.");
      return;
    }
    yield* Console.log(
      formatTable(
        ["SOURCE", "ENABLED", "INGRESS URL"],
        sources.map((source) => [
          str(source.name, str(source.source)),
          source.enabled === false ? "no" : "yes",
          str(source.ingressUrl, str(source.url)),
        ]),
      ),
    );
  }),
).pipe(Command.withDescription("List configured webhook sources"));

const eventsSubscriptions = Command.make(
  "subscriptions",
  {
    app: Flag.optional(appNameFlag()).pipe(Flag.withDescription("Filter by app name")),
    source: Flag.optional(Flag.String("source")).pipe(Flag.withDescription("Filter by source name")),
    json: jsonFlag,
  },
  ({ app, source, json }) =>
    Effect.gen(function* () {
      const params = new URLSearchParams();
      if (Option.isSome(app)) params.set("app", app.value);
      if (Option.isSome(source)) params.set("source", source.value);
      const query = params.size === 0 ? "" : `?${params.toString()}`;
      const payload = yield* controlRequest("GET", `/events/subscriptions${query}`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const subs = asArray(asRecord(payload).subscriptions);
      if (subs.length === 0) {
        yield* Console.log("No webhook subscriptions.");
        return;
      }
      yield* Console.log(
        formatTable(
          ["ID", "APP", "SOURCE", "EVENTS", "SCOPES"],
          subs.map((sub) => [
            str(sub.id),
            str(sub.app),
            str(sub.source),
            Array.isArray(sub.eventTypes) && sub.eventTypes.length > 0 ? sub.eventTypes.join(",") : "*",
            Array.isArray(sub.scopes) && sub.scopes.length > 0 ? sub.scopes.join(",") : "*",
          ]),
        ),
      );
    }),
).pipe(Command.withDescription("List webhook event subscriptions"));

const eventsSubscribe = Command.make(
  "subscribe",
  {
    app: appNameArg,
    source: Argument.String("source").pipe(Argument.withDescription("Source name (e.g. github, stripe)")),
    eventType: Flag.optional(Flag.String("event-type")).pipe(
      Flag.withDescription("Event types to receive (comma-separated; default all)"),
    ),
    scope: Flag.optional(Flag.String("scope")).pipe(
      Flag.withDescription("Repo/account scopes (comma-separated; default all)"),
    ),
    json: jsonFlag,
  },
  ({ app, source, eventType, scope, json }) =>
    Effect.gen(function* () {
      const body: Record<string, unknown> = { app, source };
      if (Option.isSome(eventType)) {
        body["eventTypes"] = eventType.value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
      }
      if (Option.isSome(scope)) {
        body["scopes"] = scope.value.split(",").map((entry) => entry.trim()).filter((entry) => entry !== "");
      }
      const payload = yield* controlRequest("POST", "/events/subscriptions", body);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const rec = asRecord(payload);
      const sub = rec.subscription ? asRecord(rec.subscription) : rec;
      yield* Console.log(`Subscribed ${app} to ${source} (id: ${str(sub.id)}).`);
    }),
).pipe(Command.withDescription("Subscribe an app to a webhook source"));

const eventsUnsubscribe = Command.make(
  "unsubscribe",
  {
    id: Argument.String("id").pipe(Argument.withDescription("Subscription ID")),
    json: jsonFlag,
  },
  ({ id, json }) =>
    Effect.gen(function* () {
      const payload = yield* controlRequest("DELETE", `/events/subscriptions/${encodeURIComponent(id)}`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      yield* Console.log(`Removed subscription ${id}.`);
    }),
).pipe(Command.withDescription("Remove a webhook subscription by ID"));

const eventsDeliveries = Command.make(
  "deliveries",
  {
    subscription: Flag.optional(Flag.String("subscription")).pipe(Flag.withDescription("Filter by subscription ID")),
    status: Flag.optional(Flag.String("status")).pipe(Flag.withDescription("pending | running | succeeded | failed | dead")),
    json: jsonFlag,
  },
  ({ subscription, status, json }) =>
    Effect.gen(function* () {
      const params = new URLSearchParams();
      if (Option.isSome(subscription)) params.set("subscriptionId", subscription.value);
      if (Option.isSome(status)) params.set("status", status.value);
      const query = params.size === 0 ? "" : `?${params.toString()}`;
      const payload = yield* controlRequest("GET", `/events/deliveries${query}`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const deliveries = asArray(asRecord(payload).deliveries);
      if (deliveries.length === 0) {
        yield* Console.log("No recent webhook deliveries.");
        return;
      }
      yield* Console.log(
        formatTable(
          ["ID", "SUBSCRIPTION", "STATUS", "ATTEMPTS", "UPDATED"],
          deliveries.map((delivery) => [
            str(delivery.id),
            str(delivery.subscriptionId),
            str(delivery.status),
            str(delivery.attempts, "0"),
            formatTimestamp(optTimestamp(delivery.updatedAt ?? delivery.createdAt)),
          ]),
        ),
      );
    }),
).pipe(Command.withDescription("List recent webhook deliveries"));

const events = Command.make("events").pipe(
  Command.withSubcommands([eventsSources, eventsSubscriptions, eventsSubscribe, eventsUnsubscribe, eventsDeliveries]),
  Command.withDescription("Manage webhook sources, subscriptions, and deliveries"),
);

// ---------------------------------------------------------------------------
// control logs / errors / trace / platform-logs / rotate-telemetry-token …
// ---------------------------------------------------------------------------
const renderLogTable = (payload: unknown, emptyMessage: string) => {
  const entries = asArray(asRecord(payload).logs ?? asRecord(payload).entries);
  if (entries.length === 0) return emptyMessage;
  return formatTable(
    ["TIME", "LEVEL", "TRACE", "MESSAGE"],
    entries.map((entry) => {
      const traceId = optStr(entry.traceId);
      return [
        formatTimestamp(optTimestamp(entry.timestamp ?? entry.time)),
        str(entry.level ?? entry.severity, "info").toUpperCase(),
        traceId !== undefined ? traceId.slice(0, 12) : "-",
        truncate(str(entry.message ?? entry.body), 90),
      ];
    }),
  );
};

const telemetryStatus = Command.make("telemetry-status", { json: jsonFlag }, ({ json }) =>
  Effect.gen(function* () {
    const payload = yield* controlRequest("GET", "/telemetry/status");
    if (json) {
      yield* printJson(payload);
      return;
    }
    const rec = asRecord(payload);
    yield* Console.log(
      formatKeyValues([
        ["Provider", optStr(rec.provider)],
        ["Configured", rec.configured === true ? "yes" : "no"],
        ["OTLP relay", rec.relayEnabled === true ? "enabled" : "disabled"],
      ]),
    );
  }),
).pipe(Command.withDescription("Read telemetry provider and OTLP relay status"));

const telemetryLogs = Command.make(
  "logs",
  {
    app: appNameArg,
    since: Flag.optional(Flag.String("since")).pipe(
      Flag.withDescription("Lookback window (e.g. 15m, 1h, 24h, 7d; default 1h)"),
    ),
    level: Flag.optional(
      Flag.ChoiceWithValue("level", [
        ["debug", "debug"],
        ["info", "info"],
        ["warn", "warn"],
        ["error", "error"],
      ] as const),
    ).pipe(Flag.withDescription("Minimum log level")),
    search: Flag.optional(Flag.String("search")).pipe(
      Flag.withDescription("Case-insensitive substring filter on log message"),
    ),
    trace: Flag.optional(Flag.String("trace")).pipe(
      Flag.withDescription("Filter logs belonging to one traceId"),
    ),
    limit: Flag.optional(Flag.Int("limit")).pipe(
      Flag.withDescription("Maximum number of entries to return (1-200, default 50)"),
    ),
    json: jsonFlag,
  },
  ({ app, since, level, search, trace, limit, json }) =>
    Effect.gen(function* () {
      const params = new URLSearchParams();
      if (Option.isSome(since)) params.set("since", since.value);
      if (Option.isSome(level)) params.set("level", level.value);
      if (Option.isSome(search)) params.set("search", search.value);
      if (Option.isSome(trace)) params.set("traceId", trace.value);
      if (Option.isSome(limit)) params.set("limit", String(limit.value));
      const query = params.size === 0 ? "" : `?${params.toString()}`;
      const payload = yield* controlRequest("GET", `/telemetry/apps/${encodeURIComponent(app)}/logs${query}`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      yield* Console.log(renderLogTable(payload, `No logs found for ${app}.`));
    }),
).pipe(Command.withDescription("Read recent structured logs for an app or PR preview"));

const telemetryErrors = Command.make(
  "errors",
  {
    app: appNameArg,
    since: Flag.optional(Flag.String("since")).pipe(
      Flag.withDescription("Lookback window (e.g. 1h, 24h, 7d; default 24h)"),
    ),
    limit: Flag.optional(Flag.Int("limit")).pipe(
      Flag.withDescription("Maximum number of error groups to return (1-100, default 25)"),
    ),
    json: jsonFlag,
  },
  ({ app, since, limit, json }) =>
    Effect.gen(function* () {
      const params = new URLSearchParams();
      if (Option.isSome(since)) params.set("since", since.value);
      if (Option.isSome(limit)) params.set("limit", String(limit.value));
      const query = params.size === 0 ? "" : `?${params.toString()}`;
      const payload = yield* controlRequest("GET", `/telemetry/apps/${encodeURIComponent(app)}/errors${query}`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const groups = asArray(asRecord(payload).errors ?? asRecord(payload).groups);
      if (groups.length === 0) {
        yield* Console.log(`No recent errors for ${app}.`);
        return;
      }
      yield* Console.log(
        formatTable(
          ["COUNT", "LAST SEEN", "SAMPLE TRACE", "MESSAGE"],
          groups.map((group) => {
            const sampleTrace = optStr(group.sampleTraceId);
            return [
              str(group.count, "1"),
              formatTimestamp(optTimestamp(group.lastSeen)),
              sampleTrace !== undefined ? sampleTrace.slice(0, 12) : "-",
              truncate(str(group.message ?? group.fingerprint), 72),
            ];
          }),
        ),
      );
    }),
).pipe(Command.withDescription("Show grouped recent errors for an app or PR preview"));

const telemetryTrace = Command.make(
  "trace",
  {
    traceId: Argument.String("traceId").pipe(Argument.withDescription("Hex traceId")),
    app: Flag.optional(appNameFlag()).pipe(
      Flag.withDescription("Optional app or preview name to scope the trace lookup"),
    ),
    json: jsonFlag,
  },
  ({ traceId, app, json }) =>
    Effect.gen(function* () {
      const path = Option.isSome(app)
        ? `/telemetry/apps/${encodeURIComponent(app.value)}/traces/${encodeURIComponent(traceId)}`
        : `/telemetry/traces/${encodeURIComponent(traceId)}`;
      const payload = yield* controlRequest("GET", path);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const rec = asRecord(payload);
      const spans = asArray(rec.spans);
      const logs = asArray(rec.logs);
      if (spans.length === 0 && logs.length === 0) {
        yield* Console.log(`No spans or logs found for trace ${traceId}.`);
        return;
      }
      if (spans.length > 0) {
        yield* Console.log(
          formatTable(
            ["SERVICE", "SPAN", "STATUS", "DURATION"],
            spans.map((span) => {
              const durationMs = optStr(span.durationMs);
              return [
                str(span.service),
                truncate(str(span.name), 48),
                str(span.status),
                durationMs !== undefined ? `${durationMs}ms` : "-",
              ];
            }),
          ),
        );
      }
      if (logs.length > 0) {
        yield* Console.log(`\n${renderLogTable({ logs }, "")}`);
      }
    }),
).pipe(Command.withDescription("Inspect spans and correlated logs for a traceId"));

const platformLogs = Command.make(
  "platform-logs",
  {
    since: Flag.optional(Flag.String("since")).pipe(
      Flag.withDescription("Lookback window (e.g. 15m, 1h, 24h; default 1h)"),
    ),
    level: Flag.optional(
      Flag.ChoiceWithValue("level", [
        ["debug", "debug"],
        ["info", "info"],
        ["warn", "warn"],
        ["error", "error"],
      ] as const),
    ).pipe(Flag.withDescription("Minimum log level")),
    search: Flag.optional(Flag.String("search")).pipe(
      Flag.withDescription("Case-insensitive substring filter"),
    ),
    trace: Flag.optional(Flag.String("trace")).pipe(
      Flag.withDescription("Filter logs belonging to one traceId"),
    ),
    limit: Flag.optional(Flag.Int("limit")).pipe(
      Flag.withDescription("Maximum number of entries to return (1-200, default 50)"),
    ),
    json: jsonFlag,
  },
  ({ since, level, search, trace, limit, json }) =>
    Effect.gen(function* () {
      const params = new URLSearchParams();
      if (Option.isSome(since)) params.set("since", since.value);
      if (Option.isSome(level)) params.set("level", level.value);
      if (Option.isSome(search)) params.set("search", search.value);
      if (Option.isSome(trace)) params.set("traceId", trace.value);
      if (Option.isSome(limit)) params.set("limit", String(limit.value));
      const query = params.size === 0 ? "" : `?${params.toString()}`;
      const payload = yield* controlRequest("GET", `/telemetry/control-plane/logs${query}`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      yield* Console.log(renderLogTable(payload, "No control-plane logs found."));
    }),
).pipe(Command.withDescription("Read control-plane structured logs (superadmin only)"));

const platformErrors = Command.make(
  "platform-errors",
  {
    since: Flag.optional(Flag.String("since")).pipe(
      Flag.withDescription("Lookback window (e.g. 1h, 24h, 7d; default 24h)"),
    ),
    limit: Flag.optional(Flag.Int("limit")).pipe(
      Flag.withDescription("Maximum number of error groups to return (1-100, default 25)"),
    ),
    json: jsonFlag,
  },
  ({ since, limit, json }) =>
    Effect.gen(function* () {
      const params = new URLSearchParams();
      if (Option.isSome(since)) params.set("since", since.value);
      if (Option.isSome(limit)) params.set("limit", String(limit.value));
      const query = params.size === 0 ? "" : `?${params.toString()}`;
      const payload = yield* controlRequest("GET", `/telemetry/control-plane/errors${query}`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      yield* Console.log(renderLogTable(payload, "No control-plane errors found."));
    }),
).pipe(Command.withDescription("Read grouped control-plane errors (superadmin only)"));

const rotateTelemetryToken = Command.make(
  "rotate-telemetry-token",
  { app: appNameArg, json: jsonFlag },
  ({ app, json }) =>
    Effect.gen(function* () {
      const payload = yield* controlRequest("POST", `/telemetry/apps/${encodeURIComponent(app)}/rotate-token`);
      if (json) {
        yield* printJson(payload);
        return;
      }
      const rec = asRecord(payload);
      yield* Console.log(
        `Rotated telemetry ingest token for ${app} (key version: ${str(rec.keyVersion, str(rec.version))}).`,
      );
    }),
).pipe(Command.withDescription("Rotate an app's OTLP telemetry ingest token (admin only)"));

// ---------------------------------------------------------------------------
// The `control` subtree.
// ---------------------------------------------------------------------------
export const control: Command.Command<"control", {}, {}, CliError.UserError, HttpClient.HttpClient> =
  Command.make("control").pipe(
  Command.withSubcommands([
    apps,
    discover,
    provisionOptions,
    provisionRequirements,
    provision,
    previews,
    history,
    job,
    settings,
    settingsSet,
    acl,
    secrets,
    integrations,
    credentials,
    events,
    telemetryStatus,
    telemetryLogs,
    telemetryErrors,
    telemetryTrace,
    platformLogs,
    platformErrors,
    rotateTelemetryToken,
  ]),
  Command.withDescription(`Manage apps, deployments, webhooks, and telemetry (${controlPlaneUrl})`),
);
