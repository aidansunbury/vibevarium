import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

export const actionsStage = "live";

export const readAlchemyState = async (directory: string, target: string) => {
  const path = join(directory, ".alchemy", "state", `vibevarium-${target}`, actionsStage);
  const files = await readdir(path, { withFileTypes: true });
  return JSON.stringify(Object.fromEntries(await Promise.all(files
    .filter((file) => file.isFile() && file.name.endsWith(".json"))
    .map(async (file) => [file.name, await readFile(join(path, file.name), "utf8")]))));
};

export const decodeAlchemyState = (snapshot: string): Record<string, string> => {
  const files: unknown = JSON.parse(snapshot);
  if (typeof files !== "object" || files === null || Array.isArray(files)) throw new Error("Invalid Alchemy state");
  for (const [name, contents] of Object.entries(files)) {
    if (!name.endsWith(".json") || /[/\\\\\x00]/.test(name) || typeof contents !== "string") {
      throw new Error("Invalid Alchemy state entry");
    }
  }
  return files as Record<string, string>;
};

export const restoreAlchemyState = async (directory: string, target: string, snapshot: string) => {
  const files = decodeAlchemyState(snapshot);
  const path = resolve(directory, ".alchemy", "state", `vibevarium-${target}`, actionsStage);
  await rm(path, { recursive: true, force: true });
  await mkdir(path, { recursive: true });
  await Promise.all(Object.entries(files).map(([file, contents]) => writeFile(join(path, file), contents)));
};
