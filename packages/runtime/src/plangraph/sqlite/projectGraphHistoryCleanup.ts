import { loadProjectGraphForWorkspace, type LoadedProjectGraph } from "../../projectGraph/index.js";
import type { ProjectWorkspace } from "../../types.js";
import { parsePlanGraphCommand } from "../commandSchema.js";
import type {
  ProjectGraphHistoryCleanup,
  ProjectGraphHistorySettlement,
  ProjectGraphHistorySettlementMode
} from "../ports.js";
import { isProjectGraphCommand, projectGraphVersion } from "../projectGraphTransition.js";
import { jsonString, nullableStringColumn, numberColumn, stringColumn } from "./columns.js";
import type { SqliteDatabase } from "./connection.js";
import {
  discardReplayAcknowledgement,
  operationHistoryTransaction,
  pendingProjectGraphEdit,
  requireOperationHistoryChanges
} from "./operationHistoryWrite.js";
import { activeHistory, redoOrder, undoOrder } from "./operationLogRows.js";
import { clearProjectionVersions } from "./projectionRows.js";

export const pendingProjectGraphHistoryConflict =
  "Project graph or operation history diverged from an interrupted project graph replay.";

type CompletedReplay = Extract<ProjectGraphHistorySettlement, { kind: "replayed" }>;

function pendingCleanup(db: SqliteDatabase, historyKey: string) {
  return db
    .prepare(
      `SELECT * FROM pending_project_graph_history_cleanup WHERE project_root = ?
     ORDER BY replay_before IS NULL LIMIT 1`
    )
    .get(historyKey);
}

function latestCursorId(db: SqliteDatabase, historyKey: string, direction: "undo" | "redo") {
  return (
    db
      .prepare(
        `SELECT id FROM operation_log WHERE ${activeHistory} AND ${direction === "undo" ? undoOrder : redoOrder} LIMIT 1`
      )
      .get(historyKey)?.id ?? null
  );
}

function replayOperation(db: SqliteDatabase, workspace: ProjectWorkspace, id: number) {
  return db
    .prepare(
      `SELECT inverse_json,
         json_array(?, ?, workspace_ref_json, graph_version_before, graph_version_after,
           command_json, inverse_json, undone_at, project_edge_restore_index) AS replay_state
     FROM operation_log WHERE ${activeHistory} AND id = ?`
    )
    .get(workspace.id, workspace.projectFile, workspace.rootPath, id);
}

function discardProjectGraphHistoryCleanup(db: SqliteDatabase, historyKey: string): void {
  db.prepare("DELETE FROM pending_project_graph_history_cleanup WHERE project_root = ?").run(
    historyKey
  );
}

function replayAcknowledgement(
  db: SqliteDatabase,
  historyKey: string,
  direction: CompletedReplay["direction"]
) {
  return db
    .prepare(
      "SELECT * FROM completed_project_graph_history_replay WHERE project_root = ? AND replay_direction = ?"
    )
    .get(historyKey, direction);
}

