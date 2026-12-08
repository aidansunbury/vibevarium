import type { View } from "effect/ui";
import type { Html } from "effect/ui/html";
import { decorate, type ViewOptions } from "../lib/view.ts";

const ink = "currentColor";
const glass = "var(--logo-glass, var(--background))";
const bracket = "var(--logo-bracket, var(--brand-bracket, #c88439))";

const stroke = (color: string, width: string, d: string) => ({
  d,
  stroke: color,
  "stroke-width": width,
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
});

/** Native SVG logo builder; chain `.class("size-5")` or other SVG attributes. */
export const Logo = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.svg, options, "size-6", {
    "data-slot": "logo",
    viewBox: "0 0 120 138",
    fill: "none",
    "aria-hidden": "true",
  }).children(
    h.rect.attrs({ x: "27", y: "4", width: "66", height: "14", rx: "5", fill: ink }),
    h.path.attrs(stroke(ink, "6", "M34 20v6c-7 6-15 10-15 25v50c0 14 10 22 28 22h26c18 0 28-8 28-22V51c0-15-8-19-15-25v-6")),
    h.path.attrs(stroke(glass, "3", "M44 31h18M74 31h3")),
    h.path.attrs(stroke(glass, "3", "M28 49c-3 4-3 9-3 14M25 68v3")),
    h.path.attrs(stroke(bracket, "5.5", "M54 42l-9 8 9 8M66 42l9 8-9 8")),
    h.path.attrs(stroke(ink, "4.5", "M60 64v14")),
    h.path.attrs({ d: "M60 76c-9 0-17-5-20-13 9 0 17 5 20 13z", fill: ink }),
    h.path.attrs({ d: "M60 76c9 0 17-5 20-13-9 0-17 5-20 13z", fill: ink }),
    h.path.attrs(stroke(ink, "3", "M44 102c-7 0-12 3-15 9M35 103l-6-4M38 106l-3 7M42 108l-2 6")),
    h.path.attrs(stroke(ink, "3", "M76 102c7 0 12 3 15 9M85 103l6-4M82 106l3 7M78 108l2 6")),
    h.path.attrs({ d: "M53 89c0-6 3-9 7-9s7 3 7 9", stroke: ink, "stroke-width": "4.5", "stroke-linecap": "round" }),
    h.path.attrs({ d: "M60 96h12v5c0 10-5 17-12 22z", fill: ink }),
    h.path.attrs(stroke(ink, "4.5", "M48 96h24v5c0 10-5 17-12 22-7-5-12-12-12-22v-5z")),
    h.path.attrs(stroke(glass, "2.4", "M65 101l4-3M66 107l3 3")),
  );

export interface LogoLockupOptions<M, C extends View.Children<M>> extends ViewOptions {
  /** Wordmark content. Defaults to `vibevarium`. */
  readonly children?: C | undefined;
}

/** Mark plus wordmark for headers. */
export const LogoLockup = <M, C extends View.Children<M> = []>(
  h: Html.H<M>,
  options: LogoLockupOptions<M, C> = {},
) =>
  decorate(h.span, options, "inline-flex items-center gap-2", { "data-slot": "logo-lockup" }).children(
    Logo(h, { className: "h-6 w-auto shrink-0" }),
    h.span.class("font-semibold tracking-[0.01em]").style({ fontFamily: "var(--font-display)" })
      .children(options.children ?? "vibevarium"),
  );
