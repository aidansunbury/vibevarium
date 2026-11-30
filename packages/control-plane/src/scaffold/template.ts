import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

// node_modules/.alchemy/.git/.tsbuildinfo are never shipped. `dist` dirs are
// skipped EXCEPT the built SPA (web/dist): the worker's assets.directory
// points at ./web/dist, so a generated app must carry its built frontend. The
// deploy rebuilds the worker's own dist, so that stays skipped.
const ALWAYS_SKIPPED = new Set(["node_modules", ".alchemy", ".git", ".real-test"]);
const SPA_DIST_SUFFIX = join("web", "dist");

export const r2BucketName = (appName: string): string => {
  const hash = createHash("sha256").update(appName).digest("hex").slice(0, 12);
  return `${appName.slice(0, 47)}-r2-${hash}`;
};

/** Materialize the deployable source committed to each app repo. */
export const materializeCloudflareTemplate = async (
  templateRoot: string,
  name: string,
  features: ReadonlyArray<string> = [],
  githubActions = false,
): Promise<Record<string, string>> => {
  const files: Record<string, string> = {};
  const visit = async (root: string, directory: string, prefix = ""): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (ALWAYS_SKIPPED.has(entry.name) || entry.name.endsWith(".tsbuildinfo")) continue;
      const source = join(directory, entry.name);
      // Skip `dist` dirs unless this one IS the built SPA.
      if (entry.name === "dist" && !source.endsWith(SPA_DIST_SUFFIX)) continue;
      if (entry.isDirectory()) {
        await visit(root, source, prefix);
        continue;
      }
      const filePath = prefix + relative(root, source).replaceAll("\\", "/");
      files[filePath] = await readFile(source, "utf8");
    }
  };
  await visit(templateRoot, templateRoot);

  if (githubActions) {
    const uiRoot = join(dirname(templateRoot), "ui");
    await visit(uiRoot, uiRoot, "ui/");
    const webPackage = JSON.parse(files["web/package.json"]!) as { dependencies: Record<string, string> };
    webPackage.dependencies["@vibevarium/ui"] = "workspace:*";
    files["web/package.json"] = `${JSON.stringify(webPackage, null, 2)}\n`;
    files["web/src/index.css"] = files["web/src/index.css"]!.replace("../../../ui/src", "../../ui/src");
    files["pnpm-workspace.yaml"] = "packages:\n  - web\n  - ui\n";
  }

  const packageJson = JSON.parse(files["package.json"]!) as {
    name: string;
    private: boolean;
    devDependencies?: Record<string, string>;
  };
  packageJson.name = name;
  packageJson.private = true;
  files["package.json"] = `${JSON.stringify(packageJson, null, 2)}\n`;
  files["tsconfig.json"] = `${JSON.stringify({
    compilerOptions: {
      target: "ES2023",
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      exactOptionalPropertyTypes: true,
      verbatimModuleSyntax: true,
      skipLibCheck: true,
      allowImportingTsExtensions: true,
      noEmit: true,
      types: ["node"],
      lib: ["ES2023", "DOM", "DOM.Iterable"],
    },
    include: ["src", "alchemy.run.ts"],
  }, null, 2)}\n`;
  files[".env.example"] = [
    "CLOUDFLARE_ACCOUNT_ID=7bbaa8f97d6ababf1a5e29eb79491ce3",
    `WORKER_NAME=${name}`,
    `D1_DATABASE_NAME=${name}-data`,
    `STACK_NAME=vibevarium-${name}`,
    ...(features.includes("r2") ? [`R2_BUCKET_NAME=${r2BucketName(name)}`] : []),
    "",
  ].join("\n");
  files["README.md"] = `# ${name}\n\n${files["README.md"]}`;
  // The template's web/.gitignore ignores `dist/` for local dev, but a
  // generated app's repo must COMMIT the pre-built SPA (web/dist) — the
  // Worker's assets.directory serves it and there's no web build on the box.
  // Override it so web/dist (and the built worker dist, rebuilt at deploy) is
  // not ignored in the app repo.
  files["web/.gitignore"] = "node_modules/\n*.tsbuildinfo\nsrc/routeTree.gen.ts\n";
  return files;
};
