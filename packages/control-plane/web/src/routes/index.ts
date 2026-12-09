import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent } from "@vibevarium/ui/components/card";
import { Input } from "@vibevarium/ui/components/input";
import {
  ArrowUpRightIcon,
  ChevronRightIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  GlobeIcon,
  type Icon,
  LayoutGridIcon,
  LockIcon,
  PlusIcon,
  RadarIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  SearchIcon,
  UsersIcon,
  WrenchIcon,
  XIcon,
} from "@vibevarium/ui/lib/icons";
import { Cause, Effect, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";
import { API_ORIGIN, errorMessage, isUnauthenticated, type AppRow } from "../api";
import { Apps, Discover } from "../data";
import { AppRoute } from "../routes";

const VisibilityFilter = Schema.Literals(["all", "public", "private"]);
type VisibilityFilter = typeof VisibilityFilter.Type;

const GalleryMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {},
  ClickedDiscover: {},
  CompletedDiscovery: {},
  FailedDiscovery: { reason: Schema.String },
  UpdatedSearch: { query: Schema.String },
  SelectedFilter: { filter: VisibilityFilter },
  ToggledPreviews: {},
  FailedIcon: { key: Schema.String },
});

const RefreshApps = Command.make("control-plane/RefreshApps", {}, () =>
  Apps.invalidate().pipe(Effect.as(Component.noop)));

export const deployedSiteUrl = (app: Pick<AppRow, "url" | "siteUrl">): string =>
  app.siteUrl ?? app.url.replace(/\/mcp\/?$/, "");

export const httpRepoUrl = (app: Pick<AppRow, "repoUrl">): string | null =>
  typeof app.repoUrl === "string" && /^https?:\/\//i.test(app.repoUrl) ? app.repoUrl : null;

const displayUrl = (raw: string): string => {
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname.replace(/\/+$/, "");
    return path.length > 0 ? `${parsed.host}${path}` : parsed.host;
  } catch {
    return raw;
  }
};

const formatSlugTitle = (name: string): string =>
  name
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");

const formatRelativeTime = (value: string | null): string => {
  if (value === null) return "Never checked";
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return `Seen ${value}`;
  const diffSec = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (diffSec < 45) return "Just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86_400)}d ago`;
};

const resolveIconUrl = (iconUrl: string | null | undefined): string | null => {
  if (!iconUrl) return null;
  if (/^https?:\/\//i.test(iconUrl) || iconUrl.startsWith("data:")) return iconUrl;
  return API_ORIGIN === "" ? iconUrl : `${API_ORIGIN}${iconUrl}`;
};

const MONOGRAM_TONES = [
  "bg-emerald-900/10 text-emerald-900 dark:bg-emerald-400/15 dark:text-emerald-200",
  "bg-amber-900/10 text-amber-900 dark:bg-amber-400/15 dark:text-amber-200",
  "bg-sky-900/10 text-sky-900 dark:bg-sky-400/15 dark:text-sky-200",
  "bg-rose-900/10 text-rose-900 dark:bg-rose-400/15 dark:text-rose-200",
  "bg-violet-900/10 text-violet-900 dark:bg-violet-400/15 dark:text-violet-200",
  "bg-teal-900/10 text-teal-900 dark:bg-teal-400/15 dark:text-teal-200",
] as const;

const toneForName = (name: string): string => {
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = ((hash << 5) - hash + name.charCodeAt(i)) | 0;
  }
  return MONOGRAM_TONES[Math.abs(hash) % MONOGRAM_TONES.length] ?? MONOGRAM_TONES[0];
};

const statusDotClass = (status: AppRow["status"]): string =>
  status === "up"
    ? "bg-emerald-600 dark:bg-emerald-400"
    : status === "down"
    ? "bg-destructive"
    : "bg-muted-foreground/50";

const statusLabel = (status: AppRow["status"]): string =>
  status === "up" ? "Live" : status === "down" ? "Offline" : "Pending";

const isPrivateApp = (app: AppRow): boolean => app.visibility === "restricted";

const matchesQuery = (app: AppRow, query: string): boolean => {
  if (query.length === 0) return true;
  const hay = [
    app.name,
    app.displayTitle ?? "",
    app.description ?? "",
    deployedSiteUrl(app),
    app.previewOf ?? "",
  ].join(" ").toLowerCase();
  return query.split(/\s+/).every((term) => hay.includes(term));
};

