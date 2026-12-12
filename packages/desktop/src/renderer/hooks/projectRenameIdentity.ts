import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import type { CaptureRenameCatalog } from "./projectActiveCanvas";
import {
  indexManagedProjects,
  managedLineage,
  matchesProjectIdentity
} from "./useProjectPinSettings";

function workspaceIdentity(project: DesktopProjectSummary) {
  return project.kind === "managed"
    ? project.managedDirectoryIdentity
    : project.workspaceDirectoryIdentity;
}

export function projectInstanceIdentity(project: DesktopProjectSummary) {
  const { projectId, createdAt, kind, rootPath, workspaceRoot } = project;
  const directory = workspaceIdentity(project);
  const identity = directory && {
    dev: directory.dev,
    ino: directory.ino,
    birthtimeMs: directory.birthtimeMs
  };
  return {
    projectId,
    createdAt,
    kind,
    rootPath,
    workspaceRoot,
    ...(identity
      ? kind === "managed"
        ? { managedDirectoryIdentity: identity }
        : { workspaceDirectoryIdentity: identity }
      : {})
  };
}

export function projectIdentityKey(project: DesktopProjectSummary): string {
  return JSON.stringify(projectInstanceIdentity(project));
}

export function matchesRenameDirectory(
  project: DesktopProjectSummary,
  expected: DesktopProjectSummary
): boolean {
  const directory = workspaceIdentity(project);
  const identity = workspaceIdentity(expected);
  return (
    !identity ||
    (directory?.dev === identity.dev &&
      directory.ino === identity.ino &&
      directory.birthtimeMs === identity.birthtimeMs)
  );
}

export function matchesProjectRenameIdentity(
  project: DesktopProjectSummary,
  expected: DesktopProjectSummary
): boolean {
  return matchesProjectIdentity(project, expected) && matchesRenameDirectory(project, expected);
}

export function sameProjectInstance(
  left: DesktopProjectSummary,
  right: DesktopProjectSummary
): boolean {
  return matchesProjectRenameIdentity(left, right) && matchesRenameDirectory(right, left);
}

export function findManagedRenameProject(
  catalog: DesktopProjectSummary[],
  original: DesktopProjectSummary,
  target: DesktopProjectSummary
): DesktopProjectSummary | null {
  const lineage = managedLineage(original);
  if (lineage) {
    if (target.managedDirectoryIdentity && managedLineage(target) !== lineage) return null;
    return indexManagedProjects(catalog).get(lineage) ?? null;
  }
  return (
    catalog.find(
      (project) =>
        matchesProjectRenameIdentity(project, target) && matchesRenameDirectory(project, original)
    ) ??
    catalog.find(
      (project) =>
        matchesProjectRenameIdentity(project, original) && matchesRenameDirectory(project, target)
    ) ??
    null
  );
}

export function captureManagedRenameDirectory(
  project: DesktopProjectSummary,
  listProjects: () => Promise<DesktopProjectSummary[]>,
  isCurrent: () => boolean,
  getPendingProjectOpen: () => Promise<void> | undefined,
  captureProjectNavigation: () => { isCurrent: () => boolean },
  captureRenameCatalog: CaptureRenameCatalog,
  relocate: (owner: DesktopProjectSummary | null) => Promise<void>
) {
  const publishAfterNavigation = captureRenameCatalog();
  return async function confirmManagedRenameDirectory(): Promise<boolean> {
    while (true) {
      const pending = isCurrent() && getPendingProjectOpen();
      if (pending) {
        await pending;
        continue;
      }
      const publish = isCurrent() ? captureRenameCatalog() : publishAfterNavigation;
      const navigation = captureProjectNavigation();
      let catalog: DesktopProjectSummary[];
      try {
        catalog = await listProjects();
      } catch (caught) {
        if (navigation.isCurrent()) throw caught;
        continue;
      }
      if (!isCurrent()) {
        publish(catalog);
        return false;
      }
      if (!navigation.isCurrent()) continue;
      const owner = findManagedRenameProject(catalog, project, project);
      if (owner && matchesProjectRenameIdentity(owner, project)) return true;
      if (!publish(catalog)) continue;
      await relocate(owner);
      return false;
    }
  };
}
