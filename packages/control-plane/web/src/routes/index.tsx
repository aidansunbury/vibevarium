import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUpRightIcon,
  ChevronRightIcon,
  GitBranchIcon,
  GlobeIcon,
  LayoutGridIcon,
  RadarIcon,
  RefreshCwIcon,
} from "@vibevarium/ui/lib/icons";
import { api, isUnauthenticated, type AppRow } from "../api";
import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { toast } from "@vibevarium/ui/lib/toast";

export const Route = createFileRoute("/")({ component: GalleryPage });

export const appsQuery = {
  queryKey: ["apps"] as const,
  queryFn: () => api.apps(),
};

const statusVariant = (status: AppRow["status"]) =>
  status === "up" ? "success" : status === "down" ? "destructive" : "secondary";

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const deployedSiteUrl = (app: Pick<AppRow, "url" | "siteUrl">): string =>
  app.siteUrl ?? app.url.replace(/\/mcp\/?$/, "");

export const httpRepoUrl = (app: Pick<AppRow, "repoUrl">): string | null =>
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

const formatLastSeen = (value: string | null): string => {
  if (value === null) return "Never seen";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? `Last seen ${value}` : `Last seen ${date.toLocaleString()}`;
};

function GalleryPage() {
  const queryClient = useQueryClient();
  const apps = useQuery(appsQuery);
  const discovery = useMutation({
    mutationFn: () => api.discover(),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["apps"] });
      void queryClient.invalidateQueries({ queryKey: ["directory"] });
      toast.success("Discovery complete");
    },
    onError: (error) => toast.error(message(error)),
  });

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h1 className="flex items-center gap-2 text-lg font-medium tracking-tight">
            <LayoutGridIcon className="size-5 text-muted-foreground" />
            Registered apps
          </h1>
          <p className="text-sm text-muted-foreground">
            Apps registered with the gateway, with status and last-seen time.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={() => apps.refetch()} disabled={apps.isFetching}>
            <RefreshCwIcon data-icon="inline-start" />
            Refresh
          </Button>
          <Button variant="outline" size="sm" onClick={() => discovery.mutate()} disabled={discovery.isPending}>
            <RadarIcon data-icon="inline-start" />
            {discovery.isPending ? "Running…" : "Run discovery"}
          </Button>
        </div>
      </div>

      {apps.isPending && (
        <Card>
          <CardContent>
            <p className="text-sm text-muted-foreground">Loading…</p>
          </CardContent>
        </Card>
      )}

      {apps.isError && (
        <Card>
          <CardContent>
            <p className="text-sm text-destructive">
              {isUnauthenticated(apps.error) ? "Session expired — log in again." : `⚠ ${message(apps.error)}`}
            </p>
          </CardContent>
        </Card>
      )}

      {apps.isSuccess &&
        (apps.data.apps.length === 0 ? (
          <Card>
            <CardContent>
              <p className="text-sm text-muted-foreground">
                No apps registered. <Link to="/scaffold" className="underline">Scaffold one</Link>.
              </p>
            </CardContent>
          </Card>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {apps.data.apps.map((app) => {
              const siteUrl = deployedSiteUrl(app);
              const repoUrl = httpRepoUrl(app);
              return (
                <Card
                  key={app.name}
                  className="relative justify-between transition-colors hover:bg-muted/30 hover:ring-foreground/20 focus-within:ring-2 focus-within:ring-ring"
                >
                  <CardHeader>
                    <div className="flex items-start justify-between gap-2">
                      <CardTitle className="min-w-0 truncate">
                        <Link
                          to="/apps/$name"
                          params={{ name: app.name }}
                          className="after:absolute after:inset-0 focus:outline-none"
                        >
                          {app.name}
                        </Link>
                      </CardTitle>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {app.previewOf !== null && <Badge variant="secondary">preview</Badge>}
                        <Badge variant={statusVariant(app.status)}>{app.status}</Badge>
                      </div>
                    </div>
                    {app.previewOf !== null && (
                      <CardDescription>
                        Preview of {app.previewOf}
                        {app.previewPr ? ` · PR #${app.previewPr}` : ""}
                      </CardDescription>
                    )}
                  </CardHeader>

                  <CardContent className="flex flex-1 flex-col justify-between gap-4">
                    <div className="relative z-10 flex flex-col gap-1.5">
                      <a
                        href={siteUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex max-w-full items-center gap-1.5 self-start rounded-md px-1.5 py-1 -mx-1.5 text-sm text-foreground/85 transition-colors hover:bg-muted hover:text-foreground"
                      >
                        <GlobeIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate">{displayUrl(siteUrl)}</span>
                        <ArrowUpRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      </a>
                      {repoUrl !== null && (
                        <a
                          href={repoUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex max-w-full items-center gap-1.5 self-start rounded-md px-1.5 py-1 -mx-1.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                        >
                          <GitBranchIcon className="size-3.5 shrink-0" />
                          <span className="truncate">{displayUrl(repoUrl)}</span>
                          <ArrowUpRightIcon className="size-3.5 shrink-0 opacity-70" />
                        </a>
                      )}
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t pt-3 text-xs text-muted-foreground">
                      <span className="truncate" title={app.lastSeenAt ?? undefined}>
                        {formatLastSeen(app.lastSeenAt)}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-muted-foreground transition-colors group-hover/card:text-foreground">
                        Details
                        <ChevronRightIcon className="size-3.5" />
                      </span>
                    </div>
                  </CardContent>
                </Card>
              );
            })}
          </div>
        ))}
    </div>
  );
}
