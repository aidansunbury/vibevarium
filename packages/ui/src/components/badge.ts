import type { Html } from "effect/ui/html";
import { decorate, type ViewOptions } from "../lib/view.ts";

export type BadgeVariant = "default" | "secondary" | "destructive" | "outline" | "ghost" | "success";

export interface BadgeOptions extends ViewOptions {
  readonly variant?: BadgeVariant | undefined;
}

const variants: Readonly<Record<BadgeVariant, string>> = {
  default: "bg-primary text-primary-foreground",
  secondary: "bg-secondary text-secondary-foreground",
  destructive: "bg-destructive/10 text-destructive dark:bg-destructive/20",
  outline: "border-border text-foreground",
  ghost: "bg-muted text-muted-foreground",
  success: "border-primary/60 bg-transparent text-primary dark:border-primary/70",
};

/** The badge's Tailwind classes, for code that only needs a class string. */
export const badgeVariants = (variant: BadgeVariant = "default"): string =>
  `inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-transparent px-2 py-0.5 text-xs font-medium whitespace-nowrap [&>svg]:pointer-events-none [&>svg]:size-3! ${variants[variant]}`;

/** Pure view helper: `Badge(h, { variant: "success" }).children("Ready")`. */
export const Badge = <M>(h: Html.H<M>, options: BadgeOptions = {}) => {
  const variant = options.variant ?? "default";
  return decorate(h.span, options, badgeVariants(variant), {
    "data-slot": "badge",
    "data-variant": variant,
  });
};
