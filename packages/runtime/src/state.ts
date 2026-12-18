import { withImportTransactionReadAdmission } from "./package/importTransactionLock.js";
import { mkdir } from "node:fs/promises";
import { assertNoPendingImportTransactionWrite } from "./package/importTransaction.js";
import { withPackageFileConsistency } from "./package/packageFileConsistency.js";
import { dirname } from "node:path";
import { optionalStat } from "./fs/optionalFile.js";
import { compileTaskGraph } from "./graph/compileTaskGraph.js";
import { requireMapValue } from "./graph/requireMapValue.js";
import { readJsonFile, writeJsonFile } from "./json.js";
import { runtimeStateSchema } from "./schema/runtimeState.js";
import {
  assertRemoteBlockOwnershipInvariant,
  remoteOperationReceiptMatchesBlockType
} from "./taskManager/remoteOwnershipTransitions.js";
import {
  blockDependenciesCompleted,
  isActiveFeedbackStatus,
  requiredImplementationRefs,
  requiredReviewRefs
} from "./taskManager/selectors.js";
import type {
  BlockState,
  BlockStatus,
  CompiledExecutionGraph,
  PlanPackageManifest,
  RuntimeState,
  TaskStatus
} from "./types.js";

export function createEmptyState(): RuntimeState {
  return {
    currentRefs: [],
    currentFeedbackId: null,
    currentReviewBlockRef: null,
    tasks: {},
    blocks: {},
    feedback: {}
  };
}

export async function readState(stateFile: string): Promise<RuntimeState> {
  if (!(await optionalStat(stateFile))) {
    return createEmptyState();
  }
  const raw = await readJsonFile<unknown>(stateFile);
  const parsed = runtimeStateSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(
      `Runtime state at ${stateFile} is invalid: ${details}. Run \`planweave doctor\` to inspect, or restore the file.`
    );
  }
  return parsed.data;
}

export async function writeState(stateFile: string, state: RuntimeState): Promise<void> {
  await withPackageFileConsistency([stateFile], async () => {
    return withImportTransactionReadAdmission([dirname(stateFile)], [stateFile], async () => {
      await assertNoPendingImportTransactionWrite({
        workspaceRoot: dirname(stateFile),
        target: stateFile
      });
      await mkdir(dirname(stateFile), { recursive: true });
      await writeJsonFile(stateFile, state);
    });
  });
}

function initialBlockStatus(
  ref: string,
  graph: CompiledExecutionGraph,
  state: RuntimeState
): BlockStatus {
  const taskId = requireMapValue(graph.blockTaskByRef, ref, "blockTaskByRef");
  if (requireMapValue(graph.taskDependenciesByTask, taskId, "taskDependenciesByTask").length > 0) {
    return "planned";
  }
  const dependencies = requireMapValue(graph.blockDependenciesByRef, ref, "blockDependenciesByRef");
  return dependencies.every((dependency) => state.blocks[dependency]?.status === "completed")
    ? "ready"
    : "planned";
}

function hasStartedBlock(block: BlockState): boolean {
  return block.status !== "planned" && block.status !== "ready";
}

function aggregateTaskStatus(
  taskId: string,
  graph: CompiledExecutionGraph,
  state: RuntimeState
): TaskStatus {
  const refs = requireMapValue(graph.blocksByTask, taskId, "blocksByTask");
  if (
    state.tasks[taskId].openFeedbackCount > 0 ||
    refs.some((ref) => state.blocks[ref].status === "in_progress")
  ) {
    return "in_progress";
  }
  const complete =
    requiredImplementationRefs(graph, taskId).every(
      (ref) => state.blocks[ref].status === "completed"
    ) &&
    requiredReviewRefs(graph, taskId).every(
      (ref) => state.blocks[ref].completionReason === "passed"
    );
  if (complete) {
    return "implemented";
  }
  return refs.some((ref) => hasStartedBlock(state.blocks[ref])) ? "in_progress" : "ready";
}

function propagateTaskStatuses(graph: CompiledExecutionGraph, state: RuntimeState): void {
  const remaining = new Map<string, number>();
  const queue: string[] = [];
  for (const [taskId, dependencies] of graph.taskDependenciesByTask) {
    remaining.set(taskId, dependencies.length);
    if (dependencies.length === 0) {
      queue.push(taskId);
    }
  }

  for (let head = 0; head < queue.length; head += 1) {
    const taskId = queue[head];
    const task = state.tasks[taskId];
    for (const ref of requireMapValue(graph.blocksByTask, taskId, "blocksByTask")) {
      const blockState = state.blocks[ref];
      if (blockState.status !== "planned") {
        continue;
      }
      if (
        task.openFeedbackCount > 0 &&
        requireMapValue(graph.blocksByRef, ref, "blocksByRef").type === "review"
      ) {
        continue;
      }
      if (blockDependenciesCompleted(graph, state, ref)) {
        state.blocks[ref] = { ...blockState, status: "ready" };
      }
    }
    task.status = aggregateTaskStatus(taskId, graph, state);
    if (task.status !== "implemented") {
      continue;
    }
    for (const dependent of requireMapValue(
      graph.taskDependentsByTask,
      taskId,
      "taskDependentsByTask"
    )) {
      const count = requireMapValue(remaining, dependent, "remaining") - 1;
      remaining.set(dependent, count);
      if (count === 0) {
        queue.push(dependent);
      }
    }
  }
}

