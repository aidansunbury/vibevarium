import { Effect, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Combobox, ToastProvider } from "effect/ui/kit";
import { errorMessage, type PlatformUser } from "../api";
import { GrantSuperadmin, PlatformUsers, UpdateUserAccounts } from "../data/platform";
import { Session } from "../routes";
import { isUnauthenticatedFailure, queryError } from "../components/connections/connection-logo";
import { PlatformServiceAccountsCard } from "../components/platform-service-accounts-card";
import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Input } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { Separator } from "@vibevarium/ui/components/separator";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@vibevarium/ui/components/table";
import { RefreshCwIcon, ShieldIcon, UserPlusIcon } from "@vibevarium/ui/lib/icons";

const formatTimestamp = (value: string | null): string => {
  if (value === null) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
};

const nullable = (value: string): string | null => value.trim() === "" ? null : value.trim();
const labelFor = (user: Pick<PlatformUser, "sub" | "name" | "email">): string =>
  user.name?.trim() || user.email?.trim() || user.sub;

const AdminMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {},
  RequestedUserPicker: { open: Schema.Boolean },
  TypedUserSearch: { value: Schema.String },
  PickedUser: { sub: Schema.NullOr(Schema.String) },
  UpdatedManualSub: { value: Schema.String },
  SubmittedManualPromotion: {},
  ClickedPromote: { sub: Schema.String, label: Schema.String, source: Schema.Literals(["manual", "picker", "row"]) },
  ConfirmedPromotion: { sub: Schema.String, source: Schema.Literals(["manual", "picker", "row"]) },
  CancelledPromotion: {},
  Promoted: { sub: Schema.String, source: Schema.Literals(["manual", "picker", "row"]) },
  FailedPromotion: { sub: Schema.String, reason: Schema.String },
  ClickedEdit: { sub: Schema.String, githubUsername: Schema.String, cloudflareEmail: Schema.String },
  ClickedCancelEdit: {},
  UpdatedEditGithub: { value: Schema.String },
  UpdatedEditCloudflare: { value: Schema.String },
  ClickedSaveAccounts: { sub: Schema.String },
  SavedAccounts: {},
  FailedSaveAccounts: { reason: Schema.String },
});

const ConfirmPromotion = Command.make(
  "control-plane/ConfirmSuperadminPromotion",
  {
    args: {
      sub: Schema.String,
      label: Schema.String,
      source: Schema.Literals(["manual", "picker", "row"]),
    },
  },
  ({ sub, label, source }) =>
    Effect.sync(() => globalThis.confirm?.(`Promote ${label} to super admin?`) === true).pipe(
      Effect.map((confirmed) => confirmed ? AdminMessage.ConfirmedPromotion({ sub, source }) : AdminMessage.CancelledPromotion()),
    ),
);

const RefreshUsers = Command.make("control-plane/RefreshPlatformUsers", {}, () => PlatformUsers.invalidate());

