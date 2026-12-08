import type { View } from "effect/ui";
import { Html } from "effect/ui/html";
import { Tabs, TabsEvents, TabsProps, type TabsTab } from "effect/ui/kit";
import { cn } from "../lib/utils.ts";
import { decorate, type ViewOptions } from "../lib/view.ts";

export { Tabs, TabsEvents, TabsProps };
export type TabsEvent = typeof TabsEvents.Type;
export type { TabsTab };
/** Native controlled tabs are re-exported above. Use `tabsView` for the standard anatomy. */

export const TabsRoot = <B>(builder: B, options: ViewOptions = {}): B =>
  decorate(builder, options, "group/tabs flex gap-2 data-horizontal:flex-col", { "data-slot": "tabs" });

export const tabsListVariants = (options: { readonly variant?: "default" | "line" | undefined; readonly className?: string | undefined } = {}): string =>
  cn(
    "group/tabs-list inline-flex w-fit items-center justify-center rounded-lg p-[3px] text-muted-foreground group-data-horizontal/tabs:h-8 group-data-vertical/tabs:h-fit group-data-vertical/tabs:flex-col",
    options.variant === "line" ? "gap-1 bg-transparent" : "bg-muted",
    options.className,
  );

export const TabsList = <B>(builder: B, options: ViewOptions & { readonly variant?: "default" | "line" | undefined } = {}): B =>
  decorate(builder, options, tabsListVariants(options), { "data-slot": "tabs-list", "data-variant": options.variant ?? "default" });

export const TabsTrigger = <B>(builder: B, options: ViewOptions = {}): B =>
  decorate(
    builder,
    options,
    "relative inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 rounded-md border border-transparent px-2 py-0.5 text-sm font-medium whitespace-nowrap text-foreground/60 transition-all group-data-vertical/tabs:w-full group-data-vertical/tabs:justify-start hover:text-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 dark:text-muted-foreground dark:hover:text-foreground group-data-[variant=default]/tabs-list:data-active:shadow-sm data-active:bg-background data-active:text-foreground dark:data-active:bg-input/30 dark:data-active:text-foreground",
    { "data-slot": "tabs-trigger" },
  );

export const TabsContent = <B>(builder: B, options: ViewOptions = {}): B =>
  decorate(builder, options, "flex-1 text-sm outline-none", { "data-slot": "tabs-content" });

export interface TabsViewOptions<M> {
  readonly props: typeof TabsProps.Type;
  readonly onEmit: View.Child.EmitHandlers<TabsEvent, M>;
  readonly tabs: ReadonlyArray<TabsTab>;
  readonly labels: Readonly<Record<string, View.Input<M, any>>>;
  readonly panels: Readonly<Record<string, View.Input<M, any>>>;
  readonly variant?: "default" | "line" | undefined;
}

/** Complete styled tabs with caller-controlled selected value and panels. */
export const tabsView = <M>(h: Html.H<M>, options: TabsViewOptions<M>) =>
  Tabs(h, {
    props: { ...options.props, tabs: options.tabs },
    onEmit: options.onEmit,
    view: (tabs) =>
      tabs.root(TabsRoot(h.div)).children(
        tabs.list(TabsList(h.div, { variant: options.variant })).children(
          options.tabs.map((tab) => tabs.tab({ element: TabsTrigger(h.button), value: tab.value }).children(options.labels[tab.value] ?? tab.value)),
        ),
        options.tabs.map((tab) => tabs.panel({ element: TabsContent(h.div), value: tab.value })?.children(options.panels[tab.value])),
      ),
  });
