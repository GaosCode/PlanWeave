import { dirname } from "node:path";
import { canonicalFileTarget } from "../../fs/canonicalFileTarget.js";
import { optionalStat } from "../../fs/optionalFile.js";
import type { ProjectWorkspace } from "../../types.js";
import type { CanvasOperationHistoryWrite } from "../ports.js";
import { openDatabase, type SqliteDatabase } from "./connection.js";
import { defaultPlanGraphIndexPath } from "./indexPath.js";

export class CanvasReplayWriteConflict extends Error {
  readonly code = "graph_version_conflict";

  constructor(operation: "replay" | "edit" = "replay") {
    super(`Retry the interrupted canvas ${operation} before changing the canvas package.`);
  }
}

function projectIndexPath(workspace: ProjectWorkspace): string {
  return defaultPlanGraphIndexPath({ workspaceRoot: dirname(workspace.projectFile) });
}

async function withHistoryAdmission<T>(
  workspace: ProjectWorkspace,
  read: (db: SqliteDatabase, historyKey: string) => T,
  indexPath = projectIndexPath(workspace)
): Promise<T | undefined> {
  if (!(await optionalStat(indexPath))?.isFile()) return;
  const db = await openDatabase(indexPath, { readOnly: true });
  try {
    return read(db, workspace.rootPath);
  } finally {
    db.close();
  }
}

function hasCanvasBinding(db: SqliteDatabase, table: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'replay_canvas'").get(table)
  );
}

function canvasReplayReceiptScope(
  db: SqliteDatabase,
  workspace: ProjectWorkspace
): "canvas" | "peer" | undefined {
  if (!hasCanvasBinding(db, "completed_project_graph_history_replay")) return;
  const receipt = db
    .prepare(`SELECT json_extract(replay_canvas, '$.packageStorageIdentity') AS storage
    FROM completed_project_graph_history_replay WHERE project_root = ? AND project_created_at IS ?
    AND replay_canvas IS NOT NULL`)
    .get(workspace.rootPath, workspace.projectCreatedAt);
  if (receipt) return receipt.storage === workspace.packageStorageIdentity ? "canvas" : "peer";
}

export async function hasPeerCanvasReplayReceipt(workspace: ProjectWorkspace): Promise<boolean> {
  return (
    (await withHistoryAdmission(workspace, (db) => canvasReplayReceiptScope(db, workspace))) ===
    "peer"
  );
}

export async function assertCanvasReplayWriteAllowed(
  workspace: ProjectWorkspace,
  history?: CanvasOperationHistoryWrite
): Promise<void> {
  const projectIndex = projectIndexPath(workspace);
  const writeIndex = history?.indexPath;
  const separateIndex =
    writeIndex !== undefined &&
    (await canonicalFileTarget(writeIndex)) !== (await canonicalFileTarget(projectIndex));
  const checkIndex = (indexPath: string, changesHistory: boolean) =>
    withHistoryAdmission(
      workspace,
      (db, historyKey) => {
        const hasEditIntent = db
          .prepare(
            "SELECT 1 FROM pragma_table_info('pending_project_graph_edit') WHERE name = 'source_before'"
          )
          .get();
        if (
          hasEditIntent &&
          db
            .prepare(
              "SELECT 1 FROM pending_project_graph_edit WHERE project_root = ? AND source_before = 'canvas_package'"
            )
            .get(historyKey)
        ) {
          throw new CanvasReplayWriteConflict("edit");
        }
        const pending =
          hasCanvasBinding(db, "pending_project_graph_history_cleanup") &&
          db
            .prepare(
              `SELECT 1 FROM pending_project_graph_history_cleanup WHERE project_root = ? AND replay_canvas IS NOT NULL LIMIT 1`
            )
            .get(historyKey);
        if (pending || (!changesHistory && canvasReplayReceiptScope(db, workspace) === "canvas")) {
          throw new CanvasReplayWriteConflict();
        }
      },
      indexPath
    );
  await checkIndex(projectIndex, !separateIndex && history?.changesHistory === true);
  if (separateIndex) await checkIndex(writeIndex, history?.changesHistory === true);
}

export async function assertProjectGraphReplayAcknowledged(
  workspace: ProjectWorkspace
): Promise<void> {
  return withHistoryAdmission(workspace, (db, historyKey) => {
    const schema = db
      .prepare(`SELECT
      EXISTS (SELECT 1 FROM pragma_table_info('pending_project_graph_history_cleanup')
        WHERE name = 'replay_before') AS has_replay,
      EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table'
        AND name = 'completed_project_graph_history_replay') AS has_acknowledgement,
      EXISTS (SELECT 1 FROM sqlite_schema WHERE type = 'table'
        AND name = 'pending_project_graph_edit') AS has_edit`)
      .get();
    const pending =
      schema?.has_replay === 1 &&
      db
        .prepare(
          `SELECT 1 FROM pending_project_graph_history_cleanup
       WHERE project_root = ? AND replay_before IS NOT NULL LIMIT 1`
        )
        .get(historyKey);
    const acknowledgement =
      schema?.has_acknowledgement === 1 &&
      db
        .prepare("SELECT 1 FROM completed_project_graph_history_replay WHERE project_root = ?")
        .get(historyKey);
    const edit =
      schema?.has_edit === 1 &&
      db.prepare("SELECT 1 FROM pending_project_graph_edit WHERE project_root = ?").get(historyKey);
    if (edit) {
      throw Object.assign(
        new Error(
          "Project graph history has an interrupted edit. Recover it before changing the project graph or canvas storage."
        ),
        { code: "graph_version_conflict" }
      );
    }
    if (pending || acknowledgement) {
      throw Object.assign(
        new Error(
          "Project graph history has an interrupted undo or redo. Retry that history action before changing the project graph or canvas storage."
        ),
        { code: "graph_version_conflict" }
      );
    }
  });
}
