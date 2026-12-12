import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isNodeFileNotFoundError } from "./fs/optionalFile.js";
import { readJsonFile, writeJsonFile } from "./json.js";
import { readDecodedUtf8Bytes } from "./package/decodedUtf8Bytes.js";
import { resolveProjectWorkspaceInHome } from "./project.js";
import { resolvePlanweaveHome } from "./paths.js";
import type { PackageWorkspaceRef, ProjectWorkspace } from "./types.js";

export type ProjectPromptPolicy = {
  includeGlobalPrompt: boolean;
};

const defaultProjectPromptPolicy: ProjectPromptPolicy = {
  includeGlobalPrompt: true
};

async function resolvePolicyWorkspace(projectRoot: PackageWorkspaceRef): Promise<ProjectWorkspace> {
  const home = resolvePlanweaveHome();
  const rootPath = typeof projectRoot === "string" ? projectRoot : projectRoot.rootPath;
  return resolveProjectWorkspaceInHome(rootPath, home);
}

function projectPromptPolicyPath(workspace: ProjectWorkspace): string {
  return join(workspace.workspaceRoot, "policy", "prompt-policy.json");
}

function normalizeProjectPromptPolicy(raw: unknown): ProjectPromptPolicy {
  if (raw === undefined || raw === null) {
    return defaultProjectPromptPolicy;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Project prompt policy must be a JSON object.");
  }
  const value = raw as Record<string, unknown>;
  if (value.includeGlobalPrompt !== undefined && typeof value.includeGlobalPrompt !== "boolean") {
    throw new Error("Project prompt policy field 'includeGlobalPrompt' must be a boolean.");
  }
  return {
    includeGlobalPrompt: value.includeGlobalPrompt ?? defaultProjectPromptPolicy.includeGlobalPrompt
  };
}

async function readResolvedProjectPromptPolicy(
  workspace: ProjectWorkspace
): Promise<ProjectPromptPolicy> {
  const path = projectPromptPolicyPath(workspace);
  try {
    return normalizeProjectPromptPolicy(await readJsonFile<unknown>(path));
  } catch (error) {
    if (isNodeFileNotFoundError(error)) {
      return defaultProjectPromptPolicy;
    }
    throw error;
  }
}

export async function readProjectPromptPolicy(
  projectRoot: PackageWorkspaceRef
): Promise<ProjectPromptPolicy> {
  return readResolvedProjectPromptPolicy(await resolvePolicyWorkspace(projectRoot));
}

export async function updateProjectPromptPolicy(
  projectRoot: PackageWorkspaceRef,
  patch: Partial<ProjectPromptPolicy>
): Promise<ProjectPromptPolicy> {
  const workspace = await resolvePolicyWorkspace(projectRoot);
  const next = normalizeProjectPromptPolicy({
    ...(await readResolvedProjectPromptPolicy(workspace)),
    ...patch
  });
  await writeJsonFile(projectPromptPolicyPath(workspace), next);
  return next;
}

export async function readProjectPrompt(projectRoot: PackageWorkspaceRef): Promise<string> {
  const workspace = await resolvePolicyWorkspace(projectRoot);
  try {
    return await readFile(workspace.projectPromptFile, "utf8");
  } catch (error) {
    if (isNodeFileNotFoundError(error)) {
      return "";
    }
    throw error;
  }
}

export async function readProjectPromptBytes(projectRoot: PackageWorkspaceRef): Promise<number> {
  const workspace = await resolvePolicyWorkspace(projectRoot);
  try {
    return await readDecodedUtf8Bytes(workspace.projectPromptFile);
  } catch (error) {
    if (isNodeFileNotFoundError(error)) return 0;
    throw error;
  }
}

export async function updateProjectPrompt(
  projectRoot: PackageWorkspaceRef,
  markdown: string
): Promise<string> {
  return writeResolvedProjectPrompt(await resolvePolicyWorkspace(projectRoot), markdown);
}

export async function writeResolvedProjectPrompt(
  workspace: ProjectWorkspace,
  markdown: string
): Promise<string> {
  await mkdir(dirname(workspace.projectPromptFile), { recursive: true });
  await writeFile(workspace.projectPromptFile, markdown, "utf8");
  return markdown;
}
