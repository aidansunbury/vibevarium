import { Effect } from "effect";
import { Toaster, type ToastData, type ToastProvider } from "effect/ui/kit";

/** A toast payload for `$.send(ToastProvider, ...)` or the service helpers. */
export type ToastRequest = ToastData;
export type { ToastData, ToastProvider };
export type ToastOptions = Omit<ToastData, "id" | "title"> & { readonly id?: string | undefined };

let sequence = 0;
const nextId = (): string => `vibevarium-${Date.now().toString(36)}-${(++sequence).toString(36)}`;

/** Toast payload helpers for component updates and Effect services. */
export const toast = Object.assign(
  (title: string, options: ToastOptions = {}): ToastData => ({
    ...options,
    id: options.id ?? nextId(),
    title,
  }),
  {
    success: (title: string, options: Omit<ToastOptions, "type"> = {}): ToastData =>
      toast(title, { ...options, type: "success" }),
    error: (title: string, options: Omit<ToastOptions, "type" | "priority"> = {}): ToastData =>
      toast(title, { ...options, type: "error", priority: "high" }),
    warning: (title: string, options: Omit<ToastOptions, "type"> = {}): ToastData =>
      toast(title, { ...options, type: "warning" }),
    info: (title: string, options: Omit<ToastOptions, "type"> = {}): ToastData =>
      toast(title, { ...options, type: "info" }),
    loading: (title: string, options: Omit<ToastOptions, "type" | "timeout"> = {}): ToastData =>
      toast(title, { ...options, type: "loading", timeout: 0 }),
  },
);

/** Add a toast from an Effect service below the root's Toaster.layer. */
export const addToast = (data: ToastData): Effect.Effect<void, never, Toaster> =>
  Effect.flatMap(Toaster, (service) => service.add(data));

/** Update an existing toast by id from an Effect service. */
export const updateToast = (data: ToastData): Effect.Effect<void, never, Toaster> =>
  Effect.flatMap(Toaster, (service) => service.update(data));

/** Close an existing toast by id from an Effect service. */
export const closeToast = (id: string): Effect.Effect<void, never, Toaster> =>
  Effect.flatMap(Toaster, (service) => service.close(id));
