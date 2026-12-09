import { Badge, type BadgeVariant } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Input } from "@vibevarium/ui/components/input";
import { Separator } from "@vibevarium/ui/components/separator";
import {
  ArrowUpRightIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  GitPullRequestIcon,
  InfoIcon,
  Loader2Icon,
  PlugIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  SearchIcon,
  TerminalIcon,
  TriangleAlertIcon,
  XIcon,
} from "@vibevarium/ui/lib/icons";
import { Cause, Effect, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  errorMessage,
  type ErrorGroup,
  type LogEntry,
  type TraceSpan,
  type TraceViewResponse,
} from "../api";
import { AppErrors, AppLogs, AppTrace, TelemetryStatusQuery } from "../data/telemetry";
import { AppRoute } from "../routes";
import { CLI_INSTALL_CMD, CopyBlock, getMcpUrl } from "./setup-dialogs";

const TimeWindow = Schema.Literals(["15m", "1h", "6h", "24h", "7d"]);
type TimeWindow = typeof TimeWindow.Type;

const LevelFilter = Schema.Literals(["all", "debug", "info", "warn", "error"]);
type LevelFilter = typeof LevelFilter.Type;

const ViewMode = Schema.Literals(["logs", "errors"]);
const AgentTab = Schema.Literals(["mcp", "cli"]);

const TIME_WINDOWS: ReadonlyArray<TimeWindow> = ["15m", "1h", "6h", "24h", "7d"];
const LEVEL_FILTERS: ReadonlyArray<{ readonly value: LevelFilter; readonly label: string }> = [
  { value: "all", label: "All" },
  { value: "debug", label: "Debug+" },
  { value: "info", label: "Info+" },
  { value: "warn", label: "Warn+" },
  { value: "error", label: "Error" },
];

const PreviewTarget = Schema.Struct({
  name: Schema.String,
  previewPr: Schema.NullOr(Schema.String),
  status: Schema.String,
});

const AppLogsMessage = UiSchema.TaggedEnum({
  SelectedTarget: { target: Schema.NullOr(Schema.String) },
  SelectedViewMode: { mode: ViewMode },
  SelectedSince: { since: TimeWindow },
  SelectedLevel: { level: LevelFilter },
  UpdatedSearch: { search: Schema.String },
  SetTraceFilter: { traceId: Schema.NullOr(Schema.String) },
  InspectedTrace: { traceId: Schema.NullOr(Schema.String) },
  ToggledRow: { rowKey: Schema.String },
  ResetFilters: {},
  ClickedRefresh: {},
  SelectedAgentTab: { tab: AgentTab },
  ToggledSetupSteps: {},
});

const RefreshTelemetry = Command.make("control-plane/RefreshAppTelemetry", {}, () =>
  Effect.all([
    TelemetryStatusQuery.invalidate(),
    AppLogs.invalidate(),
    AppErrors.invalidate(),
    AppTrace.invalidate(),
  ]).pipe(Effect.as(Component.noop)),
);

// ---------------------------------------------------------------------------
// Pure CLI & MCP snippet builders (exported for tests)
// ---------------------------------------------------------------------------

const SAFE_SHELL_TOKEN = /^[A-Za-z0-9_./:@%+=,-]+$/;

const shellQuote = (value: string): string =>
  SAFE_SHELL_TOKEN.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

export interface LogSnippetOptions {
  readonly app: string;
  readonly since?: string | undefined;
  readonly level?: LevelFilter | undefined;
  readonly search?: string | undefined;
  readonly traceId?: string | null | undefined;
}

export const buildCliLogsCommand = (options: LogSnippetOptions): string => {
  const parts = ["vibevarium", "control", "logs", shellQuote(options.app)];
  if (options.since !== undefined && options.since.length > 0) {
    parts.push("--since", shellQuote(options.since));
  }
  if (options.level !== undefined && options.level !== "all") {
    parts.push("--level", options.level);
  }
  const search = options.search?.trim();
  if (search !== undefined && search.length > 0) {
    parts.push("--search", shellQuote(search));
  }
  const traceId = options.traceId?.trim();
  if (traceId !== undefined && traceId.length > 0) {
    parts.push("--trace", shellQuote(traceId));
  }
  return parts.join(" ");
};

export const buildCliErrorsCommand = (app: string, since = "24h"): string =>
  `vibevarium control errors ${shellQuote(app)} --since ${shellQuote(since)}`;

export const buildCliTraceCommand = (traceId: string, app: string): string =>
  `vibevarium control trace ${shellQuote(traceId)} --app ${shellQuote(app)}`;

export const buildMcpLogsArgs = (options: LogSnippetOptions): string => {
  const payload: Record<string, unknown> = { app: options.app };
  if (options.since !== undefined && options.since.length > 0) payload.since = options.since;
  if (options.level !== undefined && options.level !== "all") payload.level = options.level;
  const search = options.search?.trim();
  if (search !== undefined && search.length > 0) payload.search = search;
  const traceId = options.traceId?.trim();
  if (traceId !== undefined && traceId.length > 0) payload.traceId = traceId;
  return JSON.stringify(payload, null, 2);
};

export const buildMcpErrorsArgs = (app: string, since = "24h"): string =>
  JSON.stringify({ app, since }, null, 2);

export const buildMcpTraceArgs = (traceId: string, app: string): string =>
  JSON.stringify({ traceId, app }, null, 2);

