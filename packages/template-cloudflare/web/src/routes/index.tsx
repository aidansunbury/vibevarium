import { createFileRoute } from "@tanstack/react-router";
import { redirectToLogout } from "../client";
import { useSession } from "./__root";
import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Shell, ShellBody, ShellHeader, ShellHeaderActions, ShellHeaderTitle } from "@vibevarium/ui/layout/shell";
import { Logo } from "@vibevarium/ui/components/logo";
import { Toaster } from "@vibevarium/ui/components/sonner";

export const Route = createFileRoute("/")({
  component: HomePage,
});

function HomePage() {
  const session = useSession();
  const actor = session.actor;
  const displayName = actor?.name ?? actor?.sub;

  return (
    <Shell>
      <ShellHeader>
        <ShellHeaderTitle>
          <Logo className="size-5" />
          <span className="font-semibold" style={{ fontFamily: "var(--font-display)" }}>Vibevarium App</span>
        </ShellHeaderTitle>
        <ShellHeaderActions>
          {!session.authEnabled && <Badge variant="secondary">auth off</Badge>}
          {session.authEnabled && actor !== null && (
            <div className="flex items-center gap-2">
              <span className="hidden text-sm text-muted-foreground sm:inline">{displayName}</span>
              <Button variant="outline" size="sm" onClick={redirectToLogout}>
                Log out
              </Button>
            </div>
          )}
        </ShellHeaderActions>
      </ShellHeader>

      <ShellBody className="max-w-3xl">
        <Card>
          <CardHeader>
            <CardTitle>App is running</CardTitle>
            <CardDescription>
              This placeholder app is wired up with Cloudflare Workers, a D1 database, OIDC authentication, and MCP.
            </CardDescription>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            {session.authEnabled && actor !== null
              ? `Signed in as ${displayName} (${actor.sub}).`
              : "Start editing src/AppWorker.ts and web/src/routes/index.tsx to build your app."}
          </CardContent>
        </Card>
      </ShellBody>
      <Toaster />
    </Shell>
  );
}