const appIconTile = <M>(
  h: Html.H<M>,
  app: AppRow,
  failedIcons: ReadonlyArray<string>,
  onError: (key: string) => M,
) => {
  const src = resolveIconUrl(app.iconUrl);
  const iconKey = src === null ? "" : `${app.name}:${src}`;
  const showImage = src !== null && !failedIcons.includes(iconKey);
  const title = app.displayTitle?.trim() || formatSlugTitle(app.name);
  const initial = title.slice(0, 1).toUpperCase();

  if (showImage) {
    const img = h.img
      .attrs({
        src,
        alt: `${title} icon`,
        loading: "lazy",
        decoding: "async",
        ...(API_ORIGIN !== "" && !src.startsWith("data:") ? { crossorigin: "use-credentials" } : {}),
      })
      .class("size-7 object-contain")
      .on("error", onError(iconKey));
    return h.div
      .class("flex size-11 shrink-0 items-center justify-center border border-border/70 bg-background p-1.5 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.2)]")
      .children(img);
  }

  return h.div
    .class(`flex size-11 shrink-0 items-center justify-center border border-border/70 font-serif text-lg font-medium select-none ${toneForName(app.name)}`)
    .attr("aria-hidden", "true")
    .children(initial);
};

const visibilityPill = <M>(h: Html.H<M>, priv: boolean) =>
  priv
    ? h.span
      .class("inline-flex shrink-0 items-center gap-1 border border-amber-700/35 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium tracking-wide text-amber-900 uppercase dark:border-amber-400/35 dark:bg-amber-400/10 dark:text-amber-200")
      .attr("title", "Private — restricted to invited members and admins")
      .children(LockIcon(h).class("size-3"), "Private")
    : h.span
      .class("inline-flex shrink-0 items-center gap-1 border border-primary/35 bg-primary/8 px-1.5 py-0.5 text-[11px] font-medium tracking-wide text-primary uppercase")
      .attr("title", "Public to workspace — available to every authenticated platform user")
      .children(GlobeIcon(h).class("size-3"), "Public");

