import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Input } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { Separator } from "@vibevarium/ui/components/separator";
import { CopyIcon, KeyRoundIcon, PlugIcon, Trash2Icon } from "@vibevarium/ui/lib/icons";
import { Cause, Effect, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";
import { errorMessage } from "../api";
import { Apps } from "../data/apps";
import {
  CreateMyToken,
  MyOAuthGrants,
  MyTokens,
  RevokeMyOAuthGrant,
  RevokeMyToken,
} from "../data/credentials";

const toast = (id: string, title: string, type: "success" | "error") => ({
  _tag: "RequestedAdd" as const,
  toast: { id, title, type, ...(type === "error" ? { priority: "high" as const } : {}) },
});

const CopyToken = Command.make(
  "control-plane/CopyRawToken",
  { args: { value: Schema.String } },
  ({ value }) =>
    Effect.promise(() => globalThis.navigator?.clipboard?.writeText(value) ?? Promise.resolve()).pipe(
      Effect.ignore,
    ),
);

const PersonalTokensMessage = UiSchema.TaggedEnum({
  UpdatedName: { name: Schema.String },
  PickedScopeMode: { mode: Schema.Literals(["all", "selected"]) },
  ToggledApp: { app: Schema.String },
  UpdatedAppScopes: { app: Schema.String, scopes: Schema.String },
  ToggledReadOnly: { checked: Schema.Boolean },
  ToggledControlPlane: { checked: Schema.Boolean },
  SubmittedToken: {},
  SucceededCreate: { name: Schema.String, rawToken: Schema.String },
  DismissedReveal: {},
  ClickedCopy: {},
  ClickedRevoke: { keyId: Schema.String, name: Schema.String },
  SucceededRevoke: { name: Schema.String },
  FailedOp: { op: Schema.String, reason: Schema.String },
});

const parseScopeList = (raw: string): Array<string> =>
  raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);

