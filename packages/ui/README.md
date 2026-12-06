# @vibevarium/ui

Vibevarium's design system for **Effect 4.2 native UI**. It uses `effect/ui`,
`effect/ui/html`, and `effect/ui/kit`, with the existing Tailwind CSS v4 theme.
No React runtime, React types, Base UI React, Sonner, or Lucide React is needed.
Every component module is plain `.ts`.

## Model

Pure views take the caller's `h` and return an Effect builder. Chain classes,
attributes and children normally. Interactive kit controls are **controlled**:
open/selected state lives in the caller's schema-backed Model and kit events are
mapped to its messages. Don't store callbacks or secrets in a serializable Model.

```ts
import type { Html } from "effect/ui/html";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { CheckIcon } from "@vibevarium/ui/lib/icons";

const example = <M>(h: Html.H<M>, saved: M) =>
  Card(h).children(
    CardHeader(h).children(CardTitle(h).children("Ready")),
    CardContent(h).children(
      Button(h, { variant: "outline", size: "sm", onPress: saved }).children(
        CheckIcon(h).class("size-4"),
        "Save",
      ),
    ),
  );
```

Every pure view also accepts `{ className?, attrs? }` where useful. `attrs` is
additional HTML/SVG attributes; design-system classes and `data-slot` are kept.
`cn` remains available from `@vibevarium/ui/lib/utils`.

## Public modules

- `@vibevarium/ui/styles.css`: unchanged light/dark theme. Use
  `@source "../../../ui/src";` in a consumer's CSS if it compiles Tailwind from
  the linked package.
- `@vibevarium/ui/components/badge`: `Badge`, `badgeVariants`.
- `@vibevarium/ui/components/card`: `Card`, `CardHeader`, `CardTitle`,
  `CardDescription`, `CardAction`, `CardContent`, `CardFooter`.
- `@vibevarium/ui/components/button`: `Button`, `buttonVariants`, variants/sizes.
- `@vibevarium/ui/components/input`: controlled `Input` and `SecretInput`.
- `@vibevarium/ui/components/label`: `Label`.
- `@vibevarium/ui/components/table`: `Table`, `TableHeader`, `TableBody`,
  `TableFooter`, `TableRow`, `TableHead`, `TableCell`, `TableCaption`.
- `@vibevarium/ui/components/separator`: `Separator`.
- `@vibevarium/ui/components/logo`: native SVG `Logo`, `LogoLockup`.
- `@vibevarium/ui/layout/shell`: `Shell`, `ShellHeader`, `ShellHeaderTitle`,
  `ShellHeaderActions`, `ShellBody`.
- `@vibevarium/ui/lib/icons`: `icon(path)` and `*Icon` SVG factories.
- `@vibevarium/ui/lib/logo`: unchanged `LOGO_SVG`, `logoSvg`, `logoDataUrl`.
- `@vibevarium/ui/lib/toast`: typed toast payload/service helpers.
- `@vibevarium/ui/components/sonner`: slotted native `AppToaster`/`Toaster`.
- `@vibevarium/ui/components/dialog`: native `Dialog`, styled parts and
  `StyledDialog`.
- `@vibevarium/ui/components/dropdown-menu`: native `DropdownMenu`, styled parts
  and `dropdownMenuView`.
- `@vibevarium/ui/components/select`: native `Select`, styled parts and
  `StyledSelect`/`selectView`.
- `@vibevarium/ui/components/tabs`: native `Tabs`, styled parts and `tabsView`.
- `@vibevarium/ui/components/user-picker`: controlled `UserPicker`,
  `UserOption`, `UserPickerProps`, `UserPickerEvents`, `filterUsers`,
  `userOptionLabel`.

## Controlled fields and secrets

```ts
Input(h, {
  value: model.name,
  onUpdate: (name) => Message.UpdatedName({ name }),
}).attr("name", "name");

SecretInput(h, {
  value: model.secret, // Schema.Redacted(Schema.String)
  onUpdate: (secret) => Message.UpdatedSecret({ secret }),
});
```

`SecretInput` unwraps only to fill the password input and immediately redacts
edits. A `Redacted` in component state keeps that state out of history/page
serialization and devtools. Keep secret forms in leaf components, and don't put
secret values in query args, named kit form controls, or logs.

## Toasts (root composition)

`AppToaster`/`Toaster` has a `default` slot **inside** the native ToastProvider.
Wrap the entire application subtree once. It includes `ToasterRelay` and provides
`Toaster.layer`, so no duplicate provider markup is necessary.

