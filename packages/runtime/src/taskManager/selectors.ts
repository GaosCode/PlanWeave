import { createHash, randomUUID } from "node:crypto";
import { parseBlockRef } from "../graph/compileTaskGraph.js";
import { requireMapValue } from "../graph/requireMapValue.js";
import type {
  BlockState,
  ClaimResult,
  ClaimScope,
  CompiledExecutionGraph,
  FeedbackEnvelopeState,
  FeedbackStatus,
  ManifestBlock,
  ManifestTaskNode,
  PlanPackageManifest,
  RuntimeState,
  TaskState
} from "../types.js";
import { RemoteOwnershipConflictError } from "./remoteOwnershipTransitions.js";

/**
 * Trusted task-manager access after `loadRuntime` / `loadRuntimeReadonly`
 * (graph compile + `ensureStateForManifest` reconciliation).
 *
 * Use:
 * - `getTask` / `getBlock` for graph entities when the id/ref is required for the op
 *   (user-supplied or already validated). Missing entity → public "does not exist".
 * - `requireMapValue` for compiled graph **index** keys guaranteed by T-002 init.
 * - `requireTaskState` / `requireBlockState` for `state.tasks` / `state.blocks` when
 *   the key is a manifest-order / graph-index member (guaranteed after reconcile).
 *
 * Do not use required accessors for public probes, orphan inspection, or optional
 * historical fields (`lastRunId`, `latestReviewAttemptId`, etc.).
 */

export function getTask(graph: CompiledExecutionGraph, taskId: string): ManifestTaskNode {
  const task = graph.tasksById.get(taskId);
  if (!task) {
    throw new Error(`Task '${taskId}' does not exist.`);
  }
  return task;
}

export function getBlock(graph: CompiledExecutionGraph, ref: string): ManifestBlock {
  const block = graph.blocksByRef.get(ref);
  if (!block) {
    throw new Error(`Block '${ref}' does not exist.`);
  }
  return block;
}

/**
 * Require task runtime state that reconciliation guarantees for graph tasks.
 * Missing entry means corrupt in-memory RuntimeState, not a normal planned task.
 */
export function requireTaskState(state: RuntimeState, taskId: string): TaskState {
  const taskState = state.tasks[taskId];
  if (taskState === undefined) {
    throw new Error(
      `Internal runtime invariant violated: missing task state for '${taskId}' after load/reconcile.`
    );
  }
  return taskState;
}

/**
 * Require block runtime state that reconciliation guarantees for graph block refs.
 * Missing entry means corrupt in-memory RuntimeState, not a normal planned block.
 */
export function requireBlockState(state: RuntimeState, ref: string): BlockState {
  const blockState = state.blocks[ref];
  if (blockState === undefined) {
    throw new Error(
      `Internal runtime invariant violated: missing block state for '${ref}' after load/reconcile.`
    );
  }
  return blockState;
}

export function taskDependenciesSatisfied(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  taskId: string
): boolean {
  return requireMapValue(graph.taskDependenciesByTask, taskId, "taskDependenciesByTask").every(
    (dependency) => requireTaskState(state, dependency).status === "implemented"
  );
}

export function blockDependenciesCompleted(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  ref: string
): boolean {
  return requireMapValue(graph.blockDependenciesByRef, ref, "blockDependenciesByRef").every(
    (dependency) => requireBlockState(state, dependency).status === "completed"
  );
}

export function isActiveFeedbackStatus(status: FeedbackStatus | undefined): boolean {
  return status === "open" || status === "in_progress";
}

export function activeOpenFeedback(state: RuntimeState): Array<[string, FeedbackEnvelopeState]> {
  return Object.entries(state.feedback).filter(([, feedback]) =>
    isActiveFeedbackStatus(feedback.status)
  );
}

export function claimResultForBlock(
  ref: string,
  graph: CompiledExecutionGraph,
  reason: "claimed" | "current" | "feedback_resolved" | "dispatched",
  defaultExecutor?: string
): ClaimResult {
  const { taskId, blockId } = parseBlockRef(ref);
  const block = getBlock(graph, ref);
  return {
    kind: "block",
    ref,
    taskId,
    blockId,
    blockType: block.type,
    effectiveExecutor: effectiveBlockExecutor(graph, ref, defaultExecutor),
    reason
  };
}

