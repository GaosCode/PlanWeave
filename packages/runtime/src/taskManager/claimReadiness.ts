import { requireMapValue } from "../graph/requireMapValue.js";
import type {
  BlockType,
  ClaimHint,
  ClaimResult,
  ClaimScope,
  CompiledExecutionGraph,
  FeedbackEnvelopeState,
  PlanPackageManifest,
  RuntimeState,
  ValidationIssue
} from "../types.js";
import type { ProjectGraphClaimGuard } from "./projectGraphClaimGuard.js";
import { buildClaimHints } from "./claimHints.js";
import {
  blockMatchesClaimFilter,
  blockReadyWithoutProjectBlockers,
  currentClaimBlockedReason,
  noProjectGraphBlockers,
  projectBlockerReason,
  reviewMaxCycleWarnings
} from "./claimReadinessRules.js";
import {
  feedbackClaimBlockedReason,
  remoteClaimReferenceIssues,
  blockInScope,
  canClaimReviewBlock,
  canDispatchImplementationBlock,
  claimLimit,
  claimSlotBlockedReason,
  claimResultForBlock,
  activeOpenFeedback,
  effectiveFeedbackExecutor,
  feedbackInScope,
  getBlock,
  normalizeClaimScope,
  openFeedbackForReview,
  requireBlockState,
  validateClaimScope
} from "./selectors.js";

/**
 * Shared review claim shape for local claim order and remote dispatch inspection.
 * Resume requires in_progress without remote ownership and without open feedback.
 */
export type ReviewClaimForm =
  | { kind: "initial" }
  | { kind: "resume" }
  | { kind: "not_claimable"; reason: string };

export function reviewClaimForm(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  ref: string
): ReviewClaimForm {
  const block = graph.blocksByRef.get(ref);
  if (block?.type !== "review") {
    return { kind: "not_claimable", reason: `Block '${ref}' is not a review block.` };
  }
  const blockState = requireBlockState(state, ref);
  if (blockState.status === "ready") {
    if (canClaimReviewBlock(graph, state, ref)) {
      return { kind: "initial" };
    }
    return {
      kind: "not_claimable",
      reason: `Review block '${ref}' is not claimable right now.`
    };
  }
  if (blockState.status === "in_progress") {
    if (blockState.remoteOwnership !== undefined) {
      return {
        kind: "not_claimable",
        reason: `Review block '${ref}' is owned by a remote operation.`
      };
    }
    if (openFeedbackForReview(state, ref) !== null) {
      return {
        kind: "not_claimable",
        reason: `Review block '${ref}' still has open feedback.`
      };
    }
    return { kind: "resume" };
  }
  return {
    kind: "not_claimable",
    reason: `Review block '${ref}' status '${blockState.status}' is not claimable.`
  };
}

export type ClaimCandidate = {
  ref: string;
  result: Extract<ClaimResult, { kind: "block" }>;
};

export type ClaimReadiness = {
  scope: ClaimScope;
  invalidScope: ClaimResult | null;
  claimOrder: ClaimOrder;
  defaultClaimBlockedReason: string | null;
  claimHints: ClaimHint[];
  nextClaimable: string[];
  nextParallelClaimable: string[];
  nextSequentialClaimable: string[];
  nextParallelDispatchable: string[];
  scopedNextSequentialClaimable: string[];
  sequentialImplementationCandidates: ClaimCandidate[];
  sequentialReviewCandidates: ClaimCandidate[];
  parallelBatchRefs: string[];
  firstProjectBlockedResult: Extract<ClaimResult, { kind: "blocked" }> | null;
  firstBlockedResult: Extract<ClaimResult, { kind: "blocked" }> | null;
  warnings: ValidationIssue[];
};

export type ClaimOrder =
  | {
      kind: "blocked";
      result: Extract<ClaimResult, { kind: "blocked" }> | Extract<ClaimResult, { kind: "none" }>;
    }
  | {
      kind: "feedback";
      feedbackId: string;
      feedback: FeedbackEnvelopeState;
      taskId: string;
      result: Extract<ClaimResult, { kind: "feedback" }>;
    }
  | {
      kind: "currentReview";
      ref: string;
      reason: "current" | "feedback_resolved";
      clearCurrentFeedback: boolean;
      result: Extract<ClaimResult, { kind: "block" }>;
    }
  | { kind: "currentBlock"; ref: string; result: Extract<ClaimResult, { kind: "block" }> }
  | { kind: "ready" };

