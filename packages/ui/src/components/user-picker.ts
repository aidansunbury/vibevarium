import { Schema } from "effect";
import { Html } from "effect/ui/html";
import { Combobox, Field } from "effect/ui/kit";
import { UiSchema } from "effect/ui";
import { CheckIcon, ChevronDownIcon } from "../lib/icons.ts";
import { Label } from "./label.ts";

export const UserOption = Schema.Struct({
  sub: Schema.String,
  name: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
});
export type UserOption = typeof UserOption.Type;

export const UserPickerProps = Schema.Struct({
  label: Schema.String,
  users: Schema.Array(UserOption),
  value: Schema.NullOr(UserOption),
  status: Schema.optional(Schema.String),
  disabled: Schema.optional(Schema.Boolean),
  /** Disable local filtering when `users` already contains remote search results. */
  remoteSearch: Schema.optional(Schema.Boolean),
});
export type UserPickerProps = typeof UserPickerProps.Type;

export const UserPickerEvents = UiSchema.TaggedEnum({
  Changed: { user: Schema.NullOr(UserOption) },
  Searched: { query: Schema.String },
});
export type UserPickerEvents = typeof UserPickerEvents.Type;

const Message = UiSchema.TaggedEnum({
  RequestedOpen: { open: Schema.Boolean },
  Picked: { sub: Schema.NullOr(Schema.String) },
  Searched: { query: Schema.String },
});
type Message = typeof Message.Type;

const Model = Schema.Struct({
  open: Schema.Boolean,
  draft: Schema.String,
});
type Model = typeof Model.Type;

export const userOptionLabel = (user: UserOption): string => user.name?.trim() || user.email?.trim() || user.sub;

/** All words must occur somewhere in name, email or subject id. */
export const filterUsers = (users: ReadonlyArray<UserOption>, query: string): ReadonlyArray<UserOption> => {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return users;
  return users.filter((user) => {
    const fields = [user.name, user.email, user.sub].join(" ").toLowerCase();
    return terms.every((term) => fields.includes(term));
  });
};

const itemFor = (user: UserOption) => ({
  value: user.sub,
  label: userOptionLabel(user),
});

const selectedUser = (props: UserPickerProps, sub: string | null): UserOption | null =>
  sub === null ? null : props.users.find((user) => user.sub === sub) ?? (props.value?.sub === sub ? props.value : null);

/** Base input styles for a Combobox input; the kit owns value and input events. */
const inputClasses =
  "h-8 w-full min-w-0 rounded-md border border-input bg-transparent px-2.5 py-1 text-sm transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 dark:bg-input/30";

/**
 * Controlled native Combobox user picker. The parent owns selected user data;
 * the component only owns popup and draft state. `Searched` fires on each edit
 * so remote user results can be supplied in the `users` prop.
 */
export const UserPicker = Html.component({
  name: "VibevariumUserPicker",
  props: UserPickerProps,
  model: Model,
  message: Message,
  events: UserPickerEvents,
}).make({
  init: () => ({ open: false, draft: "" }),
  update: {
    RequestedOpen: ($, { open }) => $.evolve({ open }),
    Picked: ($, { sub }) => {
      const user = selectedUser($.props, sub);
      return $.evolve({ open: false, draft: "" }).emit(UserPickerEvents.Changed({ user }), UserPickerEvents.Searched({ query: "" }));
    },
    Searched: ($, { query }) =>
      $.evolve({ draft: query }).emit(
        UserPickerEvents.Searched({ query }),
        UserPickerEvents.Changed({ user: null }),
      ),
  },
  view: (h, model) => {
    const users = h.props.remoteSearch === true ? h.props.users : filterUsers(h.props.users, model.draft);
    const items = users.map(itemFor);
    return Field(h, {
      props: { filled: h.props.value !== null, disabled: h.props.disabled },
      view: (field) =>
        Combobox(h, {
          props: {
            open: model.open,
            value: h.props.value?.sub ?? null,
            inputValue: model.draft === "" && h.props.value !== null ? userOptionLabel(h.props.value) : model.draft,
            items: h.props.users.map(itemFor),
            filteredItems: items,
            openOnInputClick: true,
            disabled: h.props.disabled,
            sideOffset: 4,
          },
          onEmit: {
            RequestedOpen: () => Message.RequestedOpen({ open: true }),
            RequestedClose: () => Message.RequestedOpen({ open: false }),
            Picked: ({ value }) => Message.Picked({ sub: typeof value === "string" ? value : null }),
            RequestedInputValue: ({ inputValue, reason }) =>
              reason === "input-change" || reason === "input-clear" || reason === "clear-press"
                ? Message.Searched({ query: inputValue })
                : undefined,
            Highlighted: () => undefined,
            Settled: () => undefined,
          },
          view: (combobox) =>
            field.root(h.div.class("grid min-w-0 flex-1 gap-1.5")).children(
              field.label(Label(h)).children(h.props.label),
              combobox.inputGroup(h.div).children(
                combobox.input(field.control(h.input.class(inputClasses).attr("data-slot", "input"))).attrs({
                  placeholder: "Search by name, email, or user ID",
                  maxlength: "200",
                }),
                combobox.trigger(h.button.class("absolute right-1 top-1 inline-flex size-6 items-center justify-center rounded text-muted-foreground hover:bg-muted"))
                  .attr("aria-label", "Show users")
                  .children(combobox.icon(h.span).children(ChevronDownIcon(h).class("size-4"))),
              ),
              combobox.positioner(h.div.class("z-50 m-0 overflow-visible border-0 bg-transparent p-0")).children(
                combobox.popup(h.div.class("w-[var(--anchor-width)] rounded-md border bg-popover text-popover-foreground shadow-md")).children(
                  h.props.status !== undefined
                    ? combobox.status(h.div.class("px-3 py-2 text-sm text-muted-foreground")).children(h.props.status)
                    : combobox.empty(h.div.class("px-3 py-2 text-sm text-muted-foreground")).children("No matching users"),
                  combobox.list(h.div.class("max-h-64 overflow-y-auto")).children(
                    combobox.items.map((item) => {
                      const user = users.find((candidate) => candidate.sub === item.value)!;
                      return combobox.item({ element: h.div.class("cursor-default px-3 py-2 text-sm data-highlighted:bg-muted"), value: item.value }).children(
                        h.div.class("flex items-start gap-2").children(
                          h.div.class("min-w-0 flex-1").children(
                            h.div.class("break-words").children(userOptionLabel(user)),
                            h.div.class("break-all text-xs text-muted-foreground").children(
                              user.email !== null && user.email !== userOptionLabel(user)
                                ? user.email
                                : user.sub !== userOptionLabel(user)
                                ? user.sub
                                : "",
                            ),
                          ),
                          combobox.itemIndicator({ element: h.span.class("mt-0.5 size-4 shrink-0"), value: item.value })?.children(CheckIcon(h).class("size-4")),
                        ),
                      );
                    }),
                  ),
                ),
              ),
            )
        }),
    });
  },
});