export function effectiveBlockExecutor(
  graph: CompiledExecutionGraph,
  ref: string,
  defaultExecutor?: string
): string {
  const block = getBlock(graph, ref);
  const taskId = requireMapValue(graph.blockTaskByRef, ref, "blockTaskByRef");
  const task = requireMapValue(graph.tasksById, taskId, "tasksById");
  return block.executor ?? task.executor ?? defaultExecutor ?? "default";
}

export function effectiveFeedbackExecutor(
  graph: CompiledExecutionGraph,
  sourceReviewBlockRef: string,
  defaultExecutor?: string
): string {
  const taskId = graph.blockTaskByRef.get(sourceReviewBlockRef);
  if (!taskId) {
    return effectiveBlockExecutor(graph, sourceReviewBlockRef, defaultExecutor);
  }
  const implementationExecutors = [
    ...new Set(
      requiredImplementationRefs(graph, taskId).map((ref) =>
        effectiveBlockExecutor(graph, ref, defaultExecutor)
      )
    )
  ];
  if (implementationExecutors.length === 1) {
    return implementationExecutors[0];
  }
  return effectiveBlockExecutor(graph, sourceReviewBlockRef, defaultExecutor);
}

export function normalizeClaimScope(scope?: ClaimScope): ClaimScope {
  return scope ?? { kind: "project" };
}

export function validateClaimScope(
  scope: ClaimScope,
  graph: CompiledExecutionGraph
): ClaimResult | null {
  if (scope.kind === "task" && !graph.tasksById.has(scope.taskId)) {
    return { kind: "blocked", reason: `Task '${scope.taskId}' does not exist.` };
  }
  if (scope.kind === "block" && !graph.blocksByRef.has(scope.blockRef)) {
    return { kind: "blocked", reason: `Block '${scope.blockRef}' does not exist.` };
  }
  return null;
}

export function blockInScope(
  ref: string,
  graph: CompiledExecutionGraph,
  scope: ClaimScope
): boolean {
  if (scope.kind === "project") {
    return true;
  }
  if (scope.kind === "block") {
    return ref === scope.blockRef;
  }
  return graph.blockTaskByRef.get(ref) === scope.taskId;
}

export function feedbackInScope(
  feedback: FeedbackEnvelopeState,
  graph: CompiledExecutionGraph,
  scope: ClaimScope
): boolean {
  return blockInScope(feedback.sourceReviewBlockRef, graph, scope);
}

export function requiredImplementationRefs(
  graph: CompiledExecutionGraph,
  taskId: string
): string[] {
  return requireMapValue(graph.blocksByTask, taskId, "blocksByTask").filter((ref) => {
    const block = requireMapValue(graph.blocksByRef, ref, "blocksByRef");
    return block.type === "implementation";
  });
}

export function requiredReviewRefs(graph: CompiledExecutionGraph, taskId: string): string[] {
  return requireMapValue(graph.blocksByTask, taskId, "blocksByTask").filter((ref) => {
    const block = requireMapValue(graph.blocksByRef, ref, "blocksByRef");
    return block.type === "review" && block.review.required;
  });
}

export function computeWorkRevision(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  reviewBlockRef: string
): string {
  const taskId = requireMapValue(graph.blockTaskByRef, reviewBlockRef, "blockTaskByRef");
  const material = {
    runs: requiredImplementationRefs(graph, taskId).map((ref) => [
      ref,
      requireBlockState(state, ref).lastRunId ?? null
    ]),
    feedback: Object.entries(state.feedback)
      .filter(([, feedback]) => feedback.sourceReviewBlockRef === reviewBlockRef)
      .map(([feedbackId, feedback]) => [feedbackId, feedback.latestSubmissionId])
  };
  return `rev-${createHash("sha256").update(JSON.stringify(material)).digest("hex").slice(0, 12)}`;
}

