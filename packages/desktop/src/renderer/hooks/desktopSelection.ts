import {
  projectInstanceIdentity,
  sameProjectInstance,
  type ProjectIdentity
} from "@planweave-ai/runtime/browser";

export type DesktopSelection = Readonly<{
  home: string;
  project: ProjectIdentity | null;
  canvasId: string | null;
  generation: number;
}>;

export function nextDesktopSelection(
  previous: DesktopSelection | null,
  home: string,
  project: ProjectIdentity | null,
  canvasId: string | null,
  renew = false
): DesktopSelection {
  const sameOwner =
    previous?.home === home &&
    (previous.project && project
      ? sameProjectInstance(previous.project, project)
      : previous.project === project);
  if (!renew && sameOwner && previous.canvasId === canvasId) return previous;
  return {
    home,
    project: sameOwner ? previous.project : project && projectInstanceIdentity(project),
    canvasId,
    generation: previous ? previous.generation + 1 : 0
  };
}