export const PersonalTokensCard = Html.component({
  name: "PersonalTokensCard",
  props: Schema.Struct({ signedIn: Schema.Boolean }),
  model: Schema.Struct({
    name: Schema.String,
    appScopeMode: Schema.Literals(["all", "selected"]),
    selectedApps: Schema.Array(Schema.String),
    appScopeInputs: Schema.Record(Schema.String, Schema.String),
    readOnly: Schema.Boolean,
    allowControlPlane: Schema.Boolean,
    revealedToken: Schema.NullOr(Schema.String),
  }),
  message: PersonalTokensMessage,
  queries: {
    tokens: { query: MyTokens, args: ({ props }) => props.signedIn ? {} : undefined },
    apps: { query: Apps, args: ({ props }) => props.signedIn ? {} : undefined },
  },
}).make({
  init: () => ({
    name: "",
    appScopeMode: "all",
    selectedApps: [],
    appScopeInputs: {},
    readOnly: false,
    allowControlPlane: false,
    revealedToken: null,
  }),
  update: {
    UpdatedName: ($, { name }) => $.evolve({ name }),
    PickedScopeMode: ($, { mode }) =>
      $.evolve({
        appScopeMode: mode,
        allowControlPlane: mode === "selected" ? false : $.model.allowControlPlane,
      }),
    ToggledApp: ($, { app }) =>
      $.evolve({
        selectedApps: (current) =>
          current.includes(app) ? current.filter((a) => a !== app) : [...current, app],
      }),
    UpdatedAppScopes: ($, { app, scopes }) =>
      $.evolve({
        appScopeInputs: (current) => ({ ...current, [app]: scopes }),
      }),
    ToggledReadOnly: ($, { checked }) => $.evolve({ readOnly: checked }),
    ToggledControlPlane: ($, { checked }) => $.evolve({ allowControlPlane: checked }),
    SubmittedToken: ($) => {
      const name = $.model.name.trim();
      if (name === "") return $.model;
      if ($.model.appScopeMode === "selected" && $.model.selectedApps.length === 0) {
        return $.send(ToastProvider, toast("pat-select-app", "Select at least one app", "error"));
      }
      const perApp: Record<string, Array<string>> = {};
      if ($.model.appScopeMode === "selected") {
        for (const app of $.model.selectedApps) {
          const parsed = parseScopeList($.model.appScopeInputs[app] ?? "");
          if (parsed.length > 0) perApp[app] = parsed;
        }
      }
      return $.run(
        CreateMyToken.make({
          name,
          appScopeMode: $.model.appScopeMode,
          allowedApps: $.model.appScopeMode === "selected" ? [...$.model.selectedApps] : [],
          permissionCaps: $.model.readOnly ? ["*:read"] : null,
          appPermissionCaps: Object.keys(perApp).length > 0 ? perApp : null,
          allowControlPlane: $.model.appScopeMode === "all" ? $.model.allowControlPlane : false,
        }).pipe(
          Command.match({
            onSuccess: (created) => PersonalTokensMessage.SucceededCreate({ name: created.key.name, rawToken: created.rawToken }),
            onFailure: (error) => PersonalTokensMessage.FailedOp({ op: "create-pat", reason: errorMessage(error) }),
          }),
        ),
      );
    },
    SucceededCreate: ($, { name, rawToken }) =>
      $.evolve({ name: "", appScopeInputs: {}, revealedToken: rawToken }).send(
        ToastProvider,
        toast(`pat-created-${name}`, `Created personal access token ${name}`, "success"),
      ),
    DismissedReveal: ($) => $.evolve({ revealedToken: null }),
    ClickedCopy: ($) =>
      $.model.revealedToken === null
        ? $.model
        : $.run(CopyToken.make({ value: $.model.revealedToken }).pipe(Command.asNoop)).send(
            ToastProvider,
            toast("pat-copied", "Copied token to clipboard", "success"),
          ),
    ClickedRevoke: ($, { keyId, name }) =>
      $.run(
        RevokeMyToken.make({ keyId }).pipe(
          Command.match({
            onSuccess: () => PersonalTokensMessage.SucceededRevoke({ name }),
            onFailure: (error) => PersonalTokensMessage.FailedOp({ op: "revoke-pat", reason: errorMessage(error) }),
          }),
        ),
      ),
    SucceededRevoke: ($, { name }) =>
      $.send(ToastProvider, toast(`pat-revoked-${name}`, `Revoked token ${name}`, "success")),
    FailedOp: ($, { op, reason }) =>
      $.send(ToastProvider, toast(`pat-err-${op}`, reason, "error")),
  },
  view: (h, model) => {
    if (!h.props.signedIn) return h.div.class("hidden");
    const creating = h.isRunning(CreateMyToken);
    const revoking = h.isRunning(RevokeMyToken);
    const apps = AsyncResult.isSuccess(h.queries.apps)
      ? h.queries.apps.value.apps.filter((a) => a.previewOf === null)
      : [];
    return Card(h).children(
      CardHeader(h).children(
        CardTitle(h, { className: "flex items-center gap-2" }).children(
          KeyRoundIcon(h).class("size-4 text-muted-foreground"),
          "Personal access tokens",
        ),
        CardDescription(h).children(
          "Scoped bearer tokens (vv_pat_*) for scripts, CLIs, and direct app API or MCP access. Tokens are always bounded by your current ACLs.",
        ),
      ),
      CardContent(h, { className: "flex flex-col gap-4" }).children(
        model.revealedToken !== null &&
          h.div.class("flex flex-col gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm").children(
            h.div.class("font-medium").children("Copy your new personal access token — it will not be shown again:"),
            h.div.class("flex flex-wrap items-center gap-2").children(
              h.code.class("flex-1 break-all rounded bg-background px-2 py-1 font-mono text-xs").children(model.revealedToken),
              Button(h, { size: "sm", variant: "outline", onPress: PersonalTokensMessage.ClickedCopy() }).children(
                CopyIcon(h).class("mr-1 size-3.5"),
                "Copy",
              ),
              Button(h, { size: "sm", variant: "ghost", onPress: PersonalTokensMessage.DismissedReveal() }).children("Dismiss"),
            ),
          ),
        AsyncResult.match(h.queries.tokens, {
          onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading tokens…"),
          onFailure: ({ cause }) =>
            h.p.class("text-sm text-destructive").children(`⚠ ${errorMessage(Cause.squash(cause))}`),
          onSuccess: ({ value }) => {
            const active = value.tokens.filter((t) => t.revokedAt === null);
            return active.length === 0
              ? h.p.class("text-sm text-muted-foreground").children("No active personal access tokens.")
              : h.ul.class("flex flex-col gap-2").children(
                  active.map((token) =>
                    h.li.key(token.id).class("flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm").children(
                      h.div.class("flex flex-wrap items-center gap-2").children(
                        h.span.class("font-medium").children(token.name),
                        h.code.class("rounded bg-muted px-1.5 py-0.5 text-xs").children(`${token.prefix}…`),
                        token.appScopeMode === "all"
                          ? Badge(h, { variant: "secondary" }).children("all apps")
                          : Badge(h, { variant: "outline" }).children(`apps: ${token.allowedApps.join(", ") || "none"}`),
                        token.allowControlPlane === true &&
                          Badge(h, { variant: "default" }).children("control-plane"),
                        token.permissionCaps !== null &&
                          Badge(h, { variant: "outline" }).children(`cap: ${token.permissionCaps.join(", ")}`),
                        token.appPermissionCaps !== undefined && token.appPermissionCaps !== null &&
                          Object.entries(token.appPermissionCaps).map(([app, scopes]) =>
                            Badge(h, { variant: "outline" }).key(app).children(`${app}: ${scopes.join(", ")}`),
                          ),
                      ),
                      Button(h, {
                        variant: "ghost",
                        size: "sm",
                        disabled: revoking,
                        onPress: PersonalTokensMessage.ClickedRevoke({ keyId: token.id, name: token.name }),
                      }).children(Trash2Icon(h).class("mr-1 size-3.5"), "Revoke"),
                    ),
                  ),
                );
          },
        }),
        Separator(h),
        h.form.class("flex flex-col gap-3").on("submit", PersonalTokensMessage.SubmittedToken()).children(
          h.div.class("flex flex-wrap items-end gap-2").children(
            h.div.class("grid min-w-0 flex-1 gap-1.5").children(
              Label(h, { attrs: { for: h.id("pat-name") } }).children("New token name"),
              Input(h, {
                value: model.name,
                disabled: creating,
                onUpdate: (name) => PersonalTokensMessage.UpdatedName({ name }),
              }).attrs({ id: h.id("pat-name"), placeholder: "e.g. local-cli" }),
            ),
            Button(h, { type: "submit", disabled: creating || model.name.trim() === "" })
              .children(creating ? "Creating…" : "Create token"),
          ),
          h.div.class("flex flex-wrap items-center gap-4 text-xs").children(
            h.label.class("inline-flex cursor-pointer items-center gap-1.5").children(
              h.input.attrs({
                type: "radio",
                name: h.id("pat-scope"),
                checked: model.appScopeMode === "all" ? "" : undefined,
              }).on("change", PersonalTokensMessage.PickedScopeMode({ mode: "all" })),
              "All apps I can access",
            ),
            h.label.class("inline-flex cursor-pointer items-center gap-1.5").children(
              h.input.attrs({
                type: "radio",
                name: h.id("pat-scope"),
                checked: model.appScopeMode === "selected" ? "" : undefined,
              }).on("change", PersonalTokensMessage.PickedScopeMode({ mode: "selected" })),
              "Only selected apps",
            ),
            h.label.class("inline-flex cursor-pointer items-center gap-1.5").children(
              h.input.attrs({
                type: "checkbox",
                checked: model.readOnly ? "" : undefined,
              }).on("change", PersonalTokensMessage.ToggledReadOnly({ checked: !model.readOnly })),
              "Read-only cap (*:read)",
            ),
            model.appScopeMode === "all" &&
              h.label.class("inline-flex cursor-pointer items-center gap-1.5").children(
                h.input.attrs({
                  type: "checkbox",
                  checked: model.allowControlPlane ? "" : undefined,
                }).on("change", PersonalTokensMessage.ToggledControlPlane({ checked: !model.allowControlPlane })),
                "Allow control-plane API & control_* tools",
              ),
          ),
          model.appScopeMode === "selected" &&
            h.div.class("flex flex-col gap-2 rounded-md border p-2.5 text-xs").children(
              apps.length === 0
                ? h.span.class("text-muted-foreground").children("No apps available.")
                : apps.map((app) => {
                    const checked = model.selectedApps.includes(app.name);
                    return h.div.key(app.name).class("flex flex-wrap items-center gap-2").children(
                      h.label.class("inline-flex min-w-32 cursor-pointer items-center gap-1.5 rounded border px-2 py-1").children(
                        h.input.attrs({
                          type: "checkbox",
                          checked: checked ? "" : undefined,
                        }).on("change", PersonalTokensMessage.ToggledApp({ app: app.name })),
                        app.name,
                      ),
                      checked &&
                        Input(h, {
                          value: model.appScopeInputs[app.name] ?? "",
                          disabled: creating,
                          onUpdate: (scopes) => PersonalTokensMessage.UpdatedAppScopes({ app: app.name, scopes }),
                          className: "h-7 flex-1 text-xs",
                        }).attrs({
                          placeholder: `Optional scopes for ${app.name} (e.g. items:read, items:write)`,
                        }),
                    );
                  }),
            ),
        ),
      ),
    );
  },
});

