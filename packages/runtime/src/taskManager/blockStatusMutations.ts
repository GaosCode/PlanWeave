import { createBlockedRecord } from "./blockedRecord.js";
import { withExecutionStateLock } from "./executionStateBoundary.js";
import { loadPackage } from "../package/loadPackage.js";
import { writeState } from "../state.js";
import type {
  BlockStatus,
  ExecutionGraphSession,
  PackageWorkspaceRef,
  RuntimeState
} from "../types.js";
import { loadRuntime, refreshDerivedState, type RuntimeContext } from "./runtimeContext.js";
import { RemoteBlockRuntimeError } from "./remoteBlockRuntimeContracts.js";
import {
  remoteBlockSourceEvidence,
  sameRemoteBlockAuthority,
  type RemoteBlockSourceEvidence
} from "./remoteBlockSource.js";
import {
  clearRemoteBlockOperationState,
  markRemoteBlockOwnershipSourceDrift,
  withoutRemoteBlockOwnership
} from "./remoteOwnershipTransitions.js";
import { clearReviewCompletionReason } from "./resultIndex.js";
import {
  blockDependenciesCompleted,
  getBlock,
  inProgressBlockRefs,
  openFeedbackForReview,
  recordCurrentBlock
} from "./selectors.js";

/**
 * Shared currentReview resume claim side effects for local claimNext and remote claim.
 * Clears pendingFeedbackId, binds currentRefs / currentReviewBlockRef, and optionally
 * clears a resolved currentFeedbackId pointer.
 */
export function applyCurrentReviewResumeClaim(
  state: RuntimeState,
  ref: string,
  options: { clearCurrentFeedback: boolean }
): void {
  const blockState = state.blocks[ref];
  if (!blockState) {
    throw new Error(`Block '${ref}' does not exist in runtime state.`);
  }
  state.blocks[ref] = {
    ...blockState,
    pendingFeedbackId: null
  };
  recordCurrentBlock(state, ref, "review");
  if (options.clearCurrentFeedback) {
    state.currentFeedbackId = null;
  }
}

export function releaseCurrentBlockPointers(
  { state, graph }: Pick<RuntimeContext, "state" | "graph">,
  ref: string
): void {
  state.currentRefs = state.currentRefs.filter((current) => current !== ref);
  if (state.currentReviewBlockRef !== ref) return;
  state.currentReviewBlockRef = null;
  const reviews = inProgressBlockRefs(graph, state).filter(
    (current) => getBlock(graph, current).type === "review"
  );
  if (reviews.length === 1) state.currentReviewBlockRef = reviews[0];
}

export async function assertRemoteCompletionSource(
  context: RuntimeContext,
  ref: string,
  identity: RemoteBlockSourceEvidence
): Promise<void> {
  const source = await remoteBlockSourceEvidence(context, ref);
  if (sameRemoteBlockAuthority(source, identity)) return;
  const reason = `Remote source changed before completion of '${ref}'.`;
  context.state.blocks[ref] = markRemoteBlockOwnershipSourceDrift({
    blockType: getBlock(context.graph, ref).type,
    blockState: context.state.blocks[ref],
    ...source,
    reason
  });
  releaseCurrentBlockPointers(context, ref);
  await writeState(
    context.workspace.stateFile,
    refreshDerivedState(context.manifest, context.state)
  );
  throw new RemoteBlockRuntimeError("remote_block_source_changed", reason);
}

function assertReviewCanRelease(state: RuntimeState, ref: string): void {
  if (state.blocks[ref].activeFeedbackId || openFeedbackForReview(state, ref)) {
    throw new Error(`Cannot release review block '${ref}' while it has open feedback.`);
  }
}

