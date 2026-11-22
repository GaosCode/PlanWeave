import { loadProjectGraphForWorkspace } from "../../projectGraph/loadProjectGraph.js";
import type { ProjectWorkspace } from "../../types.js";
import { parsePlanGraphCommand } from "../commandSchema.js";
import { stableJson } from "../hash.js";
import type {
  ProjectGraphEdit,
  ProjectGraphEditRecovery,
  ProjectGraphEditSettlement
} from "../ports.js";
import {
  inverseForProjectGraphCommand,
  isProjectGraphCommand,
  projectGraphVersion
} from "../projectGraphTransition.js";
import { jsonString, stringColumn } from "./columns.js";
import type { SqliteDatabase } from "./connection.js";
import {
  discardReplayAcknowledgement,
  encodeOperationLogEntry,
  insertOperationLogEntry,
  operationHistoryTransaction,
  pendingProjectGraphEdit,
  requireOperationHistoryChanges,
  truncateRedoBranch
} from "./operationHistoryWrite.js";
import { activeHistory, redoOrder, undoOrder } from "./operationLogRows.js";
import { clearProjectionVersions } from "./projectionRows.js";

export const pendingProjectGraphEditConflict =
  "Project graph or operation history diverged from an interrupted project graph edit, or that edit must be recovered first.";

function identity(workspace: ProjectWorkspace): string {
  return jsonString([workspace.id, workspace.projectCreatedAt, workspace.projectFile]);
}

function cursorState(db: SqliteDatabase, root: string): string {
  const select = (order: string) =>
    db
      .prepare(`SELECT id, graph_version_before, graph_version_after,
      undone_at, workspace_ref_json, command_json, inverse_json, CAST(project_edge_restore_index AS TEXT) AS edge_index
      FROM operation_log WHERE ${activeHistory} AND ${order} LIMIT 1`)
      .get(root) ?? null;
  return jsonString([select(undoOrder), select(redoOrder)]);
}

function deleteIntent(db: SqliteDatabase, root: string): void {
  const deleted = db
    .prepare("DELETE FROM pending_project_graph_edit WHERE project_root = ?")
    .run(root);
  requireOperationHistoryChanges(deleted, 1, "clear the PlanGraph project edit intent");
}

function commandKey(command: ProjectGraphEdit["command"]): string {
  return stableJson(JSON.parse(jsonString(command)));
}

export function stageProjectGraphEdit(
  db: SqliteDatabase,
  workspace: ProjectWorkspace,
  edit: ProjectGraphEdit
): boolean {
  const root = workspace.rootPath;
  const entry = encodeOperationLogEntry(edit);
  return operationHistoryTransaction(db, () => {
    if (
      pendingProjectGraphEdit(db, root) ||
      db
        .prepare(
          "SELECT 1 FROM pending_project_graph_history_cleanup WHERE project_root = ? LIMIT 1"
        )
        .get(root)
    )
      return false;
    const inserted = db
      .prepare(`INSERT INTO pending_project_graph_edit
      (project_root, project_identity, source_before, cursor_state, command_key, workspace_ref_json,
       graph_version_before, graph_version_after, command_json, inverse_json, affected_json, project_edge_restore_index)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        root,
        identity(workspace),
        edit.sourceBefore,
        cursorState(db, root),
        commandKey(edit.command),
        entry.workspaceRefJson,
        entry.graphVersionBefore,
        entry.graphVersionAfter,
        entry.commandJson,
        entry.inverseJson,
        entry.affectedJson,
        entry.edgeRestoreIndex
      );
    requireOperationHistoryChanges(inserted, 1, "stage the PlanGraph project edit");
    return true;
  });
}

export async function settleProjectGraphEdit(
  db: SqliteDatabase,
  workspace: ProjectWorkspace,
  recovery?: ProjectGraphEditRecovery
): Promise<ProjectGraphEditSettlement | undefined> {
  const root = workspace.rootPath;
  if (!pendingProjectGraphEdit(db, root)) return;
  const loaded = await loadProjectGraphForWorkspace(workspace);
  const graphVersion = projectGraphVersion(loaded.manifest);
  return operationHistoryTransaction(db, () => {
    const pending = pendingProjectGraphEdit(db, root);
    if (!pending) return;
    const conflict = { kind: "conflict", graphVersion } as const;
    if (
      pending.project_identity !== identity(loaded.workspace) ||
      pending.cursor_state !== cursorState(db, root)
    )
      return conflict;
    if (pending.source_before === loaded.source && pending.graph_version_before === graphVersion) {
      deleteIntent(db, root);
      return;
    }
    if (
      loaded.source !== "project_graph" ||
      pending.graph_version_after !== graphVersion ||
      !recovery
    )
      return conflict;

    const commandJson = stringColumn(pending, "command_json");
    const command = parsePlanGraphCommand(JSON.parse(commandJson));
    const inverseJson = stringColumn(pending, "inverse_json");
    const edgeRestoreIndex = pending.project_edge_restore_index;
    if (
      !isProjectGraphCommand(command) ||
      pending.command_key !== commandKey(command) ||
      ("command" in recovery && pending.command_key !== commandKey(recovery.command)) ||
      stableJson(JSON.parse(inverseJson)) !== stableJson(inverseForProjectGraphCommand(command)) ||
      (edgeRestoreIndex !== null &&
        (typeof edgeRestoreIndex !== "number" ||
          !Number.isSafeInteger(edgeRestoreIndex) ||
          edgeRestoreIndex < 0))
    )
      return conflict;
    truncateRedoBranch(db, root);
    const operationId = insertOperationLogEntry(db, root, {
      workspaceRefJson: stringColumn(pending, "workspace_ref_json"),
      graphVersionBefore: stringColumn(pending, "graph_version_before"),
      graphVersionAfter: graphVersion,
      commandJson,
      inverseJson,
      affectedJson: stringColumn(pending, "affected_json"),
      edgeRestoreIndex
    });
    discardReplayAcknowledgement(db, root);
    clearProjectionVersions(db, loaded.workspace.workspaceRoot);
    deleteIntent(db, root);
    return { kind: "recorded", graphVersion, operationId };
  });
}
