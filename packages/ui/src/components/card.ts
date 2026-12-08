import type { Html } from "effect/ui/html";
import { decorate, type ViewOptions } from "../lib/view.ts";

export interface CardOptions extends ViewOptions {
  readonly size?: "default" | "sm" | undefined;
}

export const Card = <M>(h: Html.H<M>, options: CardOptions = {}) =>
  decorate(
    h.div,
    options,
    "group/card flex flex-col gap-(--card-spacing) overflow-hidden rounded-xl bg-card py-(--card-spacing) text-sm text-card-foreground ring-1 ring-foreground/10 [--card-spacing:--spacing(4)] has-data-[slot=card-footer]:pb-0 data-[size=sm]:[--card-spacing:--spacing(3)]",
    { "data-slot": "card", "data-size": options.size ?? "default" },
  );

export const CardHeader = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(
    h.div,
    options,
    "grid auto-rows-min items-start gap-1 rounded-t-xl px-(--card-spacing) has-data-[slot=card-action]:grid-cols-[1fr_auto] has-data-[slot=card-description]:grid-rows-[auto_auto]",
    { "data-slot": "card-header" },
  );

export const CardTitle = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "text-base leading-snug font-medium group-data-[size=sm]/card:text-sm", {
    "data-slot": "card-title",
  });

export const CardDescription = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "text-sm text-muted-foreground", { "data-slot": "card-description" });

export const CardAction = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "col-start-2 row-span-2 row-start-1 self-start justify-self-end", {
    "data-slot": "card-action",
  });

export const CardContent = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "px-(--card-spacing)", { "data-slot": "card-content" });

export const CardFooter = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "flex items-center rounded-b-xl border-t bg-muted/50 p-(--card-spacing)", {
    "data-slot": "card-footer",
  });