async function withLockedRuntime<T>(
  options: {
    projectRoot: PackageWorkspaceRef;
    session?: ExecutionGraphSession;
    executionSnapshot?: import("../package/packageExecutionSnapshot.js").PackageExecutionSnapshot;
  },
  fn: (context: Awaited<ReturnType<typeof loadRuntime>>) => Promise<T>
): Promise<T> {
  const { workspace } = options.executionSnapshot ?? (await loadPackage(options.projectRoot));
  return withExecutionStateLock(options, workspace, async () =>
    fn(await loadRuntime({ ...options, projectRoot: workspace }))
  );
}

export async function markBlockBlocked(options: {
  projectRoot: PackageWorkspaceRef;
  ref: string;
  reason: string;
  session?: ExecutionGraphSession;
  executionSnapshot?: import("../package/packageExecutionSnapshot.js").PackageExecutionSnapshot;
}) {
  return withLockedRuntime(options, async (context) => {
    const { workspace, manifest, graph } = context;
    const block = getBlock(graph, options.ref);
    if (!options.reason.trim()) {
      throw new Error("mark-blocked requires a non-empty reason.");
    }
    context.state.blocks[options.ref] = {
      ...withoutRemoteBlockOwnership(context.state.blocks[options.ref], "blocked"),
      ...createBlockedRecord(options.reason.trim())
    };
    if (block.type === "review" && openFeedbackForReview(context.state, options.ref)) {
      throw new Error("Cannot mark a review block blocked while it has open feedback.");
    }
    releaseCurrentBlockPointers(context, options.ref);
    await writeState(workspace.stateFile, refreshDerivedState(manifest, context.state));
    return { ref: options.ref, status: "blocked" as BlockStatus, reason: options.reason.trim() };
  });
}

export async function markBlockDiverged(options: {
  projectRoot: PackageWorkspaceRef;
  ref: string;
  reason: string;
  session?: ExecutionGraphSession;
  executionSnapshot?: import("../package/packageExecutionSnapshot.js").PackageExecutionSnapshot;
}) {
  return withLockedRuntime(options, async (context) => {
    const { workspace, manifest, graph } = context;
    const block = getBlock(graph, options.ref);
    if (!options.reason.trim()) {
      throw new Error("mark-diverged requires a non-empty reason.");
    }
    if (block.type === "review") assertReviewCanRelease(context.state, options.ref);
    const taskId = graph.blockTaskByRef.get(options.ref);
    const current = context.state.blocks[options.ref];
    context.state.blocks[options.ref] = {
      ...(current.remoteOwnership
        ? {
            ...current,
            remoteInterruption: undefined,
            remoteRetryReceipt: undefined,
            remoteOperationReceipt: undefined
          }
        : clearRemoteBlockOperationState(current)),
      status: "diverged",
      blockedRecordId: undefined,
      divergenceReason: options.reason.trim(),
      ...(block.type === "review"
        ? {
            activeFeedbackId: null,
            pendingFeedbackId: null,
            completionReason: null,
            passedWorkRevision: null
          }
        : {})
    };
    if (block.type === "review" && taskId) {
      await clearReviewCompletionReason(workspace, taskId, options.ref);
    }
    releaseCurrentBlockPointers(context, options.ref);
    await writeState(workspace.stateFile, refreshDerivedState(manifest, context.state));
    return { ref: options.ref, status: "diverged" as BlockStatus, reason: options.reason.trim() };
  });
}

