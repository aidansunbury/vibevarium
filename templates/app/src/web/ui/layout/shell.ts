import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { cn } from "../lib/utils.ts";
import { decorate, type ViewOptions } from "../lib/view.ts";

export const Shell = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "min-h-svh bg-background text-foreground", { "data-slot": "shell" });

export const ShellHeader = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(
    h.header,
    options,
    "sticky top-0 z-40 flex h-14 items-center gap-3 border-b-0 bg-background px-4 sm:px-6",
    { "data-slot": "shell-header", style: "border-bottom:var(--rule)" },
  );

export const ShellHeaderTitle = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "flex min-w-0 items-baseline gap-2 text-sm", { "data-slot": "shell-header-title" });

export const ShellHeaderActions = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "ml-auto flex items-center gap-2", { "data-slot": "shell-header-actions" });

export interface ShellBodyOptions<M, C extends View.Children<M>> extends ViewOptions {
  readonly sidebar?: C | undefined;
  readonly children: C;
}

/** Shell body with optional sidebar and a main content hole. */
export const ShellBody = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: ShellBodyOptions<M, C>,
) =>
  h.div.attrs(options.attrs ?? {})
    .class(cn("mx-auto flex w-full max-w-5xl gap-6 px-4 py-6 sm:px-6", options.className))
    .attr("data-slot", "shell-body")
    .children(
      options.sidebar === undefined
        ? undefined
        : h.aside.class("hidden w-56 shrink-0 md:block").attr("data-slot", "shell-sidebar").children(options.sidebar),
      h.main.class("flex min-w-0 flex-1 flex-col gap-4").attr("data-slot", "shell-main").children(options.children),
    );
