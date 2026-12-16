import type {
  CompiledExecutionGraph,
  PlanPackageManifest,
  RuntimeState,
  ValidationIssue
} from "../types.js";
import { reviewClaimForm } from "./claimReadiness.js";
import {
  canDispatchImplementationBlock,
  claimLimit,
  claimSlotBlockedReason,
  remoteClaimReferenceIssues,
  requireBlockState
} from "./selectors.js";

export type RemoteBlockDispatchReadiness =
  | { dispatchable: true; reason: null }
  | { dispatchable: false; reason: string };

/** Applies the same implementation and review readiness rules as remote inspection. */
export function remoteBlockDispatchReadiness(input: {
  graph: CompiledExecutionGraph;
  manifest: PlanPackageManifest;
  state: RuntimeState;
  ref: string;
  warnings?: readonly ValidationIssue[];
}): RemoteBlockDispatchReadiness {
  const issues = input.warnings ?? remoteClaimReferenceIssues(input.graph, input.state);
  const conflict = issues.find((issue) => issue.code === "remote_ownership_status_conflict");
  if (conflict) return { dispatchable: false, reason: conflict.message };
  const block = input.graph.blocksByRef.get(input.ref);
  const maxConcurrent = claimLimit(input.manifest);
  if (block?.type === "implementation") {
    return canDispatchImplementationBlock(input.graph, input.state, input.ref, { maxConcurrent })
      ? { dispatchable: true, reason: null }
      : {
          dispatchable: false,
          reason: `Block '${input.ref}' is not dispatchable right now.`
        };
  }
  if (block?.type === "review") {
    const form = reviewClaimForm(input.graph, input.state, input.ref);
    if (form.kind === "not_claimable") return { dispatchable: false, reason: form.reason };
    if (form.kind === "resume") {
      const review = requireBlockState(input.state, input.ref);
      const feedback = review.pendingFeedbackId
        ? input.state.feedback[review.pendingFeedbackId]
        : null;
      if (
        review.activeFeedbackId ||
        feedback?.status !== "resolved" ||
        feedback.sourceReviewBlockRef !== input.ref ||
        !feedback.latestSubmissionId ||
        input.state.currentReviewBlockRef !== input.ref ||
        !input.state.currentRefs.includes(input.ref)
      ) {
        return {
          dispatchable: false,
          reason: `Review block '${input.ref}' is already in progress.`
        };
      }
    }
    const reason = claimSlotBlockedReason(input.graph, input.state, input.ref, {
      maxConcurrent,
      reusingReviewSlot: form.kind === "resume"
    });
    return reason ? { dispatchable: false, reason } : { dispatchable: true, reason: null };
  }
  return {
    dispatchable: false,
    reason: `Block '${input.ref}' is not remotely executable.`
  };
}
