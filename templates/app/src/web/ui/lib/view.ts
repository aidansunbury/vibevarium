import { cn } from "./utils.ts";

/** Optional arguments shared by pure styled view functions. */
export interface DecorationOptions {
  /** Extra Tailwind classes, merged after the component's own classes. */
  readonly className?: string | undefined;
  /** Additional HTML/SVG attributes. `data-slot` cannot be overridden. */
  readonly attrs?: Readonly<Record<string, string | undefined>> | undefined;
}

import { View } from "effect/ui";

/** Apply optional attributes before the design-system class, slot and state. */
export type ViewOptions = DecorationOptions;

export const decorate = <B>(
  builder: B,
  options: DecorationOptions | undefined,
  classes: string,
  attributes: Readonly<Record<string, string | undefined>>,
): B => {
  // Effect's roots and their chained builders share this runtime base, while
  // their static types also encode each tag and message. Keeping B unchanged
  // avoids widening those types (or dropping children from container roots).
  const element = builder as View.ElementBuilder<any, any, any, any, any>;
  const suppliedStyle = options?.attrs?.style ?? attributes.style;
  const elementAttrs = {
    ...element.elementAttrs,
    ...options?.attrs,
    class: cn(element.elementAttrs.class, classes, options?.className),
    ...attributes,
    ...(suppliedStyle === undefined
      ? {}
      : { style: [element.elementAttrs.style, suppliedStyle].filter(Boolean).join(";") }),
  };
  return View.withFields(element, { elementAttrs }) as B;
};
