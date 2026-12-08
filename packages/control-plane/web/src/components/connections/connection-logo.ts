import type { Html } from "effect/ui/html";
import { Cause, Option } from "effect";
import { errorMessage } from "../../api";

/** Provider artwork. Absent artwork leaves no placeholder, as before. */
export const ConnectionLogo = <M>(
  h: Html.H<M>,
  { displayName, logoUrl }: { readonly displayName: string; readonly logoUrl?: string | undefined },
) =>
  logoUrl === undefined
    ? null
    : h.span.class("flex size-6 shrink-0 items-center justify-center rounded-md border bg-white p-1").children(
      h.img.attrs({ src: logoUrl, alt: `${displayName} logo` }).class("size-full"),
    );

export const queryError = (cause: Cause.Cause<unknown>): string => {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  return error === undefined ? Cause.pretty(cause) : errorMessage(error);
};

export const isUnauthenticatedFailure = (cause: Cause.Cause<unknown>): boolean => {
  const error = Option.getOrUndefined(Cause.findErrorOption(cause));
  return typeof error === "object" && error !== null && (error as { readonly _tag?: string })._tag === "UnauthenticatedError";
};
