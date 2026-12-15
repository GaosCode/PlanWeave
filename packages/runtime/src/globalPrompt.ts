import { planweaveHomeIsolation } from "./homeIsolation.js";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isNodeFileNotFoundError, optionalStat } from "./fs/optionalFile.js";
import { resolvePlanweaveHome } from "./paths.js";

function globalPromptPath(home: string): string {
  return join(home, "config", "global-prompt.md");
}

export async function readGlobalPromptFile(home: string): Promise<string | undefined> {
  const path = globalPromptPath(home);
  const isolation = planweaveHomeIsolation();
  if (isolation) return isolation.home.readText(path);
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNodeFileNotFoundError(error)) return undefined;
    throw error;
  }
}

export async function readGlobalPrompt(): Promise<string> {
  return (await readGlobalPromptFile(resolvePlanweaveHome())) ?? "";
}

export async function updateGlobalPrompt(markdown: string): Promise<string> {
  const path = globalPromptPath(resolvePlanweaveHome());
  const isolation = planweaveHomeIsolation();
  if (isolation) {
    isolation.home.writeText(path, markdown);
    return markdown;
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, markdown, "utf8");
  return markdown;
}

export async function initializeGlobalPrompt(home: string, sourceHome?: string): Promise<void> {
  const path = globalPromptPath(home);
  const initial = "# Global Prompt\n";
  const isolation = planweaveHomeIsolation();
  if (isolation) {
    if (isolation.home.file(path)) return;
    const content = sourceHome ? isolation.home.readText(globalPromptPath(sourceHome)) : initial;
    if (content === undefined) throw new Error("Missing staged global prompt.");
    isolation.home.writeText(path, content);
    return;
  }
  if (sourceHome) {
    await mkdir(dirname(path), { recursive: true });
    await cp(globalPromptPath(sourceHome), path, { force: false });
  } else if (!(await optionalStat(path))) {
    await writeFile(path, initial, "utf8");
  }
}