/**
 * Reconcile a schema-validated RuntimeState to the current package graph.
 *
 * Callers must pass trusted state only (`readState` output or `createEmptyState()`).
 * This function does not re-validate JSON shapes; it only repairs manifest drift:
 * - prune current/review/feedback refs that left the package
 * - drop block/task records not in the manifest (by rebuilding from the graph)
 * - seed missing blocks and re-derive planned/ready status and task aggregates
 */
export function ensureStateForManifest(
  manifest: PlanPackageManifest,
  state: RuntimeState
): RuntimeState {
  const graph = compileTaskGraph(manifest);
  const validBlockRefs = new Set(graph.blockRefsInManifestOrder);
  const terminalReceiptTypeDriftRefs = new Set<string>();

  for (const [ref, blockState] of Object.entries(state.blocks)) {
    const block = graph.blocksByRef.get(ref);
    if (blockState.remoteOperationReceipt && block) {
      if (!remoteOperationReceiptMatchesBlockType(blockState.remoteOperationReceipt, block.type)) {
        terminalReceiptTypeDriftRefs.add(ref);
      }
    }
    if (!blockState.remoteOwnership) {
      continue;
    }
    if (!block) {
      throw new Error(
        `Remote-owned block '${ref}' no longer exists in the manifest. Run \`planweave doctor\` before reconciling state.`
      );
    }
    assertRemoteBlockOwnershipInvariant({ blockType: block.type, blockState });
  }

  // Manifest-drift: drop current refs that no longer exist in the package graph.
  const currentRefs = state.currentRefs.filter(
    (ref) => validBlockRefs.has(ref) && !terminalReceiptTypeDriftRefs.has(ref)
  );

  const tasks: RuntimeState["tasks"] = {};
  for (const taskId of graph.taskNodesInManifestOrder) {
    tasks[taskId] = { status: "planned", openFeedbackCount: 0 };
  }

  // Manifest-drift: keep only feedback whose source review block still exists.
  const feedback: RuntimeState["feedback"] = {};
  for (const [feedbackId, feedbackState] of Object.entries(state.feedback)) {
    const sourceRef = feedbackState.sourceReviewBlockRef;
    if (!validBlockRefs.has(sourceRef)) {
      continue;
    }
    feedback[feedbackId] = feedbackState;
    if (isActiveFeedbackStatus(feedbackState.status)) {
      const taskId = requireMapValue(graph.blockTaskByRef, sourceRef, "blockTaskByRef");
      tasks[taskId].openFeedbackCount += 1;
    }
  }

  const currentFeedback =
    state.currentFeedbackId !== null ? feedback[state.currentFeedbackId] : undefined;
  // Drop pointer when the feedback envelope was pruned or is no longer active work.
  const currentFeedbackId = isActiveFeedbackStatus(currentFeedback?.status)
    ? state.currentFeedbackId
    : null;

  // Manifest-drift: drop review pointer when the review block left the package.
  const currentReviewBlockRef =
    state.currentReviewBlockRef !== null && validBlockRefs.has(state.currentReviewBlockRef)
      ? state.currentReviewBlockRef
      : null;

  const next: RuntimeState = {
    currentRefs,
    currentFeedbackId,
    currentReviewBlockRef,
    tasks,
    blocks: {},
    feedback,
    ...(state.lastResetReceipt ? { lastResetReceipt: state.lastResetReceipt } : {})
  };

  return deriveRuntimeProgress(graph, next, state.blocks, terminalReceiptTypeDriftRefs);
}

export function deriveRuntimeProgress(
  graph: CompiledExecutionGraph,
  next: RuntimeState,
  blocks: RuntimeState["blocks"],
  terminalReceiptTypeDriftRefs?: ReadonlySet<string>
): RuntimeState {
  for (const ref of graph.blockRefsInManifestOrder) {
    // Missing key = block newly added to the manifest (seed defaults).
    const existing = terminalReceiptTypeDriftRefs?.has(ref) ? undefined : blocks[ref];
    const block = existing ?? { status: "planned", lastRunId: null };
    next.blocks[ref] = hasStartedBlock(block)
      ? block
      : { ...block, status: initialBlockStatus(ref, graph, next) };
  }

  propagateTaskStatuses(graph, next);
  return next;
}

export function taskNodes(manifest: PlanPackageManifest) {
  const graph = compileTaskGraph(manifest);
  return graph.taskNodesInManifestOrder
    .map((taskId) => graph.tasksById.get(taskId))
    .filter((task) => task !== undefined);
}
