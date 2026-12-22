import { createBlockedRecord } from "./blockedRecord.js";
import {
  activeRemoteBlockOwnershipSchema,
  preparingRemoteBlockOwnershipSchema,
  remoteInterruptionSchema,
  remoteOperationReceiptSchema,
  type ActiveRemoteBlockOwnershipInput,
  type BoundRemoteRetryReceipt,
  type PreparingRemoteBlockOwnershipInput,
  type RemoteBlockOwnership,
  type RemoteInterruption,
  type RemoteOperationReceipt,
  type RemoteRetryReceipt
} from "../schema/remoteOwnership.js";
import type { NormalizedFailure } from "@planweave-ai/agent-host-protocol/browser";
import type { BlockState, BlockStatus, BlockType } from "../types.js";

export type RemoteOwnershipConflictCode =
  | "remote_ownership_requires_executable_block"
  /** @deprecated Alias of remote_ownership_requires_executable_block */
  | "remote_ownership_requires_implementation"
  | "remote_ownership_requires_ready_block"
  | "remote_ownership_operation_conflict"
  | "remote_ownership_source_conflict"
  | "remote_ownership_not_preparing"
  | "remote_ownership_activation_conflict"
  | "remote_ownership_not_active"
  | "remote_ownership_terminal_conflict"
  | "remote_ownership_status_conflict"
  | "remote_ownership_source_drift";

export class RemoteOwnershipConflictError extends Error {
  readonly code: RemoteOwnershipConflictCode;

  constructor(code: RemoteOwnershipConflictCode, message: string) {
    super(message);
    this.name = "RemoteOwnershipConflictError";
    this.code = code;
  }
}

type RemoteOperationSource = Pick<
  RemoteBlockOwnership,
  "operationId" | "sourceRevision" | "graphFingerprint" | "controlPlane"
>;

function sameSource(owner: RemoteOperationSource, source: RemoteOperationSource): boolean {
  return (
    owner.operationId === source.operationId &&
    owner.sourceRevision === source.sourceRevision &&
    owner.graphFingerprint === source.graphFingerprint &&
    (owner.controlPlane ?? "collaboration") === (source.controlPlane ?? "collaboration")
  );
}

/** Remote ownership is valid for every auto-run block type (implementation + review). */
function assertRemoteExecutableBlockType(blockType: BlockType): void {
  if (blockType !== "implementation" && blockType !== "review") {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_requires_executable_block",
      `Block type '${blockType}' cannot have remote ownership.`
    );
  }
}

/** Legacy untyped receipts belong only to implementation blocks. */
export function remoteOperationReceiptMatchesBlockType(
  receipt: RemoteOperationReceipt,
  blockType: BlockType
): boolean {
  return receipt.blockType === undefined
    ? blockType === "implementation"
    : receipt.blockType === blockType;
}

export function assertRemoteBlockOwnershipInvariant(options: {
  blockType: BlockType;
  blockState: BlockState;
}): void {
  if (!options.blockState.remoteOwnership) {
    return;
  }
  assertRemoteExecutableBlockType(options.blockType);
  if (options.blockState.status !== "in_progress" && options.blockState.status !== "diverged") {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_status_conflict",
      `Remote ownership cannot be retained by a '${options.blockState.status}' block.`
    );
  }
}

export function assertSameRemoteOwnershipGeneration(
  owner: RemoteBlockOwnership,
  requested: RemoteOperationSource
): void {
  if (owner.operationId !== requested.operationId) {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_operation_conflict",
      `Remote operation '${requested.operationId}' conflicts with owner '${owner.operationId}'.`
    );
  }
  if (!sameSource(owner, requested)) {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_source_conflict",
      `Remote operation '${requested.operationId}' does not match its recorded source evidence.`
    );
  }
}

export type ActiveRemoteOperationIdentity = Omit<ActiveRemoteBlockOwnershipInput, "phase">;

export function assertActiveRemoteBlockOwnership(options: {
  blockType: BlockType;
  blockState: BlockState;
  ownership: ActiveRemoteOperationIdentity;
}): RemoteBlockOwnership & { phase: "active" } {
  assertRemoteExecutableBlockType(options.blockType);
  assertRemoteBlockOwnershipInvariant(options);
  const requested = activeRemoteBlockOwnershipSchema.parse({
    phase: "active",
    ...options.ownership
  });
  const current = options.blockState.remoteOwnership;
  if (!current || current.phase !== "active") {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_not_active",
      "The block is not bound to an active remote dispatch and execution attempt."
    );
  }
  assertSameRemoteOwnershipGeneration(current, requested);
  if (
    current.dispatchId !== requested.dispatchId ||
    current.executionAttemptId !== requested.executionAttemptId
  ) {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_activation_conflict",
      `Remote operation '${requested.operationId}' is bound to another dispatch or attempt.`
    );
  }
  return current;
}

