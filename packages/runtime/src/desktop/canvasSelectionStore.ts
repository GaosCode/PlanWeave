import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { optionalStat } from "../fs/optionalFile.js";
import { readJsonFile, writeJsonFile } from "../json.js";
import { withProjectMutationLock } from "../fs/withProjectMutationLock.js";
import { assertCurrentProjectWorkspace, resolveProjectWorkspace } from "../project.js";
import { loadProjectGraphForWorkspace } from "../projectGraph/index.js";
import type { PackageWorkspaceRef, ProjectWorkspace } from "../types.js";
import { normalizeRegistry, registryVersion, type TaskCanvasRegistry } from "./canvasRegistry.js";

const activeCanvasVersion = "desktop-active-canvas/v1" as const;

const activeCanvasDocument = z.object({
  version: z.literal(activeCanvasVersion),
  activeCanvasId: z.string().min(1)
});

export type ActiveCanvasReadPurpose = "open" | "summary";

export type ActiveTaskCanvasSelection = {
  activeCanvasId: string;
};

function registryPath(workspace: ProjectWorkspace): string {
  return join(workspace.workspaceRoot, "desktop", "canvases.json");
}

function activeCanvasPath(workspace: ProjectWorkspace): string {
  return join(workspace.workspaceRoot, "desktop", "active-canvas.json");
}

function selectedRegistryCanvasId(registry: TaskCanvasRegistry): string | null {
  if (
    registry.activeCanvasId &&
    registry.canvases.some((canvas) => canvas.canvasId === registry.activeCanvasId)
  ) {
    return registry.activeCanvasId;
  }
  return registry.canvases[0]?.canvasId ?? null;
}

async function readOpenDocument<T>(path: string, parse: (raw: unknown) => T): Promise<T | null> {
  try {
    return parse(await readJsonFile<unknown>(path));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

async function readLegacyRegistry(
  workspace: ProjectWorkspace,
  purpose: ActiveCanvasReadPurpose = "summary"
): Promise<TaskCanvasRegistry | null> {
  const path = registryPath(workspace);
  if (purpose === "open") return readOpenDocument(path, normalizeRegistry);
  if (!(await optionalStat(path))) return null;
  return normalizeRegistry(await readJsonFile<unknown>(path));
}

async function readStoredCanvasId(
  path: string,
  purpose: ActiveCanvasReadPurpose
): Promise<string | null> {
  if (purpose === "open") {
    return readOpenDocument(path, (raw) => activeCanvasDocument.parse(raw).activeCanvasId);
  }
  if (!(await optionalStat(path))) return null;
  const raw = await readJsonFile<unknown>(path);
  return raw &&
    typeof raw === "object" &&
    "activeCanvasId" in raw &&
    typeof raw.activeCanvasId === "string"
    ? raw.activeCanvasId
    : null;
}

export async function readNullableActiveTaskCanvasId(
  projectRoot: PackageWorkspaceRef,
  purpose: ActiveCanvasReadPurpose
): Promise<string | null> {
  const workspace =
    typeof projectRoot === "string" ? await resolveProjectWorkspace(projectRoot) : projectRoot;
  const loaded = await loadProjectGraphForWorkspace(workspace);
  if (loaded.source === "project_graph") {
    const stored = await readStoredCanvasId(activeCanvasPath(loaded.workspace), purpose);
    const canvases = loaded.manifest.canvases;
    return stored && canvases.some((canvas) => canvas.id === stored)
      ? stored
      : (canvases[0]?.id ?? null);
  }
  const registry = await readLegacyRegistry(loaded.workspace, purpose);
  return registry ? selectedRegistryCanvasId(registry) : null;
}

export async function readActiveTaskCanvasSelection(
  projectRoot: PackageWorkspaceRef
): Promise<ActiveTaskCanvasSelection> {
  const projectWorkspace =
    typeof projectRoot === "string" ? await resolveProjectWorkspace(projectRoot) : projectRoot;
  return readActiveTaskCanvasSelectionForWorkspace(projectWorkspace);
}

export async function readActiveTaskCanvasSelectionForWorkspace(
  workspace: ProjectWorkspace
): Promise<ActiveTaskCanvasSelection> {
  const activeCanvasId = await readNullableActiveTaskCanvasId(workspace, "summary");
  if (!activeCanvasId) {
    throw new Error("Project has no task canvas.");
  }
  return { activeCanvasId };
}

export async function writeActiveTaskCanvasSelection(
  projectRoot: PackageWorkspaceRef,
  activeCanvasId: string
): Promise<ActiveTaskCanvasSelection> {
  const projectWorkspace =
    typeof projectRoot === "string" ? await resolveProjectWorkspace(projectRoot) : projectRoot;
  return writeActiveTaskCanvasSelectionForWorkspace(projectWorkspace, activeCanvasId);
}

export async function writeActiveTaskCanvasSelectionForWorkspace(
  workspace: ProjectWorkspace,
  activeCanvasId: string
): Promise<ActiveTaskCanvasSelection> {
  return withProjectMutationLock(
    join(workspace.planweaveHome, "projects", workspace.id),
    async () => {
      await assertCurrentProjectWorkspace(workspace);
      const loaded = await loadProjectGraphForWorkspace(workspace);
      const projectWorkspace = loaded.workspace;
      if (loaded.source === "project_graph") {
        if (!loaded.manifest.canvases.some((canvas) => canvas.id === activeCanvasId)) {
          throw new Error(`Project canvas '${activeCanvasId}' does not exist.`);
        }
        const path = activeCanvasPath(projectWorkspace);
        await mkdir(dirname(path), { recursive: true });
        await writeJsonFile(path, { version: activeCanvasVersion, activeCanvasId });
        return { activeCanvasId };
      }
      const registry = await readLegacyRegistry(projectWorkspace);
      if (!registry || !registry.canvases.some((canvas) => canvas.canvasId === activeCanvasId)) {
        throw new Error(`Task canvas '${activeCanvasId}' does not exist.`);
      }
      const path = registryPath(projectWorkspace);
      await mkdir(dirname(path), { recursive: true });
      await writeJsonFile(path, { ...registry, version: registryVersion, activeCanvasId });
      return { activeCanvasId };
    },
    { operation: `select-canvas:${activeCanvasId}` }
  );
}
