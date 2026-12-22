import { dispatchIdSchema, executionAttemptIdSchema } from "@planweave-ai/agent-host-protocol";
import {
  RemoteOwnershipConflictError,
  type WorkspaceExecutionRequest,
  type WorkspaceExecutionCoordinatorView,
  type RemoteBlockRuntimePort
} from "@planweave-ai/runtime";
import type {
  OwnerCanvasExecutionInput,
  OwnerCanvasRemoteOperations
} from "./workspaceExecutionOwnerCanvas.js";

export function obsoleteOwnerRetry(error: unknown) {
  return (
    error instanceof Error &&
    (error.message === "auto_run_retry_stale" ||
      (error instanceof RemoteOwnershipConflictError &&
        error.code === "remote_ownership_operation_conflict"))
  );
}

export type OwnerLocalWritebackContext = {
  request: WorkspaceExecutionRequest & { authority: { kind: "owner_canvas" } };
  view: WorkspaceExecutionCoordinatorView;
  runtime: RemoteBlockRuntimePort;
  retry?: OwnerCanvasExecutionInput["retry"];
  remoteOperations: OwnerCanvasRemoteOperations;
};

export async function writeBackOwnerCanvasExecution(
  input: OwnerLocalWritebackContext
): Promise<void> {
  if (input.view.handle.target !== "remote" || input.request.scope.kind !== "block") {
    throw new Error("owner_canvas_remote_block_handle_required");
  }
  const handle = input.view.handle;
  if (!handle.executionAttemptId) {
    if (input.retry) throw new Error("workspace_execution_start_unconfirmed");
    return;
  }
  const ref = input.request.scope.blockRef;
  const source = input.request.authority.expected;
  let active = false;
  try {
    const existing = await input.runtime.query({ ref, operationId: handle.operationId });
    const owner = existing.terminalReceipt ?? existing.ownership;
    if (
      !owner ||
      owner.sourceRevision !== source.contentRevision ||
      owner.graphFingerprint !== source.graphFingerprint ||
      owner.controlPlane !== "owner" ||
      ("dispatchId" in owner &&
        (owner.dispatchId !== handle.dispatchId ||
          owner.executionAttemptId !== handle.executionAttemptId))
    )
      throw new Error("workspace_execution_resume_mismatch");
    if (existing.terminalReceipt) return;
    if (input.retry)
      await input.runtime.claim({
        ref,
        retry: input.retry,
        operationId: handle.operationId,
        controlPlane: "owner",
        sourceRevision: source.contentRevision,
        graphFingerprint: source.graphFingerprint
      });
    active = existing.ownership?.phase === "active";
  } catch (error) {
    if (
      !(error instanceof RemoteOwnershipConflictError) ||
      error.code !== "remote_ownership_not_active"
    ) {
      throw error;
    }
    if (input.retry && input.view.session.phase === "stopped") return;
    await input.runtime.claim({
      ref,
      ...(input.retry ? { retry: input.retry } : {}),
      operationId: handle.operationId,
      controlPlane: "owner",
      sourceRevision: source.contentRevision,
      graphFingerprint: source.graphFingerprint
    });
  }
  const identity = {
    ref,
    operationId: handle.operationId,
    controlPlane: "owner" as const,
    sourceRevision: source.contentRevision,
    graphFingerprint: source.graphFingerprint,
    dispatchId: dispatchIdSchema.parse(handle.dispatchId),
    executionAttemptId: executionAttemptIdSchema.parse(handle.executionAttemptId)
  };
  if (!active) await input.runtime.activate(identity);
  if (input.view.session.phase === "completed") {
    const result = await input.remoteOperations.readOwnerRemoteOperationTerminalResult(
      handle.operationId
    );
    const metadata = result.metadata;
    if (
      metadata.operationId !== handle.operationId ||
      metadata.projectId !== input.request.authority.projectId ||
      metadata.canvasId !== input.request.authority.canvasId ||
      metadata.blockRef !== ref ||
      metadata.sourceRevision !== source.contentRevision ||
      metadata.graphFingerprint !== source.graphFingerprint ||
      metadata.dispatchId !== handle.dispatchId ||
      metadata.executionAttemptId !== handle.executionAttemptId
    ) {
      throw new Error("owner_canvas_terminal_result_identity_mismatch");
    }
    await input.runtime.complete({
      ...identity,
      reportArtifactRef: metadata.reportArtifactRef,
      reportBytes: new Uint8Array(result.reportBytes)
    });
    return;
  }
  if (input.view.session.phase === "failed" || input.view.session.phase === "stopped") {
    await input.runtime.fail({
      ...identity,
      failure: {
        code:
          input.view.session.phase === "stopped"
            ? "execution_cancelled"
            : "remote_execution_failed",
        message:
          input.view.session.error ??
          (input.view.session.phase === "stopped"
            ? "Remote operation was cancelled."
            : "Remote operation failed."),
        retryable: input.view.session.phase === "stopped"
      },
      ...(input.request.effectiveExecutor?.agentId
        ? { agentId: input.request.effectiveExecutor.agentId }
        : {})
    });
  }
}
