import type { Html } from "effect/ui/html";
import { decorate, type ViewOptions } from "../lib/view.ts";

/** A styled label. Pass `for` in `attrs` or chain `.attr("for", id)`. */
export const Label = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(
    h.label,
    options,
    "flex items-center gap-2 text-sm leading-none font-medium select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
    { "data-slot": "label" },
  );