const appCard = (
  h: Html.H<typeof GalleryMessage.Type>,
  app: AppRow,
  failedIcons: ReadonlyArray<string>,
) => {
  const siteUrl = deployedSiteUrl(app);
  const repoUrl = httpRepoUrl(app);
  const priv = isPrivateApp(app);
  const title = app.displayTitle?.trim() || formatSlugTitle(app.name);
  const toolCount = app.toolCount ?? 0;
  const memberCount = app.memberCount ?? 0;

  return h.article
    .key(app.name)
    .class(
      `group/card relative flex flex-col justify-between border bg-card transition-colors hover:border-foreground/55 hover:bg-muted/20 ${
        priv ? "border-border/80" : "border-border/70"
      }`,
    )
    .children(
      h.div.class("flex flex-col gap-3 p-4").children(
        // Top row: favicon plate + title/slug + visibility pill
        h.div.class("flex items-start gap-3").children(
          appIconTile(h, app, failedIcons, (key) => GalleryMessage.FailedIcon({ key })),
          h.div.class("min-w-0 flex-1").children(
            h.div.class("flex items-start justify-between gap-2").children(
              h.h3.class("min-w-0 truncate text-base font-medium leading-tight text-foreground").children(
                h.a
                  .attr("href", AppRoute.App.href({ params: { name: app.name } }))
                  .class("hover:text-primary focus:outline-none")
                  .children(title),
              ),
              visibilityPill(h, priv),
            ),
            h.div.class("mt-1 flex items-center gap-2 text-xs text-muted-foreground").children(
              h.code.class("truncate font-mono text-[11px] text-muted-foreground").children(app.name),
              h.span.class("text-border").children("·"),
              h.span.class("inline-flex shrink-0 items-center gap-1.5").children(
                h.span.class(`size-1.5 rounded-full ${statusDotClass(app.status)}`),
                h.span.class(app.status === "down" ? "font-medium text-destructive" : "").children(statusLabel(app.status)),
              ),
            ),
          ),
        ),

        // Description (from scraped <meta name="description"> or fallback copy)
        app.description
          ? h.p.class("line-clamp-2 min-h-[2.5rem] text-sm leading-snug text-muted-foreground").children(app.description)
          : h.p.class("min-h-[2.5rem] text-sm italic leading-snug text-muted-foreground/65").children(
            app.previewOf !== null
              ? `Preview deployment for ${app.previewOf}${app.previewPr ? ` (PR #${app.previewPr})` : ""}.`
              : "No description published yet.",
          ),

        // Metadata row: domain, tool count, member count (private), repo link
        h.div.class("flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-muted-foreground").children(
          h.a
            .attrs({ href: siteUrl, target: "_blank", rel: "noreferrer" })
            .class("inline-flex max-w-full items-center gap-1 truncate font-mono text-[11px] text-foreground/80 underline-offset-4 hover:text-primary hover:underline")
            .children(h.span.class("truncate").children(displayUrl(siteUrl))),
          toolCount > 0 && h.span
            .class("inline-flex shrink-0 items-center gap-1")
            .attr("title", `${toolCount} MCP ${toolCount === 1 ? "tool" : "tools"} discovered`)
            .children(
              WrenchIcon(h).class("size-3 text-muted-foreground/80"),
              `${toolCount} ${toolCount === 1 ? "tool" : "tools"}`,
            ),
          priv && memberCount > 0 && h.span
            .class("inline-flex shrink-0 items-center gap-1")
            .attr("title", `${memberCount} invited ${memberCount === 1 ? "member" : "members"}`)
            .children(
              UsersIcon(h).class("size-3 text-muted-foreground/80"),
              `${memberCount} ${memberCount === 1 ? "member" : "members"}`,
            ),
          repoUrl !== null && h.a
            .attrs({ href: repoUrl, target: "_blank", rel: "noreferrer", title: "Source repository" })
            .class("inline-flex shrink-0 items-center gap-1 hover:text-foreground")
            .children(GitBranchIcon(h).class("size-3"), "Repo"),
        ),
      ),

      // Footer bar: last seen + clear Manage / Open split
      h.div.class("flex items-center justify-between gap-2 border-t border-border/60 bg-muted/25 px-4 py-2 text-xs").children(
        h.span
          .class("truncate text-muted-foreground")
          .attr("title", app.lastSeenAt ?? undefined)
          .children(formatRelativeTime(app.lastSeenAt)),
        h.div.class("flex shrink-0 items-center gap-2").children(
          h.a
            .attr("href", AppRoute.App.href({ params: { name: app.name }, search: { tab: "logs" } }))
            .class("inline-flex items-center gap-1 px-1.5 py-1 font-medium text-muted-foreground transition-colors hover:text-foreground")
            .children(ScrollTextIcon(h).class("size-3.5"), "Logs"),
          h.a
            .attr("href", AppRoute.App.href({ params: { name: app.name } }))
            .class("inline-flex items-center gap-0.5 px-1.5 py-1 font-medium text-muted-foreground transition-colors hover:text-foreground")
            .children("Manage", ChevronRightIcon(h).class("size-3.5")),
          h.a
            .attrs({ href: siteUrl, target: "_blank", rel: "noreferrer" })
            .class("inline-flex items-center gap-1 border border-border/80 bg-background px-2.5 py-1 font-medium text-foreground transition-colors hover:border-primary hover:bg-primary hover:text-primary-foreground")
            .children("Open", ArrowUpRightIcon(h).class("size-3.5")),
        ),
      ),
    );
};

const previewRow = (
  h: Html.H<typeof GalleryMessage.Type>,
  app: AppRow,
  failedIcons: ReadonlyArray<string>,
) => {
  const siteUrl = deployedSiteUrl(app);
  const priv = isPrivateApp(app);
  return h.div
    .key(app.name)
    .class("flex flex-wrap items-center justify-between gap-3 border border-border/60 bg-card px-3.5 py-2.5 text-sm")
    .children(
      h.div.class("flex min-w-0 items-center gap-3").children(
        appIconTile(h, app, failedIcons, (key) => GalleryMessage.FailedIcon({ key })),
        h.div.class("min-w-0").children(
          h.div.class("flex flex-wrap items-center gap-2").children(
            h.a
              .attr("href", AppRoute.App.href({ params: { name: app.name } }))
              .class("font-medium text-foreground hover:text-primary")
              .children(app.displayTitle?.trim() || app.name),
            Badge(h, { variant: "secondary" }).children(
              GitPullRequestIcon(h).class("size-3"),
              app.previewPr ? `PR #${app.previewPr}` : "preview",
            ),
            visibilityPill(h, priv),
          ),
          h.div.class("mt-0.5 flex items-center gap-2 text-xs text-muted-foreground").children(
            h.span.children(`Preview of ${app.previewOf ?? "app"}`),
            h.span.class("text-border").children("·"),
            h.span.class("inline-flex items-center gap-1").children(
              h.span.class(`size-1.5 rounded-full ${statusDotClass(app.status)}`),
              statusLabel(app.status),
            ),
            h.span.class("text-border").children("·"),
            h.code.class("truncate font-mono text-[11px]").children(displayUrl(siteUrl)),
          ),
        ),
      ),
      h.div.class("flex shrink-0 items-center gap-2 text-xs").children(
        h.a
          .attr("href", AppRoute.App.href({ params: { name: app.name }, search: { tab: "logs" } }))
          .class("inline-flex items-center gap-1 px-2 py-1 font-medium text-muted-foreground hover:text-foreground")
          .children(ScrollTextIcon(h).class("size-3.5"), "Logs"),
        h.a
          .attr("href", AppRoute.App.href({ params: { name: app.name } }))
          .class("px-2 py-1 font-medium text-muted-foreground hover:text-foreground")
          .children("Details"),
        h.a
          .attrs({ href: siteUrl, target: "_blank", rel: "noreferrer" })
          .class("inline-flex items-center gap-1 border border-border/80 bg-background px-2.5 py-1 font-medium text-foreground transition-colors hover:border-primary hover:bg-primary hover:text-primary-foreground")
          .children("Open", ArrowUpRightIcon(h).class("size-3.5")),
      ),
    );
};

const sectionHeader = <M>(
  h: Html.H<M>,
  options: {
    readonly icon: Icon;
    readonly title: string;
    readonly subtitle: string;
    readonly count: number;
    readonly accentClass?: string | undefined;
  },
) =>
  h.div.class("flex flex-wrap items-baseline justify-between gap-2 border-b border-border/70 pb-2").children(
    h.div.class("flex flex-wrap items-baseline gap-2.5").children(
      h.h2.class("flex items-center gap-2 text-base font-medium tracking-tight text-foreground").children(
        options.icon(h).class(`size-4 ${options.accentClass ?? "text-muted-foreground"}`),
        options.title,
      ),
      h.span.class("text-xs text-muted-foreground").children(options.subtitle),
    ),
    h.span.class("font-mono text-xs text-muted-foreground").children(
      `${options.count} ${options.count === 1 ? "app" : "apps"}`,
    ),
  );

const filterButton = <M>(
  h: Html.H<M>,
  options: {
    readonly label: string;
    readonly count: number;
    readonly active: boolean;
    readonly icon?: Icon | undefined;
    readonly onClick: M;
  },
) =>
  h.button
    .attrs({ type: "button", "aria-pressed": options.active ? "true" : "false" })
    .class(
      `inline-flex items-center gap-1.5 border px-2.5 py-1 text-xs font-medium transition-colors ${
        options.active
          ? "border-primary bg-primary text-primary-foreground"
          : "border-transparent bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
      }`,
    )
    .on("click", options.onClick)
    .children(
      options.icon !== undefined && options.icon(h).class("size-3.5"),
      options.label,
      h.span
        .class(
          `font-mono text-[11px] ${
            options.active ? "text-primary-foreground/80" : "text-muted-foreground/80"
          }`,
        )
        .children(String(options.count)),
    );

export const GalleryPage = Html.component({
  name: "GalleryPage",
  model: Schema.Struct({
    search: Schema.String,
    filter: VisibilityFilter,
    showPreviews: Schema.Boolean,
    failedIcons: Schema.Array(Schema.String),
  }),
  message: GalleryMessage,
  queries: { apps: { query: Apps, args: () => ({}) } },
}).make({
  init: () => ({
    search: "",
    filter: "all" as const,
    showPreviews: false,
    failedIcons: [],
  }),
  update: {
    ClickedRefresh: ($) => $.run(RefreshApps.make({})),
    ClickedDiscover: ($) => $.run(Discover.make({}).pipe(Command.match({
      onSuccess: () => GalleryMessage.CompletedDiscovery(),
      onFailure: (error) => GalleryMessage.FailedDiscovery({ reason: errorMessage(error) }),
    }))),
    CompletedDiscovery: ($) => $.evolve({ failedIcons: [] }).send(ToastProvider, {
      _tag: "RequestedAdd",
      toast: { id: "discovery-complete", title: "Discovery & favicon sync complete", type: "success" },
    }),
    FailedDiscovery: ($, { reason }) => $.send(ToastProvider, {
      _tag: "RequestedAdd",
      toast: { id: "discovery-failed", title: reason, type: "error", priority: "high" },
    }),
    UpdatedSearch: ($, { query }) => $.evolve({ search: query }),
    SelectedFilter: ($, { filter }) => $.evolve({ filter }),
    ToggledPreviews: ($) => $.evolve({ showPreviews: !$.model.showPreviews }),
    FailedIcon: ($, { key }) =>
      $.model.failedIcons.includes(key)
        ? $
        : $.evolve({ failedIcons: [...$.model.failedIcons, key] }),
  },
  view: (h, model) =>
    h.div.class("flex flex-col gap-6").children(
      // Page header
      h.div.class("flex flex-wrap items-start justify-between gap-4 border-b-[3px] border-double border-border/70 pb-4").children(
        h.div.class("flex flex-col gap-1").children(
          h.h1.class("flex items-center gap-2 text-2xl font-medium tracking-tight").children(
            LayoutGridIcon(h).class("size-5 text-primary"),
            "App gallery",
          ),
          h.p.class("text-sm text-muted-foreground").children(
            "Launch workspace apps and private tools, synced with live status and favicons.",
          ),
        ),
        h.div.class("flex flex-wrap items-center gap-2").children(
          Button(h, {
            variant: "outline",
            size: "sm",
            disabled: h.queries.apps.waiting,
            onPress: GalleryMessage.ClickedRefresh(),
          }).children(
            RefreshCwIcon(h).attr("data-icon", "inline-start"),
            "Refresh",
          ),
          Button(h, {
            variant: "outline",
            size: "sm",
            disabled: h.isRunning(Discover),
            onPress: GalleryMessage.ClickedDiscover(),
          }).children(
            RadarIcon(h).attr("data-icon", "inline-start"),
            h.isRunning(Discover) ? "Discovering…" : "Run discovery",
          ),
          h.a
            .attr("href", AppRoute.Scaffold.href())
            .class("inline-flex h-8 items-center gap-1.5 border border-primary bg-primary px-3 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90")
            .children(PlusIcon(h).class("size-3.5"), "New app"),
        ),
      ),

      AsyncResult.match(h.queries.apps, {
        onInitial: () => Card(h).children(
          CardContent(h).children(h.p.class("text-sm text-muted-foreground").children("Loading apps…")),
        ),
        onFailure: (failure) => {
          const error = Option.getOrUndefined(Cause.findErrorOption(failure.cause));
          const text = error === undefined ? Cause.pretty(failure.cause) : errorMessage(error);
          return Card(h).children(
            CardContent(h).children(
              h.p.class("text-sm text-destructive").children(
                error !== undefined && isUnauthenticated(error) ? "Session expired — log in again." : `⚠ ${text}`,
              ),
            ),
          );
        },
        onSuccess: ({ value }) => {
          if (value.apps.length === 0) {
            return Card(h).children(
              CardContent(h).children(
                h.p.class("text-sm text-muted-foreground").children(
                  "No apps registered yet. ",
                  h.a.attr("href", AppRoute.Scaffold.href()).class("underline hover:text-foreground").children("Provision one"),
                  ".",
                ),
              ),
            );
          }

          const prodApps = value.apps.filter((app) => app.previewOf === null);
          const previewApps = value.apps.filter((app) => app.previewOf !== null);

          const totalPublic = prodApps.filter((app) => !isPrivateApp(app)).length;
          const totalPrivate = prodApps.filter((app) => isPrivateApp(app)).length;

          const query = model.search.trim().toLowerCase();
          const matchingProd = prodApps.filter((app) => matchesQuery(app, query));
          const matchingPreviews = previewApps.filter((app) => matchesQuery(app, query));

          const publicApps = matchingProd.filter((app) => !isPrivateApp(app));
          const privateApps = matchingProd.filter((app) => isPrivateApp(app));

          const showPublicSection = (model.filter === "all" || model.filter === "public") && publicApps.length > 0;
          const showPrivateSection = (model.filter === "all" || model.filter === "private") && privateApps.length > 0;
          const filteredPreviews = matchingPreviews.filter((app) =>
            model.filter === "all"
              ? true
              : model.filter === "private"
              ? isPrivateApp(app)
              : !isPrivateApp(app)
          );
          const nothingMatched = !showPublicSection && !showPrivateSection && (!model.showPreviews || filteredPreviews.length === 0);

          return h.div.class("flex flex-col gap-6").children(
            // Filter & search toolbar
            h.div.class("flex flex-wrap items-center justify-between gap-3 border border-border/70 bg-card/60 p-2").children(
              h.div.class("flex flex-wrap items-center gap-1").attr("role", "group").attr("aria-label", "Filter by visibility").children(
                filterButton(h, {
                  label: "All",
                  count: prodApps.length,
                  active: model.filter === "all",
                  onClick: GalleryMessage.SelectedFilter({ filter: "all" }),
                }),
                filterButton(h, {
                  label: "Public",
                  icon: GlobeIcon,
                  count: totalPublic,
                  active: model.filter === "public",
                  onClick: GalleryMessage.SelectedFilter({ filter: "public" }),
                }),
                filterButton(h, {
                  label: "Private",
                  icon: LockIcon,
                  count: totalPrivate,
                  active: model.filter === "private",
                  onClick: GalleryMessage.SelectedFilter({ filter: "private" }),
                }),
              ),
              h.div.class("flex flex-1 flex-wrap items-center justify-end gap-2 sm:flex-initial").children(
                previewApps.length > 0 && h.button
                  .attrs({ type: "button", "aria-pressed": model.showPreviews ? "true" : "false" })
                  .class(
                    `inline-flex h-8 items-center gap-1.5 border px-2.5 text-xs font-medium transition-colors ${
                      model.showPreviews
                        ? "border-foreground/50 bg-muted text-foreground"
                        : "border-border/70 bg-background text-muted-foreground hover:text-foreground"
                    }`,
                  )
                  .on("click", GalleryMessage.ToggledPreviews())
                  .children(
                    GitPullRequestIcon(h).class("size-3.5"),
                    "Previews",
                    h.span.class("font-mono text-[11px] opacity-80").children(String(previewApps.length)),
                  ),
                h.div.class("relative flex w-full items-center sm:w-64").children(
                  SearchIcon(h).class("pointer-events-none absolute left-2.5 size-3.5 text-muted-foreground"),
                  Input(h, {
                    value: model.search,
                    onUpdate: (q) => GalleryMessage.UpdatedSearch({ query: q }),
                    className: "pl-8 pr-7 bg-background",
                  }).attrs({ placeholder: "Search apps, domains…", "aria-label": "Search apps" }),
                  model.search.length > 0 && h.button
                    .attrs({ type: "button", "aria-label": "Clear search" })
                    .class("absolute right-2 text-muted-foreground hover:text-foreground")
                    .on("click", GalleryMessage.UpdatedSearch({ query: "" }))
                    .children(XIcon(h).class("size-3.5")),
                ),
              ),
            ),

            // Empty search/filter state
            nothingMatched && h.div.class("border border-dashed border-border/70 bg-card/40 px-6 py-10 text-center").children(
              h.p.class("text-sm font-medium text-foreground").children("No matching apps"),
              h.p.class("mt-1 text-xs text-muted-foreground").children(
                query.length > 0
                  ? `Nothing matched "${model.search.trim()}". Try a different term or reset filters.`
                  : "No apps in this visibility tier yet.",
              ),
            ),

            // Public / Workspace section
            showPublicSection && h.section.class("flex flex-col gap-3.5").children(
              sectionHeader(h, {
                icon: GlobeIcon,
                title: "Public apps",
                subtitle: "Available to everyone on the platform",
                count: publicApps.length,
                accentClass: "text-primary",
              }),
              h.div.class("grid gap-4 sm:grid-cols-2 lg:grid-cols-3").children(
                publicApps.map((app) => appCard(h, app, model.failedIcons)),
              ),
            ),

            // Private / Restricted section
            showPrivateSection && h.section.class("flex flex-col gap-3.5").children(
              sectionHeader(h, {
                icon: LockIcon,
                title: "Private apps",
                subtitle: "Restricted to invited members & admins",
                count: privateApps.length,
                accentClass: "text-amber-700 dark:text-amber-300",
              }),
              h.div.class("grid gap-4 sm:grid-cols-2 lg:grid-cols-3").children(
                privateApps.map((app) => appCard(h, app, model.failedIcons)),
              ),
            ),

            // PR Previews section (shown on toggle)
            model.showPreviews && filteredPreviews.length > 0 && h.section.class("flex flex-col gap-3").children(
              sectionHeader(h, {
                icon: GitPullRequestIcon,
                title: "Pull request previews",
                subtitle: "Ephemeral environments inheriting parent app access",
                count: filteredPreviews.length,
              }),
              h.div.class("flex flex-col gap-2").children(
                filteredPreviews.map((app) => previewRow(h, app, model.failedIcons)),
              ),
            ),
          );
        },
      }),
    ),
}).pipe(Component.provide([Apps.layer, Discover.layer]));
