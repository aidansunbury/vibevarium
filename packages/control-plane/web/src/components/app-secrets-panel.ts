import { Button } from "@vibevarium/ui/components/button";
import { Badge } from "@vibevarium/ui/components/badge";
import { Input, SecretInput } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { Separator } from "@vibevarium/ui/components/separator";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@vibevarium/ui/components/table";
import { Trash2Icon } from "@vibevarium/ui/lib/icons";
import { Cause, Redacted, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";
import { errorMessage } from "../api";
import { DeleteSecret, PutSecret, Secrets } from "../data/secrets";

const SecretValue = Schema.Redacted(Schema.String);
const emptySecret = Redacted.make("");

const AppSecretsMessage = UiSchema.TaggedEnum({
  UpdatedReference: { reference: Schema.String },
  UpdatedValue: { value: SecretValue },
  SubmittedSecret: {},
  ClickedDelete: { reference: Schema.String },
  SucceededPut: { reference: Schema.String },
  FailedPut: { reason: Schema.String },
  SucceededDelete: { reference: Schema.String },
  FailedDelete: { reason: Schema.String },
});

const toast = (id: string, title: string, type: "success" | "error") => ({
  _tag: "RequestedAdd" as const,
  toast: { id, title, type, ...(type === "error" ? { priority: "high" as const } : {}) },
});

/**
 * Per-app Worker secrets. This is deliberately a leaf: a Redacted anywhere in
 * its Model excludes the whole form from dehydrated and restorable page state.
 */
export const AppSecretsPanel = Html.component({
  name: "AppSecretsPanel",
  props: Schema.Struct({ app: Schema.String }),
  model: Schema.Struct({
    reference: Schema.String,
    value: SecretValue,
    saving: Schema.Boolean,
    submittedReference: Schema.NullOr(Schema.String),
  }),
  message: AppSecretsMessage,
  queries: {
    secrets: { query: Secrets, args: ({ props }) => ({ app: props.app }), restore: false },
  },
}).make({
  init: () => ({ reference: "", value: emptySecret, saving: false, submittedReference: null }),
  update: {
    UpdatedReference: ($, { reference }) => $.evolve({ reference }),
    UpdatedValue: ($, { value }) => {
      Redacted.wipeUnsafe($.model.value);
      return $.evolve({ value });
    },
    SubmittedSecret: ($) => {
      if ($.model.saving || $.model.reference === "" || Redacted.value($.model.value) === "") return $.model;
      const reference = $.model.reference;
      return $.evolve({ saving: true, submittedReference: reference }).run(
        PutSecret.make({ reference, value: $.model.value, app: $.props.app }).pipe(
          Command.match({
            onSuccess: () => AppSecretsMessage.SucceededPut({ reference }),
            onFailure: (error) => AppSecretsMessage.FailedPut({ reason: errorMessage(error) }),
          }),
        ),
      );
    },
    ClickedDelete: ($, { reference }) =>
      $.run(
        DeleteSecret.make({ reference, app: $.props.app }).pipe(
          Command.match({
            onSuccess: () => AppSecretsMessage.SucceededDelete({ reference }),
            onFailure: (error) => AppSecretsMessage.FailedDelete({ reason: errorMessage(error) }),
          }),
        ),
      ),
    SucceededPut: ($, { reference }) =>
      $.evolve({
        reference: (current) => current === $.model.submittedReference ? "" : current,
        value: (current) => {
          if ($.model.reference !== $.model.submittedReference) return current;
          Redacted.wipeUnsafe(current);
          return Redacted.make("");
        },
        saving: false,
        submittedReference: () => null,
      }).send(
        ToastProvider,
        toast(`put-secret-${$.props.app}-${reference}`, `Set secret ${reference} for ${$.props.app}`, "success"),
      ),
    FailedPut: ($, { reason }) =>
      $.evolve({ saving: false, submittedReference: null }).send(ToastProvider, toast("put-secret-error", reason, "error")),
    SucceededDelete: ($, { reference }) =>
      $.send(
        ToastProvider,
        toast(`delete-secret-${$.props.app}-${reference}`, `Deleted ${reference} from ${$.props.app}`, "success"),
      ),
    FailedDelete: ($, { reason }) => $.send(ToastProvider, toast("delete-secret-error", reason, "error")),
  },
  view: (h, model) => {
    const saving = model.saving || h.isRunning(PutSecret);
    const deleting = h.isRunning(DeleteSecret);
    return h.div.class("flex flex-col gap-4").children(
      h.div.children(
        h.h4.class("text-sm font-medium").children("App secrets"),
        h.p.class("text-sm text-muted-foreground").children(
          "Write-only secrets installed on ",
          h.strong(h.props.app),
          ". Values are never shown or read back.",
        ),
      ),
      AsyncResult.match(h.queries.secrets, {
        onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading…"),
        onFailure: ({ cause }) => h.p.class("text-sm text-destructive").children(`⚠ ${errorMessage(Cause.squash(cause))}`),
        onSuccess: ({ value }) => value.secrets.length === 0
          ? h.p.class("text-sm text-muted-foreground").children("No secrets in this app.")
          : Table(h).children(
            TableHeader(h).children(
              TableRow(h).children(
                TableHead(h).children("Name"),
                TableHead(h).children("Value"),
                TableHead(h).children("Last changed"),
                TableHead(h, { className: "w-0" }),
              ),
            ),
            TableBody(h).children(
              value.secrets.map((secret) =>
                TableRow(h).key(secret.name).children(
                  TableCell(h, { className: "font-medium" }).children(secret.name),
                  TableCell(h).children(Badge(h, { variant: "secondary" }).children("write-only")),
                  TableCell(h, { className: "text-muted-foreground" }).children(
                    secret.lastChangedDate === undefined ? "—" : new Date(secret.lastChangedDate).toLocaleDateString(),
                  ),
                  TableCell(h).children(
                    Button(h, {
                      variant: "ghost",
                      size: "sm",
                      disabled: deleting,
                      onPress: AppSecretsMessage.ClickedDelete({ reference: secret.name }),
                      attrs: { "aria-label": `Delete ${secret.name}` },
                    }).children(Trash2Icon(h).class("size-4")),
                  ),
                )
              ),
            ),
          ),
      }),
      Separator(h),
      h.form.class("grid gap-3").on("submit", AppSecretsMessage.SubmittedSecret()).children(
        h.h4.class("text-sm font-medium").children(`Set a secret for ${h.props.app}`),
        h.div.class("grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end").children(
          h.div.class("grid gap-1.5").children(
            Label(h, { attrs: { for: h.id("secret-ref") } }).children("Reference"),
            Input(h, {
              value: model.reference,
              disabled: saving,
              onUpdate: (reference) => AppSecretsMessage.UpdatedReference({ reference }),
            }).attrs({ id: h.id("secret-ref"), placeholder: "e.g. openai-api-key", autocomplete: "off" }),
          ),
          h.div.class("grid gap-1.5").children(
            Label(h, { attrs: { for: h.id("secret-value") } }).children("Value"),
            SecretInput(h, {
              value: model.value,
              disabled: saving,
              onUpdate: (value) => AppSecretsMessage.UpdatedValue({ value }),
            }).attrs({ id: h.id("secret-value"), placeholder: "the secret value (write-only)" }),
          ),
          Button(h, {
            type: "submit",
            disabled: saving || model.reference === "" || Redacted.value(model.value) === "",
          }).children(saving ? "Setting…" : "Set"),
        ),
        h.p.class("text-xs text-muted-foreground").children(
          "Setting an existing reference overwrites it. The value is never displayed here again.",
        ),
      ),
    );
  },
});