function saveReplayAcknowledgement(db: SqliteDatabase, replay: CompletedReplay): void {
  const { workspace, operationId, direction, graphVersion, command } = replay;
  const historyKey = workspace.rootPath;
  const operation = replayOperation(db, workspace, operationId);
  if (!operation) throw new Error(pendingProjectGraphHistoryConflict);
  db.prepare(
    `INSERT OR REPLACE INTO completed_project_graph_history_replay
     (project_root, project_created_at, operation_id, replay_direction, graph_version,
      command_json, operation_state, undo_cursor, redo_cursor)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    historyKey,
    workspace.projectCreatedAt,
    operationId,
    direction,
    graphVersion,
    jsonString(command),
    stringColumn(operation, "replay_state"),
    latestCursorId(db, historyKey, "undo"),
    latestCursorId(db, historyKey, "redo")
  );
}

function takeReplayAcknowledgement(
  db: SqliteDatabase,
  loaded: LoadedProjectGraph,
  graphVersion: string,
  direction: CompletedReplay["direction"]
): ProjectGraphHistorySettlement | undefined {
  const { workspace } = loaded;
  const historyKey = workspace.rootPath;
  const ack = replayAcknowledgement(db, historyKey, direction);
  if (!ack) return;
  const conflict = { kind: "conflict", graphVersion } as const;
  const operationId = numberColumn(ack, "operation_id");
  if (
    loaded.source !== "project_graph" ||
    ack.graph_version !== graphVersion ||
    ack.project_created_at !== workspace.projectCreatedAt ||
    replayOperation(db, workspace, operationId)?.replay_state !== ack.operation_state ||
    latestCursorId(db, historyKey, "undo") !== ack.undo_cursor ||
    latestCursorId(db, historyKey, "redo") !== ack.redo_cursor
  ) {
    return conflict;
  }
  const command = parsePlanGraphCommand(JSON.parse(stringColumn(ack, "command_json")));
  if (!isProjectGraphCommand(command)) return conflict;
  discardReplayAcknowledgement(db, historyKey);
  return { kind: "replayed", workspace, operationId, direction, graphVersion, command };
}

export function commitOperationHistoryChange<T>(
  db: SqliteDatabase,
  historyKey: string,
  write: () => T
): T {
  return operationHistoryTransaction(db, () => {
    if (
      pendingCleanup(db, historyKey)?.replay_before != null ||
      pendingProjectGraphEdit(db, historyKey)
    ) {
      throw new Error(pendingProjectGraphHistoryConflict);
    }
    const result = write();
    discardReplayAcknowledgement(db, historyKey);
    return result;
  });
}

export function clearOperationHistory(db: SqliteDatabase, historyKey: string): void {
  commitOperationHistoryChange(db, historyKey, () => {
    db.prepare("DELETE FROM operation_log WHERE project_root = ?").run(historyKey);
    discardProjectGraphHistoryCleanup(db, historyKey);
  });
}

export function stageProjectGraphHistoryCleanup(
  db: SqliteDatabase,
  workspace: ProjectWorkspace,
  cleanup: ProjectGraphHistoryCleanup
): boolean {
  const replay = cleanup.replay;
  return operationHistoryTransaction(db, () => {
    if (pendingCleanup(db, workspace.rootPath) || pendingProjectGraphEdit(db, workspace.rootPath))
      return false;
    const replayState = replay && replayOperation(db, workspace, replay.operationId);
    if (replay) {
      const direction = cleanup.changes.find(({ id }) => id === replay.operationId)?.replacement
        ?.replayDirection;
      if (
        !direction ||
        !replayState ||
        latestCursorId(db, workspace.rootPath, direction) !== replay.cursorId
      ) {
        return false;
      }
    }
    const insert = db.prepare(
      `INSERT INTO pending_project_graph_history_cleanup
       (project_root, operation_id, project_created_at, cleanup_after,
        entry_before, entry_after, undone_at, replacement_before, replacement_after, replacement_command, replay_direction,
        replay_before, replay_cursor_id, replay_operation_state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const change of cleanup.changes) {
      const selected = replay?.operationId === change.id ? replay : undefined;
      const inserted = insert.run(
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
        change.replacement?.replayDirection ?? null,
        selected?.graphVersionBefore ?? null,
        selected?.cursorId ?? null,
        selected && replayState ? stringColumn(replayState, "replay_state") : null
      );
      requireOperationHistoryChanges(inserted, 1, "stage the PlanGraph history cleanup");
    }
    if (replay && invalidCleanupEntry(db, workspace.rootPath)) {
      discardProjectGraphHistoryCleanup(db, workspace.rootPath);
      return false;
    }
    return true;
  });
}

function invalidCleanupEntry(db: SqliteDatabase, historyKey: string) {
  return db
    .prepare(
      `SELECT p.operation_id FROM pending_project_graph_history_cleanup AS p
     LEFT JOIN operation_log AS l ON l.project_root = p.project_root AND l.id = p.operation_id
     WHERE p.project_root = ? AND (l.id IS NULL OR l.graph_version_before <> p.entry_before
       OR l.graph_version_after <> p.entry_after OR l.undone_at IS NOT p.undone_at)
     LIMIT 1`
    )
    .get(historyKey);
}

