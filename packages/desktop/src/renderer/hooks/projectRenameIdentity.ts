import {
  findManagedRenameProject,
  projectInstanceIdentity,
  sameProjectInstance
} from "@planweave-ai/runtime/browser";
import type {
  DesktopBridgeApi,
  DesktopProjectSnapshot,
  DesktopProjectSummary
} from "@planweave-ai/runtime";
import {
  readProjectActiveCanvas,
  type CaptureRenameCatalog,
  checkProjectReadAttempt
} from "./projectActiveCanvas";
import type { DesktopSelectionReceipt } from "./useDesktopProjectSnapshot";

export function projectIdentityKey(project: DesktopProjectSummary): string {
  return JSON.stringify(projectInstanceIdentity(project));
}

type Selection = DesktopSelectionReceipt & { finishLoading: () => void };
type LoadOptions = {
  afterProjectRename?: boolean;
  isOwnerCurrent?: () => boolean;
  throwOnErrors?: boolean;
  reportError?: (message: string) => void;
  preparedSnapshot?: DesktopProjectSnapshot;
};
type LoadArgs = [
  project: DesktopProjectSummary,
  requestedCanvasId?: string | null,
  existingSelection?: Selection,
  options?: LoadOptions
];

export function withManagedRelocation(
  load: (relocate: (next: () => LoadArgs) => void, ...args: LoadArgs) => Promise<void>
) {
  return async (...initial: LoadArgs) => {
    let next: LoadArgs | undefined = initial;
    for (let attempt = 0; next; attempt++) {
      const args: LoadArgs = next;
      next = undefined;
      await load(
        (move) => {
          checkProjectReadAttempt(attempt + 1);
          next = move();
        },
        ...args
      );
    }
  };
}

export async function readRenameStage<T>(
  read: () => Promise<T>,
  confirm: (() => Promise<boolean>) | undefined
) {
  let value: T;
  try {
    value = await read();
  } catch (caught) {
    if (confirm && !(await confirm())) return;
    throw caught;
  }
  if (confirm && !(await confirm())) return;
  return value;
}

export function captureManagedRenameDirectory(
  project: DesktopProjectSummary,
  api: DesktopBridgeApi,
  isCurrent: () => boolean,
  getPendingProjectOpen: () => Promise<void> | undefined,
  captureProjectNavigation: () => { isCurrent: () => boolean },
  captureRenameCatalog: CaptureRenameCatalog,
  relocate: (owner: DesktopProjectSummary | null) => void
) {
  const publishAfterNavigation = captureRenameCatalog();
  return async function confirmManagedRenameDirectory(): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      checkProjectReadAttempt(attempt);
      const pending = isCurrent() && getPendingProjectOpen();
      if (pending) {
        await pending;
        continue;
      }
      const publication = isCurrent() ? captureRenameCatalog() : publishAfterNavigation;
      const navigation = captureProjectNavigation();
      const canRead = () => isCurrent() && navigation.isCurrent() && publication.isCurrent();
      let read: Awaited<ReturnType<typeof readProjectActiveCanvas>>;
      try {
        const catalog = await api.listProjects();
        if (!isCurrent()) {
          publication.publish(catalog);
          return false;
        }
        if (!canRead()) continue;
        const owner = findManagedRenameProject(catalog, project, project);
        if (!owner) {
          if (!publication.publish(catalog)) continue;
          relocate(null);
          return false;
        }
        if (sameProjectInstance(owner, project) && owner.activeCanvasId === project.activeCanvasId)
          return true;
        read = await readProjectActiveCanvas(api, owner, captureRenameCatalog, canRead);
      } catch (caught) {
        if (!isCurrent()) return false;
        if (!canRead()) continue;
        throw caught;
      }
      if (!isCurrent()) return false;
      if (!canRead() || read.publish?.() === false) continue;
      relocate(read.project);
      return false;
    }
  };
}
