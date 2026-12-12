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

export type CaptureRenameCatalog = () => (catalog: DesktopProjectSummary[]) => boolean;

export async function readProjectActiveCanvas(
  api: DesktopBridgeApi,
  project: DesktopProjectSummary,
  captureRenameCatalog?: CaptureRenameCatalog
) {
  const publish = project.managedDirectoryIdentity && captureRenameCatalog?.();
  const read = await api
    .getActiveTaskCanvasId(project.rootPath, projectInstanceIdentity(project))
    .then(
      (activeCanvasId) => ({ activeCanvasId }),
      (error: unknown) => ({ error })
    );
  if (!publish) {
    if ("error" in read) throw read.error;
    return { project: { ...project, activeCanvasId: read.activeCanvasId } };
  }
  const catalog = await api.listProjects();
  const owner = findManagedRenameProject(catalog, project, project);
  if (owner && sameProjectInstance(owner, project) && "error" in read) throw read.error;
  return { project: owner, publish: () => publish(catalog) };
}