export function matchesRemoteOperationReceipt(
  receipt: RemoteOperationReceipt | undefined,
  identity: ActiveRemoteOperationIdentity
): boolean {
  return Boolean(
    receipt &&
      sameSource(receipt, identity) &&
      receipt.dispatchId === identity.dispatchId &&
      receipt.executionAttemptId === identity.executionAttemptId
  );
}

/**
 * Start one remote ownership generation. A local in-progress block cannot be retrofitted.
 * Replaying the same preparation is idempotent; a different operation or source conflicts.
 */
export function prepareRemoteBlockOwnership(options: {
  blockType: BlockType;
  blockState: BlockState;
  ownership: Omit<PreparingRemoteBlockOwnershipInput, "phase">;
}): BlockState {
  assertRemoteExecutableBlockType(options.blockType);
  assertRemoteBlockOwnershipInvariant(options);
  const requested = preparingRemoteBlockOwnershipSchema.parse({
    phase: "preparing",
    ...options.ownership
  });
  const current = options.blockState.remoteOwnership;
  if (current) {
    assertSameRemoteOwnershipGeneration(current, requested);
    return options.blockState;
  }
  const isReviewResume =
    options.blockType === "review" &&
    options.blockState.status === "in_progress" &&
    options.blockState.remoteOwnership === undefined;
  if (options.blockState.status !== "ready" && !isReviewResume) {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_requires_ready_block",
      options.blockState.status === "in_progress"
        ? "A local in-progress block cannot be retroactively assigned a remote owner."
        : `A remote ownership generation requires a ready block, got '${options.blockState.status}'.`
    );
  }
  return {
    ...options.blockState,
    status: "in_progress",
    remoteOwnership: requested
  };
}

/** Activate exactly the dispatch/attempt produced for the preparing operation. */
export function activateRemoteBlockOwnership(options: {
  blockType: BlockType;
  blockState: BlockState;
  ownership: Omit<ActiveRemoteBlockOwnershipInput, "phase">;
}): BlockState {
  assertRemoteExecutableBlockType(options.blockType);
  assertRemoteBlockOwnershipInvariant(options);
  const requested = activeRemoteBlockOwnershipSchema.parse({
    phase: "active",
    ...options.ownership
  });
  const current = options.blockState.remoteOwnership;
  if (!current) {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_not_preparing",
      "Remote ownership must be prepared before dispatch activation."
    );
  }
  assertSameRemoteOwnershipGeneration(current, requested);
  if (options.blockState.status !== "in_progress") {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_not_preparing",
      `Remote ownership in '${options.blockState.status}' cannot be activated.`
    );
  }
  if (current.phase === "active") {
    if (
      current.dispatchId === requested.dispatchId &&
      current.executionAttemptId === requested.executionAttemptId
    ) {
      return options.blockState;
    }
    throw new RemoteOwnershipConflictError(
      "remote_ownership_activation_conflict",
      `Remote operation '${requested.operationId}' is already bound to another dispatch or attempt.`
    );
  }
  return { ...options.blockState, remoteOwnership: requested };
}

/**
 * Preserve exact ownership after package drift so late writes can still be rejected by identity.
 * Diverged ownership cannot be activated or otherwise advanced until explicitly resolved.
 */
