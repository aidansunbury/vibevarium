import { Schema } from "effect";
import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  ToastProvider as KitToastProvider,
  Toaster as ToasterService,
  ToasterRelay,
  ToastProviderProps,
} from "effect/ui/kit";
import { CircleCheckIcon, InfoIcon, Loader2Icon, OctagonXIcon, TriangleAlertIcon, XIcon } from "../lib/icons.ts";
import { decorate, type ViewOptions } from "../lib/view.ts";

export interface ToasterOptions extends ViewOptions {
  readonly timeout?: number | undefined;
  readonly limit?: number | undefined;
  readonly topLayer?: boolean | undefined;
  readonly swipeDirections?: ToastProviderProps["swipeDirections"] | undefined;
}

const toastClasses =
  "group/toast relative flex w-80 max-w-[calc(100vw-2rem)] items-start gap-2 rounded-lg bg-popover p-3 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 transition-all duration-150 data-starting-style:translate-y-2 data-starting-style:opacity-0 data-ending-style:translate-x-4 data-ending-style:opacity-0";

const toastIcon = <M>(h: Html.H<M>, type: string | undefined) => {
  const Icon = type === "success"
    ? CircleCheckIcon
    : type === "error"
    ? OctagonXIcon
    : type === "warning"
    ? TriangleAlertIcon
    : type === "loading"
    ? Loader2Icon
    : InfoIcon;
  return Icon(h).class(`mt-0.5 size-4 shrink-0 ${type === "loading" ? "animate-spin" : ""}`);
};

/** Provider/viewport component. Mount once at the app root and provide Toaster.layer. */
export const Toaster = Html.component({
  name: "VibevariumToaster",
  props: Schema.Struct({
    className: Schema.optional(Schema.String),
    timeout: Schema.optional(Schema.Number),
    limit: Schema.optional(Schema.Number),
    topLayer: Schema.optional(Schema.Boolean),
    swipeDirections: Schema.optional(ToastProviderProps.fields.swipeDirections),
  }),
  model: Schema.Null,
  message: Schema.Never,
  slots: ["default", "content"],
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    KitToastProvider(h, {
      props: {
        limit: h.props.limit,
        timeout: h.props.timeout,
        topLayer: h.props.topLayer,
        swipeDirections: h.props.swipeDirections,
      },
      view: (provider) =>
        h.div.class("contents").children(
          h.slots.default,
          h.slots.content,
          ToasterRelay(h, {}),
          provider.viewport(
            decorate(
              h.div,
              { className: h.props.className },
              "toaster group fixed right-4 bottom-4 z-[100] m-0 flex max-h-screen w-max max-w-full flex-col gap-2 overflow-visible border-0 bg-transparent p-0 outline-none",
              { "data-slot": "toast-viewport" },
            ).style({ inset: "auto 1rem 1rem auto" }),
          ).children(
            provider.toasts.map((toast) =>
              provider.root({ element: h.div.class(toastClasses).attr("data-slot", "toast"), toast }).children(
                provider.content({ element: h.div.class("flex min-w-0 flex-1 items-start gap-2"), toast }).children(
                  toastIcon(h, toast.type),
                  h.div.class("grid min-w-0 flex-1 gap-0.5").children(
                    provider.title({ element: h.div.class("font-medium"), toast }).children(toast.title),
                    toast.description !== undefined &&
                      provider.description({ element: h.div.class("text-muted-foreground"), toast })
                        .children(toast.description),
                  ),
                ),
                provider.close({
                  element: h.button.class("inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground")
                    .attrs({ "aria-label": "Dismiss notification", "data-slot": "toast-close" }),
                  toast,
                }).children(XIcon(h).class("size-3.5")),
              )
            ),
          ),
        )
    }),
}).pipe(Component.provide(ToasterService.layer));

/** App-wide toaster. Wrap the Shell with `slots.default`. */
export const AppToaster = Toaster;
/** Alias for consumers that prefer the native kit's provider terminology. */
export const ToastProvider = Toaster;
