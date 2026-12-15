import { type LayoutChange, layoutChangeSchema } from "../../desktop/layoutPublication.js";
import { isCanvasDependencyReplayCommand } from "../canvasDependencyReplay.js";
import { canvasFieldEdit, canvasFieldEditRef, editedFieldNames } from "../canvasPromptEdit.js";
import { stableJson } from "../hash.js";
import {
  parsePlanGraphCommand,
  parsePlanGraphCommandArrayOrSingle,
  PlanGraphOperationLogParseError,
  planGraphCommandIssueSummary
} from "../commandSchema.js";
import type { PlanGraphAffectedRefs, PlanGraphCommand } from "../commands.js";
import type { PlanGraphOperationLogEntry, ProjectGraphHistoryEntry } from "../ports.js";
import { isProjectGraphCommand } from "../projectGraphTransition.js";
import type { PackageWorkspaceRef, ProjectWorkspace } from "../../types.js";
import { operationLogBelongsToPeerCanvas, operationLogWorkspaceRef } from "./workspaceRef.js";
import { nullableStringColumn, numberColumn, parseJsonRecord, stringColumn } from "./columns.js";

export const activeHistory = `operation_log.project_root = ? AND NOT EXISTS (
  SELECT 1 FROM retired_project_graph_history WHERE operation_id = operation_log.id
)`;
export const undoOrder = "undone_at IS NULL ORDER BY id DESC";
export const redoOrder = "undone_at IS NOT NULL ORDER BY undone_at DESC, id ASC";

export type OperationLogCoalescingEntry = {
  id: number;
  workspaceRef: PackageWorkspaceRef;
  command: PlanGraphCommand;
  affected: PlanGraphAffectedRefs;
};

function affectedRecord(value: string) {
  return parseJsonRecord(value, "affected_json") as PlanGraphAffectedRefs & {
    layoutChange?: unknown;
  };
}

export function parseAffected(value: string): PlanGraphAffectedRefs {
  const { layoutChange: _, ...affected } = affectedRecord(value);
  return affected;
}

function operationLogJson(
  row: Record<string, unknown>,
  fieldName: "command_json" | "inverse_json"
): unknown {
  const operationId = numberColumn(row, "id");
  try {
    return JSON.parse(stringColumn(row, fieldName));
  } catch (error) {
    throw new PlanGraphOperationLogParseError({
      operationId,
      fieldName,
      issueSummary: planGraphCommandIssueSummary(error)
    });
  }
}

function operationLogCommand(row: Record<string, unknown>): PlanGraphCommand {
  const operationId = numberColumn(row, "id");
  try {
    return parsePlanGraphCommand(operationLogJson(row, "command_json"));
  } catch (error) {
    if (error instanceof PlanGraphOperationLogParseError) {
      throw error;
    }
    throw new PlanGraphOperationLogParseError({
      operationId,
      fieldName: "command_json",
      issueSummary: planGraphCommandIssueSummary(error)
    });
  }
}

function operationLogInverse(row: Record<string, unknown>): PlanGraphCommand | PlanGraphCommand[] {
  const operationId = numberColumn(row, "id");
  try {
    return parsePlanGraphCommandArrayOrSingle(operationLogJson(row, "inverse_json"));
  } catch (error) {
    if (error instanceof PlanGraphOperationLogParseError) {
      throw error;
    }
    throw new PlanGraphOperationLogParseError({
      operationId,
      fieldName: "inverse_json",
      issueSummary: planGraphCommandIssueSummary(error)
    });
  }
}

function validLayoutChange(command: PlanGraphCommand, change: LayoutChange) {
  if (isCanvasDependencyReplayCommand(command)) return true;
  if (!change.before?.length) return false;
  if (command.type === "removeTask")
    return (
      change.after.length === 0 &&
      change.before.every((node) => node.nodeId === command.taskId) &&
      stableJson(change.before[0]) === stableJson(command.layoutNode)
    );
  if (command.type !== "addTask") return false;
  return (
    change.before.every((node) => node.nodeId === command.snapshot.task.id) &&
    stableJson(change.after) ===
      stableJson(command.snapshot.layoutNode ? [command.snapshot.layoutNode] : [])
  );
}

export async function operationLogEntry(
  row: Record<string, unknown>,
  workspace: ProjectWorkspace
): Promise<PlanGraphOperationLogEntry> {
  const command = operationLogCommand(row);
  const workspaceRef = await operationLogWorkspaceRef(row, workspace, command);
  const { layoutChange, ...affected } = affectedRecord(stringColumn(row, "affected_json"));
  const decoded = layoutChangeSchema.optional().safeParse(layoutChange);
  if (!decoded.success || (decoded.data && !validLayoutChange(command, decoded.data)))
    throw new PlanGraphOperationLogParseError({
      operationId: numberColumn(row, "id"),
      fieldName: "affected_json",
      issueSummary: "Invalid layout change for this operation."
    });
  return {
    ...operationLogReplay(row, workspaceRef, command),
    ...(decoded.data && { layoutChange: decoded.data }),
    affected,
    createdAt: stringColumn(row, "created_at")
  };
}

