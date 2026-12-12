import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import type {
  DesktopBridgeApi,
  DesktopCanvasReference,
  DesktopProjectSummary
} from "@planweave-ai/runtime";
import { packageFileSyncErrorMessage } from "./usePackageFileSync";

export async function readWatchedProjectSnapshot(
  api: DesktopBridgeApi,
  project: DesktopProjectSummary,
  ref: DesktopCanvasReference,
  observedPackageFingerprint: string | undefined,
  currentRevision: () => number,
  isCurrent: () => boolean,
  refreshPrompt: (revision: number) => Promise<void>,
  confirmDirectory?: () => Promise<boolean>
) {
  while (isCurrent()) {
    const revision = currentRevision();
    try {
      const synced =
        observedPackageFingerprint === undefined
          ? await api.refreshPackageFileChanges(ref)
          : await api.refreshPackageFileChanges(ref, { observedPackageFingerprint });
      if (!isCurrent()) return;
      if (revision !== currentRevision()) continue;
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
      const latest = await api.getDesktopProjectSnapshot(ref, projectInstanceIdentity(project));
      if (isCurrent() && revision === currentRevision()) return { snapshot: latest, revision };
    } catch (caught) {
      if (!isCurrent() || revision !== currentRevision()) continue;
      if (confirmDirectory && !(await confirmDirectory())) return;
      if (isCurrent() && revision === currentRevision()) throw caught;
    }
  }
}