export function canClaimReviewBlock(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  ref: string
): boolean {
  // Public probe: free-form / external candidates may not exist in the graph.
  const block = graph.blocksByRef.get(ref);
  if (block?.type !== "review" || !block.review.required) {
    return false;
  }
  const taskId = graph.blockTaskByRef.get(ref);
  if (!taskId) {
    return false;
  }
  if (
    activeOpenFeedback(state).some(
      ([, feedback]) => graph.blockTaskByRef.get(feedback.sourceReviewBlockRef) === taskId
    )
  ) {
    return false;
  }
  if (
    !requiredImplementationRefs(graph, taskId).every(
      (blockRef) => requireBlockState(state, blockRef).status === "completed"
    )
  ) {
    return false;
  }
  const workRevision = computeWorkRevision(graph, state, ref);
  return requireBlockState(state, ref).passedWorkRevision !== workRevision;
}

export function refsConflict(
  graph: CompiledExecutionGraph,
  leftRef: string,
  rightRef: string
): boolean {
  if (leftRef === rightRef) {
    return false;
  }
  const leftTaskId = graph.blockTaskByRef.get(leftRef);
  const rightTaskId = graph.blockTaskByRef.get(rightRef);
  if (!leftTaskId || !rightTaskId) {
    return true;
  }
  if (
    leftTaskId === rightTaskId ||
    graph.taskReachable(leftTaskId, rightTaskId) ||
    graph.taskReachable(rightTaskId, leftTaskId)
  ) {
    return true;
  }
  return false;
}

function feedbackReviewRef(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  open = activeOpenFeedback(state)
): string | null {
  if (open.length !== 1) return null;
  const [[feedbackId, feedback]] = open;
  const ref = feedback.sourceReviewBlockRef;
  const review = state.blocks[ref];
  if (
    (state.currentFeedbackId !== feedbackId &&
      !(state.currentFeedbackId === null && feedback.status === "open")) ||
    graph.blocksByRef.get(ref)?.type !== "review" ||
    review?.status !== "in_progress" ||
    review.remoteOwnership ||
    review.activeFeedbackId !== feedbackId ||
    review.pendingFeedbackId ||
    !review.latestReviewAttemptId
  ) {
    return null;
  }
  return ref;
}

export function remoteClaimReferenceIssues(graph: CompiledExecutionGraph, state: RuntimeState) {
  const open = activeOpenFeedback(state);
  const sources = new Set(open.map(([, feedback]) => feedback.sourceReviewBlockRef));
  const owner = feedbackReviewRef(graph, state, open);
  let runningReview: string | undefined;
  const active = new Set(state.currentRefs);
  const issues: { code: "remote_ownership_status_conflict"; path: string; message: string }[] = [];
  for (const [ref, block] of Object.entries(state.blocks)) {
    if (!graph.blocksByRef.has(ref)) continue;
    const running = block.status === "in_progress";
    const review = getBlock(graph, ref).type === "review";
    if (running && review) {
      if (runningReview) {
        issues.push({
          code: "remote_ownership_status_conflict",
          path: ref,
          message: `Review blocks '${runningReview}' and '${ref}' are both in progress.`
        });
      }
      runningReview = ref;
    }
    const missingReview =
      review && !block.remoteOwnership && !active.has(ref) && state.currentReviewBlockRef !== ref;
    if (
      running &&
      ((review && block.activeFeedbackId) || sources.has(ref) || missingReview) &&
      (owner !== ref ||
        (state.currentReviewBlockRef !== null && state.currentReviewBlockRef !== ref))
    ) {
      issues.push({
        code: "remote_ownership_status_conflict",
        path: ref,
        message: `Review block '${ref}' has inconsistent current work or feedback references.`
      });
    }
    if (!block.remoteOwnership) continue;
    if (
      active.has(ref) !== running ||
      (state.currentReviewBlockRef === ref) !== (running && review) ||
      (review && sources.has(ref))
    ) {
      issues.push({
        code: "remote_ownership_status_conflict",
        path: ref,
        message: `Remote-owned block '${ref}' has inconsistent current work references.`
      });
    }
  }
  return issues;
}

export function assertRemoteClaimReferences(
  graph: CompiledExecutionGraph,
  state: RuntimeState
): void {
  const [issue] = remoteClaimReferenceIssues(graph, state);
  if (issue) throw new RemoteOwnershipConflictError(issue.code, issue.message);
}

export function claimLimit(manifest: PlanPackageManifest): number {
  const { enabled, maxConcurrent } = manifest.execution.parallel;
  return enabled ? maxConcurrent : 1;
}

