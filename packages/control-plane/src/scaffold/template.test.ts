import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { telemetryEnvForApp } from "../telemetry/tokens.ts";
import { applyHtmlMetadata, materializeCloudflareTemplate, r2BucketName } from "./template.ts";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const realTemplateRoot = join(repoRoot, "templates", "app");
const realUiSrcRoot = join(repoRoot, "packages", "ui", "src");

const withTemplate = async (run: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "vibevarium-template-"));
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "vibevarium-app", private: true }));
    await writeFile(join(root, "README.md"), "# Vibevarium App\n\nBody\n");
    await writeFile(join(root, "index.html"), "<title>Vibevarium App</title>\n");
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const listFiles = async (dir: string, root = dir): Promise<Array<string>> => {
  const out: Array<string> = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listFiles(full, root)));
    } else {
      out.push(relative(root, full).replaceAll("\\", "/"));
    }
  }
  return out.toSorted();
};

describe("Cloudflare app template materialization", () => {
  it("writes the selected per-app R2 bucket and avoids hardcoding a Cloudflare account ID", async () => {
    await withTemplate(async (root) => {
      const withoutR2 = await materializeCloudflareTemplate(root, "demo", [], false, join(root, "missing-ui"));
      expect(withoutR2[".env.example"]).toContain("CLOUDFLARE_ACCOUNT_ID=\n");
      expect(withoutR2[".env.example"]).toContain("CLOUDFLARE_ZONE_ID=\n");
      expect(withoutR2[".env.example"]).not.toContain("7bbaa8f97d6ababf1a5e29eb79491ce3");
      expect(withoutR2[".env.example"]).not.toContain("R2_BUCKET_NAME");
      expect(withoutR2[".env.example"]).not.toMatch(/CLOUDFLARE_ACCOUNT_ID=[0-9a-f]{32}/);

      const withR2 = await materializeCloudflareTemplate(root, "demo", ["r2"], false, join(root, "missing-ui"));
      expect(withR2[".env.example"]).toContain(`R2_BUCKET_NAME=${r2BucketName("demo")}\n`);
    });
  });

  it("overlays packages/ui/src onto src/web/ui and skips dist directories", async () => {
    await withTemplate(async (root) => {
      await mkdir(join(root, "templates", "app", "src", "web"), { recursive: true });
      await mkdir(join(root, "templates", "app", "dist", "web"), { recursive: true });
      await mkdir(join(root, "packages", "ui", "src", "components"), { recursive: true });
      await mkdir(join(root, "packages", "ui", "src", "assets"), { recursive: true });

      await writeFile(
        join(root, "templates", "app", "package.json"),
        JSON.stringify({ name: "vibevarium-app", private: true }),
      );
      await writeFile(join(root, "templates", "app", "README.md"), "# Vibevarium App\n\nStarter\n");
      await writeFile(join(root, "templates", "app", "index.html"), "<title>Vibevarium App</title>\n");
      await writeFile(join(root, "templates", "app", "src", "web", "main.ts"), "Effect UI entry\n");
      await writeFile(join(root, "templates", "app", "dist", "web", "index.html"), "should never ship\n");
      await writeFile(join(root, "packages", "ui", "src", "components", "button.ts"), "Custom fork button\n");
      await writeFile(join(root, "packages", "ui", "src", "assets", "favicon.svg"), "<svg>fork</svg>\n");

      const files = await materializeCloudflareTemplate(join(root, "templates", "app"), "demo", [], true);

      expect(files["src/web/main.ts"]).toBe("Effect UI entry\n");
      expect(files["src/web/ui/components/button.ts"]).toBe("Custom fork button\n");
      expect(files["public/favicon.svg"]).toBe("<svg>fork</svg>\n");
      expect(files["dist/web/index.html"]).toBeUndefined();
      expect(files["pnpm-workspace.yaml"]).toBeUndefined();
      expect(files["README.md"]).toBe("# demo\n\nStarter\n");
      expect(files["index.html"]).toBe("<title>demo</title>\n");
    });
  });

  it("materializes the real templates/app into a clean single-package Effect UI repo", async () => {
    const files = await materializeCloudflareTemplate(realTemplateRoot, "demo-app", [], true);
    const paths = Object.keys(files);

    // Single-package root structure
    expect(files["package.json"]).toContain('"name": "demo-app"');
    expect(files["alchemy.run.ts"]).toContain("./src/server/worker.ts");
    expect(files["index.html"]).toContain("<title>demo-app</title>");
    expect(files["index.html"]).toContain('<meta name="description"');
    expect(files["vite.config.ts"]).toContain('outDir: "dist/web"');
    expect(files["tsconfig.json"]).toContain("./tsconfig.server.json");
    expect(files["tsconfig.server.json"]).toBeDefined();
    expect(files["tsconfig.web.json"]).toBeDefined();
    expect(files["src/server/worker.ts"]).toContain("AppWorker");
    expect(files["src/server/routes.ts"]).toBeDefined();
    expect(files["src/server/mcp.ts"]).toBeDefined();
    expect(files["src/server/platform/auth.ts"]).toBeDefined();
    expect(files["src/shared/session.ts"]).toBeDefined();
    expect(files["src/web/main.ts"]).toBeDefined();
    expect(files["src/web/pages/home.ts"]).toBeDefined();
    expect(files["src/web/ui/components/button.ts"]).toBeDefined();
    expect(files["test/auth.test.ts"]).toBeDefined();
    expect(files["test/home.test.ts"]).toBeDefined();

    const env = telemetryEnvForApp({
      controlPlaneBaseUrl: "https://api.vibevarium.test/",
      signingSecret: "test-telemetry-signing-secret",
      app: "demo-app",
    });
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("https://api.vibevarium.test/otel");
    expect(decodeURIComponent(env.OTEL_EXPORTER_OTLP_HEADERS)).toMatch(
      /^Authorization=Bearer vv_otel\.demo-app\.1\.[A-Za-z0-9_-]+$/,
    );
    expect(telemetryEnvForApp({
      controlPlaneBaseUrl: "https://api.vibevarium.test",
      signingSecret: "test-telemetry-signing-secret",
      app: "other-app",
    }).OTEL_EXPORTER_OTLP_HEADERS).not.toBe(env.OTEL_EXPORTER_OTLP_HEADERS);

    const worker = files["src/server/worker.ts"]!;
    expect(worker).toContain("OTEL_EXPORTER_OTLP_ENDPOINT");
    expect(worker).toContain("OTEL_EXPORTER_OTLP_HEADERS");
    expect(worker).toContain("makeAppTelemetry");
    expect(files["src/server/platform/telemetry.ts"]).toContain("Logger.CurrentLoggers");
    expect(files["src/server/platform/telemetry.ts"]).toContain("Effect.logInfo");
    expect(files["test/telemetry.test.ts"]).toContain('"/v1/logs"');

    // No nested packages, build artifacts, leaked internal docs, or React/TanStack deps
    expect(paths.some((p) => p.startsWith("dist/") || p.includes("/dist/"))).toBe(false);
    expect(paths.some((p) => p === "SPIKE.md" || p === "pnpm-workspace.yaml")).toBe(false);
    expect(paths.some((p) => p.startsWith("web/") || p.startsWith("ui/"))).toBe(false);
    expect(paths.some((p) => p.endsWith(".tsx") || p.includes("routeTree.gen"))).toBe(false);
    expect(files["package.json"]).not.toMatch(/react|tanstack|lucide|sonner|base-ui|@alchemy\.run\/domain/);
    const manifest = JSON.parse(files["package.json"]!);
    // Alchemy's Workerd bridge imports this during stack loading.
    expect(manifest.devDependencies["@effect/platform-node"]).toEqual(expect.any(String));
    expect(manifest.dependencies["@effect/platform-node"]).toBeUndefined();
    expect(files["README.md"]?.startsWith("# demo-app\n\n")).toBe(true);
    expect(files["README.md"]).not.toContain("# Vibevarium App");
    expect(files[".gitignore"]).toContain("dist/");
  });

  it("keeps templates/app/src/web/ui in sync with packages/ui/src", async () => {
    const templateUiRoot = join(realTemplateRoot, "src", "web", "ui");
    const uiFiles = await listFiles(realUiSrcRoot);
    const templateUiFiles = await listFiles(templateUiRoot);
    expect(templateUiFiles).toEqual(uiFiles);
    for (const file of uiFiles) {
      const [expected, actual] = await Promise.all([
        readFile(join(realUiSrcRoot, file), "utf8"),
        readFile(join(templateUiRoot, file), "utf8"),
      ]);
      expect(actual, `templates/app/src/web/ui/${file} drifted from packages/ui/src/${file}`).toBe(expected);
    }
  });

  it("keeps generated bucket names within R2's 63-character limit", () => {
    const prefix = "a".repeat(62);
    const bucket = r2BucketName(`${prefix}a`);
    expect(bucket).toMatch(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
    expect(r2BucketName(`${prefix}a`)).toBe(bucket);
    expect(r2BucketName(`${prefix}b`)).not.toBe(bucket);
  });

  it("propagates optional app descriptions to package.json, README.md, and index.html", async () => {
    await withTemplate(async (root) => {
      await writeFile(
        join(root, "index.html"),
        '<head>\n  <meta name="description" content="Old default" />\n  <title>Vibevarium App</title>\n</head>\n',
      );
      const files = await materializeCloudflareTemplate(
        root,
        "expenses",
        [],
        false,
        join(root, "missing-ui"),
        'Track "team" & travel expenses <fast>',
      );

      expect(JSON.parse(files["package.json"]!).description).toBe('Track "team" & travel expenses <fast>');
      expect(files["README.md"]).toBe('# expenses\n\nTrack "team" & travel expenses <fast>\n\nBody\n');
      expect(files["index.html"]).toContain("<title>expenses</title>");
      expect(files["index.html"]).toContain(
        '<meta name="description" content="Track &quot;team&quot; &amp; travel expenses &lt;fast&gt;" />',
      );
    });
  });

  it("updates prebuilt index.html metadata with title and description", () => {
    const html = '<!doctype html><html><head><meta name="description" content="Default"/><title>Vibevarium App</title></head></html>';
    const updated = applyHtmlMetadata(html, "handbook", "Internal engineering handbook & guides");
    expect(updated).toContain("<title>handbook</title>");
    expect(updated).toContain('<meta name="description" content="Internal engineering handbook &amp; guides" />');
  });
});