export const buildAgentPrompt = (
  app: string,
  isPreview: boolean,
  traceId?: string | null,
): string => {
  const label = isPreview ? `preview deploy ${app}` : app;
  if (traceId !== undefined && traceId !== null && traceId.trim().length > 0) {
    return `Inspect trace ${traceId.trim()} on ${label} with control_trace, and check surrounding logs using control_app_logs.`;
  }
  return `Check recent errors and logs for ${label} using control_app_errors and control_app_logs, then inspect any failing request with control_trace.`;
};

// ---------------------------------------------------------------------------
// Display helpers
// ---------------------------------------------------------------------------

const formatLogTime = (iso: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${hh}:${mm}:${ss}.${ms}`;
};

const formatRelativeOrLocal = (iso: string): string => {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(ts).toLocaleString();
};

const shortTraceId = (traceId: string): string =>
  traceId.length > 10 ? traceId.slice(0, 8) : traceId;

const levelPillClass = (level: string): string => {
  const lower = level.toLowerCase();
  if (lower === "error" || lower === "fatal") {
    return "border-destructive/40 bg-destructive/12 text-destructive";
  }
  if (lower === "warn" || lower === "warning") {
    return "border-amber-600/35 bg-amber-500/12 text-amber-800 dark:border-amber-400/35 dark:bg-amber-400/15 dark:text-amber-200";
  }
  if (lower === "debug" || lower === "trace") {
    return "border-border bg-muted/60 text-muted-foreground";
  }
  return "border-primary/30 bg-primary/10 text-primary";
};

const shortLevel = (level: string): string => {
  const lower = level.toLowerCase();
  if (lower === "fatal") return "FTL";
  if (lower === "error") return "ERR";
  if (lower === "warn" || lower === "warning") return "WRN";
  if (lower === "debug") return "DBG";
  if (lower === "trace") return "TRC";
  return "INF";
};

const spanStatusVariant = (status: TraceSpan["status"]): BadgeVariant =>
  status === "error" ? "destructive" : status === "ok" ? "success" : "secondary";

const isTelemetryUnconfiguredCause = (cause: Cause.Cause<unknown>): boolean => {
  const err = Option.getOrUndefined(Cause.findErrorOption(cause));
  if (typeof err !== "object" || err === null) return false;
  if ("status" in err && err.status === 503 && "body" in err && typeof err.body === "object" && err.body !== null) {
    return "error" in err.body && err.body.error === "telemetry_not_configured";
  }
  return false;
};

const isRegisteredPreview = (status: string): boolean =>
  status === "up" || status === "down" || status === "unknown";

const pillClass = (active: boolean): string =>
  `inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium transition-colors ${
    active
      ? "border-primary bg-primary text-primary-foreground"
      : "border-border/70 bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
  }`;

const logRowKey = (entry: LogEntry, index: number): string =>
  `${entry.timestamp}:${entry.spanId ?? ""}:${entry.traceId ?? ""}:${index}`;

// ---------------------------------------------------------------------------
// Sub-views
// ---------------------------------------------------------------------------

const unconfiguredNotice = <M>(h: Html.H<M>) =>
  h.div.class("flex items-start gap-3 rounded-md border border-dashed border-border bg-muted/25 p-4 text-sm").children(
    InfoIcon(h).class("mt-0.5 size-4 shrink-0 text-muted-foreground"),
    h.div.class("flex flex-col gap-1").children(
      h.p.class("font-medium text-foreground").children("Telemetry backend is not configured"),
      h.p.class("text-xs leading-relaxed text-muted-foreground").children(
        "This control plane has ",
        h.code.class("rounded bg-muted px-1 py-0.5 font-mono text-[11px]").children("TELEMETRY_PROVIDER=none"),
        ". Set ",
        h.code.class("rounded bg-muted px-1 py-0.5 font-mono text-[11px]").children("AXIOM_API_TOKEN"),
        " in production (or ",
        h.code.class("rounded bg-muted px-1 py-0.5 font-mono text-[11px]").children("TELEMETRY_PROVIDER=memory"),
        " in local dev) to collect and query app & preview logs.",
      ),
    ),
  );

const traceInspector = (
  h: Html.H<typeof AppLogsMessage.Type>,
  traceId: string,
  traceResult: AsyncResult.AsyncResult<TraceViewResponse, unknown>,
  activeTraceFilter: string | null,
) =>
  h.div.class("flex flex-col gap-3 rounded-md border border-primary/35 bg-card p-3.5").children(
    h.div.class("flex flex-wrap items-center justify-between gap-2").children(
      h.div.class("flex min-w-0 flex-wrap items-center gap-2").children(
        Badge(h, { variant: "outline" }).children("Trace"),
        h.code.class("truncate rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground").children(traceId),
      ),
      h.div.class("flex shrink-0 items-center gap-1.5").children(
        activeTraceFilter !== traceId && Button(h, {
          type: "button",
          variant: "outline",
          size: "sm",
          className: "h-7 text-xs",
          onPress: AppLogsMessage.SetTraceFilter({ traceId }),
        }).children("Filter logs"),
        Button(h, {
          type: "button",
          variant: "ghost",
          size: "icon-xs",
          onPress: AppLogsMessage.InspectedTrace({ traceId: null }),
          attrs: { "aria-label": "Close trace inspector" },
        }).children(XIcon(h).class("size-3.5")),
      ),
    ),
    AsyncResult.match(traceResult, {
      onInitial: () => h.p.class("flex items-center gap-2 text-xs text-muted-foreground").children(
        Loader2Icon(h).class("size-3.5 animate-spin"),
        "Loading spans and correlated logs…",
      ),
      onFailure: ({ cause }) => h.p.class("text-xs text-destructive").children(`⚠ ${errorMessage(Cause.squash(cause))}`),
      onSuccess: ({ value }) => {
        const maxDuration = Math.max(1, ...value.spans.map((s) => s.durationMs));
        return h.div.class("flex flex-col gap-3").children(
          value.redactedCount !== undefined && value.redactedCount > 0 &&
            h.p.class("text-xs text-muted-foreground").children(
              `${value.redactedCount} ${value.redactedCount === 1 ? "item" : "items"} from other services omitted by ACL.`,
            ),
          h.div.class("flex flex-col gap-1.5").children(
            h.div.class("text-xs font-medium text-muted-foreground").children(`Spans (${value.spans.length})`),
            value.spans.length === 0
              ? h.p.class("text-xs text-muted-foreground").children("No spans recorded for this trace.")
              : h.ul.class("flex flex-col gap-1.5").children(
                value.spans.map((span) => {
                  const pct = Math.max(4, Math.min(100, Math.round((span.durationMs / maxDuration) * 100)));
                  return h.li.key(span.spanId).class("flex flex-col gap-1 rounded border border-border/70 bg-muted/20 px-2.5 py-2 text-xs").children(
                    h.div.class("flex flex-wrap items-center justify-between gap-2").children(
                      h.span.class("flex min-w-0 items-center gap-1.5 font-mono").children(
                        Badge(h, { variant: spanStatusVariant(span.status) }).children(span.status),
                        h.span.class("truncate font-medium text-foreground").children(span.name),
                        h.span.class("text-muted-foreground").children(`(${span.service})`),
                      ),
                      h.span.class("shrink-0 font-mono tabular-nums text-muted-foreground").children(
                        `${Math.round(span.durationMs * 100) / 100} ms`,
                      ),
                    ),
                    h.div.class("h-1 w-full overflow-hidden rounded-full bg-muted").children(
                      h.div
                        .class(`h-full rounded-full ${span.status === "error" ? "bg-destructive" : "bg-primary/70"}`)
                        .attr("style", `width:${pct}%`),
                    ),
                    span.statusMessage !== undefined &&
                      h.p.class("font-mono text-[11px] text-destructive").children(span.statusMessage),
                  );
                }),
              ),
          ),
          value.logs.length > 0 && h.div.class("flex flex-col gap-1.5").children(
            h.div.class("text-xs font-medium text-muted-foreground").children(`Correlated logs (${value.logs.length})`),
            h.ul.class("divide-y divide-border/60 rounded border border-border/70 font-mono text-xs").children(
              value.logs.map((entry, idx) =>
                h.li.key(`trace-log-${idx}`).class("flex items-baseline gap-2 px-2.5 py-1.5").children(
                  h.span.class("shrink-0 tabular-nums text-muted-foreground").attr("title", entry.timestamp).children(
                    formatLogTime(entry.timestamp),
                  ),
                  h.span.class(`shrink-0 rounded border px-1 py-0.25 text-[10px] font-semibold uppercase ${levelPillClass(entry.level)}`).children(
                    shortLevel(entry.level),
                  ),
                  h.span.class("min-w-0 flex-1 break-words text-foreground").children(entry.message),
                ),
              ),
            ),
          ),
        );
      },
    }),
  );

const logRowView = (
  h: Html.H<typeof AppLogsMessage.Type>,
  entry: LogEntry,
  index: number,
  expanded: boolean,
) => {
  const key = logRowKey(entry, index);
  const hasAttrs = entry.attributes !== undefined && Object.keys(entry.attributes).length > 0;
  const hasDetails = hasAttrs || entry.traceId !== undefined || entry.spanId !== undefined || entry.environment !== undefined;
  return h.li.key(key).class("flex flex-col").children(
    h.div.class("flex items-start gap-2 px-2.5 py-1.5 transition-colors hover:bg-muted/35").children(
      hasDetails
        ? h.button
          .attrs({
            type: "button",
            "aria-expanded": expanded ? "true" : "false",
            "aria-label": expanded ? "Collapse log details" : "Expand log details",
          })
          .class("mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground")
          .on("click", AppLogsMessage.ToggledRow({ rowKey: key }))
          .children(expanded ? ChevronDownIcon(h).class("size-3.5") : ChevronRightIcon(h).class("size-3.5"))
        : h.span.class("inline-block size-4 shrink-0"),
      h.span
        .class("shrink-0 tabular-nums text-muted-foreground")
        .attr("title", entry.timestamp)
        .children(formatLogTime(entry.timestamp)),
      h.span
        .class(`shrink-0 rounded border px-1 py-0.25 text-[10px] font-semibold uppercase leading-tight ${levelPillClass(entry.level)}`)
        .children(shortLevel(entry.level)),
      h.span.class("min-w-0 flex-1 whitespace-pre-wrap break-words text-foreground").children(entry.message),
      entry.traceId !== undefined &&
        h.button
          .attrs({ type: "button", title: `Inspect trace ${entry.traceId}` })
          .class("shrink-0 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 text-[11px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground")
          .on("click", AppLogsMessage.InspectedTrace({ traceId: entry.traceId }))
          .children(shortTraceId(entry.traceId)),
    ),
    expanded && hasDetails &&
      h.div.class("flex flex-col gap-2 border-t border-border/50 bg-muted/25 px-8 py-2 text-[11px]").children(
        h.div.class("flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground").children(
          h.span.children("time: ", h.code.class("text-foreground").children(entry.timestamp)),
          entry.environment !== undefined &&
            h.span.children("env: ", h.code.class("text-foreground").children(entry.environment)),
          entry.traceId !== undefined &&
            h.span.children("traceId: ", h.code.class("text-foreground").children(entry.traceId)),
          entry.spanId !== undefined &&
            h.span.children("spanId: ", h.code.class("text-foreground").children(entry.spanId)),
        ),
        hasAttrs &&
          h.pre.class("overflow-x-auto rounded border border-border/60 bg-background/80 p-2 text-[11px] leading-relaxed text-foreground").children(
            JSON.stringify(entry.attributes, null, 2),
          ),
        entry.traceId !== undefined &&
          h.div.class("flex flex-wrap items-center gap-2").children(
            Button(h, {
              type: "button",
              variant: "outline",
              size: "sm",
              className: "h-6 px-2 text-[11px]",
              onPress: AppLogsMessage.InspectedTrace({ traceId: entry.traceId }),
            }).children("Inspect trace"),
            Button(h, {
              type: "button",
              variant: "ghost",
              size: "sm",
              className: "h-6 px-2 text-[11px]",
              onPress: AppLogsMessage.SetTraceFilter({ traceId: entry.traceId }),
            }).children("Filter logs by trace"),
          ),
      ),
  );
};

const errorGroupRow = (h: Html.H<typeof AppLogsMessage.Type>, group: ErrorGroup) =>
  h.li.key(group.fingerprint).class("flex flex-col gap-1.5 rounded-md border border-border/80 bg-card p-3 text-sm").children(
    h.div.class("flex flex-wrap items-start justify-between gap-2").children(
      h.div.class("flex min-w-0 flex-wrap items-center gap-2").children(
        Badge(h, { variant: "destructive" }).children(`×${group.count}`),
        Badge(h, { variant: "secondary" }).children(group.kind),
        h.span.class("text-xs text-muted-foreground").attr("title", group.lastSeen).children(
          `Last seen ${formatRelativeOrLocal(group.lastSeen)}`,
        ),
      ),
      group.sampleTraceId !== undefined &&
        Button(h, {
          type: "button",
          variant: "outline",
          size: "sm",
          className: "h-7 text-xs",
          onPress: AppLogsMessage.InspectedTrace({ traceId: group.sampleTraceId }),
        }).children(`Inspect trace ${shortTraceId(group.sampleTraceId)}`),
    ),
    h.p.class("break-words font-mono text-xs leading-relaxed text-foreground").children(group.message),
  );

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export const AppLogsPanel = Html.component({
  name: "AppLogsPanel",
  props: Schema.Struct({
    app: Schema.String,
    isPreview: Schema.Boolean,
    parentApp: Schema.NullOr(Schema.String),
    previews: Schema.Array(PreviewTarget),
  }),
  model: Schema.Struct({
    selectedTarget: Schema.NullOr(Schema.String),
    viewMode: ViewMode,
    since: TimeWindow,
    level: LevelFilter,
    search: Schema.String,
    traceFilter: Schema.NullOr(Schema.String),
    inspectedTraceId: Schema.NullOr(Schema.String),
    expandedRows: Schema.Array(Schema.String),
    agentTab: AgentTab,
    showSetupSteps: Schema.Boolean,
  }),
  message: AppLogsMessage,
  queries: {
    status: { query: TelemetryStatusQuery, args: () => ({}) },
    logs: {
      query: AppLogs,
      debounce: "250 millis",
      dropPrevious: true,
      args: ({ model, props }) => {
        if (model.viewMode !== "logs") return undefined;
        const target =
          model.selectedTarget !== null && props.previews.some((p) => p.name === model.selectedTarget)
            ? model.selectedTarget
            : props.app;
        const trimmedSearch = model.search.trim();
        return {
          app: target,
          since: model.since,
          ...(model.level !== "all" ? { level: model.level } : {}),
          ...(trimmedSearch.length > 0 ? { search: trimmedSearch } : {}),
          ...(model.traceFilter !== null ? { traceId: model.traceFilter } : {}),
          limit: 100,
        };
      },
    },
    errors: {
      query: AppErrors,
      dropPrevious: true,
      args: ({ model, props }) => {
        if (model.viewMode !== "errors") return undefined;
        const target =
          model.selectedTarget !== null && props.previews.some((p) => p.name === model.selectedTarget)
            ? model.selectedTarget
            : props.app;
        return {
          app: target,
          since: model.since,
          limit: 50,
        };
      },
    },
    trace: {
      query: AppTrace,
      dropPrevious: true,
      args: ({ model, props }) => {
        if (model.inspectedTraceId === null) return undefined;
        const target =
          model.selectedTarget !== null && props.previews.some((p) => p.name === model.selectedTarget)
            ? model.selectedTarget
            : props.app;
        return { app: target, traceId: model.inspectedTraceId };
      },
    },
  },
}).make({
  init: () => ({
    selectedTarget: null,
    viewMode: "logs",
    since: "1h",
    level: "all",
    search: "",
    traceFilter: null,
    inspectedTraceId: null,
    expandedRows: [],
    agentTab: "mcp",
    showSetupSteps: false,
  }),
  update: {
    SelectedTarget: ($, { target }) =>
      $.evolve({
        selectedTarget: target,
        traceFilter: null,
        inspectedTraceId: null,
        expandedRows: [],
      }),
    SelectedViewMode: ($, { mode }) => $.evolve({ viewMode: mode }),
    SelectedSince: ($, { since }) => $.evolve({ since }),
    SelectedLevel: ($, { level }) => $.evolve({ level }),
    UpdatedSearch: ($, { search }) => $.evolve({ search }),
    SetTraceFilter: ($, { traceId }) => $.evolve({ traceFilter: traceId, viewMode: "logs" }),
    InspectedTrace: ($, { traceId }) => $.evolve({ inspectedTraceId: traceId }),
    ToggledRow: ($, { rowKey }) =>
      $.evolve({
        expandedRows: (current) =>
          current.includes(rowKey) ? current.filter((k) => k !== rowKey) : [...current, rowKey],
      }),
    ResetFilters: ($) =>
      $.evolve({
        since: "1h",
        level: "all",
        search: "",
        traceFilter: null,
      }),
    ClickedRefresh: ($) => $.run(RefreshTelemetry.make({})),
    SelectedAgentTab: ($, { tab }) => $.evolve({ agentTab: tab }),
    ToggledSetupSteps: ($) => $.evolve({ showSetupSteps: !$.model.showSetupSteps }),
  },
  view: (h, model) => {
    const registeredPreviews = h.props.previews.filter((p) => isRegisteredPreview(p.status));
    const activePreview =
      model.selectedTarget !== null
        ? registeredPreviews.find((p) => p.name === model.selectedTarget) ?? null
        : null;
    const activeTarget = activePreview !== null ? activePreview.name : h.props.app;
    const activeIsPreview = h.props.isPreview || activePreview !== null;
    const parentForPreviews = h.props.parentApp ?? h.props.app;

    const status = AsyncResult.isSuccess(h.queries.status) ? h.queries.status.value : null;
    const telemetryConfigured = status === null ? true : status.configured;
    const refreshing = h.queries.logs.waiting || h.queries.errors.waiting || h.queries.trace.waiting;

    const loadedLogs = AsyncResult.isSuccess(h.queries.logs) ? h.queries.logs.value.logs : [];
    const loadedErrors = AsyncResult.isSuccess(h.queries.errors) ? h.queries.errors.value.errors : [];
    const sampleTraceId =
      model.inspectedTraceId ??
      model.traceFilter ??
      loadedLogs.find((l) => l.traceId !== undefined)?.traceId ??
      loadedErrors.find((e) => e.sampleTraceId !== undefined)?.sampleTraceId ??
      "<trace-id>";

    const hasActiveFilters = model.level !== "all" || model.search.trim().length > 0 || model.traceFilter !== null;
    const snippetOpts: LogSnippetOptions = {
      app: activeTarget,
      since: model.since,
      level: model.level,
      search: model.search,
      traceId: model.traceFilter,
    };
    const mcpUrl = getMcpUrl();

    return h.div.class("flex flex-col gap-4").children(
      // Header bar: active environment + Logs/Errors switch + Refresh
      h.div.class("flex flex-wrap items-center justify-between gap-2").children(
        h.div.class("flex flex-wrap items-center gap-2").children(
          h.span.class("inline-flex items-center gap-1.5 text-sm font-medium text-foreground").children(
            ScrollTextIcon(h).class("size-4 text-muted-foreground"),
            activeIsPreview ? "Preview logs" : "Runtime logs",
          ),
          h.code.class("rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground").children(activeTarget),
          Badge(h, { variant: activeIsPreview ? "secondary" : "outline" }).children(
            activeIsPreview ? "preview" : "prod",
          ),
          status !== null &&
            Badge(h, { variant: status.configured ? "ghost" : "secondary" }).children(
              status.configured ? `via ${status.provider}` : "not configured",
            ),
        ),
        h.div.class("flex items-center gap-2").children(
          h.div.class("inline-flex items-center rounded-md border border-border/70 bg-muted/40 p-0.5").attr("role", "group").attr("aria-label", "Log view").children(
            h.button
              .attrs({ type: "button", "aria-pressed": model.viewMode === "logs" ? "true" : "false" })
              .class(`rounded px-2.5 py-1 text-xs font-medium transition-colors ${model.viewMode === "logs" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`)
              .on("click", AppLogsMessage.SelectedViewMode({ mode: "logs" }))
              .children("Logs"),
            h.button
              .attrs({ type: "button", "aria-pressed": model.viewMode === "errors" ? "true" : "false" })
              .class(`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium transition-colors ${model.viewMode === "errors" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"}`)
              .on("click", AppLogsMessage.SelectedViewMode({ mode: "errors" }))
              .children(TriangleAlertIcon(h).class("size-3"), "Errors"),
          ),
          Button(h, {
            type: "button",
            variant: "outline",
            size: "sm",
            disabled: refreshing,
            onPress: AppLogsMessage.ClickedRefresh(),
          }).children(
            RefreshCwIcon(h).class(`size-3.5 ${refreshing ? "animate-spin" : ""}`).attr("data-icon", "inline-start"),
            "Refresh",
          ),
        ),
      ),

      // Deployment target switcher when viewing a parent app that has active PR previews
      !h.props.isPreview && registeredPreviews.length > 0 &&
        h.div.class("flex flex-wrap items-center gap-1.5 rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-xs").children(
          h.span.class("mr-1 font-medium text-muted-foreground").children("Target:"),
          h.button
            .attrs({ type: "button", "aria-pressed": activePreview === null ? "true" : "false" })
            .class(pillClass(activePreview === null))
            .on("click", AppLogsMessage.SelectedTarget({ target: null }))
            .children("Production"),
          registeredPreviews.map((preview) =>
            h.button
              .key(preview.name)
              .attrs({ type: "button", "aria-pressed": activePreview?.name === preview.name ? "true" : "false" })
              .class(pillClass(activePreview?.name === preview.name))
              .on("click", AppLogsMessage.SelectedTarget({ target: preview.name }))
              .children(
                GitPullRequestIcon(h).class("size-3"),
                preview.previewPr !== null ? `PR #${preview.previewPr}` : preview.name,
              ),
          ),
          activePreview !== null &&
            h.a
              .attr("href", AppRoute.App.href({ params: { name: activePreview.name }, search: { tab: "logs" } }))
              .class("ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline")
              .children("Open preview page", ArrowUpRightIcon(h).class("size-3")),
        ),

      // Parent link when viewing a preview deploy directly
      h.props.isPreview && h.props.parentApp !== null &&
        h.p.class("text-xs text-muted-foreground").children(
          "Showing preview telemetry for ",
          h.code.class("rounded bg-muted px-1 py-0.5 font-mono").children(h.props.app),
          ". Access inherits from ",
          h.a
            .attr("href", AppRoute.App.href({ params: { name: h.props.parentApp }, search: { tab: "logs" } }))
            .class("underline underline-offset-4 hover:text-foreground")
            .children(h.props.parentApp),
          ".",
        ),

      // Filter bar
      h.div.class("flex flex-wrap items-center gap-2 rounded-md border border-border/70 bg-muted/20 p-2").children(
        h.div.class("flex flex-wrap items-center gap-1").attr("role", "group").attr("aria-label", "Time window").children(
          TIME_WINDOWS.map((win) =>
            h.button
              .key(win)
              .attrs({ type: "button", "aria-pressed": model.since === win ? "true" : "false" })
              .class(pillClass(model.since === win))
              .on("click", AppLogsMessage.SelectedSince({ since: win }))
              .children(win),
          ),
        ),
        model.viewMode === "logs" && h.div.class("h-4 w-px bg-border/80 hidden sm:block"),
        model.viewMode === "logs" &&
          h.div.class("flex flex-wrap items-center gap-1").attr("role", "group").attr("aria-label", "Minimum level").children(
            LEVEL_FILTERS.map((item) =>
              h.button
                .key(item.value)
                .attrs({ type: "button", "aria-pressed": model.level === item.value ? "true" : "false" })
                .class(pillClass(model.level === item.value))
                .on("click", AppLogsMessage.SelectedLevel({ level: item.value }))
                .children(item.label),
            ),
          ),
        model.viewMode === "logs" &&
          h.div.class("relative flex min-w-[11rem] flex-1 items-center").children(
            SearchIcon(h).class("pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"),
            Input(h, {
              value: model.search,
              onUpdate: (search) => AppLogsMessage.UpdatedSearch({ search }),
              className: "h-7 bg-background pl-8 pr-7 text-xs",
            }).attrs({ placeholder: "Filter messages…", "aria-label": "Filter log messages" }),
            model.search.length > 0 &&
              h.button
                .attrs({ type: "button", "aria-label": "Clear search" })
                .class("absolute right-2 text-muted-foreground hover:text-foreground")
                .on("click", AppLogsMessage.UpdatedSearch({ search: "" }))
                .children(XIcon(h).class("size-3.5")),
          ),
      ),

      // Active trace filter chip
      model.traceFilter !== null &&
        h.div.class("flex items-center gap-2 text-xs").children(
          h.span.class("text-muted-foreground").children("Filtered by trace:"),
          h.code.class("rounded bg-muted px-1.5 py-0.5 font-mono text-foreground").children(model.traceFilter),
          Button(h, {
            type: "button",
            variant: "ghost",
            size: "sm",
            className: "h-6 px-2 text-xs",
            onPress: AppLogsMessage.SetTraceFilter({ traceId: null }),
          }).children(XIcon(h).class("size-3"), "Clear"),
        ),

      // Inline trace inspector
      model.inspectedTraceId !== null &&
        traceInspector(h, model.inspectedTraceId, h.queries.trace, model.traceFilter),

      // Main log / error output
      !telemetryConfigured
        ? unconfiguredNotice(h)
        : model.viewMode === "logs"
        ? AsyncResult.match(h.queries.logs, {
            onInitial: () => h.div.class("flex items-center gap-2 rounded-md border border-border/70 p-6 text-sm text-muted-foreground").children(
              Loader2Icon(h).class("size-4 animate-spin"),
              `Loading logs for ${activeTarget}…`,
            ),
            onFailure: ({ cause }) =>
              isTelemetryUnconfiguredCause(cause)
                ? unconfiguredNotice(h)
                : h.div.class("rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive").children(
                    `⚠ ${errorMessage(Cause.squash(cause))}`,
                  ),
            onSuccess: ({ value }) =>
              value.logs.length === 0
                ? h.div.class("flex flex-col items-center gap-2 rounded-md border border-dashed border-border/80 bg-muted/15 px-4 py-8 text-center").children(
                    h.p.class("text-sm font-medium text-foreground").children(
                      `No logs for ${value.app} in the last ${model.since}`,
                    ),
                    h.p.class("max-w-md text-xs text-muted-foreground").children(
                      hasActiveFilters
                        ? "Try widening the time window, lowering the level filter, or clearing your search."
                        : "Logs appear here as soon as the app emits structured OTel log records to the control plane.",
                    ),
                    hasActiveFilters &&
                      Button(h, {
                        type: "button",
                        variant: "outline",
                        size: "sm",
                        className: "mt-1",
                        onPress: AppLogsMessage.ResetFilters(),
                      }).children("Reset filters"),
                  )
                : h.div.class("flex flex-col gap-1.5").children(
                    h.div.class("flex items-center justify-between text-xs text-muted-foreground").children(
                      h.span.children(
                        `Showing ${value.logs.length} ${value.logs.length === 1 ? "entry" : "entries"} (newest first)`,
                      ),
                      h.span.children("Click a row to inspect attributes, or click a trace ID to view spans"),
                    ),
                    h.ul.class("max-h-[30rem] divide-y divide-border/60 overflow-y-auto rounded-md border border-border/80 bg-card font-mono text-xs").children(
                      value.logs.map((entry, idx) =>
                        logRowView(h, entry, idx, model.expandedRows.includes(logRowKey(entry, idx))),
                      ),
                    ),
                  ),
          })
        : AsyncResult.match(h.queries.errors, {
            onInitial: () => h.div.class("flex items-center gap-2 rounded-md border border-border/70 p-6 text-sm text-muted-foreground").children(
              Loader2Icon(h).class("size-4 animate-spin"),
              `Loading error summary for ${activeTarget}…`,
            ),
            onFailure: ({ cause }) =>
              isTelemetryUnconfiguredCause(cause)
                ? unconfiguredNotice(h)
                : h.div.class("rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive").children(
                    `⚠ ${errorMessage(Cause.squash(cause))}`,
                  ),
            onSuccess: ({ value }) =>
              value.errors.length === 0
                ? h.div.class("rounded-md border border-dashed border-border/80 bg-muted/15 px-4 py-8 text-center").children(
                    h.p.class("text-sm font-medium text-foreground").children(
                      `No errors for ${value.app} in the last ${model.since}`,
                    ),
                    h.p.class("mt-1 text-xs text-muted-foreground").children(
                      "Error logs and failed OTel spans are grouped automatically by fingerprint.",
                    ),
                  )
                : h.ul.class("flex flex-col gap-2").children(
                    value.errors.map((group) => errorGroupRow(h, group)),
                  ),
          }),

      Separator(h),

      // Agent Access Guide (MCP & CLI)
      h.section
        .attr("aria-label", "Agent access to logs via MCP and CLI")
        .class("flex flex-col gap-3.5 rounded-lg border border-border/80 bg-muted/20 p-4")
        .children(
          h.div.class("flex flex-wrap items-start justify-between gap-3").children(
            h.div.class("flex min-w-0 flex-col gap-1").children(
              h.h3.class("flex items-center gap-2 text-sm font-semibold text-foreground").children(
                model.agentTab === "mcp"
                  ? PlugIcon(h).class("size-4 text-primary")
                  : TerminalIcon(h).class("size-4 text-primary"),
                "Let your agent view these logs",
              ),
              h.p.class("text-xs leading-relaxed text-muted-foreground").children(
                "Agents connected via MCP or the Vibevarium CLI can query logs, grouped errors, and traces for ",
                h.code.class("rounded bg-muted px-1 py-0.5 font-mono text-foreground").children(activeTarget),
                " using your platform auth — no Axiom or Cloudflare credentials needed. Commands below reflect your current filters.",
              ),
            ),
            h.div
              .class("inline-flex shrink-0 items-center rounded-md border border-border/70 bg-background p-0.5")
              .attr("role", "tablist")
              .attr("aria-label", "Agent access method")
              .children(
                h.button
                  .attrs({ type: "button", role: "tab", "aria-selected": model.agentTab === "mcp" ? "true" : "false" })
                  .class(`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${model.agentTab === "mcp" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`)
                  .on("click", AppLogsMessage.SelectedAgentTab({ tab: "mcp" }))
                  .children(PlugIcon(h).class("size-3.5"), "MCP"),
                h.button
                  .attrs({ type: "button", role: "tab", "aria-selected": model.agentTab === "cli" ? "true" : "false" })
                  .class(`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-xs font-medium transition-colors ${model.agentTab === "cli" ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`)
                  .on("click", AppLogsMessage.SelectedAgentTab({ tab: "cli" }))
                  .children(TerminalIcon(h).class("size-3.5"), "CLI"),
              ),
          ),

          model.agentTab === "mcp"
            ? h.div.class("flex flex-col gap-3").children(
                CopyBlock(h, {
                  key: `mcp-prompt-${activeTarget}-${model.inspectedTraceId ?? ""}`,
                  props: {
                    label: "Prompt your agent",
                    code: buildAgentPrompt(activeTarget, activeIsPreview, model.inspectedTraceId),
                  },
                }),
                h.div.class("grid gap-3").children(
                  CopyBlock(h, {
                    key: `mcp-logs-${activeTarget}-${model.since}-${model.level}-${model.search}-${model.traceFilter ?? ""}`,
                    props: {
                      label: "Tool: control_app_logs (recent logs for this deployment)",
                      code: buildMcpLogsArgs(snippetOpts),
                    },
                  }),
                  CopyBlock(h, {
                    key: `mcp-errors-${activeTarget}-${model.since}`,
                    props: {
                      label: "Tool: control_app_errors (grouped errors & sample traceId)",
                      code: buildMcpErrorsArgs(activeTarget, model.since),
                    },
                  }),
                  CopyBlock(h, {
                    key: `mcp-trace-${activeTarget}-${sampleTraceId}`,
                    props: {
                      label: "Tool: control_trace (spans + correlated logs for one request)",
                      code: buildMcpTraceArgs(sampleTraceId, activeTarget),
                    },
                  }),
                ),
                h.div.class("flex flex-col gap-2 rounded-md border border-border/70 bg-background/70 p-3").children(
                  h.button
                    .attrs({ type: "button", "aria-expanded": model.showSetupSteps ? "true" : "false" })
                    .class("flex w-full items-center justify-between text-left text-xs font-medium text-foreground")
                    .on("click", AppLogsMessage.ToggledSetupSteps())
                    .children(
                      h.span.class("flex items-center gap-1.5").children(
                        model.showSetupSteps ? ChevronDownIcon(h).class("size-3.5") : ChevronRightIcon(h).class("size-3.5"),
                        "First time? Connect your MCP client to ",
                        h.code.class("rounded bg-muted px-1 py-0.5 font-mono text-[11px]").children(mcpUrl),
                      ),
                      h.span.class("text-muted-foreground").children(model.showSetupSteps ? "Hide" : "Show setup"),
                    ),
                  model.showSetupSteps && h.div.class("mt-1 flex flex-col gap-3").children(
                    CopyBlock(h, {
                      key: "mcp-setup-claude",
                      props: {
                        label: "Claude Code",
                        code: `claude mcp add --transport http vibevarium ${mcpUrl}`,
                      },
                    }),
                    CopyBlock(h, {
                      key: "mcp-setup-json",
                      props: {
                        label: "Cursor / MCP JSON config",
                        code: JSON.stringify({ mcpServers: { vibevarium: { url: mcpUrl } } }, null, 2),
                      },
                    }),
                    h.p.class("text-xs text-muted-foreground").children(
                      "OAuth signs your MCP client in automatically via browser. For headless CI/agents, mint a Personal API Token in ",
                      h.a.attr("href", AppRoute.Profile.href()).class("underline underline-offset-4 hover:text-foreground").children("Profile"),
                      " or a Service Account key in the ",
                      h.strong("Access"),
                      " tab.",
                    ),
                  ),
                ),
              )
            : h.div.class("flex flex-col gap-3").children(
                CopyBlock(h, {
                  key: `cli-logs-${activeTarget}-${model.since}-${model.level}-${model.search}-${model.traceFilter ?? ""}`,
                  props: {
                    label: "Read recent logs (matches your current filters)",
                    code: buildCliLogsCommand(snippetOpts),
                  },
                }),
                CopyBlock(h, {
                  key: `cli-errors-${activeTarget}-${model.since}`,
                  props: {
                    label: "Read grouped errors & failed spans",
                    code: buildCliErrorsCommand(activeTarget, model.since),
                  },
                }),
                CopyBlock(h, {
                  key: `cli-trace-${activeTarget}-${sampleTraceId}`,
                  props: {
                    label: "Inspect a single trace (spans + correlated logs)",
                    code: buildCliTraceCommand(sampleTraceId, activeTarget),
                  },
                }),
                CopyBlock(h, {
                  key: `cli-previews-${parentForPreviews}`,
                  props: {
                    label: "Discover PR preview names to pass as <app>",
                    code: `vibevarium control previews --app ${shellQuote(parentForPreviews)}`,
                  },
                }),
                h.div.class("flex flex-col gap-2 rounded-md border border-border/70 bg-background/70 p-3").children(
                  h.button
                    .attrs({ type: "button", "aria-expanded": model.showSetupSteps ? "true" : "false" })
                    .class("flex w-full items-center justify-between text-left text-xs font-medium text-foreground")
                    .on("click", AppLogsMessage.ToggledSetupSteps())
                    .children(
                      h.span.class("flex items-center gap-1.5").children(
                        model.showSetupSteps ? ChevronDownIcon(h).class("size-3.5") : ChevronRightIcon(h).class("size-3.5"),
                        "First time? Install the vibevarium CLI & sign in",
                      ),
                      h.span.class("text-muted-foreground").children(model.showSetupSteps ? "Hide" : "Show setup"),
                    ),
                  model.showSetupSteps && h.div.class("mt-1 flex flex-col gap-3").children(
                    CopyBlock(h, {
                      key: "cli-setup-install",
                      props: { label: "1. Install CLI", code: CLI_INSTALL_CMD },
                    }),
                    CopyBlock(h, {
                      key: "cli-setup-login",
                      props: { label: "2. Sign in with SSO", code: "vibevarium login" },
                    }),
                  ),
                ),
              ),
        ),
    );
  },
});
