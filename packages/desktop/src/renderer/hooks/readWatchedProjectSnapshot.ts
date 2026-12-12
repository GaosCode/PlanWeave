import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import type {
  DesktopBridgeApi,
  DesktopCanvasWriteReference,
  DesktopProjectSummary
} from "@planweave-ai/runtime";
import { readRenameStage } from "./projectRenameIdentity";
import { checkProjectReadAttempt } from "./projectActiveCanvas";
import { packageFileSyncErrorMessage } from "./usePackageFileSync";

export async function readWatchedProjectSnapshot(
  api: DesktopBridgeApi,
  project: DesktopProjectSummary,
  ref: DesktopCanvasWriteReference,
  observedPackageFingerprint: string | undefined,
  currentRevision: () => number,
  isCurrent: () => boolean,
  refreshPrompt: (revision: number) => Promise<void>,
  confirmDirectory?: () => Promise<boolean>
) {
  for (let attempt = 0; isCurrent(); attempt++) {
    if (confirmDirectory) checkProjectReadAttempt(attempt);
    const revision = currentRevision();
    const confirm = confirmDirectory
      ? async () => isCurrent() && revision === currentRevision() && confirmDirectory()
      : undefined;
    try {
      const synced = await readRenameStage(
        () =>
          observedPackageFingerprint === undefined
            ? api.refreshPackageFileChanges(ref)
            : api.refreshPackageFileChanges(ref, { observedPackageFingerprint }),
        confirm
      );
      if (!isCurrent()) return;
      if (revision !== currentRevision()) continue;
      if (!synced) return;
      if (!synced.ok) throw new Error(packageFileSyncErrorMessage(synced));
      if (
        observedPackageFingerprint !== undefined &&
        revision === 0 &&
        !synced.fullRefresh &&
        !synced.dirtyPromptRefs.length &&
        !synced.affectedTasks.length &&
        !synced.diagnostics.length
      ) {
        await refreshPrompt(revision);
        if (revision === currentRevision()) return;
        continue;
      }
      const latest = await readRenameStage(
        () => api.getDesktopProjectSnapshot(ref, projectInstanceIdentity(project)),
        confirm
      );
      if (isCurrent() && revision === currentRevision())
        return latest ? { snapshot: latest, revision } : undefined;
    } catch (caught) {
      if (!isCurrent() || revision !== currentRevision()) continue;
      throw caught;
    }
  }
}
