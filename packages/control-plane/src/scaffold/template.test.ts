import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { materializeCloudflareTemplate, r2BucketName } from "./template.ts";

const withTemplate = async (run: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "vibevarium-template-"));
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "template", private: true }));
    await writeFile(join(root, "README.md"), "Template\n");
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("Cloudflare template features", () => {
  it("writes the selected per-app R2 bucket into the generated deploy config", async () => {
    await withTemplate(async (root) => {
      const withoutR2 = await materializeCloudflareTemplate(root, "demo");
      expect(withoutR2[".env.example"]).toContain("CLOUDFLARE_ACCOUNT_ID=\n");
      expect(withoutR2[".env.example"]).toContain("CLOUDFLARE_ZONE_ID=\n");
      expect(withoutR2[".env.example"]).not.toContain("7bbaa8f97d6ababf1a5e29eb79491ce3");
      expect(withoutR2[".env.example"]).not.toContain("R2_BUCKET_NAME");

      const withR2 = await materializeCloudflareTemplate(root, "demo", ["r2"]);
      expect(withR2[".env.example"]).toContain(`R2_BUCKET_NAME=${r2BucketName("demo")}\n`);
    });
  });

  it("ships only Effect UI sources and no React/TanStack dependencies in the generated app", async () => {
    await withTemplate(async (root) => {
      await mkdir(join(root, "template", "web", "src", "routes"), { recursive: true });
      await mkdir(join(root, "template", "web", "dist"), { recursive: true });
      await writeFile(join(root, "template", "package.json"), JSON.stringify({ name: "template", private: true }));
      await mkdir(join(root, "ui", "src", "components"), { recursive: true });
      await writeFile(join(root, "template", "web", "package.json"), JSON.stringify({
        dependencies: { "@vibevarium/ui": "file:../../ui", effect: "^4.2.0" },
      }));
      await writeFile(join(root, "template", "web", "src", "main.ts"), "Effect UI entry\n");
      await writeFile(join(root, "template", "web", "src", "index.css"), "@source \"../../../ui/src\";\n");
      await writeFile(join(root, "template", "web", "dist", "index.html"), "<div id=\"root\"></div>\n");
      await writeFile(join(root, "ui", "src", "components", "button.ts"), "Effect button\n");

      const files = await materializeCloudflareTemplate(join(root, "template"), "demo", [], true);
      expect(files["web/src/main.ts"]).toBe("Effect UI entry\n");
      expect(files["web/dist/index.html"]).toContain("root");
      expect(files["ui/src/components/button.ts"]).toBe("Effect button\n");
      expect(files["web/.gitignore"]).not.toContain("routeTree.gen");
      expect(Object.keys(files).some((file) => file.endsWith(".tsx") || file.includes("routeTree.gen"))).toBe(false);
      expect(files["web/package.json"]).not.toMatch(/react|tanstack|lucide|sonner|base-ui/);
      expect(files["web/package.json"]).toContain('"@vibevarium/ui": "workspace:*"');
      expect(files["web/src/index.css"]).toContain("../../ui/src");
    });
  });

  it("keeps generated bucket names within R2's 63-character limit", () => {
    const prefix = "a".repeat(62);
    const bucket = r2BucketName(`${prefix}a`);
    expect(bucket).toMatch(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
    expect(r2BucketName(`${prefix}a`)).toBe(bucket);
    expect(r2BucketName(`${prefix}b`)).not.toBe(bucket);
  });
});
