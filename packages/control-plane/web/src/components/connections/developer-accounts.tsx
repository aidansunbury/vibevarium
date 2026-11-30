import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, errorMessage, isUnauthenticated } from "../../api";
import { useSession } from "../../routes/__root";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Input } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { toast } from "@vibevarium/ui/lib/toast";

const myAccountsQueryKey = ["my-accounts"] as const;

export function DeveloperAccounts() {
  const session = useSession();
  const queryClient = useQueryClient();
  const [githubUsername, setGithubUsername] = useState("");
  const [cloudflareEmail, setCloudflareEmail] = useState("");
  const [dirty, setDirty] = useState(false);

  const accounts = useQuery({
    queryKey: myAccountsQueryKey,
    queryFn: () => api.myAccounts(),
    enabled: session.actor !== null,
  });

  useEffect(() => {
    if (accounts.data !== undefined && !dirty) {
      setGithubUsername(accounts.data.githubUsername ?? "");
      setCloudflareEmail(accounts.data.cloudflareEmail ?? "");
    }
  }, [accounts.data, dirty]);

  const save = useMutation({
    mutationFn: () =>
      api.updateMyAccounts({
        githubUsername: githubUsername.trim() === "" ? null : githubUsername.trim(),
        cloudflareEmail: cloudflareEmail.trim() === "" ? null : cloudflareEmail.trim(),
      }),
    onSuccess: (updated) => {
      setDirty(false);
      setGithubUsername(updated.githubUsername ?? "");
      setCloudflareEmail(updated.cloudflareEmail ?? "");
      queryClient.setQueryData(myAccountsQueryKey, updated);
      toast.success("Saved developer accounts — syncing app access in the background");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  if (session.actor === null) return null;

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    save.mutate();
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>Developer accounts</CardTitle>
        <CardDescription>
          Used to sync repository and Cloudflare Worker access for apps you belong to. Members get GitHub repo
          access; app admins also get granular Cloudflare Worker access.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {accounts.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
        {accounts.isError && (
          <p className="text-sm text-destructive">
            {isUnauthenticated(accounts.error)
              ? "Session expired — log in again."
              : `⚠ ${errorMessage(accounts.error)}`}
          </p>
        )}
        {accounts.isSuccess && (
          <form onSubmit={handleSubmit} className="grid gap-4 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="dev-github-handle">GitHub handle</Label>
              <div className="flex gap-2">
                <Input
                  id="dev-github-handle"
                  placeholder="octocat"
                  value={githubUsername}
                  onChange={(event) => {
                    setGithubUsername(event.target.value);
                    setDirty(true);
                  }}
                  disabled={save.isPending}
                />
                {accounts.data.connectedGithubUsername !== null &&
                  githubUsername.trim() !== accounts.data.connectedGithubUsername && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setGithubUsername(accounts.data.connectedGithubUsername ?? "");
                        setDirty(true);
                      }}
                    >
                      Use @{accounts.data.connectedGithubUsername}
                    </Button>
                  )}
              </div>
              <p className="text-xs text-muted-foreground">
                Must be a member of your organization&apos;s GitHub org to receive repo access.
              </p>
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="dev-cf-email">Cloudflare email (optional override)</Label>
              <Input
                id="dev-cf-email"
                type="email"
                placeholder={accounts.data.email ?? "Defaults to your login email"}
                value={cloudflareEmail}
                onChange={(event) => {
                  setCloudflareEmail(event.target.value);
                  setDirty(true);
                }}
                disabled={save.isPending}
              />
              <p className="text-xs text-muted-foreground">
                Leave blank to use your sign-in email
                {accounts.data.email ? ` (${accounts.data.email})` : ""}. Only used for apps where you are an admin.
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 sm:col-span-2">
              <Button type="submit" disabled={save.isPending || !dirty}>
                {save.isPending ? "Saving…" : "Save"}
              </Button>
            </div>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