```ts
import { AppToaster } from "@vibevarium/ui/components/sonner";
import { ToastProvider } from "effect/ui/kit";
import { toast } from "@vibevarium/ui/lib/toast";

// Root view:
AppToaster(h, {
  props: { limit: 3 },
  slots: { default: [Shell(h).children(/* whole app */)] },
});

// Any update below the provider:
$.send(ToastProvider, {
  _tag: "RequestedAdd",
  toast: toast.success("Saved", { id: "save-settings" }),
});
```

Services below the root layer use `addToast`, `updateToast`, and `closeToast`
from `@vibevarium/ui/lib/toast`. `toast.success/error/warning/info/loading`
construct payloads; choose a domain id to update the same toast later.

## Dialog

Use native `Dialog(h, { props, onEmit, view })` with `DialogContent(h.div)`,
`DialogOverlay(h.div)`, `DialogHeader(h)`, `DialogTitle(h)`,
`DialogDescription(h)`, `DialogClose(h)`/`DialogCloseIcon(h)` styled builders.
`StyledDialog` is the complete controlled component with a `default` content slot
and an optional `trigger` slot:

```ts
StyledDialog(h, {
  props: { open: model.open },
  onEmit: {
    RequestedOpen: () => Message.Opened(),
    RequestedClose: () => Message.Closed(),
    Settled: () => undefined,
  },
  slots: { default: [
    DialogHeader(h).children(DialogTitle(h).children("Edit settings")),
    DialogDescription(h).children("Changes are controlled by your Model."),
  ] },
});
```

The parent must update `open` from `RequestedOpen` and `RequestedClose`.
`DialogTrigger` and `DialogTriggerButton` cover external triggers.

## Dropdown menu

Native `DropdownMenu` is Effect's `Menu`. Styled part builders include
`DropdownMenuTrigger`, `DropdownMenuContent`, `DropdownMenuItem`,
`DropdownMenuCheckboxItem`, `DropdownMenuRadioItem`, `DropdownMenuLabel`,
`DropdownMenuSeparator`, `DropdownMenuShortcut`, and `DropdownMenuSubTrigger`.
`dropdownMenuView` handles normal action/link/check/radio lists:

```ts
dropdownMenuView(h, {
  props: { open: model.open },
  onEmit: {
    RequestedOpen: () => Message.Opened(),
    RequestedClose: () => Message.Closed(),
    Picked: ({ value }) => Message.Picked({ value }),
    Highlighted: () => undefined,
    RequestedQuery: () => undefined,
    Settled: () => undefined,
  },
  trigger: "Account",
  items: [
    { value: "profile", label: "Profile" },
    { value: "logout", label: "Log out", destructive: true },
  ],
});
```

## Select and tabs

`Select` is the string-valued native kit component; `StyledSelect`/`selectView`
is the complete styled component. Use the latter as:

```ts
StyledSelect(h, {
  props: {
    open: model.open,
    value: model.role,
    items: [{ value: "member", label: "Member" }, { value: "admin", label: "Admin" }],
  },
  onEmit: {
    RequestedOpen: () => Message.Opened(),
    RequestedClose: () => Message.Closed(),
    Picked: ({ value }) => typeof value === "string" ? Message.Picked({ role: value }) : undefined,
    Settled: () => undefined,
  },
});
```

For custom anatomy use `SelectTrigger`, `SelectContent`, `SelectItem`,
`SelectLabel`, `SelectSeparator`, `SelectScrollUpButton`,
`SelectScrollDownButton`, `selectChevron`, and `selectCheck` with native parts.

`Tabs` is the native controlled component. `tabsView` supplies the standard
styled anatomy with `tabs`, `labels`, `panels`, `props`, and `onEmit`. Custom
anatomy uses `TabsRoot`, `TabsList`, `TabsTrigger`, `TabsContent`.

## User picker

```ts
UserPicker(h, {
  props: {
    label: "Find a user",
    users: model.users,
    value: model.selectedUser,
    status: model.searchStatus,
  },
  onEmit: {
    Changed: ({ user }) => Message.SelectedUser({ user }),
    Searched: ({ query }) => Message.SearchUsers({ query }),
  },
});
```

It filters name, email, and subject locally. `Searched` also supports remote
results passed back through `users`; set `remoteSearch: true` to skip the second
local filter. Selection remains parent-controlled.

## Icons

Icons are native SVG view functions, not components:

```ts
CheckIcon(h).class("size-4 text-primary");
```

Add another using `icon("…path data…")` in `@vibevarium/ui/lib/icons`.
Applications do not need an icon package.

## Theme and validation

`src/styles/globals.css` is unchanged: OKLCH light/dark variables, display/mono
font stacks, and brand overrides. Override `--brand` and `--brand-foreground`
after importing to re-theme a fork.

Enable `strict` and `exactOptionalPropertyTypes` in consumers; Effect UI's
component inference needs both. Run `pnpm --dir packages/ui typecheck`.
