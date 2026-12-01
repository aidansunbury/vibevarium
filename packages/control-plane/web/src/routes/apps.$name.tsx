import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  GitBranchIcon,
  GitPullRequestIcon,
  GlobeIcon,
  HistoryIcon,
  Loader2Icon,
  Trash2Icon,
  UsersIcon,
  WrenchIcon,
  XIcon,
  ZapIcon,
} from "@vibevarium/ui/lib/icons";
import { api, type AclMember, type AppAcl, type AppRow } from "../api";
import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@vibevarium/ui/components/dialog";
import { Input } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@vibevarium/ui/components/select";
import { UserPicker, type UserOption } from "@vibevarium/ui/components/user-picker";
import { Separator } from "@vibevarium/ui/components/separator";
import { RefreshCwIcon } from "@vibevarium/ui/lib/icons";
import { toast } from "@vibevarium/ui/lib/toast";
import { AppSecretsPanel } from "../components/app-secrets-panel";
import { deployedSiteUrl, httpRepoUrl } from "./index";

const APP_SECTIONS = ["tools", "previews", "history", "access", "infrastructure"] as const;
type AppSection = (typeof APP_SECTIONS)[number];

const isAppSection = (value: unknown): value is AppSection =>
  typeof value === "string" && (APP_SECTIONS as readonly string[]).includes(value);

export const Route = createFileRoute("/apps/$name")({
  validateSearch: (search: Record<string, unknown>): { tab?: AppSection } =>
    isAppSection(search.tab) ? { tab: search.tab } : {},
  component: AppDetailPage,
});

const directoryQuery = {
  queryKey: ["directory"] as const,
  queryFn: () => api.directory(),
};

const statusVariant = (status: AppRow["status"]) =>
  status === "up" ? "success" : status === "down" ? "destructive" : "secondary";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

const displayUrl = (raw: string): string => {
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname.replace(/\/+$/, "");
    return path.length > 0 ? `${parsed.host}${path}` : parsed.host;
  } catch {
    return raw;
  }
};

const memberDisplayName = (member: AclMember): string =>
  member.userName?.trim() || member.userEmail?.trim() || member.userSub;

const creatorDisplayName = (acl: AppAcl): string | null =>
  acl.createdByName?.trim() || acl.createdByEmail?.trim() || acl.createdBy;