export function markRemoteBlockOwnershipSourceDrift(options: {
  blockType: BlockType;
  blockState: BlockState;
  sourceRevision: string;
  graphFingerprint: string;
  reason: string;
  retryReceipt?: BoundRemoteRetryReceipt;
}): BlockState {
  assertRemoteExecutableBlockType(options.blockType);
  assertRemoteBlockOwnershipInvariant(options);
  const owner = options.blockState.remoteOwnership;
  if (!owner) {
    return options.blockState;
  }
  const currentSource = preparingRemoteBlockOwnershipSchema.parse({
    phase: "preparing",
    operationId: owner.operationId,
    sourceRevision: options.sourceRevision,
    graphFingerprint: options.graphFingerprint,
    ...(owner.controlPlane ? { controlPlane: owner.controlPlane } : {})
  });
  if (
    owner.sourceRevision === currentSource.sourceRevision &&
    owner.graphFingerprint === currentSource.graphFingerprint
  ) {
    return options.blockState;
  }
  const currentRetry = options.blockState.remoteRetryReceipt;
  if (currentRetry && currentRetry.outcome !== "committed") {
    return options.blockState;
  }
  const reason = options.reason.trim();
  if (!reason) {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_source_drift",
      "Remote ownership source drift requires a non-empty reason."
    );
  }
  const retry = options.retryReceipt ?? currentRetry;
  let receipt: RemoteRetryReceipt | undefined;
  if (retry) {
    receipt = { ...retry, outcome: "source_rejected" };
  } else if (owner.phase === "active") {
    const attempt = {
      dispatchId: owner.dispatchId,
      executionAttemptId: owner.executionAttemptId
    };
    if (options.blockState.remoteInterruption?.resumable === false) {
      receipt = { ...attempt, outcome: "source_invalidated" };
    } else if (options.blockState.status === "in_progress") {
      receipt = { ...attempt, outcome: "active_source_invalidated" };
    }
  }
  return {
    ...options.blockState,
    status: "diverged",
    divergenceReason: reason,
    remoteOwnership: owner,
    remoteInterruption: undefined,
    ...(receipt ? { remoteRetryReceipt: receipt } : {})
  };
}

export function interruptRemoteBlockOwnership(options: {
  blockType: BlockType;
  blockState: BlockState;
  ownership: ActiveRemoteOperationIdentity;
  interruption: RemoteInterruption;
  reason: string;
}): BlockState {
  assertActiveRemoteBlockOwnership(options);
  const interruption = remoteInterruptionSchema.parse(options.interruption);
  const reason = options.reason.trim();
  if (!reason) {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_status_conflict",
      "Remote interruption requires a non-empty public reason."
    );
  }
  if (options.blockState.status === "diverged") {
    if (
      options.blockState.remoteInterruption?.reason === interruption.reason &&
      options.blockState.remoteInterruption.resumable === interruption.resumable &&
      options.blockState.divergenceReason === reason
    ) {
      return options.blockState;
    }
    throw new RemoteOwnershipConflictError(
      "remote_ownership_terminal_conflict",
      "The remote operation is already diverged for a different reason."
    );
  }
  if (options.blockState.status !== "in_progress") {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_status_conflict",
      `Remote interruption cannot be recorded from '${options.blockState.status}'.`
    );
  }
  return {
    ...options.blockState,
    status: "diverged",
    divergenceReason: reason,
    remoteRetryReceipt: undefined,
    remoteInterruption: interruption
  };
}

type RemoteAttemptIdentity = Pick<
  ActiveRemoteOperationIdentity,
  "dispatchId" | "executionAttemptId"
>;

export function assertRemoteRetryReplacement(
  original: RemoteAttemptIdentity,
  replacement: RemoteAttemptIdentity
): void {
  if (
    replacement.dispatchId === original.dispatchId ||
    replacement.executionAttemptId === original.executionAttemptId
  ) {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_activation_conflict",
      "A remote retry must use new dispatch and execution attempt identities."
    );
  }
}

export function retryRemoteBlockOwnership(options: {
  blockType: BlockType;
  blockState: BlockState;
  ownership: ActiveRemoteOperationIdentity;
  newDispatchId: string;
  newExecutionAttemptId: string;
}): BlockState {
  const current = assertActiveRemoteBlockOwnership(options);
  if (
    options.blockState.status !== "diverged" ||
    !options.blockState.remoteInterruption ||
    options.blockState.remoteInterruption.resumable
  ) {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_status_conflict",
      "A new remote attempt requires a non-resumable interrupted ownership."
    );
  }
  const retried = activeRemoteBlockOwnershipSchema.parse({
    ...current,
    dispatchId: options.newDispatchId,
    executionAttemptId: options.newExecutionAttemptId
  });
  assertRemoteRetryReplacement(current, retried);
  const {
    divergenceReason: _divergenceReason,
    remoteInterruption: _remoteInterruption,
    ...state
  } = options.blockState;
  return { ...state, status: "in_progress", remoteOwnership: retried };
}

export function resumeRemoteBlockOwnership(options: {
  blockType: BlockType;
  blockState: BlockState;
  ownership: ActiveRemoteOperationIdentity;
}): BlockState {
  assertActiveRemoteBlockOwnership(options);
  if (
    options.blockState.status !== "diverged" ||
    options.blockState.remoteInterruption?.resumable !== true
  ) {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_status_conflict",
      "Remote resume requires a resumable interrupted ownership."
    );
  }
  const {
    divergenceReason: _divergenceReason,
    remoteInterruption: _remoteInterruption,
    ...state
  } = options.blockState;
  return { ...state, status: "in_progress" };
}

