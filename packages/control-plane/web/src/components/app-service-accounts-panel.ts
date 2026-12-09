import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Input } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { Separator } from "@vibevarium/ui/components/separator";
import { CopyIcon, KeyRoundIcon, PlusIcon, Trash2Icon } from "@vibevarium/ui/lib/icons";
import { Cause, Effect, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";
import { errorMessage, PublicPathMethod, PublicPathView } from "../api";
import { AddPublicPath, RemovePublicPath } from "../data/access";
import {
  AppServiceAccounts,
  CreateAppServiceAccount,
  CreateServiceAccountKey,
  DeleteAppServiceAccount,
} from "../data/credentials";

const toast = (id: string, title: string, type: "success" | "error") => ({
  _tag: "RequestedAdd" as const,
  toast: { id, title, type, ...(type === "error" ? { priority: "high" as const } : {}) },
});

const CopyValue = Command.make(
  "control-plane/CopyAppServiceKey",
  { args: { value: Schema.String } },
  ({ value }) =>
    Effect.promise(() => globalThis.navigator?.clipboard?.writeText(value) ?? Promise.resolve()).pipe(
      Effect.ignore,
    ),
);

const AppAccessExtrasMessage = UiSchema.TaggedEnum({
  UpdatedSaName: { name: Schema.String },
  SubmittedSa: {},
  SucceededCreateSa: { name: Schema.String },
  ClickedMintKey: { id: Schema.String, saName: Schema.String },
  SucceededMintKey: { saName: Schema.String, rawToken: Schema.String },
  DismissedReveal: {},
  ClickedCopy: {},
  ClickedDeleteSa: { id: Schema.String, saName: Schema.String },
  SucceededDeleteSa: { saName: Schema.String },
  UpdatedPathPattern: { value: Schema.String },
  PickedMethod: { method: PublicPathMethod },
  SubmittedPublicPath: {},
  SucceededAddPath: { pattern: Schema.String },
  ClickedRemovePath: { id: Schema.String, pattern: Schema.String },
  SucceededRemovePath: { pattern: Schema.String },
  FailedOp: { op: Schema.String, reason: Schema.String },
});

export const AppAccessExtrasPanel = Html.component({
  name: "AppAccessExtrasPanel",
  props: Schema.Struct({
    app: Schema.String,
    isAdmin: Schema.Boolean,
    publicPaths: Schema.Array(PublicPathView),
  }),
  model: Schema.Struct({
    saName: Schema.String,
    revealedToken: Schema.NullOr(Schema.String),
    revealedFor: Schema.NullOr(Schema.String),
    pathPattern: Schema.String,
    method: PublicPathMethod,
  }),
  message: AppAccessExtrasMessage,
  queries: {
    serviceAccounts: { query: AppServiceAccounts, args: ({ props }) => ({ name: props.app }) },
  },
}).make({
  init: () => ({
    saName: "",
    revealedToken: null,
    revealedFor: null,
    pathPattern: "",
    method: "*",
  }),
  update: {
    UpdatedSaName: ($, { name }) => $.evolve({ saName: name }),
    SubmittedSa: ($) => {
      const displayName = $.model.saName.trim();
      if (displayName === "") return $.model;
      return $.run(
        CreateAppServiceAccount.make({ name: $.props.app, displayName }).pipe(
          Command.match({
            onSuccess: (created) => AppAccessExtrasMessage.SucceededCreateSa({ name: created.name }),
            onFailure: (error) => AppAccessExtrasMessage.FailedOp({ op: "create-sa", reason: errorMessage(error) }),
          }),
        ),
      );
    },
    SucceededCreateSa: ($, { name }) =>
      $.evolve({ saName: "" }).send(ToastProvider, toast(`sa-created-${name}`, `Created service account ${name}`, "success")),
    ClickedMintKey: ($, { id, saName }) =>
      $.run(
        CreateServiceAccountKey.make({
          id,
          name: `key-${new Date().toISOString().slice(0, 10)}`,
          appName: $.props.app,
        }).pipe(
          Command.match({
            onSuccess: (created) => AppAccessExtrasMessage.SucceededMintKey({ saName, rawToken: created.rawToken }),
            onFailure: (error) => AppAccessExtrasMessage.FailedOp({ op: "mint-key", reason: errorMessage(error) }),
          }),
        ),
      ),
    SucceededMintKey: ($, { saName, rawToken }) =>
      $.evolve({ revealedToken: rawToken, revealedFor: saName }).send(
        ToastProvider,
        toast(`sa-key-${saName}`, `Minted API key for ${saName}`, "success"),
      ),
    DismissedReveal: ($) => $.evolve({ revealedToken: null, revealedFor: null }),
    ClickedCopy: ($) =>
      $.model.revealedToken === null
        ? $.model
        : $.run(CopyValue.make({ value: $.model.revealedToken }).pipe(Command.asNoop)).send(
            ToastProvider,
            toast("sa-key-copied", "Copied API key to clipboard", "success"),
          ),
    ClickedDeleteSa: ($, { id, saName }) =>
      $.run(
        DeleteAppServiceAccount.make({ name: $.props.app, id }).pipe(
          Command.match({
            onSuccess: () => AppAccessExtrasMessage.SucceededDeleteSa({ saName }),
            onFailure: (error) => AppAccessExtrasMessage.FailedOp({ op: "delete-sa", reason: errorMessage(error) }),
          }),
        ),
      ),
    SucceededDeleteSa: ($, { saName }) =>
      $.send(ToastProvider, toast(`sa-deleted-${saName}`, `Deleted service account ${saName}`, "success")),
    UpdatedPathPattern: ($, { value }) => $.evolve({ pathPattern: value }),
    PickedMethod: ($, { method }) => $.evolve({ method }),
    SubmittedPublicPath: ($) => {
      const pattern = $.model.pathPattern.trim();
      if (pattern === "") return $.model;
      return $.run(
        AddPublicPath.make({ name: $.props.app, method: $.model.method, pathPattern: pattern }).pipe(
          Command.match({
            onSuccess: () => AppAccessExtrasMessage.SucceededAddPath({ pattern }),
            onFailure: (error) => AppAccessExtrasMessage.FailedOp({ op: "add-public-path", reason: errorMessage(error) }),
          }),
        ),
      );
    },
    SucceededAddPath: ($, { pattern }) =>
      $.evolve({ pathPattern: "" }).send(ToastProvider, toast(`public-path-add-${pattern}`, `Added public exception ${pattern}`, "success")),
    ClickedRemovePath: ($, { id, pattern }) =>
      $.run(
        RemovePublicPath.make({ name: $.props.app, id }).pipe(
          Command.match({
            onSuccess: () => AppAccessExtrasMessage.SucceededRemovePath({ pattern }),
            onFailure: (error) => AppAccessExtrasMessage.FailedOp({ op: "remove-public-path", reason: errorMessage(error) }),
          }),
        ),
      ),
    SucceededRemovePath: ($, { pattern }) =>
      $.send(ToastProvider, toast(`public-path-rm-${pattern}`, `Removed public exception ${pattern}`, "success")),
    FailedOp: ($, { op, reason }) =>
      $.send(ToastProvider, toast(`app-access-err-${op}`, reason, "error")),
  },
  view: (h, model) => {
    const isAdmin = h.props.isAdmin;
    const creatingSa = h.isRunning(CreateAppServiceAccount);
    const mintingKey = h.isRunning(CreateServiceAccountKey);
    const deletingSa = h.isRunning(DeleteAppServiceAccount);
    const addingPath = h.isRunning(AddPublicPath);
    const removingPath = h.isRunning(RemovePublicPath);

    return h.div.class("flex flex-col gap-5").children(
      // Service Accounts section
      h.div.class("flex flex-col gap-3").children(
        h.div.class("flex flex-col gap-0.5").children(
          Label(h).children("App service accounts & API keys"),
          h.p.class("text-xs text-muted-foreground").children(
            "Bot identities scoped strictly to this app. Keys (vv_sk_*) authenticate through the Edge Gateway and MCP.",
          ),
        ),
        model.revealedToken !== null &&
          h.div.class("flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm").children(
            h.div.class("font-medium").children(`New API key for ${model.revealedFor ?? "service account"} (shown once):`),
            h.div.class("flex flex-wrap items-center gap-2").children(
              h.code.class("flex-1 break-all rounded bg-background px-2 py-1 font-mono text-xs").children(model.revealedToken),
              Button(h, { size: "sm", variant: "outline", onPress: AppAccessExtrasMessage.ClickedCopy() }).children(
                CopyIcon(h).class("mr-1 size-3.5"),
                "Copy",
              ),
              Button(h, { size: "sm", variant: "ghost", onPress: AppAccessExtrasMessage.DismissedReveal() }).children("Dismiss"),
            ),
          ),
        AsyncResult.match(h.queries.serviceAccounts, {
          onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading service accounts…"),
          onFailure: ({ cause }) =>
            h.p.class("text-sm text-destructive").children(`⚠ ${errorMessage(Cause.squash(cause))}`),
          onSuccess: ({ value }) =>
            value.serviceAccounts.length === 0
              ? h.p.class("text-sm text-muted-foreground").children("No app-scoped service accounts yet.")
              : h.ul.class("flex flex-col gap-2").children(
                  value.serviceAccounts.map((sa) =>
                    h.li.key(sa.id).class("flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm").children(
                      h.div.class("flex flex-wrap items-center gap-2").children(
                        h.span.class("font-medium").children(sa.name),
                        h.code.class("rounded bg-muted px-1.5 py-0.5 text-xs").children(sa.sub),
                        Badge(h, { variant: "secondary" }).children(`${sa.activeKeyCount} key${sa.activeKeyCount === 1 ? "" : "s"}`),
                      ),
                      isAdmin &&
                        h.div.class("flex items-center gap-1.5").children(
                          Button(h, {
                            variant: "outline",
                            size: "sm",
                            disabled: mintingKey,
                            onPress: AppAccessExtrasMessage.ClickedMintKey({ id: sa.id, saName: sa.name }),
                          }).children(KeyRoundIcon(h).class("mr-1 size-3.5"), "Mint key"),
                          Button(h, {
                            variant: "ghost",
                            size: "sm",
                            disabled: deletingSa,
                            onPress: AppAccessExtrasMessage.ClickedDeleteSa({ id: sa.id, saName: sa.name }),
                          }).children(Trash2Icon(h).class("size-3.5")),
                        ),
                    ),
                  ),
                ),
        }),
        isAdmin &&
          h.form.class("flex flex-wrap items-end gap-2").on("submit", AppAccessExtrasMessage.SubmittedSa()).children(
            h.div.class("grid min-w-0 flex-1 gap-1.5").children(
              Label(h, { attrs: { for: h.id("app-sa-name") } }).children("New service account"),
              Input(h, {
                value: model.saName,
                disabled: creatingSa,
                onUpdate: (name) => AppAccessExtrasMessage.UpdatedSaName({ name }),
              }).attrs({ id: h.id("app-sa-name"), placeholder: "e.g. Triage Agent" }),
            ),
            Button(h, { type: "submit", disabled: creatingSa || model.saName.trim() === "" }).children(
              PlusIcon(h).class("mr-1 size-3.5"),
              creatingSa ? "Creating…" : "Create bot",
            ),
          ),
      ),

      Separator(h),

      // Platform-managed Public Path Exceptions
      h.div.class("flex flex-col gap-3").children(
        h.div.class("flex flex-col gap-0.5").children(
          Label(h).children("Public path exceptions"),
          h.p.class("text-xs text-muted-foreground").children(
            "Routes explicitly allowed through the Edge Gateway without authentication (e.g. /webhooks/stripe or /public/*). Apps cannot bypass the edge barrier on their own.",
          ),
        ),
        h.props.publicPaths.length === 0
          ? h.p.class("text-sm text-muted-foreground").children("No custom public paths. Every route requires authentication at the edge.")
          : h.ul.class("flex flex-col gap-2").children(
              h.props.publicPaths.map((entry) =>
                h.li.key(entry.id).class("flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm").children(
                  h.span.class("flex items-center gap-2").children(
                    Badge(h, { variant: "outline" }).children(entry.method),
                    h.code.class("rounded bg-muted px-1.5 py-0.5 text-xs").children(entry.pathPattern),
                  ),
                  isAdmin &&
                    Button(h, {
                      variant: "ghost",
                      size: "sm",
                      disabled: removingPath,
                      onPress: AppAccessExtrasMessage.ClickedRemovePath({ id: entry.id, pattern: entry.pathPattern }),
                    }).children("Remove"),
                ),
              ),
            ),
        isAdmin &&
          h.form.class("flex flex-wrap items-end gap-2").on("submit", AppAccessExtrasMessage.SubmittedPublicPath()).children(
            h.div.class("grid gap-1.5").children(
              Label(h, { attrs: { for: h.id("public-method") } }).children("Method"),
              h.select
                .attrs({ id: h.id("public-method") })
                .class("h-8 rounded-md border bg-transparent px-2 text-sm")
                .on("change", (event) => {
                  const val = event.value;
                  if (val === "*" || val === "GET" || val === "POST" || val === "PUT" || val === "PATCH" || val === "DELETE") {
                    return AppAccessExtrasMessage.PickedMethod({ method: val });
                  }
                  return undefined;
                })
                .children(
                  (["*", "GET", "POST", "PUT", "PATCH", "DELETE"] as const).map((m) =>
                    h.option.key(m).attrs({ value: m, selected: model.method === m ? "" : undefined }).children(m),
                  ),
                ),
            ),
            h.div.class("grid min-w-0 flex-1 gap-1.5").children(
              Label(h, { attrs: { for: h.id("public-pattern") } }).children("Path pattern"),
              Input(h, {
                value: model.pathPattern,
                disabled: addingPath,
                onUpdate: (value) => AppAccessExtrasMessage.UpdatedPathPattern({ value }),
              }).attrs({ id: h.id("public-pattern"), placeholder: "/webhooks/stripe or /public/*" }),
            ),
            Button(h, { type: "submit", disabled: addingPath || !model.pathPattern.trim().startsWith("/") })
              .children(addingPath ? "Adding…" : "Add exception"),
          ),
      ),
    );
  },
});
