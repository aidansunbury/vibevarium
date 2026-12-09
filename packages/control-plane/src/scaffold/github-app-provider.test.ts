import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vitest";
import { GitHubAppProvider } from "./github-app-provider.ts";
import { GitProvider } from "./git-provider.ts";

const { getRepo } = vi.hoisted(() => ({ getRepo: vi.fn() }));
vi.mock("octokit", () => ({
  Octokit: class {
    rest = { repos: { get: getRepo } };
  },
}));

const git = GitHubAppProvider.layer({
  appId: "123",
  installationId: 1,
  org: "Company",
  privateKey: "unused",
  appsRoot: "/unused",
});

const repoExists = () => Effect.runPromise(
  Effect.gen(function*() {
    const provider = yield* GitProvider;
    return yield* provider.repoExists!("folio");
  }).pipe(Effect.provide(git)),
);

describe("GitHub scaffold repository availability", () => {
  it("reserves the exact name regardless of case", async () => {
    getRepo.mockResolvedValueOnce({ data: { full_name: "company/Folio" } });
    await expect(repoExists()).resolves.toBe(true);
  });

  it("allows reuse of an old name that redirects to a renamed repo", async () => {
    getRepo.mockResolvedValueOnce({ data: { full_name: "Company/folio-backup" } });
    await expect(repoExists()).resolves.toBe(false);
  });

  it("allows a name that does not exist", async () => {
    getRepo.mockRejectedValueOnce({ status: 404 });
    await expect(repoExists()).resolves.toBe(false);
  });
});
