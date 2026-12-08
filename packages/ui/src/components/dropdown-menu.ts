import type { View } from "effect/ui";
import { Html } from "effect/ui/html";
import { Menu, MenuEvents, MenuProps, type MenuItem as KitMenuItem } from "effect/ui/kit";
import { CheckIcon, ChevronDownIcon, ChevronRightIcon } from "../lib/icons.ts";
import { Button, type ButtonOptions } from "./button.ts";
import { cn } from "../lib/utils.ts";
import { decorate, type ViewOptions } from "../lib/view.ts";

export { Menu as DropdownMenu, MenuEvents, MenuProps };
export type DropdownMenuEvents = typeof MenuEvents.Type;
export type DropdownMenuItem = KitMenuItem;

export const dropdownMenuContentClasses = (className?: string): string =>
  cn(
    "z-50 max-h-(--available-height) min-w-32 origin-(--transform-origin) overflow-x-hidden overflow-y-auto rounded-lg bg-popover p-1 text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 outline-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:overflow-hidden data-closed:fade-out-0 data-closed:zoom-out-95",
    className,
  );

const itemClasses =
  "group/dropdown-menu-item relative flex cursor-default items-center gap-1.5 rounded-md px-1.5 py-1 text-sm outline-hidden select-none focus:bg-accent focus:text-accent-foreground data-highlighted:bg-accent data-highlighted:text-accent-foreground data-inset:pl-7 data-disabled:pointer-events-none data-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

export const DropdownMenuTrigger = <M>(h: Html.H<M>, options: ButtonOptions<M> = {}) =>
  Button(h, { variant: "ghost", ...options }).attr("data-slot", "dropdown-menu-trigger");

export const DropdownMenuContent = <B>(builder: B, options: ViewOptions = {}): B =>
  decorate(builder, options, dropdownMenuContentClasses(), { "data-slot": "dropdown-menu-content" });

export const DropdownMenuItem = <B>(builder: B, options: ViewOptions & {
  readonly variant?: "default" | "destructive" | undefined;
  readonly inset?: boolean | undefined;
} = {}): B =>
  decorate(
    builder,
    options,
    cn(
      itemClasses,
      options.variant === "destructive" &&
        "data-[variant=destructive]:text-destructive data-[variant=destructive]:focus:bg-destructive/10 data-[variant=destructive]:focus:text-destructive",
    ),
    {
      "data-slot": "dropdown-menu-item",
      "data-inset": options.inset === true ? "" : undefined,
      "data-variant": options.variant ?? "default",
    },
  );

export const DropdownMenuCheckboxItem = <B>(builder: B, options: ViewOptions = {}): B =>
  decorate(builder, options, cn(itemClasses, "py-1 pr-8 pl-1.5"), { "data-slot": "dropdown-menu-checkbox-item" });

export const DropdownMenuRadioItem = DropdownMenuCheckboxItem;

export const DropdownMenuLabel = <M>(h: Html.H<M>, options: ViewOptions & { readonly inset?: boolean | undefined } = {}) =>
  decorate(h.div, options, "px-1.5 py-1 text-xs font-medium text-muted-foreground data-inset:pl-7", {
    "data-slot": "dropdown-menu-label",
    "data-inset": options.inset === true ? "" : undefined,
  });

export const DropdownMenuSeparator = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "-mx-1 my-1 h-px bg-border", { "data-slot": "dropdown-menu-separator" });

export const DropdownMenuShortcut = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.span, options, "ml-auto text-xs tracking-widest text-muted-foreground", {
    "data-slot": "dropdown-menu-shortcut",
  });

export const DropdownMenuSubTrigger = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, itemClasses, { "data-slot": "dropdown-menu-sub-trigger" })
    .children(ChevronRightIcon(h).class("ml-auto"));

/** Checkmark children for checkbox/radio indicators. */
export const dropdownMenuCheck = <M>(h: Html.H<M>) => CheckIcon(h).class("size-4");

export const dropdownMenuChevron = <M>(h: Html.H<M>) => ChevronDownIcon(h).class("ml-auto size-4 text-muted-foreground");

export interface DropdownMenuViewItem extends KitMenuItem {
  readonly kind?: "item" | "link" | "checkbox" | "radio" | undefined;
  readonly destructive?: boolean | undefined;
  readonly href?: string | undefined;
}

export interface DropdownMenuViewOptions<M> {
  readonly props: Omit<typeof MenuProps.Type, "items">;
  readonly onEmit: View.Child.EmitHandlers<DropdownMenuEvents, M>;
  readonly items: ReadonlyArray<DropdownMenuViewItem>;
  readonly trigger: View.Input<M, any>;
  readonly triggerOptions?: ButtonOptions<M> | undefined;
}

/** A complete common dropdown menu, including actions/checks/radios. */
export const dropdownMenuView = <M>(h: Html.H<M>, options: DropdownMenuViewOptions<M>) =>
  Menu(h, {
    props: { align: "start", sideOffset: 4, ...options.props, items: options.items },
    onEmit: options.onEmit,
    view: (menu) =>
      h.div.class("contents").children(
        menu.trigger({ element: DropdownMenuTrigger(h, options.triggerOptions ?? {}) }).children(options.trigger),
        menu.positioner(h.div.class("isolate z-50 m-0 overflow-visible border-0 bg-transparent p-0 outline-none")).children(
          menu.popup(DropdownMenuContent(h.div)).children(
            options.items.map((item) => {
              if (item.kind === "link") {
                return menu.linkItem({ element: DropdownMenuItem(h.a.attr("href", item.href), { variant: item.destructive ? "destructive" : "default" }), value: item.value }).children(item.label);
              }
              if (item.kind === "checkbox") {
                return menu.checkboxItem({ element: DropdownMenuCheckboxItem(h.div), value: item.value }).children(
                  item.label,
                  menu.checkboxItemIndicator({ element: h.span.class("pointer-events-none absolute right-2 flex items-center justify-center"), value: item.value })?.children(dropdownMenuCheck(h)),
                );
              }
              if (item.kind === "radio") {
                return menu.radioItem({ element: DropdownMenuRadioItem(h.div), value: item.value }).children(
                  item.label,
                  menu.radioItemIndicator({ element: h.span.class("pointer-events-none absolute right-2 flex items-center justify-center"), value: item.value })?.children(dropdownMenuCheck(h)),
                );
              }
              return menu.item({ element: DropdownMenuItem(h.div, { variant: item.destructive ? "destructive" : "default" }), value: item.value }).children(item.label);
            }),
          ),
        ),
      ),
  });
