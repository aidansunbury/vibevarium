import { Schema } from "effect";
import { Html } from "effect/ui/html";
import {
  Dialog,
  DialogDismissReason,
  DialogEvents,
  DialogProps,
  DialogTrigger,
  type DialogTriggerPress,
} from "effect/ui/kit";
import { Button, type ButtonOptions } from "./button.ts";
import { XIcon } from "../lib/icons.ts";
import { cn } from "../lib/utils.ts";
import { decorate, type ViewOptions } from "../lib/view.ts";

export { Dialog, DialogDismissReason, DialogEvents, DialogProps, DialogTrigger };
export type { DialogTriggerPress };
export type DialogEvent = typeof DialogEvents.Type;

export const dialogOverlayClasses = (className?: string): string =>
  cn(
    "fixed inset-0 isolate z-50 bg-black/10 duration-100 supports-backdrop-filter:backdrop-blur-xs data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0",
    className,
  );

export const dialogContentClasses = (className?: string): string =>
  cn(
    "fixed top-1/2 left-1/2 z-50 grid w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl bg-popover p-4 text-sm text-popover-foreground ring-1 ring-foreground/10 duration-100 outline-none sm:max-w-md data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
    className,
  );

/** Apply dialog popup styling to the consumer's own builder. */
export const DialogContent = <B>(builder: B, options: ViewOptions = {}): B =>
  decorate(builder, options, dialogContentClasses(), { "data-slot": "dialog-content" });

export const DialogOverlay = <B>(builder: B, options: ViewOptions = {}): B =>
  decorate(builder, options, dialogOverlayClasses(), { "data-slot": "dialog-overlay" });

export const DialogHeader = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "flex flex-col gap-2", { "data-slot": "dialog-header" });

export const DialogFooter = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.div, options, "-mx-4 -mb-4 flex flex-col-reverse gap-2 rounded-b-xl border-t bg-muted/50 p-4 sm:flex-row sm:justify-end", {
    "data-slot": "dialog-footer",
  });

export const DialogTitle = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.h2, options, "text-base leading-none font-medium", { "data-slot": "dialog-title" });

export const DialogDescription = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(h.p, options, "text-sm text-muted-foreground", { "data-slot": "dialog-description" });

export const DialogTriggerButton = <M>(h: Html.H<M>, options: ButtonOptions<M>) =>
  Button(h, options).attr("data-slot", "dialog-trigger");

export const DialogClose = <M>(h: Html.H<M>, options: ButtonOptions<M> = {}) =>
  Button(h, { variant: "ghost", ...options }).attr("data-slot", "dialog-close");

export const DialogCloseIcon = <M>(h: Html.H<M>, options: ViewOptions = {}) =>
  decorate(
    h.button,
    options,
    "absolute top-2 right-2 inline-flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none",
    { "data-slot": "dialog-close" },
  ).children(XIcon(h).class("size-4"), h.span.class("sr-only").children("Close"));

export interface StyledDialogOptions {
  readonly showCloseButton?: boolean | undefined;
  readonly className?: string | undefined;
}

const DialogStyleProps = Schema.Struct({
  ...DialogProps.fields,
  showCloseButton: Schema.optional(Schema.Boolean),
  className: Schema.optional(Schema.String),
});

/** Styled controlled Dialog component. Content and optional trigger are `slots.default` and `slots.trigger`. */
export const StyledDialog = Html.component({
  name: "VibevariumDialog",
  props: DialogStyleProps,
  model: Schema.Null,
  message: DialogEvents,
  events: DialogEvents,
  slots: ["default", "trigger"],
}).make({
  init: () => null,
  update: ($, event) => $.emit(event),
  view: (h) => Dialog(h, {
    props: h.props,
    onEmit: (event) => event,
    view: (dialog) =>
      h.div.class("contents").children(
        dialog.trigger(DialogTriggerButton(h, {})).children(h.slots.trigger),
        dialog.portal(h.div.attr("data-slot", "dialog-portal"))?.children(
          dialog.backdrop(DialogOverlay(h.div)),
          dialog.viewport(h.div.attr("data-slot", "dialog-viewport")).children(
            dialog.popup(DialogContent(h.div, { className: h.props.className })).children(
              h.slots.default,
              h.props.showCloseButton === false ? undefined : dialog.close(DialogCloseIcon(h)).children(),
            ),
          ),
        ),
      ),
  }),
});
