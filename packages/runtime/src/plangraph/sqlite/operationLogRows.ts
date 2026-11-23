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

export function parseAffected(value: string): PlanGraphAffectedRefs {
  return parseJsonRecord(value, "affected_json") as PlanGraphAffectedRefs;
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

export async function operationLogEntry(
  row: Record<string, unknown>,
  workspace: ProjectWorkspace
): Promise<PlanGraphOperationLogEntry> {
  const command = operationLogCommand(row);
  const workspaceRef = await operationLogWorkspaceRef(row, workspace, command);
  return {
    ...operationLogReplay(row, workspaceRef, command),
    affected: parseAffected(stringColumn(row, "affected_json")),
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
  if (command.type === "updateTaskPrompt") {
    return `task:${command.taskId}`;
  }
  if (command.type === "updateBlockPrompt") {
    return `block:${command.blockRef}`;
  }
  if (
    command.type === "updateTaskFields" &&
    command.fields.promptMarkdown !== undefined &&
    command.fields.title === undefined &&
    command.fields.executor === undefined &&
    command.fields.acceptance === undefined
  ) {
    return `task:${command.taskId}`;
  }
  if (
    command.type === "updateBlockFields" &&
    command.fields.promptMarkdown !== undefined &&
    command.fields.title === undefined &&
    command.fields.executor === undefined &&
    command.fields.dependsOn === undefined &&
    command.fields.sharedResources === undefined &&
    command.fields.requiredCapabilities === undefined &&
    command.fields.reviewRequired === undefined &&
    command.fields.maxFeedbackCycles === undefined &&
    command.fields.reviewHook === undefined
  ) {
    return `block:${command.blockRef}`;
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