export type BuildClaimReadinessInput = {
  graph: CompiledExecutionGraph;
  manifest: PlanPackageManifest;
  state: RuntimeState;
  scope?: ClaimScope;
  blockType?: BlockType;
  projectGuard?: ProjectGraphClaimGuard;
};

function claimCandidate(
  ref: string,
  graph: CompiledExecutionGraph,
  reason: "claimed" | "current" | "feedback_resolved",
  defaultExecutor?: string
): ClaimCandidate {
  const result = claimResultForBlock(ref, graph, reason, defaultExecutor);
  if (result.kind !== "block") {
    throw new Error(`Claim '${ref}' did not produce a block result.`);
  }
  return { ref, result };
}

/**
 * Select newly claimable work up to remaining capacity. Implementations keep priority;
 * one ready review may fill a leftover slot when no review is already active.
 * Candidates must not conflict with in_progress current refs or with each other.
 * Order within each priority group is manifest order (deterministic).
 */
function selectedParallelBatchRefs(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  scopedReadyRefs: string[],
  maxConcurrent: number
): string[] {
  const selected: string[] = [];
  const options = { maxConcurrent, selectedRefs: selected };
  for (const ref of scopedReadyRefs) {
    if (canDispatchImplementationBlock(graph, state, ref, options)) selected.push(ref);
  }
  if (selected.length === 0) return selected;
  const reviewRef = scopedReadyRefs.find(
    (ref) =>
      getBlock(graph, ref).type === "review" &&
      claimSlotBlockedReason(graph, state, ref, options) === null
  );
  if (reviewRef) selected.push(reviewRef);
  return selected;
}

function firstProjectBlockedResult(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  scope: ClaimScope,
  blockType: BlockType | undefined,
  projectGuard: ProjectGraphClaimGuard
): Extract<ClaimResult, { kind: "blocked" }> | null {
  const ref = graph.blockRefsInManifestOrder.find((candidate) => {
    if (
      !blockMatchesClaimFilter(candidate, graph, scope, blockType) ||
      !blockReadyWithoutProjectBlockers(graph, state, candidate)
    ) {
      return false;
    }
    const taskId = requireMapValue(graph.blockTaskByRef, candidate, "blockTaskByRef");
    return Boolean(projectBlockerReason(projectGuard, taskId));
  });
  if (!ref) {
    return null;
  }
  const taskId = requireMapValue(graph.blockTaskByRef, ref, "blockTaskByRef");
  return {
    kind: "blocked",
    ref,
    reason: projectBlockerReason(projectGuard, taskId) ?? "Project graph blockers are not complete."
  };
}

function firstBlockedResult(
  graph: CompiledExecutionGraph,
  state: RuntimeState,
  scope: ClaimScope
): Extract<ClaimResult, { kind: "blocked" }> | null {
  const ref = graph.blockRefsInManifestOrder.find(
    (candidate) =>
      blockInScope(candidate, graph, scope) &&
      requireBlockState(state, candidate).status === "blocked"
  );
  if (!ref) {
    return null;
  }
  const blockState = requireBlockState(state, ref);
  return {
    kind: "blocked",
    ref,
    reason: blockState.blockedReason ?? `Block '${ref}' is blocked.`
  };
}

function blockedByClaimType(ref: string, reason: string): ClaimOrder {
  return { kind: "blocked", result: { kind: "blocked", ref, reason } };
}