export function completeRemoteBlockOwnership(options: {
  blockType: BlockType;
  blockState: BlockState;
  ownership: ActiveRemoteOperationIdentity;
  runId: string;
}): BlockState {
  assertActiveRemoteBlockOwnership(options);
  const receipt = remoteOperationReceiptSchema.parse({
    outcome: "completed",
    ...options.ownership,
    runId: options.runId,
    blockType: options.blockType === "review" ? "review" : "implementation"
  });
  const cleared = withoutRemoteBlockOwnership(options.blockState, "completed");
  return { ...cleared, lastRunId: options.runId, remoteOperationReceipt: receipt };
}

/**
 * After remote Host writeback, release active ownership while keeping domain status.
 *
 * Terminal domain outcomes (completed / blocked) get an immutable remoteOperationReceipt.
 * Non-terminal review outcomes such as needs_changes (still in_progress with open feedback)
 * only clear ownership — a completed receipt is not allowed on non-terminal block status.
 */
export function sealRemoteBlockOperationCompleted(options: {
  blockType: BlockType;
  blockState: BlockState;
  ownership: ActiveRemoteOperationIdentity;
  runId: string;
}): BlockState {
  const cleared = clearRemoteBlockOperationState(options.blockState);
  if (options.blockState.status !== "completed" && options.blockState.status !== "blocked") {
    return cleared;
  }
  if (options.blockState.status === "blocked") {
    // Failed domain outcomes should use failRemoteBlockOwnership; keep ownership-free.
    return cleared;
  }
  const receipt = remoteOperationReceiptSchema.parse({
    outcome: "completed",
    ...options.ownership,
    runId: options.runId,
    blockType: options.blockType === "review" ? "review" : "implementation"
  });
  return {
    ...cleared,
    lastRunId: options.runId,
    remoteOperationReceipt: receipt
  };
}

export function failRemoteBlockOwnership(options: {
  blockType: BlockType;
  blockState: BlockState;
  ownership: ActiveRemoteOperationIdentity;
  failure: NormalizedFailure;
  blockedReason: string;
  runId?: string;
}): BlockState {
  assertActiveRemoteBlockOwnership(options);
  const receipt = remoteOperationReceiptSchema.parse({
    outcome: "failed",
    ...options.ownership,
    failure: options.failure,
    blockType: options.blockType === "review" ? "review" : "implementation"
  });
  const cleared = withoutRemoteBlockOwnership(options.blockState, "blocked");
  return {
    ...cleared,
    ...createBlockedRecord(options.blockedReason),
    remoteOperationReceipt: receipt,
    ...(options.runId ? { lastRunId: options.runId } : {})
  };
}

/** Verify the stopped generation before claiming a fresh execution. */
export function restoreStoppedRemoteBlock(
  blockState: BlockState,
  prior: { operationId: string; executionAttemptId: string }
): BlockState {
  const receipt = blockState.remoteOperationReceipt;
  if (
    blockState.remoteOwnership ||
    blockState.status !== "blocked" ||
    receipt?.outcome !== "failed" ||
    receipt.failure.code !== "execution_cancelled" ||
    receipt.operationId !== prior.operationId ||
    receipt.executionAttemptId !== prior.executionAttemptId
  ) {
    throw new RemoteOwnershipConflictError(
      "remote_ownership_status_conflict",
      "Only the current stopped execution can be restored."
    );
  }
  const {
    blockedReason: _reason,
    blockedRecordId: _record,
    ...rest
  } = clearRemoteBlockOperationState(blockState);
  return { ...rest, status: "ready" };
}

/** Remove ownership whenever a mutation leaves remote execution lifecycle control. */
export function withoutRemoteBlockOwnership(
  blockState: BlockState,
  status: Exclude<BlockStatus, "in_progress" | "diverged">
): BlockState {
  const { blockedRecordId: _record, ...rest } = clearRemoteBlockOperationState(blockState);
  return { ...rest, status };
}

export function clearRemoteBlockOperationState(blockState: BlockState): BlockState {
  const {
    retryRelease: _release,
    retryClaim: _claim,
    remoteOwnership: _remoteOwnership,
    remoteInterruption: _remoteInterruption,
    remoteRetryReceipt: _remoteRetryReceipt,
    remoteOperationReceipt: _remoteOperationReceipt,
    ...rest
  } = blockState;
  return rest;
}
