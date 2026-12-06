import { Schema } from "effect";
import { Html } from "effect/ui/html";
import {
  makeSelect,
  SelectChangeReason,
  SelectEvents,
  SelectProps,
  SelectValue as KitSelectValue,
  type SelectItem as KitSelectItem,
} from "effect/ui/kit";
import { CheckIcon, ChevronDownIcon, ChevronUpIcon } from "../lib/icons.ts";
import { decorate, type ViewOptions } from "../lib/view.ts";

export { SelectChangeReason, SelectEvents, SelectProps, KitSelectValue };
export type SelectEvent = typeof SelectEvents.Type;
export type SelectItem = KitSelectItem;
/** Native controlled select. For a styled component, use `StyledSelect`. */
export const Select = makeSelect({ value: Schema.String });

export const SelectTrigger = <M>(h: Html.H<M>, options: ViewOptions & { readonly size?: "default" | "sm" | undefined } = {}) =>
  decorate(
    h.button,
    options,
    "flex w-fit items-center justify-between gap-1.5 rounded-md border border-input bg-transparent py-2 pr-2 pl-2.5 text-sm whitespace-nowrap transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50 data-placeholder:text-muted-foreground data-[size=default]:h-8 data-[size=sm]:h-7 dark:bg-input/30 dark:hover:bg-input/50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
    { "data-slot": "select-trigger", "data-size": options.size ?? "default" },
  );

export const SelectValue = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.span, options, "flex flex-1 text-left", { "data-slot": "select-value" });

export const SelectContent = <B>(builder: B, options: ViewOptions = {}): B =>
  decorate(
    builder,
    options,
    "relative isolate z-50 max-h-(--available-height) min-w-36 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
    { "data-slot": "select-content" },
  );

export const SelectItem = <B>(builder: B, options: ViewOptions = {}): B =>
  decorate(
    builder,
    options,
    "relative flex w-full cursor-default items-center gap-1.5 rounded-md py-1 pr-8 pl-1.5 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
    { "data-slot": "select-item" },
  );

export const SelectLabel = <B>(builder: B, options: ViewOptions = {}): B =>
  decorate(builder, options, "px-1.5 py-1 text-xs text-muted-foreground", { "data-slot": "select-label" });

export const SelectSeparator = <B>(builder: B, options: ViewOptions = {}): B =>
  decorate(builder, options, "pointer-events-none -mx-1 my-1 h-px bg-border", { "data-slot": "select-separator" });

export const SelectScrollUpButton = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "top-0 z-10 flex w-full cursor-default items-center justify-center bg-popover py-1 [&_svg:not([class*='size-'])]:size-4", {
    "data-slot": "select-scroll-up-button",
  }).children(ChevronUpIcon(h));

export const SelectScrollDownButton = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "bottom-0 z-10 flex w-full cursor-default items-center justify-center bg-popover py-1 [&_svg:not([class*='size-'])]:size-4", {
    "data-slot": "select-scroll-down-button",
  }).children(ChevronDownIcon(h));

export const selectChevron = <M>(h: Html.H<M>) => ChevronDownIcon(h).class("pointer-events-none size-4 text-muted-foreground");
export const selectCheck = <M>(h: Html.H<M>) => CheckIcon(h).class("pointer-events-none size-4");

export interface SelectViewOptions {
  readonly props: typeof SelectProps.Type;
  readonly items: ReadonlyArray<KitSelectItem>;
  readonly placeholder?: string | undefined;
  readonly className?: string | undefined;
  readonly size?: "default" | "sm" | undefined;
}

/** A controlled styled Select component; its events are `SelectEvents`. */
export const StyledSelect = Html.component({
  name: "VibevariumSelect",
  props: SelectProps,
  model: Schema.Null,
  message: SelectEvents,
  events: SelectEvents,
}).make({
  init: () => null,
  update: ($, event) => $.emit(event),
  view: (h) =>
    Select(h, {
      props: { side: "bottom", sideOffset: 4, align: "center", alignItemWithTrigger: false, ...h.props },
      onEmit: {
        RequestedOpen: (event) => SelectEvents.RequestedOpen(event),
        RequestedClose: (event) => SelectEvents.RequestedClose(event),
        Picked: (event) => SelectEvents.Picked(event),
        Settled: (event) => SelectEvents.Settled(event),
      },
      view: (select) =>
        h.div.class("contents").children(
          select.trigger(SelectTrigger(h)).children(
            select.value(h.span.class("flex flex-1 text-left").attr("data-slot", "select-value")),
            select.icon(h.span).children(selectChevron(h)),
          ),
          select.positioner(h.div.class("isolate z-50 m-0 overflow-visible border-0 bg-transparent p-0")).children(
            select.popup(SelectContent(h.div)).children(
              select.scrollUpArrow({ element: SelectScrollUpButton(h) }),
              select.list(h.div).children(
                h.props.items.map((item) =>
                  select.item({ element: SelectItem(h.div), value: item.value }).children(
                    select.itemText(h.div.class("flex flex-1 shrink-0 gap-2 whitespace-nowrap")).children(item.label),
                    select.itemIndicator({
                      element: h.span.class("pointer-events-none absolute right-2 flex size-4 items-center justify-center"),
                      value: item.value,
                    })?.children(selectCheck(h)),
                  )
                ),
              ),
              select.scrollDownArrow({ element: SelectScrollDownButton(h) }),
            ),
          ),
        ),
    }),
});

/** Alias for the styled component; `Select` remains the native primitive. */
export const selectView = StyledSelect;