export async function settleProjectGraphHistoryCleanup(
  db: SqliteDatabase,
  workspace: ProjectWorkspace,
  mode?: ProjectGraphHistorySettlementMode
): Promise<ProjectGraphHistorySettlement | undefined> {
  const historyKey = workspace.rootPath;
  const directionToAcknowledge = mode?.mode === "acknowledge" ? mode.direction : undefined;
  const initial = pendingCleanup(db, historyKey);
  if (mode?.mode === "legacy-only" && initial?.replay_before != null) return;
  if (
    !initial &&
    (!directionToAcknowledge || !replayAcknowledgement(db, historyKey, directionToAcknowledge))
  )
    return;

  const loaded = await loadProjectGraphForWorkspace(workspace);
  const graphVersion = projectGraphVersion(loaded.manifest);
  return operationHistoryTransaction(db, () => {
    const pending = pendingCleanup(db, historyKey);
    const acknowledgeCompleted = () =>
      directionToAcknowledge &&
      takeReplayAcknowledgement(db, loaded, graphVersion, directionToAcknowledge);
    if (!pending) return acknowledgeCompleted();
    if (mode?.mode === "legacy-only" && pending.replay_before != null) return;
    const sameWorkspace =
      loaded.source === "project_graph" &&
      nullableStringColumn(pending, "project_created_at") === loaded.workspace.projectCreatedAt;
    const committed = sameWorkspace && graphVersion === stringColumn(pending, "cleanup_after");
    const replayBefore = nullableStringColumn(pending, "replay_before");
    const invalidEntry = invalidCleanupEntry(db, historyKey);
    let settlement: CompletedReplay | undefined;
    if (replayBefore !== null) {
      const conflict = { kind: "conflict", graphVersion } as const;
      if (!sameWorkspace || (!committed && graphVersion !== replayBefore) || invalidEntry) {
        return conflict;
      }
      const direction = pending.replay_direction;
      if (direction !== "undo" && direction !== "redo") return conflict;
      const operationId = numberColumn(pending, "operation_id");
      const operation = replayOperation(db, loaded.workspace, operationId);
      if (
        !operation ||
        operation.replay_state !== pending.replay_operation_state ||
        latestCursorId(db, historyKey, direction) !== pending.replay_cursor_id
      ) {
        return conflict;
      }
      if (committed) {
        const command = parsePlanGraphCommand(
          JSON.parse(
            direction === "undo"
              ? stringColumn(operation, "inverse_json")
              : stringColumn(pending, "replacement_command")
          )
        );
        if (!isProjectGraphCommand(command)) return conflict;
        settlement = {
          kind: "replayed",
          direction,
          operationId,
          command,
          graphVersion,
          workspace: loaded.workspace
        };
      }
    }
    if (committed && !invalidEntry) {
      const [counts] = db
        .prepare(
          `SELECT COUNT(*) - COUNT(replacement_command) AS retired,
                COUNT(replacement_command) AS updated
         FROM pending_project_graph_history_cleanup WHERE project_root = ?`
        )
        .all(historyKey);
      const retired = db
        .prepare(
          `INSERT INTO retired_project_graph_history (operation_id)
           SELECT operation_id FROM pending_project_graph_history_cleanup
           WHERE project_root = ? AND replacement_command IS NULL`
        )
        .run(historyKey);
      requireOperationHistoryChanges(
        retired,
        numberColumn(counts, "retired"),
        "retire the PlanGraph operation history rows"
      );
      const updated = db
        .prepare(
          `UPDATE operation_log AS l
           SET graph_version_before = p.replacement_before,
               graph_version_after = p.replacement_after,
               command_json = CASE
                 WHEN p.replay_before IS NOT NULL AND l.graph_version_before = p.replacement_before
                   AND l.graph_version_after = p.replacement_after THEN l.command_json
                 ELSE p.replacement_command END,
               project_edge_restore_index = CASE
                 WHEN l.graph_version_before <> p.replacement_before
                   OR l.graph_version_after <> p.replacement_after THEN NULL
                 ELSE l.project_edge_restore_index END,
               undone_at = CASE p.replay_direction WHEN 'undo' THEN ? WHEN 'redo' THEN NULL ELSE l.undone_at END
           FROM pending_project_graph_history_cleanup AS p
           WHERE l.id = p.operation_id AND l.project_root = p.project_root
             AND p.project_root = ? AND p.replacement_command IS NOT NULL`
        )
        .run(new Date().toISOString(), historyKey);
      requireOperationHistoryChanges(
        updated,
        numberColumn(counts, "updated"),
        "update the PlanGraph operation history"
      );
      clearProjectionVersions(db, loaded.workspace.workspaceRoot);
      if (settlement && settlement.direction !== directionToAcknowledge) {
        saveReplayAcknowledgement(db, settlement);
      } else {
        discardReplayAcknowledgement(db, historyKey);
      }
    }
    discardProjectGraphHistoryCleanup(db, historyKey);
    if (settlement?.direction === directionToAcknowledge) return settlement;
    return acknowledgeCompleted();
  });
}
