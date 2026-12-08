import { Badge, type BadgeVariant } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import {
  ArrowUpRightIcon,
  ChevronRightIcon,
  GitBranchIcon,
  GlobeIcon,
  LayoutGridIcon,
  RadarIcon,
  RefreshCwIcon,
} from "@vibevarium/ui/lib/icons";
import { Cause, Effect, Option, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";
import { errorMessage, isUnauthenticated, type AppRow } from "../api";
import { Apps, Discover } from "../data";
import { AppRoute } from "../routes";

const GalleryMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {},
  ClickedDiscover: {},
  CompletedDiscovery: {},
  FailedDiscovery: { reason: Schema.String },
});

const RefreshApps = Command.make("control-plane/RefreshApps", {}, () =>
  Apps.invalidate().pipe(Effect.as(Component.noop)));

const statusVariant = (status: AppRow["status"]): BadgeVariant =>
  status === "up" ? "success" : status === "down" ? "destructive" : "secondary";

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

const formatLastSeen = (value: string | null): string => {
  if (value === null) return "Never seen";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? `Last seen ${value}` : `Last seen ${date.toLocaleString()}`;
};

const appCard = <M>(h: Html.H<M>, app: AppRow) => {
  const siteUrl = deployedSiteUrl(app);
  const repoUrl = httpRepoUrl(app);
  return Card(h, {
    className: "relative justify-between transition-colors hover:bg-muted/30 hover:ring-foreground/20 focus-within:ring-2 focus-within:ring-ring",
  }).key(app.name).children(
    CardHeader(h).children(
      h.div.class("flex items-start justify-between gap-2").children(
        CardTitle(h, { className: "min-w-0 truncate" }).children(
          h.a
            .attr("href", AppRoute.App.href({ params: { name: app.name } }))
            .class("after:absolute after:inset-0 focus:outline-none")
            .children(app.name),
        ),
        h.div.class("flex shrink-0 items-center gap-1.5").children(
          app.previewOf !== null && Badge(h, { variant: "secondary" }).children("preview"),
          Badge(h, { variant: statusVariant(app.status) }).children(app.status),
        ),
      ),
      app.previewOf !== null && CardDescription(h).children(
        `Preview of ${app.previewOf}${app.previewPr ? ` · PR #${app.previewPr}` : ""}`,
      ),
    ),
    CardContent(h, { className: "flex flex-1 flex-col justify-between gap-4" }).children(
      h.div.class("relative z-10 flex flex-col gap-1.5").children(
        h.a.attrs({ href: siteUrl, target: "_blank", rel: "noreferrer" })
          .class("inline-flex max-w-full items-center gap-1.5 self-start rounded-md px-1.5 py-1 -mx-1.5 text-sm text-foreground/85 transition-colors hover:bg-muted hover:text-foreground")
          .children(
            GlobeIcon(h).class("size-3.5 shrink-0 text-muted-foreground"),
            h.span.class("truncate").children(displayUrl(siteUrl)),
            ArrowUpRightIcon(h).class("size-3.5 shrink-0 text-muted-foreground"),
          ),
        repoUrl !== null && h.a.attrs({ href: repoUrl, target: "_blank", rel: "noreferrer" })
          .class("inline-flex max-w-full items-center gap-1.5 self-start rounded-md px-1.5 py-1 -mx-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground")
          .children(
            GitBranchIcon(h).class("size-3.5 shrink-0"),
            h.span.class("truncate").children(displayUrl(repoUrl)),
            ArrowUpRightIcon(h).class("size-3.5 shrink-0 opacity-70"),
          ),
      ),
      h.div.class("flex items-center justify-between gap-2 border-t pt-3 text-xs text-muted-foreground").children(
        h.span.class("truncate").attr("title", app.lastSeenAt ?? undefined).children(formatLastSeen(app.lastSeenAt)),
        h.span.class("inline-flex shrink-0 items-center gap-0.5 font-medium text-muted-foreground transition-colors group-hover/card:text-foreground").children(
          "Details",
          ChevronRightIcon(h).class("size-3.5"),
        ),
      ),
    ),
  );
};

export const GalleryPage = Html.component({
  name: "GalleryPage",
  model: Schema.Null,
  message: GalleryMessage,
  queries: { apps: { query: Apps, args: () => ({}) } },
}).make({
  init: () => null,
  update: {
    ClickedRefresh: ($) => $.run(RefreshApps.make({})),
    ClickedDiscover: ($) => $.run(Discover.make({}).pipe(Command.match({
      onSuccess: () => GalleryMessage.CompletedDiscovery(),
      onFailure: (error) => GalleryMessage.FailedDiscovery({ reason: errorMessage(error) }),
    }))),
    CompletedDiscovery: ($) => $.send(ToastProvider, {
      _tag: "RequestedAdd",
      toast: { id: "discovery-complete", title: "Discovery complete", type: "success" },
    }),
    FailedDiscovery: ($, { reason }) => $.send(ToastProvider, {
      _tag: "RequestedAdd",
      toast: { id: "discovery-failed", title: reason, type: "error", priority: "high" },
    }),
  },
  view: (h) =>
    h.div.class("flex flex-col gap-5").children(
      h.div.class("flex flex-wrap items-start justify-between gap-3").children(
        h.div.class("flex flex-col gap-1").children(
          h.h1.class("flex items-center gap-2 text-lg font-medium tracking-tight").children(
            LayoutGridIcon(h).class("size-5 text-muted-foreground"),
            "Registered apps",
          ),
          h.p.class("text-sm text-muted-foreground").children(
            "Apps registered with the gateway, with status and last-seen time.",
          ),
        ),
        h.div.class("flex items-center gap-2").children(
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
            h.isRunning(Discover) ? "Running…" : "Run discovery",
          ),
        ),
      ),
      AsyncResult.match(h.queries.apps, {
        onInitial: () => Card(h).children(
          CardContent(h).children(h.p.class("text-sm text-muted-foreground").children("Loading…")),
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
        onSuccess: ({ value }) => value.apps.length === 0
          ? Card(h).children(
            CardContent(h).children(
              h.p.class("text-sm text-muted-foreground").children(
                "No apps registered. ",
                h.a.attr("href", AppRoute.Scaffold.href()).class("underline").children("Scaffold one"),
                ".",
              ),
            ),
          )
          : h.div.class("grid gap-4 sm:grid-cols-2 lg:grid-cols-3").children(
            value.apps.map((app) => appCard(h, app)),
          ),
      }),
    ),
}).pipe(Component.provide([Apps.layer, Discover.layer]));
