import type { DesktopProjectSummary } from "@planweave-ai/runtime";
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

export async function confirmManagedRenameDirectory(
  project: DesktopProjectSummary,
  listProjects: () => Promise<DesktopProjectSummary[]>,
  isCurrent: () => boolean,
  getPendingProjectOpen: () => Promise<void> | undefined,
  captureProjectNavigation: () => { isCurrent: () => boolean },
  relocate: (catalog: DesktopProjectSummary[], owner: DesktopProjectSummary | null) => Promise<void>
) {
  while (isCurrent()) {
    const pending = getPendingProjectOpen();
    if (pending) {
      await pending;
      continue;
    }
    const navigation = captureProjectNavigation();
    let catalog: DesktopProjectSummary[];
    try {
      catalog = await listProjects();
    } catch (caught) {
      if (navigation.isCurrent()) throw caught;
      continue;
    }
    if (!navigation.isCurrent()) continue;
    if (!isCurrent()) return false;
    const owner = findManagedRenameProject(catalog, project, project);
    if (owner && matchesProjectRenameIdentity(owner, project)) return true;
    await relocate(catalog, owner);
    return false;
  }
  return false;
}
