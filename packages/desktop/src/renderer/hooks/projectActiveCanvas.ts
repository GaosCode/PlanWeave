import {
  findManagedRenameProject,
  sameProjectInstance,
  compareProjectInstances,
  matchesProjectIdentity,
  projectInstanceIdentity
} from "@planweave-ai/runtime/browser";
import type { DesktopBridgeApi, DesktopProjectSummary } from "@planweave-ai/runtime";

export async function readProjectForOpen(
  api: DesktopBridgeApi,
  project: DesktopProjectSummary,
  isCurrent: () => boolean,
  canvasId?: string | null
) {
  let current = project;
  if (project.managedDirectoryIdentity || project.workspaceDirectoryIdentity) {
    current = await api.getProjectOverview({ projectId: project.projectId });
    if (!isCurrent()) return null;
    if (
      !matchesProjectIdentity(project, current) ||
      compareProjectInstances(project, current) === "unverified"
    ) {
      throw new Error("The project registration changed. Refresh projects and try again.");
    }
    if (canvasId && !current.taskCanvases.some((canvas) => canvas.canvasId === canvasId))
      throw new Error("The selected canvas is no longer available.");
  }
  const activeCanvasId = await api.getActiveTaskCanvasId(
    current.rootPath,
    projectInstanceIdentity(current)
  );
  return isCurrent() ? { ...current, activeCanvasId } : null;
}

export function resolveProjectCanvasId(
  project: DesktopProjectSummary,
  requestedCanvasId?: string | null
): string | null {
  if (requestedCanvasId !== undefined) {
    return requestedCanvasId;
  }
  if (
    project.activeCanvasId &&
    project.taskCanvases.some((canvas) => canvas.canvasId === project.activeCanvasId)
  ) {
    return project.activeCanvasId;
  }
  return project.taskCanvases[0]?.canvasId ?? null;
}

export type CaptureRenameCatalog = () => {
  publish: (catalog: DesktopProjectSummary[]) => boolean;
  isCurrent: () => boolean;
};

export function checkProjectReadAttempt(attempt: number) {
  if (attempt >= 8)
    throw new Error("The project changed repeatedly. Refresh projects to try again.");
}

export async function readProjectActiveCanvas(
  api: DesktopBridgeApi,
  project: DesktopProjectSummary,
  captureRenameCatalog?: CaptureRenameCatalog,
  canFollow = () => true
) {
  const publication = project.managedDirectoryIdentity && captureRenameCatalog?.();
  let current = project;
  for (let attempt = 0; ; attempt++) {
    checkProjectReadAttempt(attempt);
    const read = await api
      .getActiveTaskCanvasId(current.rootPath, projectInstanceIdentity(current))
      .then(
        (activeCanvasId) => ({ activeCanvasId }),
        (error: unknown) => ({ error })
      );
    if (!publication) {
      if ("error" in read) throw read.error;
      return { project: { ...current, activeCanvasId: read.activeCanvasId } };
    }
    const catalog = await api.listProjects();
    const owner = findManagedRenameProject(catalog, project, current);
    if (owner && publication.isCurrent() && canFollow()) {
      if (!sameProjectInstance(owner, current)) {
        current = owner;
        continue;
      }
      if ("error" in read) throw read.error;
    }
    return { project: owner, publish: () => publication.publish(catalog) };
  }
}