function buildClaimOrder(input: {
  graph: CompiledExecutionGraph;
  manifest: PlanPackageManifest;
  state: RuntimeState;
  scope: ClaimScope;
  blockType?: BlockType;
  projectGuard: ProjectGraphClaimGuard;
}): ClaimOrder {
  const openFeedback = activeOpenFeedback(input.state);
  if (openFeedback.length > 1) {
    return {
      kind: "blocked",
      result: {
        kind: "blocked",
        reason: "Multiple open feedback envelopes exist; resolve or dismiss one before continuing."
      }
    };
  }
  if (openFeedback.length === 1) {
    const [feedbackId, feedback] = openFeedback[0];
    if (!feedbackInScope(feedback, input.graph, input.scope)) {
      return { kind: "blocked", result: { kind: "none", reason: "no_claimable_blocks_in_scope" } };
    }
    const taskId = input.graph.blockTaskByRef.get(feedback.sourceReviewBlockRef);
    if (!taskId) {
      throw new Error(`Feedback '${feedbackId}' points to an unknown review block.`);
    }
    const projectBlocker = projectBlockerReason(input.projectGuard, taskId);
    if (projectBlocker) {
      return {
        kind: "blocked",
        result: { kind: "blocked", ref: feedback.sourceReviewBlockRef, reason: projectBlocker }
      };
    }
    const feedbackBlocker = feedbackClaimBlockedReason(
      input.graph,
      input.state,
      feedbackId,
      claimLimit(input.manifest)
    );
    if (feedbackBlocker) return blockedByClaimType(feedback.sourceReviewBlockRef, feedbackBlocker);
    return {
      kind: "feedback",
      feedbackId,
      feedback,
      taskId,
      result: {
        kind: "feedback",
        feedbackId,
        sourceReviewBlockRef: feedback.sourceReviewBlockRef,
        taskId,
        content: feedback.content,
        effectiveExecutor: effectiveFeedbackExecutor(
          input.graph,
          feedback.sourceReviewBlockRef,
          input.manifest.execution.defaultExecutor
        )
      }
    };
  }

  // Remote-owned reviews match remote-owned implementations: omit from local claim order.
  const inProgressReview = input.graph.blockRefsInManifestOrder.find((ref) => {
    const block = getBlock(input.graph, ref);
    const blockState = requireBlockState(input.state, ref);
    return (
      block.type === "review" &&
      blockState.status === "in_progress" &&
      blockState.remoteOwnership === undefined
    );
  });
  if (inProgressReview) {
    if (input.blockType && input.blockType !== "review") {
      return blockedByClaimType(
        inProgressReview,
        "A review block is in progress outside the selected claim type."
      );
    }
    if (!blockInScope(inProgressReview, input.graph, input.scope)) {
      return {
        kind: "blocked",
        result: {
          kind: "blocked",
          ref: inProgressReview,
          reason: "A review block is in progress outside the selected Auto Run scope."
        }
      };
    }
    const form = reviewClaimForm(input.graph, input.state, inProgressReview);
    const blockState = requireBlockState(input.state, inProgressReview);
    if (form.kind === "resume") {
      if (input.state.currentFeedbackId) {
        // Feedback map lookup by id is dynamic / may be stale (public probe).
        const currentFeedback = input.state.feedback[input.state.currentFeedbackId];
        if (currentFeedback?.status === "resolved") {
          return {
            kind: "currentReview",
            ref: inProgressReview,
            reason: "feedback_resolved",
            clearCurrentFeedback: true,
            result: claimCandidate(
              inProgressReview,
              input.graph,
              "feedback_resolved",
              input.manifest.execution.defaultExecutor
            ).result
          };
        }
      }
      const reason = blockState.pendingFeedbackId ? "feedback_resolved" : "current";
      return {
        kind: "currentReview",
        ref: inProgressReview,
        reason,
        clearCurrentFeedback: false,
        result: claimCandidate(
          inProgressReview,
          input.graph,
          reason,
          input.manifest.execution.defaultExecutor
        ).result
      };
    }
  }

  const current = input.graph.blockRefsInManifestOrder.find((ref) => {
    const block = getBlock(input.graph, ref);
    const blockState = requireBlockState(input.state, ref);
    return (
      blockState.status === "in_progress" &&
      blockState.remoteOwnership === undefined &&
      block.type !== "review"
    );
  });
  if (current) {
    const currentBlock = getBlock(input.graph, current);
    if (input.blockType && currentBlock.type !== input.blockType) {
      return blockedByClaimType(current, "A block is in progress outside the selected claim type.");
    }
    if (!blockInScope(current, input.graph, input.scope)) {
      return {
        kind: "blocked",
        result: {
          kind: "blocked",
          ref: current,
          reason: "A block is in progress outside the selected Auto Run scope."
        }
      };
    }
    return {
      kind: "currentBlock",
      ref: current,
      result: claimCandidate(
        current,
        input.graph,
        "current",
        input.manifest.execution.defaultExecutor
      ).result
    };
  }

  return { kind: "ready" };
}

