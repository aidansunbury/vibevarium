import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, errorMessage, isUnauthenticated } from "../api";
import { useSession } from "./__root";
import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Input } from "@vibevarium/ui/components/input";
import { Label } from "@vibevarium/ui/components/label";
import { UserPicker, type UserOption } from "@vibevarium/ui/components/user-picker";
import { Separator } from "@vibevarium/ui/components/separator";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@vibevarium/ui/components/table";
import { RefreshCwIcon, ShieldIcon, UserPlusIcon } from "@vibevarium/ui/lib/icons";
import { toast } from "@vibevarium/ui/lib/toast";

export const Route = createFileRoute("/admin")({ component: AdminPage });

const usersQueryKey = ["platform-users"] as const;

const formatTimestamp = (value: string | null): string => {
  if (value === null) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
};

function AdminPage() {
  const session = useSession();
  const queryClient = useQueryClient();
  const [selectedUser, setSelectedUser] = useState<UserOption | null>(null);
  const [manualSub, setManualSub] = useState("");
  const [promotingSub, setPromotingSub] = useState<string | null>(null);
  const [editingSub, setEditingSub] = useState<string | null>(null);
  const [editGh, setEditGh] = useState("");
  const [editCfEmail, setEditCfEmail] = useState("");

  const users = useQuery({
    queryKey: usersQueryKey,
    queryFn: () => api.platformUsers(),
    enabled: session.isSuperadmin,
  });

  const promote = useMutation({
    mutationFn: async (sub: string) => {
      setPromotingSub(sub);
      try {
        return await api.grantSuperadmin(sub);
      } finally {
        setPromotingSub(null);
      }
    },
    onSuccess: (_result, sub) => {
      void queryClient.invalidateQueries({ queryKey: usersQueryKey });
      toast.success(`Promoted ${sub} to super admin`);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const saveAccounts = useMutation({
    mutationFn: async (input: { sub: string; githubUsername: string | null; cloudflareEmail: string | null }) =>
      api.updateUserAccounts(input.sub, {
        githubUsername: input.githubUsername,
        cloudflareEmail: input.cloudflareEmail,
      }),
    onSuccess: () => {
      setEditingSub(null);
      void queryClient.invalidateQueries({ queryKey: usersQueryKey });
      toast.success("Updated developer accounts — syncing app access");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  if (!session.isSuperadmin) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldIcon className="size-5 text-muted-foreground" />
            Admin
          </CardTitle>
          <CardDescription>Super admin access is required to view this page.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  const handleManualPromote = (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = manualSub.trim();
    if (trimmed.length === 0) return;
    promote.mutate(trimmed, {
      onSuccess: () => setManualSub(""),
    });
  };

  const handlePromoteRow = (user: UserOption) => {
    const label = user.name ? `${user.name} (${user.sub})` : user.sub;
    if (!globalThis.confirm?.(`Promote ${label} to super admin?`)) return;
    promote.mutate(user.sub, { onSuccess: () => setSelectedUser(null) });
  };

  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldIcon className="size-5 text-muted-foreground" />
            Platform users
          </CardTitle>
          <CardDescription>
            Users known to the control plane. Super admins can promote other users to super admin.
          </CardDescription>
          <div className="col-start-2 row-span-2 row-start-1 flex gap-2 self-start justify-self-end">
            <Button variant="outline" size="sm" onClick={() => users.refetch()} disabled={users.isFetching}>
              <RefreshCwIcon data-icon="inline-start" />
              Refresh
            </Button>
          </div>
        </CardHeader>
        <CardContent className="flex flex-col gap-6">
          {users.isPending && <p className="text-sm text-muted-foreground">Loading…</p>}
          {users.isError && (
            <p className="text-sm text-destructive">
              {isUnauthenticated(users.error) ? "Session expired — log in again." : `⚠ ${errorMessage(users.error)}`}
            </p>
          )}
          {users.isSuccess &&
            (users.data.users.length === 0 ? (
              <p className="text-sm text-muted-foreground">No users recorded yet.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>User</TableHead>
                    <TableHead>Developer accounts</TableHead>
                    <TableHead>Role</TableHead>
                    <TableHead>Last seen</TableHead>
                    <TableHead className="w-0 text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {users.data.users.map((user) => {
                    const isCurrent = session.actor?.sub === user.sub;
                    const isPromoting = promote.isPending && promotingSub === user.sub;
                    const isEditing = editingSub === user.sub;
                    return (
                      <TableRow key={user.sub}>
                        <TableCell>
                          <div className="flex flex-col">
                            <span className="font-medium">
                              {user.name ?? user.sub}
                              {isCurrent && <span className="ml-1.5 text-xs text-muted-foreground">(you)</span>}
                            </span>
                            {user.email !== null && (
                              <span className="text-xs text-muted-foreground">{user.email}</span>
                            )}
                            <span className="font-mono text-xs text-muted-foreground">{user.sub}</span>
                          </div>
                        </TableCell>
                        <TableCell>
                          {isEditing ? (
                            <div className="flex flex-col gap-1.5">
                              <Input
                                className="h-8 text-xs"
                                placeholder="GitHub handle"
                                value={editGh}
                                onChange={(e) => setEditGh(e.target.value)}
                                disabled={saveAccounts.isPending}
                              />
                              <Input
                                className="h-8 text-xs"
                                placeholder={user.email ?? "Cloudflare email override"}
                                value={editCfEmail}
                                onChange={(e) => setEditCfEmail(e.target.value)}
                                disabled={saveAccounts.isPending}
                              />
                              <div className="flex gap-1.5">
                                <Button
                                  size="sm"
                                  disabled={saveAccounts.isPending}
                                  onClick={() =>
                                    saveAccounts.mutate({
                                      sub: user.sub,
                                      githubUsername: editGh.trim() === "" ? null : editGh.trim(),
                                      cloudflareEmail: editCfEmail.trim() === "" ? null : editCfEmail.trim(),
                                    })
                                  }
                                >
                                  Save
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={saveAccounts.isPending}
                                  onClick={() => setEditingSub(null)}
                                >
                                  Cancel
                                </Button>
                              </div>
                            </div>
                          ) : (
                            <div className="flex flex-col gap-0.5 text-xs">
                              <span>
                                GH:{" "}
                                {user.githubUsername ? (
                                  <code className="rounded bg-muted px-1 py-0.5">@{user.githubUsername}</code>
                                ) : (
                                  <span className="text-muted-foreground">unset</span>
                                )}
                              </span>
                              {user.cloudflareEmail && (
                                <span className="text-muted-foreground">CF: {user.cloudflareEmail}</span>
                              )}
                            </div>
                          )}
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-1.5">
                            <Badge variant={user.isSuperadmin ? "default" : "secondary"}>
                              {user.isSuperadmin ? "Super admin" : "Member"}
                            </Badge>
                            {user.superadminSource === "env" && (
                              <Badge variant="outline">env</Badge>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="text-sm text-muted-foreground">
                          {formatTimestamp(user.lastSeenAt)}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-1.5">
                            {!isEditing && (
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => {
                                  setEditingSub(user.sub);
                                  setEditGh(user.githubUsername ?? "");
                                  setEditCfEmail(user.cloudflareEmail ?? "");
                                }}
                              >
                                Edit handles
                              </Button>
                            )}
                            {!user.isSuperadmin && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => handlePromoteRow(user)}
                                disabled={promote.isPending}
                              >
                                <UserPlusIcon data-icon="inline-start" />
                                {isPromoting ? "Promoting…" : "Promote to super admin"}
                              </Button>
                            )}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            ))}

          <Separator />

          <div className="flex flex-wrap items-end gap-2">
            <UserPicker
              label="Find a user to promote"
              users={users.data?.users.filter((user) => !user.isSuperadmin) ?? []}
              value={selectedUser}
              onChange={setSelectedUser}
              status={users.isPending ? "Loading users…" : users.isError ? errorMessage(users.error) : undefined}
              disabled={promote.isPending}
            />
            <Button
              variant="outline"
              disabled={selectedUser === null || promote.isPending}
              onClick={() => {
                if (selectedUser !== null) handlePromoteRow(selectedUser);
              }}
            >
              Promote
            </Button>
          </div>
          <details>
            <summary className="cursor-pointer text-sm text-muted-foreground">Promote by user ID</summary>
            <form onSubmit={handleManualPromote} className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
              <div className="flex flex-1 flex-col gap-1.5">
                <Label htmlFor="promote-sub">Promote by user ID</Label>
                <Input
                  id="promote-sub"
                  placeholder="Paste a user sub (UUID)"
                  value={manualSub}
                  onChange={(event) => setManualSub(event.target.value)}
                  disabled={promote.isPending}
                />
              </div>
              <Button type="submit" variant="outline" disabled={promote.isPending || manualSub.trim().length === 0}>
                <UserPlusIcon data-icon="inline-start" />
                Promote
              </Button>
            </form>
          </details>
        </CardContent>
      </Card>
    </div>
  );
}
