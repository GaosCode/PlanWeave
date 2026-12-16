import { parseBlockRef } from "../graph/compileTaskGraph.js";
import { requireMapValue } from "../graph/requireMapValue.js";
import type {
  BlockState,
  ClaimHint,
  CompiledExecutionGraph,
  ManifestBlock,
  RuntimeState
} from "../types.js";
import type { ProjectGraphClaimGuard } from "./projectGraphClaimGuard.js";
import {
  blockReadyWithoutProjectBlockers,
  projectBlockerReason,
  projectBlockers
} from "./claimReadinessRules.js";
import {
  claimSlotBlockedReason,
  effectiveBlockExecutor,
  requireBlockState,
  requireTaskState,
  requiredImplementationRefs
} from "./selectors.js";

function statusReasonForBlock(blockState: BlockState): string | null {
  if (blockState.status === "blocked") {
    return blockState.blockedReason ?? null;
  }
  if (blockState.status === "diverged") {
    return blockState.divergenceReason ?? null;
  }
  return blockState.blockedReason ?? blockState.divergenceReason ?? null;
}

function reviewGateUnlocksTasks(
  taskId: string,
  downstreamTasks: string[],
  state: RuntimeState,
  graph: CompiledExecutionGraph
): string[] {
  return downstreamTasks.filter((downstreamTaskId) =>
    requireMapValue(graph.taskDependenciesByTask, downstreamTaskId, "taskDependenciesByTask").every(
      (dependency) =>
        dependency === taskId || requireTaskState(state, dependency).status === "implemented"
    )
  );
}

function dependencyBlockers(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  ref: string,
  block: ManifestBlock,
  taskId: string
) {
  const blockedByTasks = requireMapValue(
    graph.taskDependenciesByTask,
    taskId,
    "taskDependenciesByTask"
  ).filter((dependency) => requireTaskState(state, dependency).status !== "implemented");
  const directBlockBlockers = requireMapValue(
    graph.blockDependenciesByRef,
    ref,
    "blockDependenciesByRef"
  ).filter((dependency) => requireBlockState(state, dependency).status !== "completed");
  const reviewWorkBlockers =
    block.type === "review"
      ? requiredImplementationRefs(graph, taskId).filter(
          (dependency) => requireBlockState(state, dependency).status !== "completed"
        )
      : [];
  return {
    blockedByTasks,
    blockedByBlocks: Array.from(new Set([...directBlockBlockers, ...reviewWorkBlockers]))
  };
}

export function buildClaimHints(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  projectGuard: ProjectGraphClaimGuard,
  defaultClaimBlockedReason: string | null,
  maxConcurrent: number,
  defaultExecutor?: string,
  conflict?: { path: string; message: string }
): ClaimHint[] {
  return graph.blockRefsInManifestOrder.map((ref) => {
    const taskId = requireMapValue(graph.blockTaskByRef, ref, "blockTaskByRef");
    const block = requireMapValue(graph.blocksByRef, ref, "blocksByRef");
    const blockState = requireBlockState(state, ref);
    const { blockId } = parseBlockRef(ref);
    const blockers = dependencyBlockers(graph, state, ref, block, taskId);
    const baseReady = blockReadyWithoutProjectBlockers(graph, state, ref);
    const projectBlocker = projectBlockerReason(projectGuard, taskId);
    const blockedByProject = projectBlockers(projectGuard, taskId);
    const slotBlocker = baseReady
      ? (conflict?.message ?? claimSlotBlockedReason(graph, state, ref, { maxConcurrent }))
      : null;
    const eligible = baseReady && projectBlocker === null && slotBlocker === null;
    const ready = eligible && defaultClaimBlockedReason === null;
    const dispatchable = eligible && block.type === "implementation";
    const downstreamTasks =
      block.type === "review"
        ? requireMapValue(graph.taskDependentsByTask, taskId, "taskDependentsByTask")
        : [];
    const reviewGate =
      block.type === "review"
        ? {
            isGate: true as const,
            required: block.review.required,
            requiredReason: block.review.required
              ? "Required review gate for task completion."
              : "Optional review gate; not required for task completion.",
            executorRole: "reviewer" as const,
            downstreamTasks,
            unlocksTasks: reviewGateUnlocksTasks(taskId, downstreamTasks, state, graph),
            needsChangesReturnsTo: requiredImplementationRefs(graph, taskId)
          }
        : null;
    const readyReason = ready
      ? block.type === "review"
        ? "Review gate is ready after required implementation blocks completed."
        : "Block is ready for implementation."
      : null;
    const explicitStatusReason = statusReasonForBlock(blockState);
    const statusReason =
      (conflict?.path === ref ? conflict.message : null) ??
      explicitStatusReason ??
      (baseReady && projectBlocker ? projectBlocker : null) ??
      (baseReady && defaultClaimBlockedReason ? defaultClaimBlockedReason : null) ??
      slotBlocker ??
      (block.type === "review" && !block.review.required
        ? "Optional review gate is not required and is not claimable; task can complete without it."
        : null);
    return {
      ref,
      taskId,
      blockId,
      blockType: block.type,
      effectiveExecutor: effectiveBlockExecutor(graph, ref, defaultExecutor),
      status: blockState.status,
      statusReason,
      ready,
      readyReason,
      blockedByBlocks: blockers.blockedByBlocks,
      blockedByTasks: blockers.blockedByTasks,
      blockedByProject,
      sequentialOnly: block.type === "review",
      recommendedCommand: ready ? `planweave claim ${ref}` : null,
      dispatchable,
      dispatchCommand: dispatchable ? `planweave claim ${ref} --dispatch` : null,
      reviewGate
    };
  });
}
