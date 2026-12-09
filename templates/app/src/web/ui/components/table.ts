import type { Html } from "effect/ui/html";
import { decorate, type ViewOptions } from "../lib/view.ts";

/** A table with the legacy scroll container retained through `forward`. */
export const Table = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.table, options, "w-full caption-bottom text-sm", { "data-slot": "table" })
    .forward((table) => h.div.class("relative w-full overflow-x-auto").attr("data-slot", "table-container").children(table));

export const TableHeader = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.thead, options, "[&_tr]:border-b", { "data-slot": "table-header" });

export const TableBody = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.tbody, options, "[&_tr:last-child]:border-0", { "data-slot": "table-body" });

export const TableFooter = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.tfoot, options, "border-t bg-muted/50 font-medium [&>tr]:last:border-b-0", {
    "data-slot": "table-footer",
  });

export const TableRow = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.tr, options, "border-b transition-colors hover:bg-muted/50 data-[state=selected]:bg-muted", {
    "data-slot": "table-row",
  });

export const TableHead = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.th, options, "h-10 px-2 text-left align-middle font-medium whitespace-nowrap text-muted-foreground", {
    "data-slot": "table-head",
  });

export const TableCell = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.td, options, "p-2 align-middle", { "data-slot": "table-cell" });

export const TableCaption = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.caption, options, "mt-4 text-sm text-muted-foreground", { "data-slot": "table-caption" });
