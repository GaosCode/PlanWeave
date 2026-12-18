import {
  canvasRuntimeStatusProjectionSchema,
  type CanvasRuntimeStatusProjection
} from "@planweave-ai/collaboration-protocol/canvas/status";
import { loadPlanGraphPackage } from "../plangraph/index.js";
import { resolveTaskCanvasWorkspace } from "./canvasApi.js";
import { resolvePackageWorkspace } from "../package/loadPackage.js";
import { createEmptyState, deriveRuntimeProgress } from "../state.js";
import { remoteClaimReferenceIssues } from "../taskManager/selectors.js";
import type { CompiledExecutionGraph, PackageWorkspaceRef, PlanPackageManifest } from "../types.js";
import {
  loadDesktopGraphViewModelContext,
  type DesktopGraphViewModelContext
} from "./graph/readModel.js";
import { remoteBlockDispatchReadiness } from "../taskManager/remoteBlockDispatchReadiness.js";

export const canvasProjectBlockedReason = "Project graph blockers are not complete.";

export type ReadAuthorizedCanvasRuntimeStatusInput = {
  projectRoot: PackageWorkspaceRef;
  canvasId: string;
  expectedPackageDir: string;
  scope: CanvasRuntimeStatusProjection["scope"];
  capturedAt?: string;
};

/**
 * Projects the owner Runtime state into the small, path-free status surface that
 * collaborators may read. Run identifiers, feedback bodies, ownership leases,
 * device paths, and executor state never cross this boundary.
 */
export async function readAuthorizedCanvasRuntimeStatus(
  input: ReadAuthorizedCanvasRuntimeStatusInput
): Promise<CanvasRuntimeStatusProjection> {
  const workspace =
    typeof input.projectRoot === "string"
      ? await resolveTaskCanvasWorkspace(input.projectRoot, input.canvasId)
      : await resolvePackageWorkspace(input.projectRoot);
  if (workspace.packageDir !== input.expectedPackageDir) {
    throw new Error("runtime_package_location_mismatch");
  }
  const context = await loadDesktopGraphViewModelContext(workspace);
  return buildAuthorizedCanvasRuntimeStatusProjection({
    context,
    scope: input.scope,
    capturedAt: input.capturedAt
  });
}

/**
 * Builds the redacted status from one Runtime context and its matching PlanGraph snapshot.
 * The package fingerprint can therefore never describe a later manifest than claim readiness.
 */
export async function buildAuthorizedCanvasRuntimeStatusProjection(input: {
  context: DesktopGraphViewModelContext;
  scope: CanvasRuntimeStatusProjection["scope"];
  capturedAt?: string;
}): Promise<CanvasRuntimeStatusProjection> {
  const { context } = input;
  const planGraphPackage = await loadPlanGraphPackage(context.workspace, {
    snapshot: {
      workspace: context.workspace,
      manifest: context.manifest,
      compiledGraph: context.graph
    }
  });
  const projectBlocked = new Set(
    context.status.claimHints
      .filter((hint) => hint.blockedByProject.length > 0)
      .map((hint) => hint.ref)
  );
  return canvasRuntimeStatusProjectionSchema.parse({
    schemaVersion: "canvas-runtime-status/v2",
    scope: input.scope,
    packageFingerprint: planGraphPackage.graph.packageFingerprint,
    capturedAt: input.capturedAt ?? new Date().toISOString(),
    tasks: context.status.tasks.map((task) => ({
      taskId: task.taskId,
      status: task.status,
      openFeedbackCount: task.openFeedbackCount
    })),
    blocks: context.status.blocks.map((block) => {
      const state = context.state.blocks[block.ref];
      if (!state) throw new Error(`runtime_block_state_missing:${block.ref}`);
      return {
        ref: block.ref,
        status: block.status,
        stopped: block.remoteExecution?.status === "stopped",
        completionReason: state.completionReason ?? null,
        blockedReason:
          state.blockedReason ??
          (projectBlocked.has(block.ref) && (block.status === "ready" || block.status === "planned")
            ? canvasProjectBlockedReason
            : null),
        divergenceReason: state.divergenceReason ?? null,
        dispatchable:
          !projectBlocked.has(block.ref) &&
          remoteBlockDispatchReadiness({
            graph: context.graph,
            manifest: context.manifest,
            state: context.state,
            ref: block.ref,
            warnings: context.status.warnings
          }).dispatchable
      };
    })
  });
}

export function deriveSharedCanvasRuntimeStatus(
  graph: CompiledExecutionGraph,
  manifest: PlanPackageManifest,
  status: Pick<CanvasRuntimeStatusProjection, "tasks" | "blocks">
): Pick<CanvasRuntimeStatusProjection, "tasks" | "blocks"> {
  const state = createEmptyState();
  const blocks = Object.fromEntries(status.blocks.map((block) => [block.ref, block]));
  for (const block of status.blocks) {
    if (block.status !== "in_progress") continue;
    state.currentRefs.push(block.ref);
    if (graph.blocksByRef.get(block.ref)?.type === "review") {
      state.currentReviewBlockRef ??= block.ref;
    }
  }
  let ambiguousFeedback = false;
  for (const task of status.tasks) {
    state.tasks[task.taskId] = { status: "planned", openFeedbackCount: task.openFeedbackCount };
    if (task.openFeedbackCount === 0) continue;
    const reviews = graph.reviewBlocksByTask.get(task.taskId);
    if (!reviews?.length) throw new Error("canvas_runtime_status_feedback_source_missing");
    if (
      task.openFeedbackCount !== 1 ||
      !reviews.some((ref) => blocks[ref]?.status === "in_progress")
    ) {
      ambiguousFeedback = true;
    }
  }
  deriveRuntimeProgress(graph, state, blocks);
  const warnings = remoteClaimReferenceIssues(graph, state);
  return {
    tasks: status.tasks.map(({ taskId }) => ({ taskId, ...state.tasks[taskId] })),
    blocks: status.blocks.map((block) => ({
      ...block,
      status: state.blocks[block.ref].status,
      dispatchable:
        !ambiguousFeedback &&
        block.blockedReason === null &&
        remoteBlockDispatchReadiness({ graph, manifest, state, ref: block.ref, warnings })
          .dispatchable
    }))
  };
}