function AppDetailPage() {
  const { name } = Route.useParams();
  const { tab } = Route.useSearch();
  const navigate = Route.useNavigate();
  const queryClient = useQueryClient();
  const section: AppSection = tab ?? "tools";
  const setSection = (next: AppSection) => {
    void navigate({
      search: (prev) => ({
        ...prev,
        tab: next === "tools" ? undefined : next,
      }),
    });
  };
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [tearingDownPreview, setTearingDownPreview] = useState<string | null>(null);
  const directory = useQuery(directoryQuery);
  const previews = useQuery({
    queryKey: ["previews", name] as const,
    queryFn: () => api.previews(),
    select: (data) => data.previews.filter((preview) => preview.previewOf === name),
    refetchInterval: (query) => {
      const list = query.state.data?.previews.filter((preview) => preview.previewOf === name) ?? [];
      return list.some((preview) => preview.status === "deploying" || preview.status === "tearing_down")
        ? 3_000
        : false;
    },
  });
  const appSettings = useQuery({
    queryKey: ["appSettings", name] as const,
    queryFn: () => api.appSettings(name),
  });
  const updateAppSettings = useMutation({
    mutationFn: (patch: { readonly autoPreviewDeploys?: boolean; readonly autoPushDeploys?: boolean }) =>
      api.updateAppSettings(name, patch),
    onSuccess: (updated, patch) => {
      queryClient.setQueryData(["appSettings", name], updated);
      if (patch.autoPreviewDeploys !== undefined) {
        toast.success(
          updated.settings.autoPreviewDeploys
            ? "Automatic PR preview deploys enabled"
            : "Automatic PR preview deploys disabled",
        );
      }
      if (patch.autoPushDeploys !== undefined) {
        toast.success(
          updated.settings.autoPushDeploys !== false
            ? "Automatic push deploys enabled"
            : "Automatic push deploys disabled",
        );
      }
    },
    onError: (error) => toast.error(message(error)),
  });
  const history = useQuery({
    queryKey: ["history", name] as const,
    queryFn: () => api.appHistory(name),
    refetchInterval: (query) => {
      const list = query.state.data?.history ?? [];
      return list.some((job) => job.status === "pending" || job.status === "running") ? 3_000 : false;
    },
  });
  const acl = useQuery({
    queryKey: ["acl", name] as const,
    queryFn: () => api.appAcl(name),
  });

  const remove = useMutation({
    mutationFn: ({ deleteRepo }: { readonly deleteRepo: boolean }) => api.deleteApp(name, { deleteRepo }),
    onSuccess: (result) => {
      setDeleteOpen(false);
      void queryClient.invalidateQueries({ queryKey: ["apps"] });
      void queryClient.invalidateQueries({ queryKey: ["directory"] });
      void queryClient.invalidateQueries({ queryKey: ["previews"] });
      const suffix = result.repoDeleted ? " (including repository)" : "";
      toast.success(`Deleted ${name}${suffix}`);
      for (const warning of result.warnings ?? []) {
        toast.warning(warning);
      }
      void navigate({ to: "/" });
    },
    onError: (error) => toast.error(message(error)),
  });

  const teardownPreview = useMutation({
    mutationFn: (previewName: string) => api.deleteApp(previewName, { deleteRepo: false }),
    onMutate: (previewName) => {
      setTearingDownPreview(previewName);
    },
    onSuccess: (result, previewName) => {
      void queryClient.invalidateQueries({ queryKey: ["previews", name] });
      void queryClient.invalidateQueries({ queryKey: ["apps"] });
      void queryClient.invalidateQueries({ queryKey: ["directory"] });
      toast.success(`Tore down preview ${previewName}`);
      for (const warning of result.warnings ?? []) {
        toast.warning(warning);
      }
    },
    onError: (error) => toast.error(message(error)),
    onSettled: () => {
      setTearingDownPreview(null);
    },
  });

  const createPreview = useMutation({
    mutationFn: (pr: string) => api.createPreview(name, pr),
    onSuccess: (_result, pr) => {
      void queryClient.invalidateQueries({ queryKey: ["previews", name] });
      void queryClient.invalidateQueries({ queryKey: ["history", name] });
      toast.success(`Preview for PR ${pr} provisioning`);
    },
    onError: (error) => toast.error(message(error)),
  });

  const invalidateAcl = () => queryClient.invalidateQueries({ queryKey: ["acl", name] });

  const setVisibility = useMutation({
    mutationFn: (visibility: "internal" | "restricted") => api.setVisibility(name, visibility),
    onSuccess: (_result, visibility) => {
      void invalidateAcl();
      toast.success(`${name} is now ${visibility}`);
    },
    onError: (error) => toast.error(message(error)),
  });

  const addMember = useMutation({
    mutationFn: ({ sub, role }: { sub: string; role: "admin" | "member" }) => api.addAclMember(name, sub, role),
    onSuccess: (_result, { sub, role }) => {
      void invalidateAcl();
      toast.success(`Added ${sub} as ${role}`);
    },
    onError: (error) => toast.error(message(error)),
  });

  const removeMember = useMutation({
    mutationFn: (sub: string) => api.removeAclMember(name, sub),
    onSuccess: (_result, sub) => {
      void invalidateAcl();
      toast.success(`Removed ${sub}`);
    },
    onError: (error) => toast.error(message(error)),
  });

  const syncAccess = useMutation({
    mutationFn: () => api.syncAppAccess(name),
    onSuccess: () => toast.success("Queued GitHub & Cloudflare access sync"),
    onError: (error) => toast.error(message(error)),
  });

  const app = directory.data?.apps.find((candidate) => candidate.name === name) ?? null;
  const policyApp = acl.data?.policyApp;
  const inheritsAccess = policyApp != null && policyApp !== name;
  const creator = acl.data === undefined ? null : creatorDisplayName(acl.data);
  const tools = directory.data?.tools.filter((tool) => tool.appName === name) ?? [];
  const siteUrl = app !== null ? deployedSiteUrl(app) : null;
  const repoUrl = app !== null ? httpRepoUrl(app) : null;
  const isPreview = app?.previewOf != null;
  const activePreviews = (previews.data ?? []).filter(
    (preview) => preview.status !== "failed" && preview.status !== "tearing_down",
  );

  const hasInFlightDeploy = (history.data?.history ?? []).some(
    (job) => job.status === "pending" || job.status === "running",
  );
  const autoPushEnabled = appSettings.data?.settings.autoPushDeploys !== false;

  const showInfrastructure = Boolean(acl.data?.caller.isAdmin && acl.data.cloudflareLinks);

  const navItems: ReadonlyArray<{
    readonly id: AppSection;
    readonly label: string;
    readonly icon: typeof WrenchIcon;
    readonly count?: number;
    readonly activeSpinner?: boolean;
  }> = [
    { id: "tools", label: "Tools", icon: WrenchIcon, count: tools.length },
    { id: "previews", label: "Previews", icon: GitPullRequestIcon, count: previews.data?.length ?? 0 },
    { id: "history", label: "Deploy history", icon: HistoryIcon, activeSpinner: hasInFlightDeploy },
    { id: "access", label: "Access", icon: UsersIcon },
    ...(showInfrastructure ? [{ id: "infrastructure" as const, label: "Infrastructure", icon: ZapIcon }] : []),
  ];

  return (
    <div className="flex flex-col gap-4">
      <div>
        <Link to="/">
          <Button variant="ghost" size="sm">← Back to apps</Button>
        </Link>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            {name}
            {app?.previewOf != null && <Badge variant="secondary">preview of {app.previewOf}</Badge>}
          </CardTitle>
          {acl.data !== undefined && (
            <p className="text-sm text-muted-foreground" title={acl.data.createdBy ?? undefined}>
              Created by {creator ?? "Unknown"}
            </p>
          )}
          {app !== null && (
            <CardDescription className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <Badge variant={statusVariant(app.status)}>{app.status}</Badge>
              {siteUrl !== null && (
                <a
                  href={siteUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-foreground/85 underline-offset-4 hover:text-foreground hover:underline"
                >
                  <GlobeIcon className="size-3.5 text-muted-foreground" />
                  {displayUrl(siteUrl)}
                  <ArrowUpRightIcon className="size-3 text-muted-foreground" />
                </a>
              )}
              {repoUrl !== null && (
                <a
                  href={repoUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 underline-offset-4 hover:text-foreground hover:underline"
                >
                  <GitBranchIcon className="size-3.5" />
                  {displayUrl(repoUrl)}
                  <ArrowUpRightIcon className="size-3 opacity-70" />
                </a>
              )}
              <span className="text-muted-foreground">· last seen {app.lastSeenAt ?? "never"}</span>
              {app.lastError !== null && <span className="text-destructive">· last error {app.lastError}</span>}
            </CardDescription>
          )}
        </CardHeader>
        <CardContent>
          <div className="flex flex-col gap-6 md:flex-row">
            <nav
              role="tablist"
              aria-label="App sections"
              aria-orientation="vertical"
              className="flex shrink-0 gap-1 overflow-x-auto border-b pb-3 md:w-52 md:flex-col md:overflow-visible md:border-r md:border-b-0 md:pr-4 md:pb-0"
            >
              {navItems.map((item) => {
                const Icon = item.icon;
                const active = section === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setSection(item.id)}
                    className={`flex items-center justify-between gap-2 rounded-md px-3 py-2 text-left text-sm whitespace-nowrap transition-colors ${
                      active
                        ? "bg-muted font-medium text-foreground"
                        : "text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                    }`}
                  >
                    <span className="flex items-center gap-2">
                      <Icon className="size-4 shrink-0" />
                      {item.label}
                    </span>
                    {item.activeSpinner ? (
                      <Loader2Icon className="size-3.5 animate-spin text-primary" />
                    ) : item.count !== undefined && (
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-xs tabular-nums ${
                          active ? "bg-background text-foreground" : "bg-muted/80 text-muted-foreground"
                        }`}
                      >
                        {item.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </nav>

            <div role="tabpanel" className="flex min-w-0 flex-1 flex-col gap-4">
              {section === "tools" && (
                <>
                  {directory.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
                  {directory.isError && <p className="text-sm text-destructive">⚠ {message(directory.error)}</p>}
                  <div className="flex flex-col gap-2">
                    {tools.length === 0 ? (
                      <p className="text-sm text-muted-foreground">No discovered tools — run discovery.</p>
                    ) : (
                      <ul className="flex flex-col gap-3">
                        {tools.map((tool) => (
                          <li key={tool.gatewayName}>
                            <div className="flex items-center gap-2">
                              <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{tool.gatewayName}</code>
                              {tool.stale && <Badge variant="secondary">stale</Badge>}
                            </div>
                            {tool.descriptor.description !== undefined && (
                              <div className="mt-0.5 text-sm text-muted-foreground">{tool.descriptor.description}</div>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </>
              )}

              {section === "previews" && (
                <>
                  <div className="flex items-center justify-between gap-4 rounded-md border px-3 py-2.5 text-sm">
                    <div>
                      <div className="font-medium">Automatic PR preview deploys</div>
                      <div className="text-xs text-muted-foreground">
                        Automatically deploy a preview when a non-draft PR opens or updates, and tear it down on close.
                      </div>
                    </div>
                    <Button
                      variant={appSettings.data?.settings.autoPreviewDeploys ? "default" : "outline"}
                      size="sm"
                      disabled={appSettings.isPending || updateAppSettings.isPending}
                      onClick={() =>
                        updateAppSettings.mutate({
                          autoPreviewDeploys: !(appSettings.data?.settings.autoPreviewDeploys ?? false),
                        })
                      }
                    >
                      {appSettings.data?.settings.autoPreviewDeploys ? "Enabled" : "Disabled"}
                    </Button>
                  </div>
                  <NewPreviewForm
                    isPending={createPreview.isPending}
                    onSubmit={(pr) => createPreview.mutate(pr)}
                  />
                  <Separator />
                  {previews.isPending && <p className="text-sm text-muted-foreground">Loading previews…</p>}
                  {(previews.data?.length ?? 0) === 0 && !previews.isPending ? (
                    <p className="text-sm text-muted-foreground">
                      No previews yet. A preview is a PR-scoped copy of this app — own Worker, D1,
                      hostname, and OIDC client — torn down on PR close.
                    </p>
                  ) : (
                    <ul className="flex flex-col gap-2">
                      {previews.data?.map((preview) => {
                        const previewSiteUrl = preview.url?.replace(/\/mcp\/?$/, "") ?? null;
                        const inFlight = preview.status === "deploying" || preview.status === "tearing_down";
                        return (
                          <li
                            key={preview.name}
                            className="flex flex-col gap-1 rounded-md border px-3 py-2 text-sm"
                          >
                            <div className="flex items-center justify-between gap-3">
                              <span className="flex items-center gap-2">
                                {inFlight ? (
                                  <Badge variant="secondary">
                                    <Loader2Icon className="size-3 animate-spin" />{" "}
                                    {preview.status === "tearing_down" ? "tearing down" : "deploying"}
                                  </Badge>
                                ) : preview.status === "failed" ? (
                                  <Badge variant="destructive">failed</Badge>
                                ) : (
                                  <Badge variant={statusVariant(preview.status)}>{preview.status}</Badge>
                                )}
                                <span className="font-medium">{preview.name}</span>
                                {preview.previewPr !== null && (
                                  <span className="text-muted-foreground">PR #{preview.previewPr}</span>
                                )}
                              </span>
                              <div className="flex items-center gap-2">
                                {previewSiteUrl !== null ? (
                                  <a
                                    className="text-xs text-muted-foreground underline-offset-4 hover:underline"
                                    href={previewSiteUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                  >
                                    {previewSiteUrl}
                                  </a>
                                ) : (
                                  <span className="text-xs text-muted-foreground">
                                    {inFlight ? "Provisioning…" : "Not deployed"}
                                  </span>
                                )}
                                {!inFlight && preview.status !== "failed" && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                                    disabled={teardownPreview.isPending}
                                    onClick={() => teardownPreview.mutate(preview.name)}
                                  >
                                    {tearingDownPreview === preview.name ? (
                                      <Loader2Icon className="size-3.5 animate-spin" />
                                    ) : (
                                      <Trash2Icon className="size-3.5" />
                                    )}
                                    <span className="ml-1">
                                      {tearingDownPreview === preview.name ? "Tearing down…" : "Tear down"}
                                    </span>
                                  </Button>
                                )}
                              </div>
                            </div>
                            {preview.runUrl && (
                              <a className="text-xs text-muted-foreground hover:underline" href={preview.runUrl} target="_blank" rel="noreferrer">
                                GitHub Actions logs
                              </a>
                            )}
                            {preview.status === "failed" && preview.error && (
                              <p className="text-xs text-destructive">{preview.error}</p>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}

              {section === "history" && (
                <>
                  {app?.previewOf == null && (
                    <div className="flex items-center justify-between gap-4 rounded-md border px-3 py-2.5 text-sm">
                      <div>
                        <div className="font-medium">Automatic deploys on push</div>
                        <div className="text-xs text-muted-foreground">
                          Automatically redeploy this app whenever commits are pushed to its default branch.
                        </div>
                      </div>
                      <Button
                        variant={autoPushEnabled ? "default" : "outline"}
                        size="sm"
                        disabled={appSettings.isPending || updateAppSettings.isPending}
                        onClick={() => updateAppSettings.mutate({ autoPushDeploys: !autoPushEnabled })}
                      >
                        {autoPushEnabled ? "Enabled" : "Disabled"}
                      </Button>
                    </div>
                  )}
                  {history.isPending && <p className="text-sm text-muted-foreground">Loading history…</p>}
                  {history.isError && <p className="text-sm text-destructive">⚠ {message(history.error)}</p>}
                  {(history.data?.history.length ?? 0) === 0 && !history.isPending ? (
                    <p className="text-sm text-muted-foreground">No deploy jobs recorded for this app yet.</p>
                  ) : (
                    <ul className="flex flex-col gap-3">
                      {history.data?.history.map((job) => {
                        const isPushDeploy = job.kind === "deploy_app";
                        const runUrl = typeof job.spec.runUrl === "string" ? job.spec.runUrl : undefined;
                        const headSha = typeof job.spec.headSha === "string" ? job.spec.headSha : undefined;
                        const commitMessage = typeof job.spec.commitMessage === "string" ? job.spec.commitMessage : undefined;
                        const refName = typeof job.spec.ref === "string"
                          ? job.spec.ref.replace(/^refs\/heads\//, "")
                          : undefined;
                        return (
                          <li key={job.jobId} className="rounded-md border p-3 text-sm">
                            <div className="flex items-center justify-between gap-3">
                              <span className="flex flex-wrap items-center gap-2">
                                {job.status === "succeeded" ? (
                                  <Badge variant="success">succeeded</Badge>
                                ) : job.status === "failed" || job.status === "dead" ? (
                                  <Badge variant="destructive">failed</Badge>
                                ) : (
                                  <Badge variant="secondary">
                                    <Loader2Icon className="size-3 animate-spin" />{" "}
                                    {job.status === "pending" ? "queued" : "deploying"}
                                  </Badge>
                                )}
                                <span className="font-medium">
                                  {isPushDeploy ? "push deploy" : String(job.spec.target ?? "cloudflare")}
                                </span>
                                {headSha !== undefined && (
                                  <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{headSha.slice(0, 7)}</code>
                                )}
                                {refName !== undefined && (
                                  <Badge variant="secondary">{refName}</Badge>
                                )}
                                {(job.spec.previewOf as string | undefined) !== undefined && (
                                  <Badge variant="secondary">preview PR #{String(job.spec.previewPr ?? "")}</Badge>
                                )}
                              </span>
                              <span className="text-xs text-muted-foreground">{job.jobId}</span>
                            </div>
                            {runUrl && (
                              <a className="text-xs text-muted-foreground hover:underline" href={runUrl} target="_blank" rel="noreferrer">
                                GitHub Actions logs
                              </a>
                            )}
                            {commitMessage !== undefined && (
                              <p className="mt-1.5 truncate text-xs text-muted-foreground">{commitMessage}</p>
                            )}
                            {job.error !== undefined && (
                              <p className="mt-2 text-xs text-destructive">{job.error}</p>
                            )}
                            <ol className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                              {job.steps.map((step) => (
                                <li key={step.id} className="flex items-center gap-1.5 text-xs text-muted-foreground">
                                  {step.state === "done" ? (
                                    <CheckIcon className="size-3 text-emerald-600 dark:text-emerald-400" />
                                  ) : step.state === "failed" ? (
                                    <XIcon className="size-3 text-destructive" />
                                  ) : step.state === "running" ? (
                                    <Loader2Icon className="size-3 animate-spin text-primary" />
                                  ) : (
                                    <span className="size-1.5 rounded-full bg-current" />
                                  )}
                                  {step.label}
                                </li>
                              ))}
                            </ol>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}

              {section === "access" && (
                <>
                  {acl.isPending && <p className="text-sm text-muted-foreground">Loading access…</p>}
                  {acl.isError && <p className="text-sm text-destructive">⚠ {message(acl.error)}</p>}
                  {acl.data !== undefined && (
                    <>
                      {inheritsAccess && (
                        <p className="text-sm text-muted-foreground">
                          Access is managed on{" "}
                          <Link
                            to="/apps/$name"
                            params={{ name: policyApp }}
                            search={{ tab: "access" }}
                            className="underline"
                          >
                            {policyApp}
                          </Link>.
                        </p>
                      )}
                      <AccessPanel
                        acl={acl.data}
                        isAdmin={acl.data.caller.isAdmin && !inheritsAccess && policyApp !== null}
                        onSetVisibility={(visibility) => setVisibility.mutate(visibility)}
                        visibilityPending={setVisibility.isPending}
                        onAddMember={(sub, role) => addMember.mutateAsync({ sub, role })}
                        addMemberPending={addMember.isPending}
                        onRemoveMember={(sub) => removeMember.mutate(sub)}
                        removeMemberPending={removeMember.isPending}
                        onSyncAccess={() => syncAccess.mutate()}
                        syncAccessPending={syncAccess.isPending}
                      />
                      {acl.data.caller.isAdmin && (
                        <>
                          <Separator />
                          <AppSecretsPanel app={name} />
                        </>
                      )}
                    </>
                  )}
                </>
              )}

              {section === "infrastructure" && showInfrastructure && acl.data?.cloudflareLinks && (
                <div className="flex flex-col gap-3">
                  <p className="text-sm text-muted-foreground">
                    Underlying Cloudflare resources for this app (visible to app admins and super admins).
                  </p>
                  <ul className="flex flex-col gap-2">
                    <li className="flex items-center justify-between gap-3 rounded-md border px-3 py-2.5 text-sm">
                      <div className="flex flex-col">
                        <span className="font-medium text-foreground">Cloudflare Worker</span>
                        <span className="font-mono text-xs text-muted-foreground">{name}</span>
                      </div>
                      <a
                        href={acl.data.cloudflareLinks.workerUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                      >
                        Open in Cloudflare
                        <ArrowUpRightIcon className="size-3.5" />
                      </a>
                    </li>
                    <li className="flex items-center justify-between gap-3 rounded-md border px-3 py-2.5 text-sm">
                      <div className="flex flex-col">
                        <span className="font-medium text-foreground">D1 Database</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {acl.data.cloudflareLinks.d1DatabaseName}
                        </span>
                      </div>
                      {acl.data.cloudflareLinks.d1Url ? (
                        <a
                          href={acl.data.cloudflareLinks.d1Url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                        >
                          Open in Cloudflare
                          <ArrowUpRightIcon className="size-3.5" />
                        </a>
                      ) : (
                        <span className="text-xs text-muted-foreground">Run Sync access to link</span>
                      )}
                    </li>
                    {acl.data.cloudflareLinks.r2BucketName && acl.data.cloudflareLinks.r2Url && (
                      <li className="flex items-center justify-between gap-3 rounded-md border px-3 py-2.5 text-sm">
                        <div className="flex flex-col">
                          <span className="font-medium text-foreground">R2 Bucket</span>
                          <span className="font-mono text-xs text-muted-foreground">
                            {acl.data.cloudflareLinks.r2BucketName}
                          </span>
                        </div>
                        <a
                          href={acl.data.cloudflareLinks.r2Url}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                        >
                          Open in Cloudflare
                          <ArrowUpRightIcon className="size-3.5" />
                        </a>
                      </li>
                    )}
                  </ul>
                </div>
              )}
            </div>
          </div>

          <div className="mt-6 flex justify-end border-t pt-4">
            <Button variant="destructive" size="sm" disabled={remove.isPending} onClick={() => setDeleteOpen(true)}>
              <Trash2Icon data-icon="inline-start" />
              {remove.isPending ? "Deleting…" : isPreview ? "Delete preview" : "Delete app"}
            </Button>
          </div>
        </CardContent>
      </Card>

      <DeleteAppDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        name={name}
        isPreview={isPreview}
        siteUrl={siteUrl}
        repoUrl={repoUrl}
        activePreviews={activePreviews.map((preview) => preview.name)}
        isPending={remove.isPending}
        onConfirm={(deleteRepo) => remove.mutate({ deleteRepo })}
      />
    </div>
  );
}

function DeleteAppDialog({
  open,
  onOpenChange,
  name,
  isPreview,
  siteUrl,
  repoUrl,
  activePreviews,
  isPending,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  name: string;
  isPreview: boolean;
  siteUrl: string | null;
  repoUrl: string | null;
  activePreviews: ReadonlyArray<string>;
  isPending: boolean;
  onConfirm: (deleteRepo: boolean) => void;
}) {
  const [confirmText, setConfirmText] = useState("");
  const [deleteRepo, setDeleteRepo] = useState(false);

  const handleOpenChange = (nextOpen: boolean) => {
    if (isPending) return;
    if (!nextOpen) {
      setConfirmText("");
      setDeleteRepo(false);
    }
    onOpenChange(nextOpen);
  };

  const confirmed = confirmText.trim() === name;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Delete {isPreview ? "preview" : "app"} {name}</DialogTitle>
          <DialogDescription>
            This permanently tears down the deployed resources and removes the app from the platform.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3 text-sm">
          <div className="rounded-md border bg-muted/40 p-3">
            <p className="font-medium text-foreground">What will be deleted:</p>
            <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-muted-foreground">
              <li>
                Cloudflare Worker (<code className="text-foreground">{name}</code>), D1 database (
                <code className="text-foreground">{name}-data</code>), and any attached R2 bucket
              </li>
              {siteUrl !== null && (
                <li>
                  Custom domain &amp; DNS route (<code className="text-foreground">{displayUrl(siteUrl)}</code>)
                </li>
              )}
              <li>Casdoor OIDC &amp; M2M credentials</li>
              <li>Control-plane registry entry, access rules, grants, and event subscriptions</li>
              {activePreviews.length > 0 && (
                <li>
                  {activePreviews.length} active PR {activePreviews.length === 1 ? "preview" : "previews"} (
                  <code className="text-foreground">{activePreviews.join(", ")}</code>)
                </li>
              )}
            </ul>
          </div>

          {!isPreview && (
            <label className="flex cursor-pointer items-start gap-2.5 rounded-md border p-3 transition-colors hover:bg-muted/30">
              <input
                type="checkbox"
                className="mt-0.5 size-4 accent-destructive"
                disabled={isPending}
                checked={deleteRepo}
                onChange={(event) => setDeleteRepo(event.target.checked)}
              />
              <span className="flex flex-col gap-0.5">
                <span className="font-medium text-foreground">Also permanently delete the source repository</span>
                <span className="text-xs text-muted-foreground">
                  {repoUrl !== null ? (
                    <>
                      Deletes <code className="text-foreground">{displayUrl(repoUrl)}</code>. Leave unchecked to keep
                      the repository intact.
                    </>
                  ) : (
                    "Leave unchecked to keep the repository intact."
                  )}
                </span>
              </span>
            </label>
          )}

          <div className="grid gap-1.5">
            <Label htmlFor="delete-confirm-name" className="text-xs text-muted-foreground">
              Type <code className="rounded bg-muted px-1 py-0.5 font-mono text-foreground">{name}</code> to confirm
            </Label>
            <Input
              id="delete-confirm-name"
              autoComplete="off"
              disabled={isPending}
              placeholder={name}
              value={confirmText}
              onChange={(event) => setConfirmText(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && confirmed && !isPending) onConfirm(deleteRepo);
              }}
            />
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" disabled={isPending} onClick={() => handleOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            size="sm"
            disabled={!confirmed || isPending}
            onClick={() => onConfirm(deleteRepo)}
          >
            {isPending ? (
              <>
                <Loader2Icon className="size-3.5 animate-spin" data-icon="inline-start" />
                Deleting…
              </>
            ) : deleteRepo ? (
              "Delete app & repository"
            ) : (
              "Delete app"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AccessPanel({
  acl,
  isAdmin,
  onSetVisibility,
  visibilityPending,
  onAddMember,
  addMemberPending,
  onRemoveMember,
  removeMemberPending,
  onSyncAccess,
  syncAccessPending,
}: {
  acl: AppAcl;
  isAdmin: boolean;
  onSetVisibility: (visibility: "internal" | "restricted") => void;
  visibilityPending: boolean;
  onAddMember: (sub: string, role: "admin" | "member") => Promise<unknown>;
  addMemberPending: boolean;
  onRemoveMember: (sub: string) => void;
  removeMemberPending: boolean;
  onSyncAccess: () => void;
  syncAccessPending: boolean;
}) {

  return (
    <>
      <div className="flex flex-col gap-2">
        <Label>Visibility</Label>
        <div className="flex flex-wrap items-center gap-3">
          <Select
            value={acl.visibility}
            onValueChange={(value) => onSetVisibility(value as "internal" | "restricted")}
            disabled={!isAdmin || visibilityPending}
          >
            <SelectTrigger className="w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="internal">internal</SelectItem>
              <SelectItem value="restricted">restricted</SelectItem>
            </SelectContent>
          </Select>
          <p className="text-sm text-muted-foreground">
            {acl.visibility === "internal"
              ? "Any authenticated platform user can access this app."
              : "App members and platform superadmins can access this app."}
          </p>
        </div>
      </div>

      <Separator />

      <div className="flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex flex-col gap-0.5">
            <Label>Members</Label>
            <p className="text-xs text-muted-foreground">
              Members get GitHub repo access; admins also get Cloudflare Worker Editor access.
            </p>
          </div>
          {isAdmin && (
            <Button variant="outline" size="sm" disabled={syncAccessPending} onClick={onSyncAccess}>
              <RefreshCwIcon data-icon="inline-start" />
              {syncAccessPending ? "Syncing…" : "Sync access"}
            </Button>
          )}
        </div>
        {acl.members.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No members yet. Admins can manage members and visibility; members can access a restricted app.
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {acl.members.map((member) => {
              const displayName = memberDisplayName(member);
              const isSubOnly = !member.userName && !member.userEmail;
              const secondaryEmail =
                member.userName && member.userEmail && member.userEmail !== member.userName
                  ? member.userEmail
                  : null;
              return (
                <li
                  key={member.userSub}
                  className="flex items-center justify-between gap-3 rounded-md border px-3 py-2 text-sm"
                >
                  <span className="flex min-w-0 flex-wrap items-center gap-2" title={member.userSub}>
                    {isSubOnly ? (
                      <code className="rounded bg-muted px-1.5 py-0.5 text-xs">{displayName}</code>
                    ) : (
                      <span className="font-medium text-foreground">{displayName}</span>
                    )}
                    {secondaryEmail !== null && (
                      <span className="text-xs text-muted-foreground">{secondaryEmail}</span>
                    )}
                    <Badge variant={member.role === "admin" ? "default" : "secondary"}>{member.role}</Badge>
                    {member.githubUsername ? (
                      <Badge variant="outline">@{member.githubUsername}</Badge>
                    ) : (
                      <span className="text-xs text-muted-foreground">no GitHub handle</span>
                    )}
                    {member.source === "external" && <Badge variant="secondary">synced</Badge>}
                  </span>
                  {isAdmin && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={removeMemberPending}
                      onClick={() => onRemoveMember(member.userSub)}
                    >
                      Remove
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {isAdmin && (
        <>
          <Separator />
          <AddMemberForm key={acl.app} app={acl.app} isPending={addMemberPending} onSubmit={onAddMember} />
        </>
      )}
    </>
  );
}

function AddMemberForm({ app, isPending, onSubmit }: {
  app: string;
  isPending: boolean;
  onSubmit: (sub: string, role: "admin" | "member") => Promise<unknown>;
}) {
  const [user, setUser] = useState<UserOption | null>(null);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [role, setRole] = useState<"admin" | "member">("member");

  useEffect(() => {
    const timer = setTimeout(() => setQuery(search.trim()), 200);
    return () => clearTimeout(timer);
  }, [search]);

  const users = useQuery({
    queryKey: ["app-user-search", app, query],
    queryFn: () => api.searchAppUsers(app, query),
  });
  const searching = search.trim() !== query || users.isPending;
  const submit = async () => {
    if (user === null || isPending) return;
    try {
      await onSubmit(user.sub, role);
      setUser(null);
      setSearch("");
    } catch {
      // The mutation reports the error and the selection remains available to retry.
    }
  };

  return (
    <div className="flex flex-wrap items-end gap-2">
      <UserPicker
        label="Add or update member"
        users={searching ? [] : users.data?.users ?? []}
        value={user}
        onChange={setUser}
        onSearch={setSearch}
        status={searching ? "Searching…" : users.isError ? message(users.error) : undefined}
        disabled={isPending}
      />
      <Select value={role} onValueChange={(value) => setRole(value as "admin" | "member")}>
        <SelectTrigger className="w-32">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="member">member</SelectItem>
          <SelectItem value="admin">admin</SelectItem>
        </SelectContent>
      </Select>
      <Button disabled={isPending || user === null} onClick={() => void submit()}>
        {isPending ? "Adding…" : "Add"}
      </Button>
    </div>
  );
}

function NewPreviewForm({ isPending, onSubmit }: { isPending: boolean; onSubmit: (pr: string) => void }) {
  const [pr, setPr] = useState("");
  const trimmed = pr.trim();
  const submit = () => {
    if (trimmed === "" || isPending) return;
    onSubmit(trimmed);
    setPr("");
  };
  return (
    <div className="flex items-end gap-2">
      <div className="grid flex-1 gap-1.5">
        <Label htmlFor="preview-pr">New preview</Label>
        <Input
          id="preview-pr"
          placeholder="PR number (e.g. 42)"
          value={pr}
          onChange={(event) => setPr(event.target.value)}
          onKeyDown={(event) => event.key === "Enter" && submit()}
        />
      </div>
      <Button disabled={isPending || trimmed === ""} onClick={submit}>
        {isPending ? "Provisioning…" : "Create preview"}
      </Button>
    </div>
  );
}
