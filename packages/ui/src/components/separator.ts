import type { Html } from "effect/ui/html";
import { Separator as KitSeparator } from "effect/ui/kit";
import { decorate, type ViewOptions } from "../lib/view.ts";

export interface SeparatorOptions extends ViewOptions {
  readonly orientation?: "horizontal" | "vertical" | undefined;
}

/** Native kit separator with the design-system styles. */
export const Separator = <M>(h: Html.H<M>, options: SeparatorOptions = {}) =>
  decorate(
    KitSeparator(h, { props: { orientation: options.orientation ?? "horizontal" } }),
    options,
    "shrink-0 bg-border data-horizontal:h-px data-horizontal:w-full data-vertical:w-px data-vertical:self-stretch",
    { "data-slot": "separator" },
  );
