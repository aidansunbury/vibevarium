import { Redacted } from "effect";
import type { Html } from "effect/ui/html";
import { Input as KitInput, type InputElement, type InputProps as KitInputProps } from "effect/ui/kit";
import { decorate, type ViewOptions } from "../lib/view.ts";

export interface InputOptions<M> extends ViewOptions {
  /** Controlled value. Required; the caller owns it in its Model. */
  readonly value: string;
  readonly disabled?: boolean | undefined;
  /** Maps an edit to a parent message. */
  readonly onUpdate?: ((value: string) => M) | undefined;
  /** A builder with a headless part already applied. */
  readonly element?: InputElement<M> | undefined;
}

const inputClasses =
  "h-8 w-full min-w-0 rounded-md border border-input bg-transparent px-2.5 py-1 text-sm transition-colors outline-none file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-foreground placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:bg-input/30 dark:disabled:bg-input/80 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40";

/** Controlled native kit input. Chain native attributes as needed. */
export const Input = <M>(h: Html.H<M>, options: InputOptions<M>) => {
  const onUpdate = options.onUpdate;
  const kitOptions: Parameters<typeof KitInput<M>>[1] = {
    ...(options.element === undefined ? {} : { element: options.element }),
    props: { value: options.value, disabled: options.disabled },
    ...(onUpdate === undefined ? {} : { onUpdate: ({ value }: { readonly value: string }) => onUpdate(value) }),
  };
  return decorate(KitInput(h, kitOptions), options, inputClasses, { "data-slot": "input" });
};

export interface SecretInputOptions<M> extends ViewOptions {
  /** Redacted value. Omit for an uncontrolled empty draft; edits are always redacted. */
  readonly value?: Redacted.Redacted<string> | undefined;
  readonly disabled?: boolean | undefined;
  /** Unwrap only at the edge, then redact immediately in the parent message. */
  readonly onUpdate: (value: Redacted.Redacted<string>) => M;
  readonly element?: InputElement<M> | undefined;
}

/** Password/secret input that redacts every edit before it leaves the view. */
export const SecretInput = <M>(h: Html.H<M>, options: SecretInputOptions<M>) => {
  const kitOptions: Parameters<typeof KitInput<M>>[1] = {
    ...(options.element === undefined ? {} : { element: options.element }),
    props: { value: options.value === undefined ? "" : Redacted.value(options.value), disabled: options.disabled },
    onUpdate: ({ value }) => options.onUpdate(Redacted.make(value)),
  };
  return decorate(
    KitInput(h, kitOptions).attrs({ type: "password", autocomplete: "off" }),
    options,
    inputClasses,
    { "data-slot": "input", "data-sensitive": "true" },
  );
};

export type InputProps = KitInputProps;