const McpGrantsMessage = UiSchema.TaggedEnum({
  ClickedRevoke: { id: Schema.String, clientName: Schema.String },
  SucceededRevoke: { clientName: Schema.String },
  FailedRevoke: { reason: Schema.String },
});

export const AuthorizedMcpClientsCard = Html.component({
  name: "AuthorizedMcpClientsCard",
  props: Schema.Struct({ signedIn: Schema.Boolean }),
  model: Schema.Null,
  message: McpGrantsMessage,
  queries: {
    grants: { query: MyOAuthGrants, args: ({ props }) => props.signedIn ? {} : undefined },
  },
}).make({
  init: () => null,
  update: {
    ClickedRevoke: ($, { id, clientName }) =>
      $.run(
        RevokeMyOAuthGrant.make({ id }).pipe(
          Command.match({
            onSuccess: () => McpGrantsMessage.SucceededRevoke({ clientName }),
            onFailure: (error) => McpGrantsMessage.FailedRevoke({ reason: errorMessage(error) }),
          }),
        ),
      ),
    SucceededRevoke: ($, { clientName }) =>
      $.send(ToastProvider, toast(`mcp-grant-revoked-${clientName}`, `Revoked MCP grant for ${clientName}`, "success")),
    FailedRevoke: ($, { reason }) =>
      $.send(ToastProvider, toast("mcp-grant-error", reason, "error")),
  },
  view: (h) => {
    if (!h.props.signedIn) return h.div.class("hidden");
    const revoking = h.isRunning(RevokeMyOAuthGrant);
    return Card(h).children(
      CardHeader(h).children(
        CardTitle(h, { className: "flex items-center gap-2" }).children(
          PlugIcon(h).class("size-4 text-muted-foreground"),
          "Authorized MCP clients",
        ),
        CardDescription(h).children(
          "AI clients (Claude Code, Cursor, Codex, etc.) granted OAuth access to Vibevarium MCP endpoints and their selected app scopes.",
        ),
      ),
      CardContent(h).children(
        AsyncResult.match(h.queries.grants, {
          onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading grants…"),
          onFailure: ({ cause }) =>
            h.p.class("text-sm text-destructive").children(`⚠ ${errorMessage(Cause.squash(cause))}`),
          onSuccess: ({ value }) => {
            const active = value.grants.filter((g) => g.revokedAt === null);
            return active.length === 0
              ? h.p.class("text-sm text-muted-foreground").children("No authorized MCP clients yet.")
              : h.ul.class("flex flex-col gap-2").children(
                  active.map((grant) =>
                    h.li.key(grant.id).class("flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm").children(
                      h.div.class("flex flex-wrap items-center gap-2").children(
                        h.span.class("font-medium").children(grant.clientName),
                        grant.appScopeMode === "all"
                          ? Badge(h, { variant: "secondary" }).children("all apps")
                          : Badge(h, { variant: "outline" }).children(`apps: ${grant.allowedApps.join(", ") || "none"}`),
                        grant.allowControlTools && Badge(h, { variant: "default" }).children("control_*"),
                        grant.permissionCaps !== null &&
                          Badge(h, { variant: "outline" }).children(`cap: ${grant.permissionCaps.join(", ")}`),
                      ),
                      Button(h, {
                        variant: "ghost",
                        size: "sm",
                        disabled: revoking,
                        onPress: McpGrantsMessage.ClickedRevoke({ id: grant.id, clientName: grant.clientName }),
                      }).children("Revoke"),
                    ),
                  ),
                );
          },
        }),
      ),
    );
  },
});
