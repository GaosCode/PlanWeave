import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import type { DesktopBridgeApi, DesktopProjectSummary } from "@planweave-ai/runtime";
import { findManagedRenameProject, sameProjectInstance } from "@planweave-ai/runtime/browser";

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
