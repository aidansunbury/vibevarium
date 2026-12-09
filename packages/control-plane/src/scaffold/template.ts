import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

// Build outputs, dependencies, local Alchemy state, and git metadata are never
// committed into generated app repos. Pre-built SPA assets for the initial
// scaffold deploy are injected into the temporary deploy directory by
// CloudflareDeployer, and subsequent deploys build via `pnpm build`.
const ALWAYS_SKIPPED = new Set(["node_modules", ".alchemy", ".git", ".real-test", "dist"]);

export const r2BucketName = (appName: string): string => {
  const hash = createHash("sha256").update(appName).digest("hex").slice(0, 12);
  return `${appName.slice(0, 47)}-r2-${hash}`;
};

const collectFiles = async (
  root: string,
  directory: string,
  files: Record<string, string>,
  prefix = "",
): Promise<void> => {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (ALWAYS_SKIPPED.has(entry.name) || entry.name.endsWith(".tsbuildinfo")) continue;
    const source = join(directory, entry.name);
    if (entry.isDirectory()) {
      await collectFiles(root, source, files, prefix);
      continue;
    }
    const filePath = prefix + relative(root, source).replaceAll("\\", "/");
    files[filePath] = await readFile(source, "utf8");
  }
};

/** Materialize the standalone, deployable source committed to each app repo. */
export const materializeCloudflareTemplate = async (
  templateRoot: string,
  name: string,
  features: ReadonlyArray<string> = [],
  _githubActions = false,
  uiSrcRoot?: string,
): Promise<Record<string, string>> => {
  const files: Record<string, string> = {};
  await collectFiles(templateRoot, templateRoot, files);

  // Preserve single-fork re-theming (docs/customization.md): if the monorepo's
  // packages/ui/src exists, overlay it onto src/web/ui/ (and public/favicon.svg)
  // so edits to packages/ui automatically flow into every newly scaffolded app.
  const resolvedUiSrcRoot = uiSrcRoot ?? join(dirname(dirname(templateRoot)), "packages", "ui", "src");
  if (existsSync(resolvedUiSrcRoot)) {
    await collectFiles(resolvedUiSrcRoot, resolvedUiSrcRoot, files, "src/web/ui/");
    const favicon = files["src/web/ui/assets/favicon.svg"];
    if (favicon !== undefined) {
      files["public/favicon.svg"] = favicon;
    }
  }

  const packageJson = JSON.parse(files["package.json"]!) as {
    name: string;
    private: boolean;
  };
  packageJson.name = name;
  packageJson.private = true;
  files["package.json"] = `${JSON.stringify(packageJson, null, 2)}\n`;

  files[".env.example"] = [
    "CLOUDFLARE_ACCOUNT_ID=",
    "CLOUDFLARE_ZONE_ID=",
    `WORKER_NAME=${name}`,
    `D1_DATABASE_NAME=${name}-data`,
    `STACK_NAME=vibevarium-${name}`,
    ...(features.includes("r2") ? [`R2_BUCKET_NAME=${r2BucketName(name)}`] : []),
    "",
  ].join("\n");

  if (files["README.md"] !== undefined) {
    files["README.md"] = files["README.md"].startsWith("# ")
      ? files["README.md"].replace(/^# [^\n]*/, `# ${name}`)
      : `# ${name}\n\n${files["README.md"]}`;
  }

  if (files["index.html"] !== undefined) {
    files["index.html"] = files["index.html"].replace(
      /<title>[^<]*<\/title>/,
      `<title>${name}</title>`,
    );
  }

  return files;
};