export async function projectOperationLogEntry(
  row: Record<string, unknown>,
  workspace: ProjectWorkspace
): Promise<ProjectGraphHistoryEntry | null> {
  const command = operationLogCommand(row);
  if (!isProjectGraphCommand(command)) return null;
  return operationLogReplay(row, await operationLogWorkspaceRef(row, workspace, command), command);
}

export async function canvasOperationLogVersions(
  row: Record<string, unknown>,
  workspace: ProjectWorkspace
): Promise<Pick<PlanGraphOperationLogEntry, "graphVersionBefore" | "graphVersionAfter"> | null> {
  let command: PlanGraphCommand;
  try {
    command = operationLogCommand(row);
  } catch (error) {
    if (
      error instanceof PlanGraphOperationLogParseError &&
      (await operationLogBelongsToPeerCanvas(row, workspace))
    ) {
      return null;
    }
    throw error;
  }
  if (isProjectGraphCommand(command)) return null;
  const workspaceRef = await operationLogWorkspaceRef(row, workspace, command, "canvas");
  if (!workspaceRef || !sameWorkspaceRef(workspaceRef, workspace)) return null;
  return operationLogReplay(row, workspaceRef, command);
}

function projectEdgeRestoreIndex(
  row: Record<string, unknown>,
  command: PlanGraphCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[]
): number | undefined {
  const value = row.project_edge_restore_index;
  if (value === null || value === undefined) return;
  const isEdgeRemoval =
    !Array.isArray(inverse) &&
    ((command.type === "removeCanvasDependency" && inverse.type === "addCanvasDependency") ||
      (command.type === "removeCrossTaskDependency" && inverse.type === "addCrossTaskDependency"));
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || !isEdgeRemoval) {
    throw new PlanGraphOperationLogParseError({
      operationId: numberColumn(row, "id"),
      fieldName: "project_edge_restore_index",
      issueSummary: "Expected a nonnegative safe integer for the corresponding project edge removal"
    });
  }
  return value;
}

function operationLogReplay(
  row: Record<string, unknown>,
  workspaceRef: PackageWorkspaceRef,
  command: PlanGraphCommand
): ProjectGraphHistoryEntry {
  const inverse = operationLogInverse(row);
  const edgeRestoreIndex = projectEdgeRestoreIndex(row, command, inverse);
  return {
    id: numberColumn(row, "id"),
    workspaceRef,
    graphVersionBefore: stringColumn(row, "graph_version_before"),
    graphVersionAfter: stringColumn(row, "graph_version_after"),
    command,
    inverse,
    undoneAt: nullableStringColumn(row, "undone_at"),
    ...(typeof row.source_manifest_text === "string" && {
      sourceManifestText: row.source_manifest_text
    }),
    ...(edgeRestoreIndex === undefined ? {} : { edgeRestoreIndex })
  };
}

async function operationLogCoalescingEntry(
  row: Record<string, unknown>,
  workspace: ProjectWorkspace
): Promise<OperationLogCoalescingEntry> {
  const command = operationLogCommand(row);
  return {
    id: numberColumn(row, "id"),
    workspaceRef: await operationLogWorkspaceRef(row, workspace, command),
    command,
    affected: parseAffected(stringColumn(row, "affected_json"))
  };
}

export async function tryOperationLogCoalescingEntry(
  row: Record<string, unknown>,
  workspace: ProjectWorkspace
): Promise<OperationLogCoalescingEntry | null> {
  try {
    return await operationLogCoalescingEntry(row, workspace);
  } catch {
    return null;
  }
}

export function promptHistoryTarget(command: PlanGraphCommand): string | null {
  const edit = canvasFieldEdit(command);
  if (edit?.fields.promptMarkdown !== undefined && editedFieldNames(edit).length === 1) {
    return (edit.type === "updateTaskFields" ? "task:" : "block:") + canvasFieldEditRef(edit);
  }
  return null;
}

export function mergeAffectedRefs(
  left: PlanGraphAffectedRefs,
  right: PlanGraphAffectedRefs
): PlanGraphAffectedRefs {
  return {
    canvases: [...new Set([...left.canvases, ...right.canvases])],
    tasks: [...new Set([...left.tasks, ...right.tasks])],
    blocks: [...new Set([...left.blocks, ...right.blocks])],
    prompts: [...new Set([...left.prompts, ...right.prompts])],
    packageFiles: [...new Set([...left.packageFiles, ...right.packageFiles])]
  };
}

export function sameWorkspaceRef(left: PackageWorkspaceRef, right: PackageWorkspaceRef): boolean {
  if (typeof left === "string" || typeof right === "string") return left === right;
  const { resultsStorageIdentity: _leftResults, ...leftContent } = left;
  const { resultsStorageIdentity: _rightResults, ...rightContent } = right;
  return stableJson(leftContent) === stableJson(rightContent);
}
