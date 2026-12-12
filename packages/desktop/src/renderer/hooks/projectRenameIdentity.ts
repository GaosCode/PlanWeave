import {
  findManagedRenameProject,
  projectInstanceIdentity,
  sameProjectInstance
} from "@planweave-ai/runtime/browser";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import type { CaptureRenameCatalog } from "./projectActiveCanvas";

export function projectIdentityKey(project: DesktopProjectSummary): string {
  return JSON.stringify(projectInstanceIdentity(project));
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
      if (owner && sameProjectInstance(owner, project)) return true;
      if (!publish(catalog)) continue;
      await relocate(owner);
      return false;
    }
  };
}
