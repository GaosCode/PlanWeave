import { layoutChangeSchema } from "../../desktop/layoutPublication.js";
import { dirname } from "node:path";
import { confirmWorkspaceWriteAuthority } from "../../fs/workspaceWriteAuthority.js";
import type { ProjectGraphHistoryEntry, PlanGraphOperationLogAppend } from "../ports.js";
import type { LoadedPlanGraphPackage } from "../packageRepository.js";
import { isCanvasGraphEditCommand } from "../canvasGraphEdit.js";
import { parsePlanGraphCommand, parsePlanGraphCommandArrayOrSingle } from "../commandSchema.js";
import { defaultPlanGraphIndexPath } from "./indexPath.js";
import { openPlanGraphDatabase } from "./storeFactory.js";
import { normalizedEditCommand, writeCanvasEditIndex } from "./projectGraphEditIntent.js";
import { clearProjectionVersions } from "./projectionRows.js";
import { appendOperationOnCurrentBranch, promptHistoryToCoalesce } from "./promptHistoryAppend.js";
import { commitOperationHistoryChange } from "./projectGraphHistoryCleanup.js";
import {
  encodeOperationLogEntry,
  requireOperationHistoryChanges
} from "./operationHistoryWrite.js";
import { activeHistory, undoOrder, redoOrder } from "./operationLogRows.js";

export type CanvasCursor = { entry: ProjectGraphHistoryEntry; direction: "undo" | "redo" };

export async function prepareCanvasHistory(
  target: LoadedPlanGraphPackage,
  change: PlanGraphOperationLogAppend,
  cursor: CanvasCursor | undefined,
  promptPaths: string[],
  indexPath: string | undefined
) {
  const { workspace } = target;
  const root = workspace.rootPath;
  const command = isCanvasGraphEditCommand(change.command)
    ? normalizedEditCommand(change.command)
    : change.command;
  const encoded = encodeOperationLogEntry({ ...change, command });
  if (!cursor) {
    if (change.layoutChange)
      encoded.affectedJson = JSON.stringify({
        ...change.affected,
        layoutChange: layoutChangeSchema.parse(change.layoutChange)
      });
    parsePlanGraphCommand(JSON.parse(encoded.commandJson));
    parsePlanGraphCommandArrayOrSingle(JSON.parse(encoded.inverseJson));
  }
  const db = await openPlanGraphDatabase(
    indexPath ?? defaultPlanGraphIndexPath({ workspaceRoot: dirname(workspace.projectFile) })
  );
  const close = () => {
    try {
      db.close();
    } catch (error) {
      console.error("Canvas publication database close failed.", error);
    }
  };
  try {
    const latest = cursor
      ? undefined
      : await promptHistoryToCoalesce(
          db,
          workspace,
          command,
          change.workspaceRef,
          change.graphVersionBefore
        );
    await confirmWorkspaceWriteAuthority();
    return (publish: () => void) => {
      try {
        return commitOperationHistoryChange(db, root, () => {
          let id: number;
          if (cursor) {
            const { entry, direction } = cursor;
            const undo = direction === "undo";
            const row = db
              .prepare(
                "SELECT id FROM operation_log WHERE " +
                  activeHistory +
                  " AND " +
                  (undo ? undoOrder : redoOrder) +
                  " LIMIT 1"
              )
              .get(root);
            if (row?.id !== entry.id)
              throw new Error("Canvas history cursor changed before publication.");
            const result = db
              .prepare(
                "UPDATE operation_log SET undone_at=? WHERE id=? AND project_root=? AND undone_at IS ? AND graph_version_before=? AND graph_version_after=?"
              )
              .run(
                undo ? new Date().toISOString() : null,
                entry.id,
                root,
                entry.undoneAt,
                entry.graphVersionBefore,
                entry.graphVersionAfter
              );
            requireOperationHistoryChanges(result, 1, "advance the canvas history cursor");
            id = entry.id;
          } else id = appendOperationOnCurrentBranch(db, root, encoded, latest);
          if (command.type !== "updateLayout")
            writeCanvasEditIndex(
              db,
              target,
              change.graphVersionBefore,
              promptPaths,
              change.affected.packageFiles
            );
          clearProjectionVersions(db, workspace.workspaceRoot);
          publish();
          return id;
        });
      } finally {
        close();
      }
    };
  } catch (error) {
    close();
    throw error;
  }
}
