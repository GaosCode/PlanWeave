import { assertWorkspaceWriteAuthority } from "../../fs/workspaceWriteAuthority.js";
import type { PlanGraphOperationLogAppend } from "../ports.js";
import { jsonString } from "./columns.js";
import type { SqliteDatabase, SqliteRunResult } from "./connection.js";

export function operationHistoryTransaction<T>(db: SqliteDatabase, write: () => T): T {
  assertWorkspaceWriteAuthority();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = write();
    assertWorkspaceWriteAuthority();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function requireOperationHistoryChanges(
  result: SqliteRunResult,
  expected: number,
  action: string
): void {
  if (Number(result.changes) !== expected) throw new Error(`SQLite did not ${action}.`);
}

export function pendingProjectGraphEdit(db: SqliteDatabase, historyKey: string) {
  return db
    .prepare("SELECT * FROM pending_project_graph_edit WHERE project_root = ?")
    .get(historyKey);
}

export function discardReplayAcknowledgement(db: SqliteDatabase, historyKey: string): void {
  db.prepare("DELETE FROM completed_project_graph_history_replay WHERE project_root = ?").run(
    historyKey
  );
  if (
    db
      .prepare("SELECT 1 FROM completed_project_graph_history_replay WHERE project_root = ?")
      .get(historyKey)
  ) {
    throw new Error("SQLite did not clear the PlanGraph replay receipt.");
  }
}

export function truncateRedoBranch(db: SqliteDatabase, historyKey: string): void {
  const redoRows = "FROM operation_log WHERE project_root = ? AND undone_at IS NOT NULL";
  db.prepare(`DELETE ${redoRows}`).run(historyKey);
  if (db.prepare(`SELECT 1 ${redoRows} LIMIT 1`).get(historyKey)) {
    throw new Error("SQLite did not truncate the PlanGraph redo branch.");
  }
}

export function encodeOperationLogEntry(entry: PlanGraphOperationLogAppend) {
  return {
    workspaceRefJson: jsonString(entry.workspaceRef),
    graphVersionBefore: entry.graphVersionBefore,
    graphVersionAfter: entry.graphVersionAfter,
    commandJson: jsonString(entry.command),
    inverseJson: jsonString(entry.inverse),
    affectedJson: jsonString(entry.affected),
    sourceManifestText: entry.sourceManifestText ?? null,
    edgeRestoreIndex: entry.edgeRestoreIndex ?? null
  };
}

export function insertOperationLogEntry(
  db: SqliteDatabase,
  historyKey: string,
  entry: ReturnType<typeof encodeOperationLogEntry>
): number {
  const result = db
    .prepare(`INSERT INTO operation_log
    (project_root, workspace_ref_json, graph_version_before, graph_version_after, command_json,
     inverse_json, affected_json, created_at, project_edge_restore_index, source_manifest_text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(
      historyKey,
      entry.workspaceRefJson,
      entry.graphVersionBefore,
      entry.graphVersionAfter,
      entry.commandJson,
      entry.inverseJson,
      entry.affectedJson,
      new Date().toISOString(),
      entry.edgeRestoreIndex,
      entry.sourceManifestText
    );
  requireOperationHistoryChanges(result, 1, "insert a PlanGraph operation history row");
  const id = Number(result.lastInsertRowid);
  if (
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    !db
      .prepare(
        "SELECT 1 FROM operation_log WHERE id = ? AND project_root = ? AND undone_at IS NULL"
      )
      .get(id, historyKey)
  ) {
    throw new Error("The inserted PlanGraph operation history row does not have a valid undo ID.");
  }
  return id;
}
