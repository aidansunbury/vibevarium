import { Badge, type BadgeVariant } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Input } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { Separator } from "@vibevarium/ui/components/separator";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  GlobeIcon,
  HistoryIcon,
  Loader2Icon,
  LockIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  Trash2Icon,
  UsersIcon,
  WrenchIcon,
  XIcon,
  ZapIcon,
} from "@vibevarium/ui/lib/icons";
import { Cause, Schema } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, Router, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Combobox, Dialog, Select, ToastProvider } from "effect/ui/kit";
import {
  API_ORIGIN,
  AppAcl,
  type AppRow,
  errorMessage,
  type PreviewRow,
  type ProvisionStatus,
} from "../api";
import { AppLogsPanel } from "../components/app-logs-panel";
import { AppSecretsPanel } from "../components/app-secrets-panel";
import { AppAccessExtrasPanel } from "../components/app-service-accounts-panel";
import {
  AddAclMember,
  AppAclQuery,
  RemoveAclMember,
  SearchAppUsers,
  SetMemberAppRoles,
  SetVisibility,
  SyncAppAccess,
} from "../data/access";
import { DeleteApp, Directory, Previews } from "../data/apps";
import { AppHistory, AppSettings, CreatePreview, UpdateAppSettings } from "../data/provisioning";
import { AppRoute, type AppTab } from "../routes";
import { ControlPlaneDataLive } from "../data/layers";

const AppNavigation = Router.navigable(AppRoute);

const AppDetailRoute = AppRoute.subset(["App"]);
const Visibility = Schema.Literals(["internal", "restricted"]);
const Role = Schema.Literals(["admin", "member"]);

const AppDetailMessage = UiSchema.TaggedEnum({
  SelectedTab: { tab: Schema.Literals(["tools", "logs", "previews", "history", "access", "infrastructure"]) },
  ToggledPreviews: {},
  ToggledPushes: {},
  UpdatedPr: { pr: Schema.String },
  SubmittedPreview: {},
  SucceededPreviewDraft: { pr: Schema.String },
  ClickedTeardown: { preview: Schema.String },
  RequestedVisibilityOpen: { open: Schema.Boolean },
  PickedVisibility: { visibility: Visibility },
  RequestedRoleOpen: { open: Schema.Boolean },
  PickedRole: { role: Role },
  RequestedUsersOpen: { open: Schema.Boolean },
  SearchedUsers: { search: Schema.String },
  PickedUser: { sub: Schema.NullOr(Schema.String) },
  SubmittedMember: {},
  ClickedRemoveMember: { sub: Schema.String },
  ToggledMemberAppRole: { sub: Schema.String, role: Schema.String, currentRoles: Schema.Array(Schema.String) },
  SucceededSetMemberRoles: { sub: Schema.String },
  ClickedSync: {},
  RequestedDelete: {},
  RequestedCloseDelete: {},
  UpdatedConfirmation: { confirmation: Schema.String },
  ToggledDeleteRepo: { checked: Schema.Boolean },
  SubmittedDelete: {},
  SucceededUpdateSettings: { field: Schema.Literals(["autoPreviewDeploys", "autoPushDeploys"]), enabled: Schema.Boolean },
  FailedWrite: { operation: Schema.String, reason: Schema.String },
  SucceededPreview: { pr: Schema.String },
  SucceededTeardown: { preview: Schema.String, warnings: Schema.Array(Schema.String) },
  SucceededVisibility: { visibility: Visibility },
  SucceededAddMember: { sub: Schema.String, role: Role },
  SucceededRemoveMember: { sub: Schema.String },
  SucceededSync: {},
  SucceededDelete: { repoDeleted: Schema.Boolean, warnings: Schema.Array(Schema.String) },
});

const statusVariant = (status: AppRow["status"]): BadgeVariant =>
  status === "up" ? "success" : status === "down" ? "destructive" : "secondary";

const deployedSiteUrl = (app: Pick<AppRow, "url" | "siteUrl">): string =>
  app.siteUrl ?? app.url.replace(/\/mcp\/?$/, "");
const httpRepoUrl = (app: Pick<AppRow, "repoUrl">): string | null =>
  typeof app.repoUrl === "string" && /^https?:\/\//i.test(app.repoUrl) ? app.repoUrl : null;

const displayUrl = (raw: string): string => {
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname.replace(/\/+$/, "");
    return path.length > 0 ? `${parsed.host}${path}` : parsed.host;
  } catch {
    return raw;
  }
};

const notify = (id: string, title: string, type: "success" | "error" | "warning") => ({
  _tag: "RequestedAdd" as const,
  toast: { id, title, type, ...(type === "error" ? { priority: "high" as const } : {}) },
});
const failed = (operation: string, error: unknown) =>
  AppDetailMessage.FailedWrite({ operation, reason: errorMessage(error) });

const AppDetailDef = Html.component({
  name: "AppDetailPage",
  props: Schema.Struct({ route: AppDetailRoute }),
  model: Schema.Struct({
    pr: Schema.String,
    deleteOpen: Schema.Boolean,
    confirmation: Schema.String,
    deleteRepo: Schema.Boolean,
    deleting: Schema.Boolean,
    tearingDown: Schema.NullOr(Schema.String),
    visibilityOpen: Schema.Boolean,
    roleOpen: Schema.Boolean,
    role: Role,
    usersOpen: Schema.Boolean,
    userSearch: Schema.String,
    selectedUser: Schema.NullOr(Schema.String),
  }),
  message: AppDetailMessage,
  queries: {
    directory: { query: Directory, args: () => ({}) },
    previews: { query: Previews, args: ({ props }) => ({ name: props.route.params.name }) },
    settings: { query: AppSettings, args: ({ props }) => ({ name: props.route.params.name }) },
    history: { query: AppHistory, args: ({ props }) => ({ name: props.route.params.name }) },
    acl: { query: AppAclQuery, args: ({ props }) => ({ name: props.route.params.name }) },
    users: {
      query: SearchAppUsers,
      debounce: "200 millis",
      dropPrevious: true,
      args: ({ model, props }) => ({ name: props.route.params.name, q: model.userSearch.trim() }),
    },
  },
});

