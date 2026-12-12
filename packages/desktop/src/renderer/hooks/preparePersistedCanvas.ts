import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import type {
  DesktopBridgeApi,
  DesktopCanvasWriteReference,
  DesktopProjectSummary
} from "@planweave-ai/runtime";
import { requireDesktopSnapshotGraph } from "./useDesktopProjectSnapshot";
import { packageFileSyncErrorMessage } from "./usePackageFileSync";

export async function preparePersistedCanvas(
  api: DesktopBridgeApi,
  project: DesktopProjectSummary,
  ref: DesktopCanvasWriteReference,
  isCurrent: () => boolean
) {
  const snapshot = await api.getDesktopProjectSnapshot(ref, projectInstanceIdentity(project));
  if (!isCurrent()) return;
  requireDesktopSnapshotGraph(snapshot);
  const synced = await api.refreshPackageFileChanges(ref);
  if (!isCurrent()) return;
  if (!synced.ok) throw new Error(packageFileSyncErrorMessage(synced));
  return snapshot;
}
