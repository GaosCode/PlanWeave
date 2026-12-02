import { loadProjectGraphForWorkspace } from "../../projectGraph/index.js";
import type { ProjectWorkspace } from "../../types.js";
import { historyDatabasePath } from "./legacyLayoutSearch.js";
import { legacyCommittedFieldSource } from "../legacyFieldManifestVersion.js";
import { isCanvasGraphEditCommand, isCanvasGraphEditPair } from "../canvasGraphEdit.js";
import { commandForReplay } from "../commands.js";
import { parsePlanGraphCommand, parsePlanGraphCommandArrayOrSingle } from "../commandSchema.js";
import type { PlanGraph } from "../domain/types.js";
import type {
  ProjectGraphHistoryCleanup,
  ProjectGraphHistorySettlement,
  ProjectGraphHistorySettlementMode
} from "../ports.js";
import { isProjectGraphCommand, projectGraphVersion } from "../projectGraphTransition.js";
import { jsonString, nullableStringColumn, numberColumn, stringColumn } from "./columns.js";
import { finishPartialFieldWrite } from "./canvasPartialFieldWrite.js";
import { loadCanvasHistoryTarget } from "./canvasHistoryTarget.js";
import type { SqliteDatabase } from "./connection.js";
import { writeGraphIndex } from "./graphRows.js";
import {
  discardReplayAcknowledgement,
  operationHistoryTransaction,
  pendingProjectGraphEdit,
  requireOperationHistoryChanges
} from "./operationHistoryWrite.js";
import { activeHistory, parseAffected, redoOrder, undoOrder } from "./operationLogRows.js";
import { clearProjectionVersions } from "./projectionRows.js";

export const pendingProjectGraphHistoryConflict =
  "Project graph or operation history diverged from an interrupted project graph replay.";

type CompletedReplay = Extract<ProjectGraphHistorySettlement, { kind: "replayed" }>;
type ReplayTarget = {
  workspace: ProjectWorkspace;
  graphVersion: string;
  projectGraph: boolean;
  canvas?: { binding: string; graph: PlanGraph; projectGraphVersion?: string };
};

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

function replayOperation(
  db: SqliteDatabase,
  workspace: ProjectWorkspace,
  id: number,
  canvas = false
) {
  return db
    .prepare(
      `SELECT command_json, inverse_json, affected_json, source_manifest_text, graph_version_before, graph_version_after,
         json_array(?, ?, workspace_ref_json, graph_version_before, graph_version_after,
           command_json, inverse_json, undone_at, project_edge_restore_index${canvas ? ", affected_json" : ""}) || COALESCE(source_manifest_text, '') AS replay_state
     FROM operation_log WHERE ${activeHistory} AND id = ?`
    )
    .get(workspace.id, workspace.projectFile, workspace.rootPath, id);
}

