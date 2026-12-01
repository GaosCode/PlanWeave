import type { PackageWorkspaceRef, ProjectWorkspace } from "../../types.js";
import type { PlanGraphCommand } from "../commands.js";
import { jsonString } from "./columns.js";
import type { SqliteDatabase } from "./connection.js";
import {
  insertOperationLogEntry,
  requireOperationHistoryChanges,
  truncateRedoBranch
} from "./operationHistoryWrite.js";
import {
  activeHistory,
  mergeAffectedRefs,
  parseAffected,
  promptHistoryTarget,
  sameWorkspaceRef,
  tryOperationLogCoalescingEntry,
  undoOrder,
  type OperationLogCoalescingEntry
} from "./operationLogRows.js";

export async function promptHistoryToCoalesce(
  db: SqliteDatabase,
  workspace: ProjectWorkspace,
  command: PlanGraphCommand,
  workspaceRef: PackageWorkspaceRef,
  sourceVersion: string
) {
  const target = promptHistoryTarget(command);
  if (!target) return;
  const row = db
    .prepare(`SELECT id, workspace_ref_json, created_at, command_json, affected_json, graph_version_after
    FROM operation_log WHERE ${activeHistory} AND ${undoOrder} LIMIT 1`)
    .get(workspace.rootPath);
  if (!row || row.graph_version_after !== sourceVersion) return;
  const latest = await tryOperationLogCoalescingEntry(row, workspace);
  if (
    latest &&
    promptHistoryTarget(latest.command) === target &&
    sameWorkspaceRef(latest.workspaceRef, workspaceRef)
  )
    return latest;
}

export function appendOperationOnCurrentBranch(
  db: SqliteDatabase,
  root: string,
  entry: Parameters<typeof insertOperationLogEntry>[2],
  latest?: OperationLogCoalescingEntry
) {
  truncateRedoBranch(db, root);
  if (!latest) return insertOperationLogEntry(db, root, entry);
  const updated = db
    .prepare(`UPDATE operation_log SET graph_version_after = ?, command_json = ?, affected_json = ?
    WHERE id = ? AND project_root = ? AND graph_version_after = ? AND undone_at IS NULL`)
    .run(
      entry.graphVersionAfter,
      entry.commandJson,
      jsonString(mergeAffectedRefs(latest.affected, parseAffected(entry.affectedJson))),
      latest.id,
      root,
      entry.graphVersionBefore
    );
  requireOperationHistoryChanges(updated, 1, "coalesce the PlanGraph operation history row");
  return latest.id;
}
