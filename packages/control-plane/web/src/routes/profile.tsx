import { createFileRoute } from "@tanstack/react-router";
import { DeveloperAccounts } from "../components/connections/developer-accounts";
import { OAuthConnections } from "../components/connections/oauth-connections";
import { useSession } from "./__root";
import { Badge } from "@vibevarium/ui/components/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";

export const Route = createFileRoute("/profile")({ component: ProfilePage });

function ProfilePage() {
  const session = useSession();
  const actor = session.actor;

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Profile</CardTitle>
          <CardDescription>
            Your platform identity, developer handles, and personal OAuth connections.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {actor === null ? (
            <p className="text-sm text-muted-foreground">
              Sign in with OIDC to manage your profile settings.
            </p>
          ) : (
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span className="flex size-9 items-center justify-center rounded-full bg-primary text-sm font-medium text-primary-foreground">
                {(actor.name ?? actor.sub).slice(0, 1).toUpperCase()}
              </span>
              <div className="flex flex-col">
                <span className="font-medium text-foreground">{actor.name ?? actor.sub}</span>
                <span className="font-mono text-xs text-muted-foreground">{actor.sub}</span>
              </div>
              {session.isSuperadmin && <Badge variant="default">Super admin</Badge>}
            </div>
          )}
        </CardContent>
      </Card>

      <DeveloperAccounts />
      <OAuthConnections />
    </div>
  );
}