export function buildClaimReadiness(input: BuildClaimReadinessInput): ClaimReadiness {
  const scope = normalizeClaimScope(input.scope);
  const projectGuard = input.projectGuard ?? noProjectGraphBlockers;
  const invalidScope = validateClaimScope(scope, input.graph);
  const referenceIssues = remoteClaimReferenceIssues(input.graph, input.state);
  const [conflict] = referenceIssues;
  const maxConcurrent = claimLimit(input.manifest);
  const defaultClaimBlockedReason =
    conflict?.message ?? currentClaimBlockedReason(input.graph, input.state);
  const claimHints = buildClaimHints(
    input.graph,
    input.state,
    projectGuard,
    defaultClaimBlockedReason,
    maxConcurrent,
    input.manifest.execution.defaultExecutor,
    conflict
  );
  const scopedReadyRefs = conflict
    ? []
    : input.graph.blockRefsInManifestOrder.filter((ref) => {
        const taskId = requireMapValue(input.graph.blockTaskByRef, ref, "blockTaskByRef");
        return (
          blockMatchesClaimFilter(ref, input.graph, scope, input.blockType) &&
          blockReadyWithoutProjectBlockers(input.graph, input.state, ref) &&
          !projectBlockerReason(projectGuard, taskId) &&
          claimSlotBlockedReason(input.graph, input.state, ref, { maxConcurrent }) === null
        );
      });
  const sequentialImplementationCandidates = scopedReadyRefs
    .filter((ref) => getBlock(input.graph, ref).type !== "review")
    .map((ref) =>
      claimCandidate(ref, input.graph, "claimed", input.manifest.execution.defaultExecutor)
    );
  // Sequential claimNext prefers this list before implementations (task closed-loop).
  // Parallel selection may use one review to fill capacity after new implementations.
  const sequentialReviewCandidates = scopedReadyRefs
    .filter((ref) => getBlock(input.graph, ref).type === "review")
    .map((ref) =>
      claimCandidate(ref, input.graph, "claimed", input.manifest.execution.defaultExecutor)
    );
  const nextClaimable = claimHints.filter((hint) => hint.ready).map((hint) => hint.ref);
  // Ready implementation blocks are eligible for parallel selection; dependencies and
  // project scope remain the ordering authority.
  const nextParallelClaimable = claimHints
    .filter((hint) => hint.ready && hint.blockType === "implementation")
    .map((hint) => hint.ref);
  // Review blocks remain sequential-only.
  const nextSequentialClaimable = claimHints
    .filter((hint) => hint.ready && hint.blockType === "review")
    .map((hint) => hint.ref);
  const nextParallelDispatchable = claimHints
    .filter((hint) => hint.dispatchable)
    .map((hint) => hint.ref);
  const scopedNextSequentialClaimable = scopedReadyRefs.filter(
    (ref) => getBlock(input.graph, ref).type === "review"
  );

  return {
    scope,
    invalidScope,
    claimOrder: conflict
      ? blockedByClaimType(conflict.path, conflict.message)
      : buildClaimOrder({
          graph: input.graph,
          manifest: input.manifest,
          state: input.state,
          scope,
          blockType: input.blockType,
          projectGuard
        }),
    defaultClaimBlockedReason,
    claimHints,
    nextClaimable,
    nextParallelClaimable,
    nextSequentialClaimable,
    nextParallelDispatchable,
    scopedNextSequentialClaimable,
    sequentialImplementationCandidates,
    sequentialReviewCandidates,
    parallelBatchRefs: input.manifest.execution.parallel.enabled
      ? selectedParallelBatchRefs(input.graph, input.state, scopedReadyRefs, maxConcurrent)
      : [],
    firstProjectBlockedResult: firstProjectBlockedResult(
      input.graph,
      input.state,
      scope,
      input.blockType,
      projectGuard
    ),
    firstBlockedResult: firstBlockedResult(input.graph, input.state, scope),
    warnings: [...referenceIssues, ...reviewMaxCycleWarnings(input.graph, input.state)]
  };
}