function discardProjectGraphHistoryCleanup(db: SqliteDatabase, historyKey: string): void {
  db.prepare("DELETE FROM pending_project_graph_history_cleanup WHERE project_root = ?").run(
    historyKey
  );
  if (pendingCleanup(db, historyKey))
    throw new Error("SQLite did not clear the PlanGraph history intent.");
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

function saveReplayAcknowledgement(
  db: SqliteDatabase,
  replay: CompletedReplay,
  target: ReplayTarget
): void {
  const { workspace, operationId, direction, graphVersion, command } = replay;
  const historyKey = workspace.rootPath;
  const operation = replayOperation(db, workspace, operationId, !!target.canvas);
  if (!operation) throw new Error(pendingProjectGraphHistoryConflict);
  const inserted = db
    .prepare(
      `INSERT OR REPLACE INTO completed_project_graph_history_replay
     (project_root, project_created_at, operation_id, replay_direction, graph_version,
      command_json, operation_state, undo_cursor, redo_cursor, replay_canvas)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      historyKey,
      workspace.projectCreatedAt,
      operationId,
      direction,
      graphVersion,
      jsonString(command),
      stringColumn(operation, "replay_state"),
      latestCursorId(db, historyKey, "undo"),
      latestCursorId(db, historyKey, "redo"),
      target.canvas?.binding ?? null
    );
  requireOperationHistoryChanges(inserted, 1, "save the PlanGraph replay receipt");
}

function replayedHistory(
  target: ReplayTarget,
  operationId: number,
  direction: CompletedReplay["direction"],
  commandJson: string,
  operation: Record<string, unknown>
): CompletedReplay | undefined {
  const receipt = {
    kind: "replayed",
    workspace: target.workspace,
    graphVersion: target.graphVersion,
    operationId,
    direction
  } as const;
  if (!target.canvas) {
    const command = parsePlanGraphCommand(JSON.parse(commandJson));
    return isProjectGraphCommand(command) ? { ...receipt, command } : undefined;
  }
  const forward = parsePlanGraphCommand(JSON.parse(stringColumn(operation, "command_json")));
  const inverse = parsePlanGraphCommandArrayOrSingle(
    JSON.parse(stringColumn(operation, "inverse_json"))
  );
  if (!isCanvasGraphEditCommand(forward) || !isCanvasGraphEditPair(forward, inverse)) return;
  const primary = Array.isArray(inverse) ? inverse[0] : inverse;
  const undo = direction === "undo";
  return {
    ...receipt,
    command: commandForReplay(undo ? primary : forward),
    canvas: {
      inverse: undo
        ? commandForReplay(forward)
        : Array.isArray(inverse)
          ? inverse.map(commandForReplay)
          : commandForReplay(inverse),
      contentChanged: operation.graph_version_before !== operation.graph_version_after,
      packageFingerprint: target.canvas.graph.packageFingerprint,
      affected: parseAffected(stringColumn(operation, "affected_json"))
    }
  };
}

function replayBindingMatches(row: Record<string, unknown>, target: ReplayTarget): boolean {
  return (
    (target.projectGraph || target.canvas !== undefined) &&
    nullableStringColumn(row, "replay_canvas") === (target.canvas?.binding ?? null) &&
    nullableStringColumn(row, "project_created_at") === target.workspace.projectCreatedAt
  );
}

function replayConflict(target: ReplayTarget): ProjectGraphHistorySettlement {
  return {
    kind: "conflict",
    graphVersion: target.graphVersion,
    ...(target.canvas ? { canvas: true } : {})
  };
}

function takeReplayAcknowledgement(
  db: SqliteDatabase,
  target: ReplayTarget,
  direction: CompletedReplay["direction"]
): ProjectGraphHistorySettlement | undefined {
  const { workspace, graphVersion } = target;
  const historyKey = workspace.rootPath;
  const ack = replayAcknowledgement(db, historyKey, direction);
  if (!ack) return;
  const operationId = numberColumn(ack, "operation_id");
  const operation = replayOperation(db, workspace, operationId, !!target.canvas);
  if (
    !replayBindingMatches(ack, target) ||
    ack.graph_version !== graphVersion ||
    !operation ||
    operation.replay_state !== ack.operation_state ||
    latestCursorId(db, historyKey, "undo") !== ack.undo_cursor ||
    latestCursorId(db, historyKey, "redo") !== ack.redo_cursor
  ) {
    return replayConflict(target);
  }
  const replay = replayedHistory(
    target,
    operationId,
    direction,
    stringColumn(ack, "command_json"),
    operation
  );
  if (!replay || (target.canvas && jsonString(replay.command) !== ack.command_json))
    return replayConflict(target);
  discardReplayAcknowledgement(db, historyKey);
  return replay;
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
    assertCanvasHistoryClearSafe(db, historyKey);
    db.prepare("DELETE FROM operation_log WHERE project_root = ?").run(historyKey);
    discardProjectGraphHistoryCleanup(db, historyKey);
  });
}

export function assertCanvasHistoryClearSafe(db: SqliteDatabase, historyKey: string): void {
  if (
    pendingCleanup(db, historyKey)?.replay_canvas != null ||
    db
      .prepare(
        "SELECT 1 FROM completed_project_graph_history_replay WHERE project_root = ? AND replay_canvas IS NOT NULL"
      )
      .get(historyKey)
  ) {
    throw new Error("Retry the interrupted canvas replay before clearing operation history.");
  }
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
    const replayState =
      replay && replayOperation(db, workspace, replay.operationId, !!replay.canvasWorkspace);
    let peerCursor = null;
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
      if (replay.canvasWorkspace) {
        peerCursor = latestCursorId(db, workspace.rootPath, direction === "undo" ? "redo" : "undo");
      }
    }
    const insert = db.prepare(
      `INSERT INTO pending_project_graph_history_cleanup
       (project_root, operation_id, project_created_at, cleanup_after,
        entry_before, entry_after, undone_at, replacement_before, replacement_after, replacement_command, replay_direction,
        replay_before, replay_cursor_id, replay_operation_state, replay_canvas, replay_peer_cursor,
        replay_project_graph_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        selected && replayState ? stringColumn(replayState, "replay_state") : null,
        selected?.canvasWorkspace ? jsonString(selected.canvasWorkspace) : null,
        selected?.canvasWorkspace ? peerCursor : null,
        selected?.projectGraphVersion ?? null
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
  const record =
    initial ??
    (directionToAcknowledge && replayAcknowledgement(db, historyKey, directionToAcknowledge));
  if (!record) return;

  const canvasBinding = nullableStringColumn(record, "replay_canvas");
  if (canvasBinding !== null) {
    const target = await loadCanvasHistoryTarget(canvasBinding, workspace);
    if (!target)
      return {
        kind: "conflict",
        graphVersion: stringColumn(record, initial ? "replay_before" : "graph_version"),
        canvas: true
      };
    const { graph } = target;
    const proofVersion = initial && nullableStringColumn(initial, "replay_project_graph_version");
    const project = proofVersion ? await loadProjectGraphForWorkspace(workspace) : undefined;
    const replayTarget: ReplayTarget = {
      workspace: target.workspace,
      graphVersion: graph.graphVersion,
      projectGraph: false,
      canvas: {
        binding: canvasBinding,
        graph,
        projectGraphVersion:
          project?.source === "project_graph" ? projectGraphVersion(project.manifest) : undefined
      }
    };
    if (
      initial &&
      initial.entry_before !== initial.replacement_before &&
      [initial.cleanup_after, initial.replay_before].includes(graph.graphVersion)
    ) {
      const operation = replayOperation(db, workspace, numberColumn(initial, "operation_id"), true);
      if (!operation) return replayConflict(replayTarget);
      const source = await legacyCommittedFieldSource(
        target,
        {
          id: numberColumn(initial, "operation_id"),
          command: parsePlanGraphCommand(JSON.parse(stringColumn(operation, "command_json"))),
          inverse: parsePlanGraphCommandArrayOrSingle(
            JSON.parse(stringColumn(operation, "inverse_json"))
          ),
          graphVersionBefore: stringColumn(operation, "graph_version_before"),
          graphVersionAfter: stringColumn(operation, "graph_version_after"),
          sourceManifestText: nullableStringColumn(operation, "source_manifest_text") ?? undefined
        },
        graph.graphVersion === initial.entry_after ? "undo" : "redo",
        historyDatabasePath(db)
      );
      if (!source || source !== initial.replacement_before) return replayConflict(replayTarget);
    }
    if (
      initial &&
      directionToAcknowledge &&
      initial.replay_direction === directionToAcknowledge &&
      initial.replay_before !== graph.graphVersion &&
      initial.cleanup_after !== graph.graphVersion
    ) {
      const operation = admittedReplayOperation(db, replayTarget, initial, directionToAcknowledge);
      if (!operation) return replayConflict(replayTarget);
      const command = parsePlanGraphCommand(JSON.parse(stringColumn(operation, "command_json")));
      const inverse = parsePlanGraphCommandArrayOrSingle(
        JSON.parse(stringColumn(operation, "inverse_json"))
      );
      const completed = await finishPartialFieldWrite(
        db,
        target.workspace,
        {
          binding: canvasBinding,
          command,
          inverse,
          sourceManifestText: nullableStringColumn(operation, "source_manifest_text") ?? undefined,
          direction: directionToAcknowledge,
          source: stringColumn(initial, "replay_before"),
          target: stringColumn(initial, "cleanup_after"),
          projectVersion: proofVersion ?? undefined
        },
        () => {
          const pending = pendingCleanup(db, historyKey);
          return (
            pending !== undefined &&
            jsonString(pending) === jsonString(initial) &&
            replayBindingMatches(pending, replayTarget) &&
            !invalidCleanupEntry(db, historyKey) &&
            admittedReplayOperation(db, replayTarget, pending, directionToAcknowledge) !== undefined
          );
        }
      );
      return completed
        ? settleProjectGraphHistoryCleanup(db, workspace, mode)
        : replayConflict(replayTarget);
    }
    return settleReplayTarget(db, replayTarget, mode);
  }
  const loaded = await loadProjectGraphForWorkspace(workspace);
  return settleReplayTarget(
    db,
    {
      workspace: loaded.workspace,
      graphVersion: projectGraphVersion(loaded.manifest),
      projectGraph: loaded.source === "project_graph"
    },
    mode
  );
}

function admittedReplayOperation(
  db: SqliteDatabase,
  target: ReplayTarget,
  pending: Record<string, unknown>,
  direction: "undo" | "redo"
) {
  const { canvas, workspace } = target;
  const historyKey = workspace.rootPath;
  const proofVersion = nullableStringColumn(pending, "replay_project_graph_version");
  if (proofVersion !== null && proofVersion !== canvas?.projectGraphVersion) return;
  const operationId = numberColumn(pending, "operation_id");
  const operation = replayOperation(db, workspace, operationId, !!canvas);
  if (
    !operation ||
    operation.replay_state !== pending.replay_operation_state ||
    latestCursorId(db, historyKey, direction) !== pending.replay_cursor_id ||
    (canvas &&
      (latestCursorId(db, historyKey, direction === "undo" ? "redo" : "undo") !==
        pending.replay_peer_cursor ||
        pending.replay_before !==
          (direction === "undo" ? pending.entry_after : pending.replacement_before) ||
        pending.cleanup_after !==
          (direction === "undo" ? pending.replacement_before : pending.entry_after) ||
        jsonString(
          parsePlanGraphCommand(JSON.parse(stringColumn(pending, "replacement_command")))
        ) !==
          jsonString(parsePlanGraphCommand(JSON.parse(stringColumn(operation, "command_json"))))))
  ) {
    return;
  }
  return operation;
}

function settleReplayTarget(
  db: SqliteDatabase,
  target: ReplayTarget,
  mode?: ProjectGraphHistorySettlementMode
): ProjectGraphHistorySettlement | undefined {
  const { workspace, graphVersion, canvas } = target;
  const historyKey = workspace.rootPath;
  const directionToAcknowledge = mode?.mode === "acknowledge" ? mode.direction : undefined;
  return operationHistoryTransaction(db, () => {
    const pending = pendingCleanup(db, historyKey);
    const acknowledgeCompleted = () =>
      directionToAcknowledge && takeReplayAcknowledgement(db, target, directionToAcknowledge);
    if (!pending) return acknowledgeCompleted();
    if (mode?.mode === "legacy-only" && pending.replay_before != null) return;
    const sameWorkspace = replayBindingMatches(pending, target);
    const committed = sameWorkspace && graphVersion === stringColumn(pending, "cleanup_after");
    const replayBefore = nullableStringColumn(pending, "replay_before");
    const invalidEntry = invalidCleanupEntry(db, historyKey);
    let settlement: CompletedReplay | undefined;
    if (replayBefore !== null) {
      const conflict = replayConflict(target);
      if (!sameWorkspace || (!committed && graphVersion !== replayBefore) || invalidEntry) {
        return conflict;
      }
      const direction = pending.replay_direction;
      if (direction !== "undo" && direction !== "redo") return conflict;
      const operation = admittedReplayOperation(db, target, pending, direction);
      if (!operation) return conflict;
      const operationId = numberColumn(pending, "operation_id");
      if (committed) {
        settlement = replayedHistory(
          target,
          operationId,
          direction,
          direction === "undo"
            ? stringColumn(operation, "inverse_json")
            : stringColumn(pending, "replacement_command"),
          operation
        );
        if (!settlement) return conflict;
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
      if (canvas) writeGraphIndex(db, workspace.workspaceRoot, canvas.graph);
      clearProjectionVersions(db, workspace.workspaceRoot);
      if (settlement && settlement.direction !== directionToAcknowledge) {
        saveReplayAcknowledgement(db, settlement, target);
      } else {
        discardReplayAcknowledgement(db, historyKey);
      }
    }
    discardProjectGraphHistoryCleanup(db, historyKey);
    if (settlement && (!directionToAcknowledge || settlement.direction === directionToAcknowledge))
      return settlement;
    return acknowledgeCompleted();
  });
}
