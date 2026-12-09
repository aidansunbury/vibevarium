import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Input } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { Separator } from "@vibevarium/ui/components/separator";
import { CopyIcon, KeyRoundIcon, PlusIcon, Trash2Icon } from "@vibevarium/ui/lib/icons";
import { Cause, Effect, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";
import { errorMessage } from "../api";
import {
  CreatePlatformServiceAccount,
  CreateServiceAccountKey,
  DeletePlatformServiceAccount,
  PlatformServiceAccounts,
} from "../data/credentials";

const toast = (id: string, title: string, type: "success" | "error") => ({
  _tag: "RequestedAdd" as const,
  toast: { id, title, type, ...(type === "error" ? { priority: "high" as const } : {}) },
});

const CopyPlatformKey = Command.make(
  "control-plane/CopyPlatformServiceKey",
  { args: { value: Schema.String } },
  ({ value }) =>
    Effect.promise(() => globalThis.navigator?.clipboard?.writeText(value) ?? Promise.resolve()).pipe(
      Effect.ignore,
    ),
);

const PlatformSaMessage = UiSchema.TaggedEnum({
  UpdatedName: { name: Schema.String },
  SubmittedCreate: {},
  SucceededCreate: { name: Schema.String },
  ClickedMintKey: { id: Schema.String, saName: Schema.String },
  SucceededMintKey: { saName: Schema.String, rawToken: Schema.String },
  DismissedReveal: {},
  ClickedCopy: {},
  ClickedDelete: { id: Schema.String, saName: Schema.String },
  SucceededDelete: { saName: Schema.String },
  FailedOp: { op: Schema.String, reason: Schema.String },
});

export const PlatformServiceAccountsCard = Html.component({
  name: "PlatformServiceAccountsCard",
  props: Schema.Struct({ enabled: Schema.Boolean }),
  model: Schema.Struct({
    name: Schema.String,
    revealedToken: Schema.NullOr(Schema.String),
    revealedFor: Schema.NullOr(Schema.String),
  }),
  message: PlatformSaMessage,
  queries: {
    serviceAccounts: {
      query: PlatformServiceAccounts,
      args: ({ props }) => props.enabled ? {} : undefined,
    },
  },
}).make({
  init: () => ({ name: "", revealedToken: null, revealedFor: null }),
  update: {
    UpdatedName: ($, { name }) => $.evolve({ name }),
    SubmittedCreate: ($) => {
      const name = $.model.name.trim();
      if (name === "") return $.model;
      return $.run(
        CreatePlatformServiceAccount.make({ name }).pipe(
          Command.match({
            onSuccess: (created) => PlatformSaMessage.SucceededCreate({ name: created.name }),
            onFailure: (error) => PlatformSaMessage.FailedOp({ op: "create", reason: errorMessage(error) }),
          }),
        ),
      );
    },
    SucceededCreate: ($, { name }) =>
      $.evolve({ name: "" }).send(ToastProvider, toast(`platform-sa-create-${name}`, `Created service account ${name}`, "success")),
    ClickedMintKey: ($, { id, saName }) =>
      $.run(
        CreateServiceAccountKey.make({
          id,
          name: `key-${new Date().toISOString().slice(0, 10)}`,
        }).pipe(
          Command.match({
            onSuccess: (created) => PlatformSaMessage.SucceededMintKey({ saName, rawToken: created.rawToken }),
            onFailure: (error) => PlatformSaMessage.FailedOp({ op: "mint-key", reason: errorMessage(error) }),
          }),
        ),
      ),
    SucceededMintKey: ($, { saName, rawToken }) =>
      $.evolve({ revealedToken: rawToken, revealedFor: saName }).send(
        ToastProvider,
        toast(`platform-sa-key-${saName}`, `Minted API key for ${saName}`, "success"),
      ),
    DismissedReveal: ($) => $.evolve({ revealedToken: null, revealedFor: null }),
    ClickedCopy: ($) =>
      $.model.revealedToken === null
        ? $.model
        : $.run(CopyPlatformKey.make({ value: $.model.revealedToken }).pipe(Command.asNoop)).send(
            ToastProvider,
            toast("platform-sa-copied", "Copied API key to clipboard", "success"),
          ),
    ClickedDelete: ($, { id, saName }) =>
      $.run(
        DeletePlatformServiceAccount.make({ id }).pipe(
          Command.match({
            onSuccess: () => PlatformSaMessage.SucceededDelete({ saName }),
            onFailure: (error) => PlatformSaMessage.FailedOp({ op: "delete", reason: errorMessage(error) }),
          }),
        ),
      ),
    SucceededDelete: ($, { saName }) =>
      $.send(ToastProvider, toast(`platform-sa-delete-${saName}`, `Deleted service account ${saName}`, "success")),
    FailedOp: ($, { op, reason }) =>
      $.send(ToastProvider, toast(`platform-sa-err-${op}`, reason, "error")),
  },
  view: (h, model) => {
    if (!h.props.enabled) return h.div.class("hidden");
    const creating = h.isRunning(CreatePlatformServiceAccount);
    const minting = h.isRunning(CreateServiceAccountKey);
    const deleting = h.isRunning(DeletePlatformServiceAccount);

    return Card(h).children(
      CardHeader(h).children(
        CardTitle(h, { className: "flex items-center gap-2" }).children(
          KeyRoundIcon(h).class("size-5 text-muted-foreground"),
          "Service accounts",
        ),
        CardDescription(h).children(
          "Cross-app and app-scoped service accounts (svc:*). Service accounts are always deny-by-default and must be explicitly added to each app.",
        ),
      ),
      CardContent(h, { className: "flex flex-col gap-4" }).children(
        model.revealedToken !== null &&
          h.div.class("flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm").children(
            h.div.class("font-medium").children(`New API key for ${model.revealedFor ?? "service account"} (shown once):`),
            h.div.class("flex flex-wrap items-center gap-2").children(
              h.code.class("flex-1 break-all rounded bg-background px-2 py-1 font-mono text-xs").children(model.revealedToken),
              Button(h, { size: "sm", variant: "outline", onPress: PlatformSaMessage.ClickedCopy() }).children(
                CopyIcon(h).class("mr-1 size-3.5"),
                "Copy",
              ),
              Button(h, { size: "sm", variant: "ghost", onPress: PlatformSaMessage.DismissedReveal() }).children("Dismiss"),
            ),
          ),
        AsyncResult.match(h.queries.serviceAccounts, {
          onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading service accounts…"),
          onFailure: ({ cause }) =>
            h.p.class("text-sm text-destructive").children(`⚠ ${errorMessage(Cause.squash(cause))}`),
          onSuccess: ({ value }) =>
            value.serviceAccounts.length === 0
              ? h.p.class("text-sm text-muted-foreground").children("No service accounts created yet.")
              : h.ul.class("flex flex-col gap-2").children(
                  value.serviceAccounts.map((sa) =>
                    h.li.key(sa.id).class("flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm").children(
                      h.div.class("flex flex-wrap items-center gap-2").children(
                        h.span.class("font-medium").children(sa.name),
                        h.code.class("rounded bg-muted px-1.5 py-0.5 text-xs").children(sa.sub),
                        sa.ownerApp !== null
                          ? Badge(h, { variant: "outline" }).children(`app: ${sa.ownerApp}`)
                          : Badge(h, { variant: "default" }).children("cross-app"),
                        Badge(h, { variant: "secondary" }).children(`${sa.activeKeyCount} key${sa.activeKeyCount === 1 ? "" : "s"}`),
                      ),
                      h.div.class("flex items-center gap-1.5").children(
                        Button(h, {
                          variant: "outline",
                          size: "sm",
                          disabled: minting,
                          onPress: PlatformSaMessage.ClickedMintKey({ id: sa.id, saName: sa.name }),
                        }).children(KeyRoundIcon(h).class("mr-1 size-3.5"), "Mint key"),
                        Button(h, {
                          variant: "ghost",
                          size: "sm",
                          disabled: deleting,
                          onPress: PlatformSaMessage.ClickedDelete({ id: sa.id, saName: sa.name }),
                        }).children(Trash2Icon(h).class("size-3.5")),
                      ),
                    ),
                  ),
                ),
        }),
        Separator(h),
        h.form.class("flex flex-wrap items-end gap-2").on("submit", PlatformSaMessage.SubmittedCreate()).children(
          h.div.class("grid min-w-0 flex-1 gap-1.5").children(
            Label(h, { attrs: { for: h.id("platform-sa-name") } }).children("Create cross-app service account"),
            Input(h, {
              value: model.name,
              disabled: creating,
              onUpdate: (name) => PlatformSaMessage.UpdatedName({ name }),
            }).attrs({ id: h.id("platform-sa-name"), placeholder: "e.g. Nightly Digest Agent" }),
          ),
          Button(h, { type: "submit", disabled: creating || model.name.trim() === "" }).children(
            PlusIcon(h).class("mr-1 size-3.5"),
            creating ? "Creating…" : "Create",
          ),
        ),
      ),
    );
  },
});