type AppModel = Parameters<Parameters<typeof AppDetailDef.make>[0]["view"]>[1];
type AppUsers = ReadonlyArray<{ readonly sub: string; readonly name: string | null; readonly email: string | null }>;

const tools = AppDetailDef.fragment((h, name: string) =>
  AsyncResult.match(h.queries.directory, {
    onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading…"),
    onFailure: ({ cause }) => h.p.class("text-sm text-destructive").children(`⚠ ${errorMessage(Cause.squash(cause))}`),
    onSuccess: ({ value }) => {
      const found = value.tools.filter((tool) => tool.appName === name);
      return found.length === 0
        ? h.p.class("text-sm text-muted-foreground").children("No discovered tools — run discovery.")
        : h.ul.class("flex flex-col gap-3").children(
          found.map((tool) =>
            h.li.key(tool.gatewayName).children(
              h.div.class("flex items-center gap-2").children(
                h.code.class("rounded bg-muted px-1.5 py-0.5 text-xs").children(tool.gatewayName),
                tool.stale && Badge(h, { variant: "secondary" }).children("stale"),
              ),
              tool.descriptor.description !== undefined &&
                h.div.class("mt-0.5 text-sm text-muted-foreground").children(tool.descriptor.description),
            )
          ),
        );
    },
  }));

const settingRow = <M>(
  h: Html.H<M>,
  title: string,
  description: string,
  enabled: boolean,
  disabled: boolean,
  message: M,
) =>
  h.div.class("flex items-center justify-between gap-4 rounded-md border px-3 py-2.5 text-sm").children(
    h.div.children(
      h.div.class("font-medium").children(title),
      h.div.class("text-xs text-muted-foreground").children(description),
    ),
    Button(h, { variant: enabled ? "default" : "outline", size: "sm", disabled, onPress: message })
      .children(enabled ? "Enabled" : "Disabled"),
  );

const previewRow = <M>(
  h: Html.H<M>,
  preview: PreviewRow,
  pending: boolean,
  tearingDown: string | null,
  message: (preview: string) => M,
) => {
  const site = preview.url?.replace(/\/mcp\/?$/, "") ?? null;
  const inFlight = preview.status === "deploying" || preview.status === "tearing_down";
  const registered = !inFlight && preview.status !== "failed";
  return h.li.key(preview.name).class("flex flex-col gap-1 rounded-md border px-3 py-2 text-sm").children(
    h.div.class("flex flex-wrap items-center justify-between gap-3").children(
      h.span.class("flex items-center gap-2").children(
        inFlight
          ? Badge(h, { variant: "secondary" }).children(
            Loader2Icon(h).class("size-3 animate-spin"),
            preview.status === "tearing_down" ? "tearing down" : "deploying",
          )
          : preview.status === "failed"
          ? Badge(h, { variant: "destructive" }).children("failed")
          : Badge(h, { variant: statusVariant(preview.status) }).children(preview.status),
        registered
          ? h.a.attr("href", AppRoute.App.href({ params: { name: preview.name } }))
            .class("font-medium hover:text-primary hover:underline underline-offset-4").children(preview.name)
          : h.span.class("font-medium").children(preview.name),
        preview.previewPr !== null && h.span.class("text-muted-foreground").children(`PR #${preview.previewPr}`),
      ),
      h.div.class("flex flex-wrap items-center gap-2").children(
        site !== null
          ? h.a.attrs({ href: site, target: "_blank", rel: "noreferrer" })
            .class("text-xs text-muted-foreground underline-offset-4 hover:underline").children(site)
          : h.span.class("text-xs text-muted-foreground").children(inFlight ? "Provisioning…" : "Not deployed"),
        registered && h.a
          .attr("href", AppRoute.App.href({ params: { name: preview.name }, search: { tab: "logs" } }))
          .class("inline-flex h-7 items-center gap-1 rounded-md border border-border/80 bg-background px-2 text-xs font-medium text-foreground transition-colors hover:bg-muted")
          .children(ScrollTextIcon(h).class("size-3.5 text-muted-foreground"), "Logs"),
        registered && Button(h, {
          variant: "ghost",
          size: "sm",
          className: "h-7 px-2 text-xs text-destructive hover:text-destructive",
          disabled: pending,
          onPress: message(preview.name),
        }).children(
          tearingDown === preview.name ? Loader2Icon(h).class("size-3.5 animate-spin") : Trash2Icon(h).class("size-3.5"),
          h.span.class("ml-1").children(tearingDown === preview.name ? "Tearing down…" : "Tear down"),
        ),
      ),
    ),
    preview.runUrl !== undefined && h.a.attrs({ href: preview.runUrl, target: "_blank", rel: "noreferrer" })
      .class("text-xs text-muted-foreground hover:underline").children("GitHub Actions logs"),
    preview.status === "failed" && preview.error &&
      h.p.class("text-xs text-destructive").children(preview.error),
  );
};

