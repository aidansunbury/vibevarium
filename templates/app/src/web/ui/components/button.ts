import type { Html } from "effect/ui/html";
import { Button as KitButton, type ButtonElement, type ButtonProps as KitButtonProps } from "effect/ui/kit";
import { cn } from "../lib/utils.ts";
import { decorate, type ViewOptions } from "../lib/view.ts";

export type ButtonVariant = "default" | "outline" | "secondary" | "ghost" | "destructive" | "link";
export type ButtonSize = "default" | "xs" | "sm" | "lg" | "icon" | "icon-xs" | "icon-sm" | "icon-lg";

const variants: Readonly<Record<ButtonVariant, string>> = {
  default: "bg-primary text-primary-foreground hover:bg-primary/80",
  outline: "border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50",
  secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80 aria-expanded:bg-secondary aria-expanded:text-secondary-foreground",
  ghost: "hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:hover:bg-muted/50",
  destructive: "bg-destructive text-destructive-foreground hover:bg-destructive/90 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40",
  link: "text-primary underline-offset-4 hover:underline",
};

const sizes: Readonly<Record<ButtonSize, string>> = {
  default: "h-8 gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2",
  xs: "h-6 gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs [&_svg:not([class*='size-'])]:size-3",
  sm: "h-7 gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] [&_svg:not([class*='size-'])]:size-3.5",
  lg: "h-9 gap-1.5 px-3",
  icon: "size-8",
  "icon-xs": "size-6 rounded-[min(var(--radius-md),10px)] [&_svg:not([class*='size-'])]:size-3",
  "icon-sm": "size-7 rounded-[min(var(--radius-md),12px)]",
  "icon-lg": "size-9",
};

export interface ButtonVariantOptions {
  readonly variant?: ButtonVariant | undefined;
  readonly size?: ButtonSize | undefined;
  readonly className?: string | undefined;
}

export const buttonVariants = (options: ButtonVariantOptions = {}): string =>
  cn(
    "group/button inline-flex shrink-0 items-center justify-center gap-2 rounded-md border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 data-disabled:pointer-events-none data-disabled:opacity-50",
    variants[options.variant ?? "default"],
    sizes[options.size ?? "default"],
    options.className,
  );

export interface ButtonOptions<M> extends ViewOptions, ButtonVariantOptions {
  readonly disabled?: boolean | undefined;
  readonly focusableWhenDisabled?: boolean | undefined;
  readonly type?: KitButtonProps["type"] | undefined;
  /** Press message. Submit/reset actions remain native. */
  readonly onPress?: M | undefined;
  /** A button with a headless part already applied, such as a dialog trigger. */
  readonly element?: ButtonElement<M> | undefined;
}

/** Native kit button with design-system variants. Chain `.children(label)`. */
export const Button = <M>(h: Html.H<M>, options: ButtonOptions<M> = {}) => {
  const kitOptions: NonNullable<Parameters<typeof KitButton<M>>[1]> = {
    ...(options.element === undefined ? {} : { element: options.element }),
    props: {
      disabled: options.disabled,
      focusableWhenDisabled: options.focusableWhenDisabled,
      type: options.type,
    },
    ...(options.onPress === undefined ? {} : { onPress: options.onPress }),
  };
  return decorate(KitButton(h, kitOptions), options, buttonVariants(options), { "data-slot": "button" });
};
