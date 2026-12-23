import { dispatchIdSchema, executionAttemptIdSchema } from "@planweave-ai/agent-host-protocol";
import { isDeepStrictEqual } from "node:util";
import {
  remoteRetryStartId,
  type DesktopWorkspaceExecutionStartInput
} from "../shared/workspaceExecution.js";
import type {
  OwnerSettlement,
  WorkspaceExecutionStartIntents
} from "./workspaceExecutionStartIntents.js";
import { workspaceStartDispatchKey } from "./workspaceExecutionStartIntents.js";
import type { DesktopWorkspaceExecutionSessionRepository } from "./workspaceExecutionDesktopSessionRepository.js";
import {
  RemoteOwnershipConflictError,
  createRemoteBlockRuntimePort,
  resolveTaskCanvasWorkspace,
  type RemoteBlockBindingView,
  type WorkspaceExecutionSessionRecord,
  type WorkspaceExecutionRequest,
  type WorkspaceExecutionCoordinatorView,
  type RemoteBlockRuntimePort
} from "@planweave-ai/runtime";
import {
  ownerCanvasSessionBinding,
  ownerSessionStorage,
  type OwnerCanvasExecutionInput,
  type OwnerCanvasRemoteOperations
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
  recovering?: boolean;
  remoteOperations: OwnerCanvasRemoteOperations;
};

function matchesOwnerOperation(
  owner: RemoteBlockBindingView["terminalReceipt"] | RemoteBlockBindingView["ownership"],
  source: OwnerLocalWritebackContext["request"]["authority"]["expected"],
  handle: Extract<WorkspaceExecutionCoordinatorView["handle"], { target: "remote" }>
) {
  return (
    owner &&
    owner.operationId === handle.operationId &&
    owner.sourceRevision === source.contentRevision &&
    owner.graphFingerprint === source.graphFingerprint &&
    owner.controlPlane === "owner" &&
    (!("dispatchId" in owner) ||
      (owner.dispatchId === handle.dispatchId &&
        owner.executionAttemptId === handle.executionAttemptId))
  );
}

function settlementIdentity(
  input: OwnerCanvasExecutionInput,
  session: WorkspaceExecutionSessionRecord
): OwnerSettlement | undefined {
  const state = session.workspaceExecution;
  const handle = state?.handle;
  if (
    handle?.target !== "remote" ||
    !handle.executionAttemptId ||
    (session.phase !== "completed" && session.phase !== "failed" && session.phase !== "stopped")
  )
    return;
  const binding = ownerCanvasSessionBinding(input, state);
  if (
    !binding ||
    !input.retry ||
    !input.startRequestId ||
    state?.dispatchIntent?.idempotencyKey !== workspaceStartDispatchKey(input.startRequestId) ||
    state.dispatchIntent.agentEndpointId !== input.agentEndpointId ||
    session.scope.kind !== "block" ||
    session.scope.blockRef !== input.blockRef ||
    handle.runSessionId !== session.sessionId ||
    handle.agentEndpointId !== input.agentEndpointId ||
    session.canvasId !== input.locator.canvasId ||
    binding.contentAuthority.packageWorkspace !== input.locator.projectRoot ||
    binding.contentRevision !== binding.contentAuthority.expected.contentRevision ||
    binding.graphFingerprint !== binding.contentAuthority.expected.graphFingerprint
  )
    throw new Error("workspace_execution_resume_mismatch");
  return {
    startRequestId: input.startRequestId,
    sessionId: session.sessionId,
    phase: session.phase,
    bindingId: binding.bindingId,
    operationId: handle.operationId,
    dispatchId: handle.dispatchId,
    executionAttemptId: handle.executionAttemptId,
    sourceRevision: binding.contentRevision,
    graphFingerprint: binding.graphFingerprint
  };
}

export async function recordOwnerSettlement(
  starts: WorkspaceExecutionStartIntents,
  sessions: DesktopWorkspaceExecutionSessionRepository,
  input: OwnerCanvasExecutionInput,
  session: Pick<WorkspaceExecutionSessionRecord, "sessionId" | "stateVersion" | "phase">,
  handle: WorkspaceExecutionCoordinatorView["handle"]
) {
  const storage = ownerSessionStorage(input.locator);
  await sessions.withMutation(storage, async () => {
    const record = await starts.read(input);
    const latest = (await sessions.get(storage, session.sessionId)).session;
    if (
      !record ||
      latest.stateVersion !== session.stateVersion ||
      latest.phase !== session.phase ||
      !isDeepStrictEqual(latest.workspaceExecution?.handle, handle)
    )
      throw new Error("workspace_execution_resume_mismatch");
    const ownerSettlement = settlementIdentity(input, latest);
    if (
      !ownerSettlement ||
      (record.ownerSettlement && !isDeepStrictEqual(record.ownerSettlement, ownerSettlement))
    )
      throw new Error("workspace_execution_resume_mismatch");
    if (!record.ownerSettlement) await starts.write({ ...record, ownerSettlement });
  });
}

