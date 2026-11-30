import { createFileRoute, Link } from "@tanstack/react-router";
import { ProxiedSecrets } from "../components/connections/proxied-secrets";
import { Webhooks } from "../components/connections/webhooks";

export const Route = createFileRoute("/connections")({ component: ConnectionsPage });

function ConnectionsPage() {
  return (
    <div className="flex flex-col gap-6">
      <p className="text-sm text-muted-foreground">
        Platform-level credentials and webhooks. Looking for your personal OAuth connections or GitHub handle?{" "}
        <Link to="/profile" className="font-medium text-foreground underline underline-offset-4">
          Manage them in Profile
        </Link>
        .
      </p>
      <ProxiedSecrets />
      <Webhooks />
    </div>
  );
}
