import { Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { ToastProvider } from "effect/ui/kit";
import { errorMessage, UserAccounts } from "../../api";
import { MyAccounts, UpdateMyAccounts } from "../../data/access";
import { Session } from "../../routes";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Input } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { isUnauthenticatedFailure, queryError } from "./connection-logo";

const DeveloperAccountsMessage = UiSchema.TaggedEnum({
  UpdatedGithubUsername: { value: Schema.String },
  UpdatedCloudflareEmail: { value: Schema.String },
  ClickedUseConnectedGithub: {},
  HydratedAccounts: { accounts: UserAccounts },
  SubmittedAccounts: {},
  SavedAccounts: { accounts: UserAccounts },
  FailedSave: { reason: Schema.String },
});

const nullable = (value: string): string | null => value.trim() === "" ? null : value.trim();

export const DeveloperAccounts = Html.component({
  name: "DeveloperAccounts",
  props: Schema.Struct({ session: Session }),
  model: Schema.Struct({
    githubUsername: Schema.String,
    cloudflareEmail: Schema.String,
    dirty: Schema.Boolean,
  }),
  message: DeveloperAccountsMessage,
  queries: {
    accounts: {
      query: MyAccounts,
      args: ({ props }) => props.session.actor === null ? undefined : {},
      onChange: (result) =>
        AsyncResult.isSuccess(result)
          ? DeveloperAccountsMessage.HydratedAccounts({ accounts: result.value })
          : undefined,
    },
  },
}).make({
  init: () => ({ githubUsername: "", cloudflareEmail: "", dirty: false }),
  update: {
    UpdatedGithubUsername: ($, { value }) => $.evolve({ githubUsername: value, dirty: true }),
    UpdatedCloudflareEmail: ($, { value }) => $.evolve({ cloudflareEmail: value, dirty: true }),
    ClickedUseConnectedGithub: ($) =>
      AsyncResult.isSuccess($.queries.accounts) && $.queries.accounts.value.connectedGithubUsername !== null
        ? $.evolve({ githubUsername: $.queries.accounts.value.connectedGithubUsername, dirty: true })
        : $.model,
    HydratedAccounts: ($, { accounts }) =>
      $.model.dirty
        ? $.model
        : $.evolve({
            githubUsername: accounts.githubUsername ?? "",
            cloudflareEmail: accounts.cloudflareEmail ?? "",
          }),
    SubmittedAccounts: ($) =>
      $.run(UpdateMyAccounts.make({
        githubUsername: nullable($.model.githubUsername),
        cloudflareEmail: nullable($.model.cloudflareEmail),
      }).pipe(Command.match({
        onSuccess: (accounts) => DeveloperAccountsMessage.SavedAccounts({ accounts }),
        onFailure: (error) => DeveloperAccountsMessage.FailedSave({ reason: errorMessage(error) }),
      }))),
    SavedAccounts: ($, { accounts }) =>
      $.evolve({
        dirty: false,
        githubUsername: accounts.githubUsername ?? "",
        cloudflareEmail: accounts.cloudflareEmail ?? "",
      }).send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: {
          id: "developer-accounts-saved",
          title: "Saved developer accounts — syncing app access in the background",
          type: "success",
        },
      }),
    FailedSave: ($, { reason }) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: `developer-accounts-error-${reason}`, title: reason, type: "error", priority: "high" },
      }),
  },
  view: (h, model) =>
    h.props.session.actor === null
      ? h.text("")
      : Card(h).children(
          CardHeader(h).children(
            CardTitle(h).children("Developer accounts"),
            CardDescription(h).children(
              "Used to sync repository and Cloudflare Worker access for apps you belong to. Members get GitHub repo access; app admins also get granular Cloudflare Worker access.",
            ),
          ),
          CardContent(h).children(
            AsyncResult.match(h.queries.accounts, {
              onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading…"),
              onFailure: ({ cause }) =>
                h.p.class("text-sm text-destructive").children(
                  isUnauthenticatedFailure(cause) ? "Session expired — log in again." : `⚠ ${queryError(cause)}`,
                ),
              onSuccess: ({ value }) =>
                h.form.class("grid gap-4 sm:grid-cols-2")
                  .on("submit", DeveloperAccountsMessage.SubmittedAccounts())
                  .children(
                    h.div.class("grid gap-1.5").children(
                      Label(h, { attrs: { for: "dev-github-handle" } }).children("GitHub handle"),
                      h.div.class("flex gap-2").children(
                        Input(h, {
                          value: model.githubUsername,
                          disabled: h.isRunning(UpdateMyAccounts),
                          onUpdate: (value) => DeveloperAccountsMessage.UpdatedGithubUsername({ value }),
                          attrs: { id: "dev-github-handle", placeholder: "octocat" },
                        }),
                        value.connectedGithubUsername !== null && model.githubUsername.trim() !== value.connectedGithubUsername &&
                          Button(h, {
                            type: "button",
                            variant: "outline",
                            size: "sm",
                            onPress: DeveloperAccountsMessage.ClickedUseConnectedGithub(),
                          }).children(`Use @${value.connectedGithubUsername}`),
                      ),
                      h.p.class("text-xs text-muted-foreground")
                        .children("Must be a member of your organization's GitHub org to receive repo access."),
                    ),
                    h.div.class("grid gap-1.5").children(
                      Label(h, { attrs: { for: "dev-cf-email" } }).children("Cloudflare email (optional override)"),
                      Input(h, {
                        value: model.cloudflareEmail,
                        disabled: h.isRunning(UpdateMyAccounts),
                        onUpdate: (value) => DeveloperAccountsMessage.UpdatedCloudflareEmail({ value }),
                        attrs: {
                          id: "dev-cf-email",
                          type: "email",
                          placeholder: value.email ?? "Defaults to your login email",
                        },
                      }),
                      h.p.class("text-xs text-muted-foreground").children(
                        `Leave blank to use your sign-in email${value.email ? ` (${value.email})` : ""}. Only used for apps where you are an admin.`,
                      ),
                    ),
                    h.div.class("flex items-center justify-end gap-2 sm:col-span-2").children(
                      Button(h, {
                        type: "submit",
                        disabled: h.isRunning(UpdateMyAccounts) || !model.dirty,
                      }).children(h.isRunning(UpdateMyAccounts) ? "Saving…" : "Save"),
                    ),
                  ),
            }),
          ),
        ),
}).pipe(Component.provide([MyAccounts.layer, UpdateMyAccounts.layer]));
