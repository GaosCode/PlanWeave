import { loadProjectGraphForWorkspace } from "../../projectGraph/index.js";
import type { ProjectWorkspace } from "../../types.js";
import type { ProjectGraphHistoryCleanup } from "../ports.js";
import { projectGraphVersion } from "../projectGraphTransition.js";
import { jsonString, nullableStringColumn, stringColumn } from "./columns.js";
import type { SqliteDatabase } from "./connection.js";
import { clearProjectionVersions } from "./projectionRows.js";

function discardProjectGraphHistoryCleanup(db: SqliteDatabase, historyKey: string): void {
  db.prepare("DELETE FROM pending_project_graph_history_cleanup WHERE project_root = ?").run(
    historyKey
  );
}

export function clearOperationHistory(db: SqliteDatabase, historyKey: string): void {
  transaction(db, () => {
    db.prepare("DELETE FROM operation_log WHERE project_root = ?").run(historyKey);
    discardProjectGraphHistoryCleanup(db, historyKey);
  });
}

function transaction(db: SqliteDatabase, write: () => void): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    write();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function stageProjectGraphHistoryCleanup(
  db: SqliteDatabase,
  workspace: ProjectWorkspace,
  cleanup: ProjectGraphHistoryCleanup
): void {
  transaction(db, () => {
    const insert = db.prepare(
      `INSERT INTO pending_project_graph_history_cleanup
       (project_root, operation_id, project_created_at, cleanup_after,
        entry_before, entry_after, undone_at, replacement_before, replacement_after, replacement_command, replay_direction)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const change of cleanup.changes) {
      insert.run(
        workspace.rootPath,
        change.id,
        workspace.projectCreatedAt,
        cleanup.graphVersionAfter,
        change.graphVersionBefore,
        change.graphVersionAfter,
        change.undoneAt,
        change.replacement?.graphVersionBefore ?? null,
        change.replacement?.graphVersionAfter ?? null,
        change.replacement ? jsonString(change.replacement.command) : null,
        change.replacement?.replayDirection ?? null
      );
    }
  });
}

export async function settleProjectGraphHistoryCleanup(
  db: SqliteDatabase,
  workspace: ProjectWorkspace
): Promise<void> {
  const historyKey = workspace.rootPath;
  const pending = db
    .prepare(
      "SELECT project_created_at, cleanup_after FROM pending_project_graph_history_cleanup WHERE project_root = ? LIMIT 1"
    )
    .get(historyKey);
  if (!pending) return;

  const loaded = await loadProjectGraphForWorkspace(workspace);
  const committed =
    loaded.source === "project_graph" &&
    nullableStringColumn(pending, "project_created_at") === loaded.workspace.projectCreatedAt &&
    projectGraphVersion(loaded.manifest) === stringColumn(pending, "cleanup_after");
  transaction(db, () => {
    if (committed) {
      const invalidEntry = db
        .prepare(
          `SELECT p.operation_id FROM pending_project_graph_history_cleanup AS p
         LEFT JOIN operation_log AS l ON l.project_root = p.project_root AND l.id = p.operation_id
         WHERE p.project_root = ? AND (l.id IS NULL OR l.graph_version_before <> p.entry_before
           OR l.graph_version_after <> p.entry_after OR l.undone_at IS NOT p.undone_at)
         LIMIT 1`
        )
        .get(historyKey);
      if (!invalidEntry) {
        db.prepare(
          `INSERT INTO retired_project_graph_history (operation_id)
           SELECT operation_id FROM pending_project_graph_history_cleanup
           WHERE project_root = ? AND replacement_command IS NULL`
        ).run(historyKey);
        db.prepare(
          `UPDATE operation_log AS l
           SET graph_version_before = p.replacement_before,
               graph_version_after = p.replacement_after,
               command_json = p.replacement_command,
               project_edge_restore_index = CASE
                 WHEN l.graph_version_before <> p.replacement_before
                   OR l.graph_version_after <> p.replacement_after THEN NULL
                 ELSE l.project_edge_restore_index END,
               undone_at = CASE p.replay_direction WHEN 'undo' THEN ? WHEN 'redo' THEN NULL ELSE l.undone_at END
           FROM pending_project_graph_history_cleanup AS p
           WHERE l.id = p.operation_id AND l.project_root = p.project_root
             AND p.project_root = ? AND p.replacement_command IS NOT NULL`
        ).run(new Date().toISOString(), historyKey);
        clearProjectionVersions(db, loaded.workspace.workspaceRoot);
      }
    }
    discardProjectGraphHistoryCleanup(db, historyKey);
  });
}
