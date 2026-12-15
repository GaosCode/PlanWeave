import type { BigIntStats } from "node:fs";
import { stat } from "node:fs/promises";
import { dirname } from "node:path";
import { isNodeFileNotFoundError, optionalStat } from "../fs/optionalFile.js";
import { canvasDirFromStateFile, canvasLockPath } from "../fs/withCanvasLock.js";
import {
  hasImportTransactionJournals,
  PendingImportTransactionConflictError
} from "../package/importTransaction.js";
import { assertCurrentProjectWorkspace, withCurrentProjectWorkspace } from "../project.js";
import { assertCurrentCanvasWorkspace } from "../package/assertCurrentCanvasWorkspace.js";
import { sameSnapshotFile } from "../package/packageSnapshotRead.js";
import { assertResultsStorageIdentity } from "../package/packageStorageIdentity.js";
import { withCanvasStorageMutation } from "../package/withCanvasStorageMutation.js";
import type { ProjectWorkspace } from "../types.js";

async function runSessionReadVersion(workspace: ProjectWorkspace): Promise<BigIntStats | null> {
  const canvas = canvasDirFromStateFile(workspace.stateFile);
  let version: BigIntStats;
  try {
    version = await stat(canvas, { bigint: true });
  } catch (error) {
    if (isNodeFileNotFoundError(error)) return null;
    throw error;
  }
  if (await optionalStat(canvasLockPath(canvas))) return null;
  if (
    await hasImportTransactionJournals(dirname(workspace.projectFile), [
      workspace.packageDir,
      workspace.stateFile,
      workspace.resultsDir
    ])
  )
    return null;
  await assertCurrentProjectWorkspace(workspace);
  await assertCurrentCanvasWorkspace(workspace);
  await assertResultsStorageIdentity(workspace);
  return version;
}

export async function readStableRunSessionSnapshot<T>(
  workspace: ProjectWorkspace,
  read: () => Promise<T | null>
): Promise<T | null> {
  const before = await runSessionReadVersion(workspace);
  if (!before) return null;
  const value = await read();
  if (value === null) return null;
  const after = await runSessionReadVersion(workspace);
  return after && sameSnapshotFile(before, after) ? value : null;
}

/** Admit a captured session owner before any result or state mutation. */
export function withCurrentRunSessionStorage<T>(
  workspace: ProjectWorkspace,
  action: () => Promise<T>
): Promise<T> {
  return withCurrentProjectWorkspace(workspace, () =>
    withCanvasStorageMutation(workspace, async () => {
      await assertCurrentCanvasWorkspace(workspace);
      await assertResultsStorageIdentity(workspace);
      return action();
    })
  );
}

/** Read queries may defer their persisted repairs while an import owns the storage. */
export async function withCurrentRunSessionReadRepair<T>(
  workspace: ProjectWorkspace,
  repair: () => Promise<T>,
  readOnly: (conflict: PendingImportTransactionConflictError) => Promise<T>
): Promise<T> {
  let admitted = false;
  try {
    return await withCurrentRunSessionStorage(workspace, () => {
      admitted = true;
      return repair();
    });
  } catch (error) {
    if (!admitted && error instanceof PendingImportTransactionConflictError) {
      return readOnly(error);
    }
    throw error;
  }
}