const historyRow = <M>(h: Html.H<M>, job: ProvisionStatus) => {
  const runUrl = typeof job.spec.runUrl === "string" ? job.spec.runUrl : undefined;
  const headSha = typeof job.spec.headSha === "string" ? job.spec.headSha : undefined;
  const commitMessage = typeof job.spec.commitMessage === "string" ? job.spec.commitMessage : undefined;
  const ref = typeof job.spec.ref === "string" ? job.spec.ref.replace(/^refs\/heads\//, "") : undefined;
  return h.li.key(job.jobId).class("rounded-md border p-3 text-sm").children(
    h.div.class("flex items-center justify-between gap-3").children(
      h.span.class("flex flex-wrap items-center gap-2").children(
        job.status === "succeeded"
          ? Badge(h, { variant: "success" }).children("succeeded")
          : job.status === "failed" || job.status === "dead"
          ? Badge(h, { variant: "destructive" }).children("failed")
          : Badge(h, { variant: "secondary" }).children(
            Loader2Icon(h).class("size-3 animate-spin"), job.status === "pending" ? "queued" : "deploying",
          ),
        h.span.class("font-medium").children(
          job.kind === "deploy_app" ? "push deploy" : typeof job.spec.target === "string" ? job.spec.target : "cloudflare",
        ),
        headSha !== undefined && h.code.class("rounded bg-muted px-1.5 py-0.5 text-xs").children(headSha.slice(0, 7)),
        ref !== undefined && Badge(h, { variant: "secondary" }).children(ref),
        job.spec.previewOf !== undefined &&
          Badge(h, { variant: "secondary" }).children(`preview PR #${typeof job.spec.previewPr === "string" || typeof job.spec.previewPr === "number" ? job.spec.previewPr : ""}`),
      ),
      h.span.class("text-xs text-muted-foreground").children(job.jobId),
    ),
    runUrl !== undefined && h.a.attrs({ href: runUrl, target: "_blank", rel: "noreferrer" })
      .class("text-xs text-muted-foreground hover:underline").children("GitHub Actions logs"),
    commitMessage !== undefined && h.p.class("mt-1.5 truncate text-xs text-muted-foreground").children(commitMessage),
    job.error !== undefined && h.p.class("mt-2 text-xs text-destructive").children(job.error),
    h.ol.class("mt-2 flex flex-wrap gap-x-4 gap-y-1").children(
      job.steps.map((step) =>
        h.li.key(step.id).class("flex items-center gap-1.5 text-xs text-muted-foreground").children(
          step.state === "done" ? CheckIcon(h).class("size-3 text-emerald-600 dark:text-emerald-400")
            : step.state === "failed" ? XIcon(h).class("size-3 text-destructive")
            : step.state === "running" ? Loader2Icon(h).class("size-3 animate-spin text-primary")
            : h.span.class("size-1.5 rounded-full bg-current"),
          step.label,
        )
      ),
    ),
  );
};

const visibilitySelect = AppDetailMessage.PickedVisibility;
const roleItems = [{ value: "member", label: "member" }, { value: "admin", label: "admin" }] as const;

const accessPanel = AppDetailDef.fragment((
  h,
  acl: typeof AppAcl.Type,
  isAdmin: boolean,
  model: AppModel & { readonly users: AppUsers },
) =>
  h.div.class("contents").children(
    h.div.class("flex flex-col gap-2").children(
      Label(h).children("Visibility"),
      h.div.class("flex flex-wrap items-center gap-3").children(
        Select(h, {
          props: {
            open: model.visibilityOpen,
            value: acl.visibility,
            disabled: !isAdmin || h.isRunning(SetVisibility),
            items: [{ value: "internal", label: "internal" }, { value: "restricted", label: "restricted" }],
          },
          onEmit: {
            RequestedOpen: () => AppDetailMessage.RequestedVisibilityOpen({ open: true }),
            RequestedClose: () => AppDetailMessage.RequestedVisibilityOpen({ open: false }),
            Picked: ({ value }) => value === "internal" || value === "restricted"
              ? visibilitySelect({ visibility: value }) : undefined,
            Settled: () => undefined,
          },
          view: (select) => h.div.children(
            select.trigger(h.button.class("flex w-56 items-center justify-between rounded-md border px-2.5 py-1.5 text-sm"))
              .children(select.value(h.span), select.icon(h.span).children(ChevronDownIcon(h).class("size-4"))),
            select.positioner(h.div.class("z-50 m-0 border-0 bg-transparent p-0")).children(
              select.popup(h.div.class("rounded-md border bg-popover p-1 shadow-md")).children(
                [{ value: "internal", label: "internal" }, { value: "restricted", label: "restricted" }].map((item) =>
                  select.item({ element: h.div.class("rounded-sm px-2 py-1.5 text-sm data-highlighted:bg-muted"), value: item.value })
                    .children(select.itemText(h.div).children(item.label))
                ),
              ),
            ),
          ),
        }),
        h.p.class("text-sm text-muted-foreground").children(
          acl.visibility === "internal"
            ? "Any authenticated platform user can access this app."
            : "App members and platform superadmins can access this app.",
        ),
      ),
    ),
    Separator(h),
    h.div.class("flex flex-col gap-3").children(
      h.div.class("flex items-center justify-between gap-2").children(
        h.div.class("flex flex-col gap-0.5").children(
          Label(h).children("Members"),
          h.p.class("text-xs text-muted-foreground").children(
            "Members get GitHub repo access; admins also get Cloudflare Worker Editor access.",
          ),
        ),
        isAdmin && Button(h, {
          variant: "outline", size: "sm", disabled: h.isRunning(SyncAppAccess), onPress: AppDetailMessage.ClickedSync(),
        }).children(RefreshCwIcon(h).attr("data-icon", "inline-start"), h.isRunning(SyncAppAccess) ? "Syncing…" : "Sync access"),
      ),
      acl.members.length === 0
        ? h.p.class("text-sm text-muted-foreground").children(
          "No members yet. Admins can manage members and visibility; members can access a restricted app.",
        )
        : h.ul.class("flex flex-col gap-2").children(acl.members.map((member) => {
          const display = member.userName?.trim() || member.userEmail?.trim() || member.userSub;
          const isBot = member.principalType === "service" || member.userSub.startsWith("svc:");
          const memberAppRoles = member.appRoles ?? [];
          const manifestRoles = acl.authzManifest ? Object.keys(acl.authzManifest.roles) : [];
          return h.li.key(member.userSub).class("flex flex-col gap-2 rounded-md border px-3 py-2 text-sm").children(
            h.div.class("flex items-center justify-between gap-3").children(
              h.span.class("flex min-w-0 flex-wrap items-center gap-2").attr("title", member.userSub).children(
                !member.userName && !member.userEmail
                  ? h.code.class("rounded bg-muted px-1.5 py-0.5 text-xs").children(display)
                  : h.span.class("font-medium text-foreground").children(display),
                isBot && Badge(h, { variant: "outline" }).children("bot"),
                member.userName && member.userEmail && member.userEmail !== member.userName &&
                  h.span.class("text-xs text-muted-foreground").children(member.userEmail),
                Badge(h, { variant: member.role === "admin" ? "default" : "secondary" }).children(member.role),
                !isBot && (member.githubUsername
                  ? Badge(h, { variant: "outline" }).children(`@${member.githubUsername}`)
                  : h.span.class("text-xs text-muted-foreground").children("no GitHub handle")),
                member.source === "external" && Badge(h, { variant: "secondary" }).children("synced"),
                manifestRoles.length === 0 && memberAppRoles.map((r) =>
                  Badge(h, { variant: "outline" }).key(r).children(r),
                ),
              ),
              isAdmin && Button(h, {
                variant: "ghost", size: "sm", disabled: h.isRunning(RemoveAclMember),
                onPress: AppDetailMessage.ClickedRemoveMember({ sub: member.userSub }),
              }).children("Remove"),
            ),
            manifestRoles.length > 0 &&
              h.div.class("flex flex-wrap items-center gap-1.5 border-t pt-2 text-xs").children(
                h.span.class("text-muted-foreground").children("App roles:"),
                manifestRoles.map((r) => {
                  const active = memberAppRoles.includes(r);
                  return isAdmin
                    ? Button(h, {
                        variant: active ? "default" : "outline",
                        size: "sm",
                        className: "h-6 px-2 text-xs",
                        disabled: h.isRunning(SetMemberAppRoles),
                        onPress: AppDetailMessage.ToggledMemberAppRole({
                          sub: member.userSub,
                          role: r,
                          currentRoles: [...memberAppRoles],
                        }),
                      }).key(r).children(r)
                    : active
                    ? Badge(h, { variant: "default" }).key(r).children(r)
                    : null;
                }),
              ),
          );
        })),
    ),
    isAdmin && h.form.class("flex flex-wrap items-end gap-2").on("submit", AppDetailMessage.SubmittedMember()).children(
      h.div.class("grid min-w-0 flex-1 gap-1.5").children(
        Label(h, { attrs: { for: h.id("user-search") } }).children("Add or update member"),
        Combobox(h, {
          props: {
            open: model.usersOpen,
            value: model.selectedUser,
            inputValue: model.userSearch,
            items: model.users.map((user) => ({
              value: user.sub,
              label: user.name?.trim() || user.email?.trim() || user.sub,
            })),
            filter: "none",
            disabled: h.isRunning(AddAclMember),
          },
          onEmit: {
            RequestedOpen: () => AppDetailMessage.RequestedUsersOpen({ open: true }),
            RequestedClose: () => AppDetailMessage.RequestedUsersOpen({ open: false }),
            RequestedInputValue: ({ inputValue }) => AppDetailMessage.SearchedUsers({ search: inputValue }),
            Picked: ({ value }) => AppDetailMessage.PickedUser({ sub: typeof value === "string" ? value : null }),
            Highlighted: () => undefined,
            Settled: () => undefined,
          },
          view: (combo) => h.div.class("contents").children(
            combo.inputGroup(h.div.class("flex")).children(
              combo.input(h.input.attrs({ id: h.id("user-search"), placeholder: "Search by name, email, or user ID" })
                .class("h-8 w-full rounded-md border bg-transparent px-2.5 py-1 text-sm")),
            ),
            combo.positioner(h.div.class("z-50 m-0 border-0 bg-transparent p-0")).children(
              combo.popup(h.div.class("rounded-md border bg-popover p-1 shadow-md")).children(
                combo.status(h.div.class("px-2 py-1 text-xs text-muted-foreground")).children(
                  h.queries.users.waiting ? "Searching…" : AsyncResult.isFailure(h.queries.users) ? "Search failed" : "",
                ),
                combo.empty(h.div.class("px-2 py-1.5 text-sm text-muted-foreground")).children("No matching users"),
                combo.list(h.div.class("max-h-64 overflow-y-auto")).children(
                  combo.items.map((item) =>
                    combo.item({ element: h.div.class("cursor-default rounded-sm px-2 py-1.5 text-sm data-highlighted:bg-muted"), value: item.value })
                      .children(item.label)
                  ),
                ),
              ),
            ),
          ),
        }),
      ),
      h.div.class("grid gap-1.5").children(
        Label(h).children("Role"),
        Select(h, {
          props: { open: model.roleOpen, value: model.role, items: roleItems },
          onEmit: {
            RequestedOpen: () => AppDetailMessage.RequestedRoleOpen({ open: true }),
            RequestedClose: () => AppDetailMessage.RequestedRoleOpen({ open: false }),
            Picked: ({ value }) => value === "admin" || value === "member" ? AppDetailMessage.PickedRole({ role: value }) : undefined,
            Settled: () => undefined,
          },
          view: (select) => h.div.children(
            select.trigger(h.button.class("flex w-32 items-center justify-between rounded-md border px-2.5 py-1.5 text-sm"))
              .children(select.value(h.span), select.icon(h.span).children(ChevronDownIcon(h).class("size-4"))),
            select.positioner(h.div.class("z-50 m-0 border-0 bg-transparent p-0")).children(
              select.popup(h.div.class("rounded-md border bg-popover p-1 shadow-md")).children(
                roleItems.map((item) => select.item({ element: h.div.class("rounded-sm px-2 py-1.5 text-sm data-highlighted:bg-muted"), value: item.value }).children(item.label)),
              ),
            ),
          ),
        }),
      ),
      Button(h, { type: "submit", disabled: model.selectedUser === null || h.isRunning(AddAclMember) })
        .children(h.isRunning(AddAclMember) ? "Adding…" : "Add"),
    ),
  ));

const infrastructure = <M>(h: Html.H<M>, name: string, links: NonNullable<typeof AppAcl.Type["cloudflareLinks"]>) => {
  const resource = (title: string, id: string, href: string | null) =>
    h.li.class("flex items-center justify-between gap-3 rounded-md border px-3 py-2.5 text-sm").children(
      h.div.class("flex flex-col").children(
        h.span.class("font-medium text-foreground").children(title),
        h.span.class("font-mono text-xs text-muted-foreground").children(id),
      ),
      href !== null
        ? h.a.attrs({ href, target: "_blank", rel: "noreferrer" })
          .class("inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline")
          .children("Open in Cloudflare", ArrowUpRightIcon(h).class("size-3.5"))
        : h.span.class("text-xs text-muted-foreground").children("Run Sync access to link"),
    );
  return h.div.class("flex flex-col gap-3").children(
    h.p.class("text-sm text-muted-foreground").children(
      "Underlying Cloudflare resources for this app (visible to app admins and super admins).",
    ),
    h.ul.class("flex flex-col gap-2").children(
      resource("Cloudflare Worker", name, links.workerUrl),
      resource("D1 Database", links.d1DatabaseName, links.d1Url),
      links.r2BucketName !== null && links.r2Url !== null && resource("R2 Bucket", links.r2BucketName, links.r2Url),
    ),
  );
};

export const AppDetailPage = AppDetailDef.make({
  init: () => ({
    pr: "", deleteOpen: false, confirmation: "", deleteRepo: false, deleting: false, tearingDown: null,
    visibilityOpen: false, roleOpen: false, role: "member", usersOpen: false, userSearch: "", selectedUser: null,
  }),
  update: {
    SelectedTab: ($, { tab }) => $.run(
      Router.patchSearch(AppRoute, $.props.route, { tab: tab === "tools" ? undefined : tab }).pipe(Command.asNoop),
    ),
    ToggledPreviews: ($) => {
      if (!AsyncResult.isSuccess($.queries.settings)) return $.model;
      const enabled = !($.queries.settings.value.settings.autoPreviewDeploys ?? false);
      return $.run(UpdateAppSettings.make({ name: $.props.route.params.name, autoPreviewDeploys: enabled }).pipe(Command.match({
        onSuccess: () => AppDetailMessage.SucceededUpdateSettings({ field: "autoPreviewDeploys", enabled }),
        onFailure: (error) => failed("settings", error),
      })));
    },
    ToggledPushes: ($) => {
      if (!AsyncResult.isSuccess($.queries.settings)) return $.model;
      const enabled = $.queries.settings.value.settings.autoPushDeploys === false;
      return $.run(UpdateAppSettings.make({ name: $.props.route.params.name, autoPushDeploys: enabled }).pipe(Command.match({
        onSuccess: () => AppDetailMessage.SucceededUpdateSettings({ field: "autoPushDeploys", enabled }),
        onFailure: (error) => failed("settings", error),
      })));
    },
    UpdatedPr: ($, { pr }) => $.evolve({ pr }),
    SucceededPreviewDraft: ($, { pr }) => $.evolve({ pr: (current) => current === pr ? "" : current }),
    SubmittedPreview: ($) => {
      const pr = $.model.pr.trim();
      return pr === "" ? $.model : $.evolve({ pr: (current) => current === pr ? "" : current }).run(
        CreatePreview.make({ name: $.props.route.params.name, pr }).pipe(Command.match({
          onSuccess: () => AppDetailMessage.SucceededPreview({ pr }),
          onFailure: (error) => failed("preview", error),
        })),
      );
    },
    ClickedTeardown: ($, { preview }) => $.evolve({ tearingDown: preview }).run(
      DeleteApp.make({ name: preview, deleteRepo: false }).pipe(Command.match({
        onSuccess: (result) => AppDetailMessage.SucceededTeardown({
          preview,
          warnings: result.pending
            ? [`Teardown for ${preview} is still running in the background (job ${result.jobId})`]
            : (result.warnings ?? []),
        }),
        onFailure: (error) => failed("teardown", error),
      })),
    ),
    RequestedVisibilityOpen: ($, { open }) => $.evolve({ visibilityOpen: open }),
    PickedVisibility: ($, { visibility }) => $.evolve({ visibilityOpen: false }).run(
      SetVisibility.make({ name: $.props.route.params.name, visibility }).pipe(Command.match({
        onSuccess: () => AppDetailMessage.SucceededVisibility({ visibility }),
        onFailure: (error) => failed("visibility", error),
      })),
    ),
    RequestedRoleOpen: ($, { open }) => $.evolve({ roleOpen: open }),
    PickedRole: ($, { role }) => $.evolve({ role, roleOpen: false }),
    RequestedUsersOpen: ($, { open }) => $.evolve({ usersOpen: open }),
    SearchedUsers: ($, { search }) => $.evolve({ userSearch: search, selectedUser: null }),
    PickedUser: ($, { sub }) => $.evolve({ selectedUser: sub }),
    SubmittedMember: ($) => $.model.selectedUser === null ? $.model : $.run(
      AddAclMember.make({ name: $.props.route.params.name, sub: $.model.selectedUser, role: $.model.role }).pipe(Command.match({
        onSuccess: () => AppDetailMessage.SucceededAddMember({ sub: $.model.selectedUser!, role: $.model.role }),
        onFailure: (error) => failed("member", error),
      })),
    ),
    ClickedRemoveMember: ($, { sub }) => $.run(
      RemoveAclMember.make({ name: $.props.route.params.name, sub }).pipe(Command.match({
        onSuccess: () => AppDetailMessage.SucceededRemoveMember({ sub }),
        onFailure: (error) => failed("remove-member", error),
      })),
    ),
    ToggledMemberAppRole: ($, { sub, role, currentRoles }) => {
      const nextRoles = currentRoles.includes(role)
        ? currentRoles.filter((r) => r !== role)
        : [...currentRoles, role];
      return $.run(
        SetMemberAppRoles.make({ name: $.props.route.params.name, sub, roles: nextRoles }).pipe(Command.match({
          onSuccess: () => AppDetailMessage.SucceededSetMemberRoles({ sub }),
          onFailure: (error) => failed("member-roles", error),
        })),
      );
    },
    SucceededSetMemberRoles: ($, { sub }) =>
      $.send(ToastProvider, notify(`roles-${sub}`, `Updated app roles for ${sub}`, "success")),
    ClickedSync: ($) => $.run(SyncAppAccess.make({ name: $.props.route.params.name }).pipe(Command.match({
      onSuccess: () => AppDetailMessage.SucceededSync(),
      onFailure: (error) => failed("sync", error),
    }))),
    RequestedDelete: ($) => $.evolve({ deleteOpen: true, confirmation: "", deleteRepo: false }),
    RequestedCloseDelete: ($) => $.model.deleting ? $.model : $.evolve({ deleteOpen: false, confirmation: "", deleteRepo: false }),
    UpdatedConfirmation: ($, { confirmation }) => $.evolve({ confirmation }),
    ToggledDeleteRepo: ($, { checked }) => $.evolve({ deleteRepo: checked }),
    SubmittedDelete: ($) => $.model.deleting || $.model.confirmation.trim() !== $.props.route.params.name
      ? $.model
      : $.evolve({ deleting: true }).run(DeleteApp.make({ name: $.props.route.params.name, deleteRepo: $.model.deleteRepo }).pipe(Command.match({
        onSuccess: (result) => AppDetailMessage.SucceededDelete({
          repoDeleted: result.repoDeleted === true,
          warnings: result.pending
            ? [`Teardown is continuing in the background (job ${result.jobId})`]
            : (result.warnings ?? []),
        }),
        onFailure: (error) => failed("delete", error),
      }))),
    SucceededUpdateSettings: ($, { field, enabled }) => $.send(ToastProvider, notify(
      `settings-${field}`,
      `${field === "autoPreviewDeploys" ? "Automatic PR preview deploys" : "Automatic push deploys"} ${enabled ? "enabled" : "disabled"}`,
      "success",
    )),
    FailedWrite: ($, { operation, reason }) =>
      $.evolve({ deleting: false, tearingDown: null }).send(ToastProvider, notify(`write-${operation}`, reason, "error")),
    SucceededPreview: ($, { pr }) => $.send(ToastProvider, notify(`preview-${pr}`, `Preview for PR ${pr} provisioning`, "success")),
    SucceededTeardown: ($, { preview, warnings }) => {
      let next = $.evolve({ tearingDown: null }).send(ToastProvider, notify(`teardown-${preview}`, `Tore down preview ${preview}`, "success"));
      for (const warning of warnings) next = next.send(ToastProvider, notify(`warning-${preview}`, warning, "warning"));
      return next;
    },
    SucceededVisibility: ($, { visibility }) => $.send(ToastProvider, notify(`visibility-${visibility}`, `${$.props.route.params.name} is now ${visibility}`, "success")),
    SucceededAddMember: ($, { sub, role }) => $.evolve({ selectedUser: null, userSearch: "" }).send(ToastProvider, notify(`member-${sub}`, `Added ${sub} as ${role}`, "success")),
    SucceededRemoveMember: ($, { sub }) => $.send(ToastProvider, notify(`remove-${sub}`, `Removed ${sub}`, "success")),
    SucceededSync: ($) => $.send(ToastProvider, notify("sync-access", "Queued GitHub & Cloudflare access sync", "success")),
    SucceededDelete: ($, { repoDeleted, warnings }) => {
      const name = $.props.route.params.name;
      let next = $.evolve({ deleteOpen: false, deleting: false }).send(
        ToastProvider, notify(`deleted-${name}`, `Deleted ${name}${repoDeleted ? " (including repository)" : ""}`, "success"),
      ).run(AppNavigation.Apps.push().pipe(Command.asNoop));
      for (const warning of warnings) next = next.send(ToastProvider, notify(`delete-warning-${name}`, warning, "warning"));
      return next;
    },
  },
  view: (h, model) => {
    const name = h.props.route.params.name;
    const requestedSection = h.props.route.search.tab ?? "tools";
    const directory = AsyncResult.isSuccess(h.queries.directory) ? h.queries.directory.value : null;
    const app = directory?.apps.find((candidate) => candidate.name === name) ?? null;
    const siteUrl = app === null ? null : deployedSiteUrl(app);
    const repoUrl = app === null ? null : httpRepoUrl(app);
    const acl = AsyncResult.isSuccess(h.queries.acl) ? h.queries.acl.value : null;
    const previews = AsyncResult.isSuccess(h.queries.previews)
      ? h.queries.previews.value.previews.filter((preview) => preview.previewOf === name) : [];
    const history = AsyncResult.isSuccess(h.queries.history) ? h.queries.history.value.history : [];
    const settings = AsyncResult.isSuccess(h.queries.settings) ? h.queries.settings.value : null;
    const showInfra = Boolean(acl?.caller.isAdmin && acl.cloudflareLinks);
    const section = requestedSection === "infrastructure" && !showInfra ? "tools" : requestedSection;
    const policyApp = acl?.policyApp ?? null;
    const inherits = policyApp !== null && policyApp !== name;
    const deleting = model.deleting || h.isRunning(DeleteApp);
    const users = AsyncResult.isSuccess(h.queries.users) ? h.queries.users.value.users : [];
    const activePreviews = previews.filter((preview) => preview.status !== "failed" && preview.status !== "tearing_down");
    const nav = [
      { id: "tools", label: "Tools", icon: WrenchIcon, count: directory?.tools.filter((tool) => tool.appName === name).length },
      { id: "logs", label: "Logs", icon: ScrollTextIcon },
      { id: "previews", label: "Previews", icon: GitPullRequestIcon, count: previews.length },
      { id: "history", label: "Deploy history", icon: HistoryIcon, active: history.some((job) => job.status === "pending" || job.status === "running") },
      { id: "access", label: "Access", icon: UsersIcon },
      ...(showInfra ? [{ id: "infrastructure", label: "Infrastructure", icon: ZapIcon }] : []),
    ];
    return h.div.class("flex flex-col gap-4").children(
      h.a.attr("href", AppRoute.Apps.href({})).children(
        Button(h, { variant: "ghost", size: "sm" }).children("← Back to apps"),
      ),
      Card(h).children(
        CardHeader(h).children(
          h.div.class("flex items-start gap-3").children(
            app?.iconUrl
              ? h.div.class("flex size-10 shrink-0 items-center justify-center border border-border/70 bg-background p-1.5").children(
                h.img.attrs({
                  src: /^https?:\/\//i.test(app.iconUrl) || app.iconUrl.startsWith("data:") || API_ORIGIN === ""
                    ? app.iconUrl
                    : `${API_ORIGIN}${app.iconUrl}`,
                  alt: `${app.displayTitle?.trim() || name} icon`,
                  ...(API_ORIGIN !== "" && !app.iconUrl.startsWith("data:") ? { crossorigin: "use-credentials" } : {}),
                }).class("size-6 object-contain"),
              )
              : null,
            h.div.class("min-w-0 flex-1").children(
              CardTitle(h, { className: "flex flex-wrap items-center gap-2" }).children(
                app?.displayTitle?.trim() || name,
                app?.displayTitle?.trim() && app.displayTitle.trim() !== name &&
                  h.code.class("font-mono text-xs font-normal text-muted-foreground").children(name),
                (acl?.visibility ?? app?.visibility) === "restricted"
                  ? Badge(h, { variant: "outline", className: "border-amber-700/35 bg-amber-500/10 text-amber-900 dark:border-amber-400/35 dark:bg-amber-400/10 dark:text-amber-200" })
                    .children(LockIcon(h).class("size-3"), "Private")
                  : (acl !== null || app?.visibility !== undefined) &&
                    Badge(h, { variant: "outline", className: "border-primary/35 bg-primary/8 text-primary" })
                      .children(GlobeIcon(h).class("size-3"), "Public"),
                app?.previewOf !== null && app !== null && Badge(h, { variant: "secondary" }).children(`preview of ${app.previewOf}`),
              ),
              app?.description && h.p.class("mt-1 text-sm text-muted-foreground").children(app.description),
            ),
          ),
          acl !== null && h.p.class("text-sm text-muted-foreground").attr("title", acl.createdBy ?? undefined)
            .children(`Created by ${acl.createdByName?.trim() || acl.createdByEmail?.trim() || acl.createdBy || "Unknown"}`),
          app !== null && CardDescription(h, { className: "flex flex-wrap items-center gap-x-3 gap-y-1.5" }).children(
            Badge(h, { variant: statusVariant(app.status) }).children(app.status),
            siteUrl !== null && h.a.attrs({ href: siteUrl, target: "_blank", rel: "noreferrer" })
              .class("inline-flex items-center gap-1 text-foreground/85 underline-offset-4 hover:text-foreground hover:underline")
              .children(GlobeIcon(h).class("size-3.5 text-muted-foreground"), displayUrl(siteUrl), ArrowUpRightIcon(h).class("size-3")),
            repoUrl !== null && h.a.attrs({ href: repoUrl, target: "_blank", rel: "noreferrer" })
              .class("inline-flex items-center gap-1 underline-offset-4 hover:text-foreground hover:underline")
              .children(GitBranchIcon(h).class("size-3.5"), displayUrl(repoUrl), ArrowUpRightIcon(h).class("size-3 opacity-70")),
            h.span.class("text-muted-foreground").children(`· last seen ${app.lastSeenAt ?? "never"}`),
            app.lastError !== null && h.span.class("text-destructive").children(`· last error ${app.lastError}`),
          ),
        ),
        CardContent(h).children(
          h.div.class("flex flex-col gap-6 md:flex-row").children(
            h.nav.attrs({ role: "tablist", "aria-label": "App sections", "aria-orientation": "vertical" })
              .class("flex shrink-0 gap-1 overflow-x-auto border-b pb-3 md:w-52 md:flex-col md:overflow-visible md:border-r md:border-b-0 md:pr-4 md:pb-0")
              .children(nav.map((item) => {
                const active = section === item.id;
                return h.button.key(item.id).attrs({ type: "button", role: "tab", "aria-selected": `${active}` })
                  .on("click", AppDetailMessage.SelectedTab({ tab: item.id as AppTab }))
                  .class(`flex items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-sm whitespace-nowrap transition-colors ${active ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"}`)
                  .children(
                    h.span.class("flex items-center gap-2").children(item.icon(h).class("size-4 shrink-0"), item.label),
                    "active" in item && item.active
                      ? Loader2Icon(h).class("size-3.5 animate-spin text-primary")
                      : "count" in item && item.count !== undefined && h.span.class(`rounded-full px-1.5 py-0.5 text-xs tabular-nums ${active ? "bg-background text-foreground" : "bg-muted/80 text-muted-foreground"}`).children(String(item.count)),
                  );
              })),
            h.div.attr("role", "tabpanel").class("flex min-w-0 flex-1 flex-col gap-4").children(
              section === "tools" && tools(h, name),
              section === "logs" && AppLogsPanel(h, {
                key: name,
                props: {
                  app: name,
                  isPreview: app !== null && app.previewOf !== null,
                  parentApp: app?.previewOf ?? null,
                  previews: previews.map((preview) => ({
                    name: preview.name,
                    previewPr: preview.previewPr,
                    status: preview.status,
                  })),
                },
              }),
              section === "previews" && h.div.class("contents").children(
                settingRow(h, "Automatic PR preview deploys", "Automatically deploy a preview when a non-draft PR opens or updates, and tear it down on close.", settings?.settings.autoPreviewDeploys ?? false, settings === null || h.isRunning(UpdateAppSettings), AppDetailMessage.ToggledPreviews()),
                h.form.class("flex items-end gap-2").on("submit", AppDetailMessage.SubmittedPreview()).children(
                  h.div.class("grid flex-1 gap-1.5").children(
                    Label(h, { attrs: { for: h.id("preview-pr") } }).children("New preview"),
                    Input(h, { value: model.pr, onUpdate: (pr) => AppDetailMessage.UpdatedPr({ pr }) })
                      .attrs({ id: h.id("preview-pr"), placeholder: "PR number (e.g. 42)" }),
                  ),
                  Button(h, { type: "submit", disabled: model.pr.trim() === "" || h.isRunning(CreatePreview) })
                    .children(h.isRunning(CreatePreview) ? "Provisioning…" : "Create preview"),
                ),
                Separator(h),
                AsyncResult.isInitial(h.queries.previews) && h.p.class("text-sm text-muted-foreground").children("Loading previews…"),
                AsyncResult.isFailure(h.queries.previews) && h.p.class("text-sm text-destructive").children(`⚠ ${errorMessage(Cause.squash(h.queries.previews.cause))}`),
                AsyncResult.isSuccess(h.queries.previews) && (previews.length === 0
                  ? h.p.class("text-sm text-muted-foreground").children("No previews yet. A preview is a PR-scoped copy of this app — own Worker, D1, hostname, and OIDC client — torn down on PR close.")
                  : h.ul.class("flex flex-col gap-2").children(previews.map((preview) => previewRow(h, preview, model.tearingDown !== null, model.tearingDown, (preview) => AppDetailMessage.ClickedTeardown({ preview }))))),
              ),
              section === "history" && h.div.class("contents").children(
                app?.previewOf === null && settingRow(h, "Automatic deploys on push", "Automatically redeploy this app whenever commits are pushed to its default branch.", settings?.settings.autoPushDeploys !== false, settings === null || h.isRunning(UpdateAppSettings), AppDetailMessage.ToggledPushes()),
                AsyncResult.isInitial(h.queries.history) && h.p.class("text-sm text-muted-foreground").children("Loading history…"),
                AsyncResult.isFailure(h.queries.history) && h.p.class("text-sm text-destructive").children(`⚠ ${errorMessage(Cause.squash(h.queries.history.cause))}`),
                AsyncResult.isSuccess(h.queries.history) && (history.length === 0
                  ? h.p.class("text-sm text-muted-foreground").children("No deploy jobs recorded for this app yet.")
                  : h.ul.class("flex flex-col gap-3").children(history.map((job) => historyRow(h, job)))),
              ),
              section === "access" && AsyncResult.match(h.queries.acl, {
                onInitial: () => h.p.class("text-sm text-muted-foreground").children("Loading access…"),
                onFailure: ({ cause }) => h.p.class("text-sm text-destructive").children(`⚠ ${errorMessage(Cause.squash(cause))}`),
                onSuccess: ({ value }) => h.div.class("contents").children(
                  inherits && h.p.class("text-sm text-muted-foreground").children(
                    "Access is managed on ",
                    h.a.attr("href", AppRoute.App.href({ params: { name: policyApp! }, search: { tab: "access" } })).class("underline").children(policyApp),
                    ".",
                  ),
                  accessPanel(h, value, value.caller.isAdmin && !inherits && policyApp !== null, { ...model, users }),
                  !inherits && policyApp !== null && h.div.class("contents").children(
                    Separator(h),
                    AppAccessExtrasPanel(h, {
                      props: {
                        app: name,
                        isAdmin: value.caller.isAdmin,
                        publicPaths: [...(value.publicPaths ?? [])],
                      },
                    }),
                  ),
                  value.caller.isAdmin && h.div.class("contents").children(Separator(h), AppSecretsPanel(h, { props: { app: name } })),
                ),
              }),
              section === "infrastructure" && showInfra && acl?.cloudflareLinks && infrastructure(h, name, acl.cloudflareLinks),
            ),
          ),
          h.div.class("mt-6 flex justify-end border-t pt-4").children(
            Button(h, { variant: "destructive", size: "sm", disabled: deleting, onPress: AppDetailMessage.RequestedDelete() })
              .children(Trash2Icon(h).attr("data-icon", "inline-start"), deleting ? "Deleting…" : app?.previewOf !== null ? "Delete preview" : "Delete app"),
          ),
        ),
      ),
      Dialog(h, {
        props: { open: model.deleteOpen },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: () => AppDetailMessage.RequestedCloseDelete(),
          Settled: () => undefined,
        },
        view: (dialog) => h.div.class("contents").children(dialog.portal(h.div)?.children(
          dialog.backdrop(h.div.class("fixed inset-0 z-50 bg-black/50")),
          dialog.viewport(h.div.class("fixed inset-0 z-50 grid place-items-center overflow-y-auto p-4")).children(
            dialog.popup(h.div.class("relative grid w-full max-w-lg gap-4 rounded-lg border bg-popover p-6 shadow-lg")).children(
              h.div.class("flex flex-col gap-1.5").children(
                dialog.title(h.h2.class("text-lg font-semibold")).children(`Delete ${app?.previewOf !== null ? "preview" : "app"} ${name}`),
                dialog.description(h.p.class("text-sm text-muted-foreground")).children("This permanently tears down the deployed resources and removes the app from the platform."),
              ),
              h.div.class("flex flex-col gap-3 text-sm").children(
                h.div.class("rounded-md border bg-muted/40 p-3").children(
                  h.p.class("font-medium").children("What will be deleted:"),
                  h.ul.class("mt-1.5 list-disc space-y-1 pl-4 text-xs text-muted-foreground").children(
                    h.li.children("Cloudflare Worker, D1 database, and any attached R2 bucket"),
                    siteUrl !== null && h.li.children(`Custom domain & DNS route (${displayUrl(siteUrl)})`),
                    h.li.children("Casdoor OIDC & M2M credentials"),
                    h.li.children("Control-plane registry entry, access rules, grants, and event subscriptions"),
                    activePreviews.length > 0 &&
                      h.li.children(
                        `${activePreviews.length} active PR ${activePreviews.length === 1 ? "preview" : "previews"} (${activePreviews.map((preview) => preview.name).join(", ")})`,
                      ),
                  ),
                ),
                app?.previewOf === null && h.label.class("flex cursor-pointer items-start gap-2.5 rounded-md border p-3").children(
                  h.input.attrs({ type: "checkbox" }).class("mt-0.5 size-4 accent-destructive").disabled(deleting)
                    .checked(model.deleteRepo).on("change", ({ checked }) => AppDetailMessage.ToggledDeleteRepo({ checked })),
                  h.span.class("flex flex-col gap-0.5").children(
                    h.span.class("font-medium").children("Also permanently delete the source repository"),
                    h.span.class("text-xs text-muted-foreground").children(repoUrl !== null ? `Deletes ${displayUrl(repoUrl)}. Leave unchecked to keep the repository intact.` : "Leave unchecked to keep the repository intact."),
                  ),
                ),
                h.div.class("grid gap-1.5").children(
                  Label(h, { attrs: { for: h.id("delete-confirm") } }).children("Type ", h.code(name), " to confirm"),
                  Input(h, { value: model.confirmation, disabled: deleting, onUpdate: (confirmation) => AppDetailMessage.UpdatedConfirmation({ confirmation }) })
                    .attrs({ id: h.id("delete-confirm"), autocomplete: "off", placeholder: name })
                    .on("keydown", ({ key }) => key === "Enter" ? AppDetailMessage.SubmittedDelete() : undefined),
                ),
              ),
              h.div.class("flex justify-end gap-2").children(
                Button(h, { element: dialog.close(h.button), variant: "outline", size: "sm", disabled: deleting }).children("Cancel"),
                Button(h, { variant: "destructive", size: "sm", disabled: deleting || model.confirmation.trim() !== name, onPress: AppDetailMessage.SubmittedDelete() })
                  .children(deleting ? "Deleting…" : model.deleteRepo ? "Delete app & repository" : "Delete app"),
              ),
            ),
          ),
        )),
      }),
    );
  },
}).pipe(Component.provide(ControlPlaneDataLive));