export async function unblockBlock(options: {
  projectRoot: PackageWorkspaceRef;
  ref: string;
  reason: string;
  allowAlreadyCompleted?: boolean;
  reportAlreadyReady?: boolean;
  retryRelease?: RuntimeState["blocks"][string]["retryRelease"];
  session?: ExecutionGraphSession;
  executionSnapshot?: import("../package/packageExecutionSnapshot.js").PackageExecutionSnapshot;
}) {
  return withLockedRuntime(options, async (context) => {
    const { workspace, manifest, graph } = context;
    getBlock(graph, options.ref);
    if (!options.reason.trim()) {
      throw new Error("unblock requires a non-empty reason.");
    }
    const current = context.state.blocks[options.ref];
    if (current?.status !== "blocked") {
      if (options.allowAlreadyCompleted && current?.status === "completed") {
        return {
          ref: options.ref,
          status: current.status,
          reason: options.reason.trim()
        };
      }
      const message = `Block '${options.ref}' is not blocked.`;
      if (options.reportAlreadyReady && current?.status === "ready") {
        return {
          ref: options.ref,
          status: current.status,
          reason: options.reason.trim(),
          alreadyReady: { kind: "already_ready" as const, message }
        };
      }
      throw new Error(message);
    }
    const nextStatus = blockDependenciesCompleted(graph, context.state, options.ref)
      ? "ready"
      : "planned";
    context.state.blocks[options.ref] = {
      ...withoutRemoteBlockOwnership(current, nextStatus),
      ...(options.retryRelease ? { retryRelease: options.retryRelease } : {}),
      blockedReason: null
    };
    await writeState(workspace.stateFile, refreshDerivedState(manifest, context.state));
    return {
      ref: options.ref,
      status: context.state.blocks[options.ref].status,
      reason: options.reason.trim()
    };
  });
}

/** Return an unstarted parallel-batch sibling from in_progress to a claimable status. */
export async function releaseInProgressBlock(options: {
  projectRoot: PackageWorkspaceRef;
  ref: string;
  session?: ExecutionGraphSession;
  executionSnapshot?: import("../package/packageExecutionSnapshot.js").PackageExecutionSnapshot;
}) {
  return withLockedRuntime(options, async (context) => {
    const { workspace, manifest, graph } = context;
    getBlock(graph, options.ref);
    const current = context.state.blocks[options.ref];
    if (current?.status !== "in_progress") {
      throw new Error(`Block '${options.ref}' is not in_progress.`);
    }
    if (graph.blocksByRef.get(options.ref)?.type === "review")
      assertReviewCanRelease(context.state, options.ref);
    if (current.remoteOwnership) {
      throw new Error(
        `Remote-owned block '${options.ref}' cannot be released without its operation identity.`
      );
    }
    const nextStatus = blockDependenciesCompleted(graph, context.state, options.ref)
      ? "ready"
      : "planned";
    context.state.blocks[options.ref] = {
      ...withoutRemoteBlockOwnership(current, nextStatus),
      blockedReason: null
    };
    releaseCurrentBlockPointers(context, options.ref);
    await writeState(workspace.stateFile, refreshDerivedState(manifest, context.state));
    return { ref: options.ref, status: context.state.blocks[options.ref].status };
  });
}

export async function resolveBlockDivergence(options: {
  projectRoot: PackageWorkspaceRef;
  ref: string;
  reason: string;
  session?: ExecutionGraphSession;
  executionSnapshot?: import("../package/packageExecutionSnapshot.js").PackageExecutionSnapshot;
}) {
  return withLockedRuntime(options, async (context) => {
    const { workspace, manifest, graph } = context;
    const block = getBlock(graph, options.ref);
    const current = context.state.blocks[options.ref];
    if (current?.status !== "diverged") {
      throw new Error(`Block '${options.ref}' is not diverged.`);
    }
    if (!options.reason.trim()) {
      throw new Error("resolve-divergence requires a non-empty reason.");
    }
    const taskId = graph.blockTaskByRef.get(options.ref);
    context.state.blocks[options.ref] = {
      ...withoutRemoteBlockOwnership(
        current,
        blockDependenciesCompleted(graph, context.state, options.ref) ? "ready" : "planned"
      ),
      divergenceReason: null,
      ...(block.type === "review"
        ? {
            activeFeedbackId: null,
            pendingFeedbackId: null,
            completionReason: null,
            passedWorkRevision: null
          }
        : {})
    };
    if (block.type === "review" && taskId) {
      await clearReviewCompletionReason(workspace, taskId, options.ref);
    }
    await writeState(workspace.stateFile, refreshDerivedState(manifest, context.state));
    return {
      ref: options.ref,
      status: context.state.blocks[options.ref].status,
      reason: options.reason.trim()
    };
  });
}