export function inProgressBlockRefs(graph: CompiledExecutionGraph, state: RuntimeState): string[] {
  const refs = new Set(state.currentRefs);
  if (state.currentReviewBlockRef) refs.add(state.currentReviewBlockRef);
  const feedbackReview = feedbackReviewRef(graph, state);
  if (feedbackReview) refs.add(feedbackReview);
  return [...refs].filter(
    (ref) => requireBlockState(state, ref).status === "in_progress" && graph.blocksByRef.has(ref)
  );
}

type ClaimSlotOptions = {
  maxConcurrent: number;
  selectedRefs?: readonly string[];
  reusingReviewSlot?: boolean;
};

export function claimSlotBlockedReason(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  ref: string,
  options: ClaimSlotOptions
): string | null {
  const retained = inProgressBlockRefs(graph, state);
  const active = options.reusingReviewSlot ? retained.filter((other) => other !== ref) : retained;
  const selected = options.selectedRefs ?? [];
  if (active.length + selected.length >= options.maxConcurrent) {
    return "All execution slots are occupied.";
  }
  const review = getBlock(graph, ref).type === "review";
  for (const other of [...active, ...selected]) {
    if (review && getBlock(graph, other).type === "review") {
      return `Review block '${other}' is already in progress.`;
    }
    if (other === ref || refsConflict(graph, ref, other)) {
      return `Block '${ref}' conflicts with '${other}'.`;
    }
  }
  return null;
}

export function feedbackClaimBlockedReason(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  feedbackId: string,
  maxConcurrent: number
): string | null {
  const ref = state.feedback[feedbackId].sourceReviewBlockRef;
  if (
    feedbackReviewRef(graph, state) !== ref ||
    state.blocks[ref].activeFeedbackId !== feedbackId ||
    (state.currentReviewBlockRef !== null && state.currentReviewBlockRef !== ref)
  ) {
    return `Feedback '${feedbackId}' no longer matches its active review.`;
  }
  const reason = claimSlotBlockedReason(graph, state, ref, {
    maxConcurrent,
    reusingReviewSlot: true
  });
  return reason ? `Feedback '${feedbackId}' cannot resume its review. ${reason}` : null;
}

export function canDispatchImplementationBlock(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  ref: string,
  options: ClaimSlotOptions
): boolean {
  // Public probe: free-form / external candidates may not exist in the graph.
  const taskId = graph.blockTaskByRef.get(ref);
  const block = graph.blocksByRef.get(ref);
  if (!taskId || block?.type !== "implementation") {
    return false;
  }
  if (requireBlockState(state, ref).status !== "ready") {
    return false;
  }
  if (
    !taskDependenciesSatisfied(graph, state, taskId) ||
    !blockDependenciesCompleted(graph, state, ref)
  ) {
    return false;
  }
  return claimSlotBlockedReason(graph, state, ref, options) === null;
}

function claimedBlockState(blockState: BlockState, blockType: ManifestBlock["type"]): BlockState {
  return {
    ...blockState,
    retryRelease: undefined,
    status: "in_progress",
    ...(blockType === "implementation"
      ? { submissionAttemptId: randomUUID(), submissionRunId: undefined }
      : {})
  };
}

export function recordCurrentBlock(
  state: RuntimeState,
  ref: string,
  blockType: ManifestBlock["type"]
): void {
  const active = state.currentRefs.filter(
    (current) => requireBlockState(state, current).status === "in_progress"
  );
  state.currentRefs = [...new Set([...active, ref])];
  if (blockType === "review") state.currentReviewBlockRef = ref;
}

export function markClaimed(state: RuntimeState, ref: string, graph: CompiledExecutionGraph): void {
  const block = getBlock(graph, ref);
  const claimed = claimedBlockState(requireBlockState(state, ref), block.type);
  recordCurrentBlock(state, ref, block.type);
  state.blocks[ref] = claimed;
}

export function openFeedbackForReview(
  state: RuntimeState,
  reviewBlockRef: string
): [string, FeedbackEnvelopeState] | null {
  return (
    Object.entries(state.feedback).find(
      ([, feedback]) =>
        feedback.sourceReviewBlockRef === reviewBlockRef &&
        (feedback.status === "open" || feedback.status === "in_progress")
    ) ?? null
  );
}