export async function hasSettledOwnerRetry(
  input: OwnerCanvasExecutionInput,
  session: WorkspaceExecutionSessionRecord,
  stored: OwnerSettlement | undefined
) {
  const identity = settlementIdentity(input, session);
  if (stored) {
    if (!isDeepStrictEqual(stored, identity))
      throw new Error("workspace_execution_resume_mismatch");
    return true;
  }
  const handle = session.workspaceExecution?.handle;
  if (!identity || handle?.target !== "remote") return false;
  const workspace = await resolveTaskCanvasWorkspace(
    input.locator.projectRoot,
    input.locator.canvasId
  );
  if (workspace.id !== input.locator.projectId) throw new Error("auto_run_retry_stale");
  const runtime = createRemoteBlockRuntimePort({ projectRoot: workspace });
  try {
    const view = await runtime.query({ ref: input.blockRef, operationId: handle.operationId });
    const receipt = view.terminalReceipt;
    return (
      !view.ownership &&
      receipt?.outcome === (session.phase === "completed" ? "completed" : "failed") &&
      matchesOwnerOperation(
        receipt,
        { contentRevision: identity.sourceRevision, graphFingerprint: identity.graphFingerprint },
        handle
      )
    );
  } catch (error) {
    if (
      error instanceof RemoteOwnershipConflictError &&
      (error.code === "remote_ownership_not_active" ||
        error.code === "remote_ownership_operation_conflict")
    )
      return false;
    throw error;
  }
}

export async function writeBackOwnerCanvasExecution(
  input: OwnerLocalWritebackContext,
  start: DesktopWorkspaceExecutionStartInput,
  starts: WorkspaceExecutionStartIntents,
  sessions: DesktopWorkspaceExecutionSessionRepository
): Promise<void> {
  const settled = await writeBack(input);
  if (!settled || !input.retry || start.locator.kind !== "owner_canvas") return;
  await recordOwnerSettlement(
    starts,
    sessions,
    {
      locator: start.locator,
      blockRef: start.blockRef,
      agentEndpointId: start.agentEndpointId,
      effectiveExecutor: start.effectiveExecutor,
      retry: input.retry,
      startRequestId: remoteRetryStartId(input.retry.requestId)
    },
    input.view.session,
    input.view.handle
  );
}

async function writeBack(input: OwnerLocalWritebackContext) {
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
  const phase = input.view.session.phase;
  let existing: RemoteBlockBindingView | undefined;
  try {
    existing = await input.runtime.query({ ref, operationId: handle.operationId });
  } catch (error) {
    if (
      !(error instanceof RemoteOwnershipConflictError) ||
      error.code !== "remote_ownership_not_active"
    )
      throw error;
    if (input.retry && phase === "stopped") return true;
  }
  if (existing) {
    const owner = existing.terminalReceipt ?? existing.ownership;
    if (!matchesOwnerOperation(owner, source, handle))
      throw new Error("workspace_execution_resume_mismatch");
    if (existing.terminalReceipt) {
      return (
        !existing.ownership &&
        (phase === "completed"
          ? existing.terminalReceipt.outcome === "completed"
          : (phase === "failed" || phase === "stopped") &&
            existing.terminalReceipt.outcome === "failed")
      );
    }
  }
  if (!existing || input.retry) {
    try {
      await input.runtime.claim({
        ref,
        ...(input.retry ? { retry: input.retry } : {}),
        operationId: handle.operationId,
        controlPlane: "owner",
        sourceRevision: source.contentRevision,
        graphFingerprint: source.graphFingerprint
      });
    } catch (claimError) {
      if (
        !existing &&
        input.recovering &&
        input.retry &&
        (phase === "completed" || phase === "failed") &&
        claimError instanceof Error &&
        claimError.message === "auto_run_retry_stale"
      )
        return true;
      throw claimError;
    }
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
  if (existing?.ownership?.phase !== "active") await input.runtime.activate(identity);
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
    return true;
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
    return true;
  }
}