export const AdminPage = Html.component({
  name: "AdminPage",
  props: Schema.Struct({ session: Session }),
  model: Schema.Struct({
    selectedSub: Schema.NullOr(Schema.String),
    userSearch: Schema.String,
    pickerOpen: Schema.Boolean,
    manualSub: Schema.String,
    promotingSub: Schema.NullOr(Schema.String),
    editingSub: Schema.NullOr(Schema.String),
    editGh: Schema.String,
    editCfEmail: Schema.String,
  }),
  message: AdminMessage,
  queries: {
    users: {
      query: PlatformUsers,
      args: ({ props }) => props.session.isSuperadmin ? {} : undefined,
    },
  },
}).make({
  init: () => ({
    selectedSub: null,
    userSearch: "",
    pickerOpen: false,
    manualSub: "",
    promotingSub: null,
    editingSub: null,
    editGh: "",
    editCfEmail: "",
  }),
  update: {
    ClickedRefresh: ($) => $.run(RefreshUsers.make({}).pipe(Command.asNoop)),
    RequestedUserPicker: ($, { open }) => $.evolve({ pickerOpen: open }),
    TypedUserSearch: ($, { value }) => $.evolve({ userSearch: value, selectedSub: null }),
    PickedUser: ($, { sub }) => {
      const users = AsyncResult.isSuccess($.queries.users) ? $.queries.users.value.users : [];
      const selected = sub === null ? undefined : users.find((user) => user.sub === sub);
      return $.evolve({
        selectedSub: selected?.sub ?? null,
        userSearch: selected === undefined ? "" : labelFor(selected),
        pickerOpen: false,
      });
    },
    UpdatedManualSub: ($, { value }) => $.evolve({ manualSub: value }),
    SubmittedManualPromotion: ($) => {
      const sub = $.model.manualSub.trim();
      return sub === ""
        ? $.model
        : $.run(ConfirmPromotion.make({ sub, label: sub, source: "manual" }));
    },
    ClickedPromote: ($, { sub, label, source }) => $.run(ConfirmPromotion.make({ sub, label, source })),
    ConfirmedPromotion: ($, { sub, source }) =>
      $.evolve({ promotingSub: sub }).run(GrantSuperadmin.make({ sub }).pipe(Command.match({
        onSuccess: () => AdminMessage.Promoted({ sub, source }),
        onFailure: (error) => AdminMessage.FailedPromotion({ sub, reason: errorMessage(error) }),
      }))),
    CancelledPromotion: ($) => $.model,
    Promoted: ($, { sub, source }) =>
      $.evolve({
        promotingSub: null,
        selectedSub: source === "picker" ? null : $.model.selectedSub,
        userSearch: source === "picker" ? "" : $.model.userSearch,
        manualSub: source === "manual" ? "" : $.model.manualSub,
      }).send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `promoted-${sub}`, title: `Promoted ${sub} to super admin`, type: "success" },
      }),
    FailedPromotion: ($, { reason }) =>
      $.evolve({ promotingSub: null }).send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `promotion-error-${reason}`, title: reason, type: "error", priority: "high" },
      }),
    ClickedEdit: ($, { sub, githubUsername, cloudflareEmail }) =>
      $.evolve({ editingSub: sub, editGh: githubUsername, editCfEmail: cloudflareEmail }),
    ClickedCancelEdit: ($) => $.evolve({ editingSub: null }),
    UpdatedEditGithub: ($, { value }) => $.evolve({ editGh: value }),
    UpdatedEditCloudflare: ($, { value }) => $.evolve({ editCfEmail: value }),
    ClickedSaveAccounts: ($, { sub }) =>
      $.run(UpdateUserAccounts.make({
        sub,
        githubUsername: nullable($.model.editGh),
        cloudflareEmail: nullable($.model.editCfEmail),
      }).pipe(Command.match({
        onSuccess: () => AdminMessage.SavedAccounts(),
        onFailure: (error) => AdminMessage.FailedSaveAccounts({ reason: errorMessage(error) }),
      }))),
    SavedAccounts: ($) =>
      $.evolve({ editingSub: null }).send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: "user-accounts-updated", title: "Updated developer accounts — syncing app access", type: "success" },
      }),
    FailedSaveAccounts: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `user-accounts-error-${reason}`, title: reason, type: "error", priority: "high" },
      }),
  },
  view: (h, model) => {
    if (!h.props.session.isSuperadmin) {
      return Card(h).children(
        CardHeader(h).children(
          CardTitle(h, { className: "flex items-center gap-2" }).children(
            ShieldIcon(h).class("size-5 text-muted-foreground"),
            " Admin",
          ),
          CardDescription(h).children("Super admin access is required to view this page."),
        ),
      );
    }

    const promoting = h.isRunning(GrantSuperadmin);
    const saving = h.isRunning(UpdateUserAccounts);
    const allUsers = AsyncResult.isSuccess(h.queries.users) ? h.queries.users.value.users : [];
    const eligible = allUsers.filter((user) => !user.isSuperadmin);
    const terms = model.userSearch.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const filtered = model.selectedSub !== null || terms.length === 0
      ? eligible
      : eligible.filter((user) => terms.every((term) => [user.name, user.email, user.sub].join(" ").toLowerCase().includes(term)));
    const selectedUser = model.selectedSub === null ? null : allUsers.find((user) => user.sub === model.selectedSub) ?? null;
    const status = AsyncResult.isInitial(h.queries.users)
      ? "Loading users…"
      : AsyncResult.isFailure(h.queries.users)
      ? queryError(h.queries.users.cause)
      : undefined;

    return h.div.class("flex flex-col gap-4").children(
      Card(h).children(
        CardHeader(h).children(
          CardTitle(h, { className: "flex items-center gap-2" }).children(
            ShieldIcon(h).class("size-5 text-muted-foreground"),
            " Platform users",
          ),
          CardDescription(h).children(
            "Users known to the control plane. Super admins can promote other users to super admin.",
          ),
          h.div.class("col-start-2 row-span-2 row-start-1 flex gap-2 self-start justify-self-end").children(
            Button(h, {
              variant: "outline",
              size: "sm",
              disabled: AsyncResult.isWaiting(h.queries.users),
              onPress: AdminMessage.ClickedRefresh(),
            }).children(
              RefreshCwIcon(h).attr("data-icon", "inline-start"),
              "Refresh",
            ),
          ),
        ),
        CardContent(h, { className: "flex flex-col gap-6" }).children(
          AsyncResult.match(h.queries.users, {
            onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading…"),
            onFailure: ({ cause }) =>
              h.p.class("text-sm text-destructive").children(
                isUnauthenticatedFailure(cause) ? "Session expired — log in again." : `⚠ ${queryError(cause)}`,
              ),
            onSuccess: ({ value }) =>
              value.users.length === 0
                ? h.p.class("text-sm text-muted-foreground").children("No users recorded yet.")
                : Table(h).children(
                    TableHeader(h).children(
                      TableRow(h).children(
                        TableHead(h).children("User"),
                        TableHead(h).children("Developer accounts"),
                        TableHead(h).children("Role"),
                        TableHead(h).children("Last seen"),
                        TableHead(h, { className: "w-0 text-right" }).children("Actions"),
                      ),
                    ),
                    TableBody(h).children(
                      value.users.map((user) => {
                        const isCurrent = h.props.session.actor?.sub === user.sub;
                        const isPromoting = promoting && model.promotingSub === user.sub;
                        const isEditing = model.editingSub === user.sub;
                        return TableRow(h).key(user.sub).children(
                          TableCell(h).children(
                            h.div.class("flex flex-col").children(
                              h.span.class("font-medium").children(
                                user.name ?? user.sub,
                                isCurrent && h.span.class("ml-1.5 text-xs text-muted-foreground").children("(you)"),
                              ),
                              user.email !== null && h.span.class("text-xs text-muted-foreground").children(user.email),
                              h.span.class("font-mono text-xs text-muted-foreground").children(user.sub),
                            ),
                          ),
                          TableCell(h).children(
                            isEditing
                              ? h.div.class("flex flex-col gap-1.5").children(
                                  Input(h, {
                                    value: model.editGh,
                                    disabled: saving,
                                    onUpdate: (value) => AdminMessage.UpdatedEditGithub({ value }),
                                    className: "h-8 text-xs",
                                    attrs: { placeholder: "GitHub handle", "aria-label": `GitHub handle for ${user.sub}` },
                                  }),
                                  Input(h, {
                                    value: model.editCfEmail,
                                    disabled: saving,
                                    onUpdate: (value) => AdminMessage.UpdatedEditCloudflare({ value }),
                                    className: "h-8 text-xs",
                                    attrs: {
                                      placeholder: user.email ?? "Cloudflare email override",
                                      "aria-label": `Cloudflare email for ${user.sub}`,
                                    },
                                  }),
                                  h.div.class("flex gap-1.5").children(
                                    Button(h, {
                                      size: "sm",
                                      disabled: saving,
                                      onPress: AdminMessage.ClickedSaveAccounts({ sub: user.sub }),
                                    }).children("Save"),
                                    Button(h, {
                                      size: "sm",
                                      variant: "ghost",
                                      disabled: saving,
                                      onPress: AdminMessage.ClickedCancelEdit(),
                                    }).children("Cancel"),
                                  ),
                                )
                              : h.div.class("flex flex-col gap-0.5 text-xs").children(
                                  h.span.children(
                                    "GH: ",
                                    user.githubUsername
                                      ? h.code.class("rounded bg-muted px-1 py-0.5").children(`@${user.githubUsername}`)
                                      : h.span.class("text-muted-foreground").children("unset"),
                                  ),
                                  user.cloudflareEmail &&
                                    h.span.class("text-muted-foreground").children(`CF: ${user.cloudflareEmail}`),
                                ),
                          ),
                          TableCell(h).children(
                            h.div.class("flex items-center gap-1.5").children(
                              Badge(h, { variant: user.isSuperadmin ? "default" : "secondary" })
                                .children(user.isSuperadmin ? "Super admin" : "Member"),
                              user.superadminSource === "env" && Badge(h, { variant: "outline" }).children("env"),
                            ),
                          ),
                          TableCell(h, { className: "text-sm text-muted-foreground" }).children(formatTimestamp(user.lastSeenAt)),
                          TableCell(h, { className: "text-right" }).children(
                            h.div.class("flex justify-end gap-1.5").children(
                              !isEditing &&
                                Button(h, {
                                  variant: "ghost",
                                  size: "sm",
                                  onPress: AdminMessage.ClickedEdit({
                                    sub: user.sub,
                                    githubUsername: user.githubUsername ?? "",
                                    cloudflareEmail: user.cloudflareEmail ?? "",
                                  }),
                                }).children("Edit handles"),
                              !user.isSuperadmin &&
                                Button(h, {
                                  variant: "outline",
                                  size: "sm",
                                  disabled: promoting,
                                  onPress: AdminMessage.ClickedPromote({
                                    sub: user.sub,
                                    label: user.name ? `${user.name} (${user.sub})` : user.sub,
                                    source: "row",
                                  }),
                                }).children(
                                  UserPlusIcon(h).attr("data-icon", "inline-start"),
                                  isPromoting ? "Promoting…" : "Promote to super admin",
                                ),
                            ),
                          ),
                        );
                      }),
                    ),
                  ),
          }),
          Separator(h),
          h.div.class("flex flex-wrap items-end gap-2").children(
            Combobox(h, {
              props: {
                open: model.pickerOpen,
                value: model.selectedSub,
                inputValue: model.userSearch,
                items: filtered.map((user) => ({ value: user.sub, label: labelFor(user) })),
                disabled: promoting,
                openOnInputClick: true,
              },
              onEmit: {
                RequestedOpen: () => AdminMessage.RequestedUserPicker({ open: true }),
                RequestedClose: () => AdminMessage.RequestedUserPicker({ open: false }),
                Picked: ({ value }) => AdminMessage.PickedUser({ sub: typeof value === "string" ? value : null }),
                RequestedInputValue: ({ inputValue, reason }) =>
                  reason === "input-change"
                    ? AdminMessage.TypedUserSearch({ value: inputValue })
                    : undefined,
                Highlighted: () => undefined,
                Settled: () => undefined,
              },
              view: (combobox) =>
                h.div.class("grid min-w-0 flex-1 gap-1.5").children(
                  Label(h).children("Find a user to promote"),
                  combobox.inputGroup(h.div).children(
                    combobox.input(h.input.class(
                      "h-8 w-full min-w-0 rounded-md border border-input bg-transparent px-2.5 py-1 text-sm transition-colors outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:cursor-not-allowed disabled:bg-input/50 disabled:opacity-50 dark:bg-input/30 dark:disabled:bg-input/80",
                    ).attrs({ placeholder: "Search by name, email, or user ID", maxlength: "200" })),
                  ),
                  combobox.positioner(h.div.class("z-50 m-0 overflow-visible border-0 bg-transparent p-0")).children(
                    combobox.popup(h.div.class("w-[var(--anchor-width)] rounded-md border bg-popover text-popover-foreground shadow-md")).children(
                      status !== undefined
                        ? combobox.status(h.div.class("px-3 py-2 text-sm text-muted-foreground")).children(status)
                        : combobox.empty(h.div.class("px-3 py-2 text-sm text-muted-foreground")).children("No matching users"),
                      combobox.list(h.div.class("max-h-64 overflow-y-auto")).children(
                        combobox.items.map(({ value, label }) => {
                          const user = eligible.find((candidate) => candidate.sub === value);
                          return combobox.item({
                            element: h.div.class("cursor-default px-3 py-2 text-sm data-[highlighted]:bg-muted"),
                            value,
                          }).children(
                            h.div.class("break-words").children(label),
                            h.div.class("break-all text-xs text-muted-foreground").children(
                              user?.email && user.email !== label ? user.email : value !== label ? value : null,
                            ),
                          );
                        }),
                      ),
                    ),
                  ),
                ),
            }),
            Button(h, {
              variant: "outline",
              disabled: selectedUser === null || promoting,
              onPress: selectedUser === null
                ? undefined
                : AdminMessage.ClickedPromote({
                    sub: selectedUser.sub,
                    label: selectedUser.name ? `${selectedUser.name} (${selectedUser.sub})` : selectedUser.sub,
                    source: "picker",
                  }),
            }).children("Promote"),
          ),
          h.details.children(
            h.summary.class("cursor-pointer text-sm text-muted-foreground").children("Promote by user ID"),
            h.form.class("mt-2 flex flex-col gap-2 sm:flex-row sm:items-end")
              .on("submit", AdminMessage.SubmittedManualPromotion())
              .children(
                h.div.class("flex flex-1 flex-col gap-1.5").children(
                  Label(h, { attrs: { for: "promote-sub" } }).children("Promote by user ID"),
                  Input(h, {
                    value: model.manualSub,
                    disabled: promoting,
                    onUpdate: (value) => AdminMessage.UpdatedManualSub({ value }),
                    attrs: { id: "promote-sub", placeholder: "Paste a user sub (UUID)" },
                  }),
                ),
                Button(h, {
                  type: "submit",
                  variant: "outline",
                  disabled: promoting || model.manualSub.trim().length === 0,
                }).children(
                  UserPlusIcon(h).attr("data-icon", "inline-start"),
                  "Promote",
                ),
              ),
          ),
        ),
      ),
      PlatformServiceAccountsCard(h, { props: { enabled: h.props.session.isSuperadmin } }),
    );
  },
});
