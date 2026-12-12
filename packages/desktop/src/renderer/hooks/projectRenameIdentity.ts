import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import { matchesProjectIdentity } from "./useProjectPinSettings";

export function matchesRenameDirectory(
  project: DesktopProjectSummary,
  expected: DesktopProjectSummary
): boolean {
  const directory = project.managedDirectoryIdentity;
  const identity = expected.managedDirectoryIdentity;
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
