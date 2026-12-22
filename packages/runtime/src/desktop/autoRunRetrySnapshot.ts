import type { RemoteRetryClaim } from "../schema/remoteRetry.js";
import { readLatestAutoRunStatePointer } from "./runStatePointer.js";
import { listPersistedAutoRunStates, readRawPersistedAutoRunState } from "./runStateRepository.js";
import { sameAutoRunOwner } from "./autoRunIdentity.js";
import { stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { readState } from "../state.js";
import { sameSnapshotFile } from "../package/packageSnapshotRead.js";
import type { ProjectWorkspace } from "../types.js";
import type { DesktopAutoRunState } from "./types.js";

export function retryReleaseOwner(state: DesktopAutoRunState) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        state.projectRoot,
        state.canvasId,
        state.runId,
        state.runSessionId,
        state.statePath,
        state.eventLogPath,
        state.scope,
        state.startedAt,
        state.updatedAt,
        state.phase,
        state.currentRef,
        state.stepCount
      ])
    )
    .digest("hex");
}

export async function remoteRetryRelease(
  workspace: ProjectWorkspace,
  ref: string,
  retry: RemoteRetryClaim
) {
  const { current, effective } = await readRetryRuns(workspace, retry.runId);
  if (!current || !effective || effective.runId !== retry.runId || retryRef(effective) !== ref)
    throw new Error("auto_run_retry_stale");
  const owner = retryReleaseOwner(effective);
  const attempt = createHash("sha256")
    .update(
      JSON.stringify([
        workspace.id,
        workspace.rootPath,
        workspace.projectCreatedAt,
        workspace.stateFile,
        workspace.packageStorageIdentity,
        workspace.resultsStorageIdentity,
        ref,
        owner,
        retryReleaseOwner(current),
        retry.runVersion,
        retry.version,
        retry.requestId
      ])
    )
    .digest("hex");
  return { owner, version: retry.version, attempt };
}

export async function readBlockedRecord(
  workspace: ProjectWorkspace,
  ref: string,
  display?: DesktopAutoRunState
) {
  const { stateFile } = workspace;
  const state = await readState(stateFile);
  const block = state.blocks[ref];
  if (block?.status !== "blocked") {
    const release = block?.retryRelease;
    if (
      display &&
      release &&
      (block.status === "ready" || block.status === "planned") &&
      release.owner === retryReleaseOwner(display)
    )
      return { version: release.version, reason: null, blocked: false };
    return undefined;
  }
  if (block.blockedRecordId)
    return { version: block.blockedRecordId, blocked: true, reason: block.blockedReason ?? null };
  const before = await stat(stateFile, { bigint: true });
  const legacy = (await readState(stateFile)).blocks[ref];
  if (
    !sameSnapshotFile(before, await stat(stateFile, { bigint: true })) ||
    legacy?.status !== "blocked" ||
    legacy.blockedRecordId ||
    legacy.blockedReason !== block.blockedReason
  )
    throw new Error("auto_run_retry_stale");
  const stamp = [before.dev, before.ino, before.size, before.mtimeNs, before.ctimeNs].map(String);
  return {
    version: createHash("sha256")
      .update(JSON.stringify([ref, ...stamp]))
      .digest("hex"),
    blocked: true,
    reason: block.blockedReason ?? null
  };
}

export function effectiveAutoRunForCanvas(
  candidate: DesktopAutoRunState,
  projectRoot: string,
  canvasId: string | null
) {
  return (
    candidate.projectRoot === projectRoot &&
    candidate.canvasId === canvasId &&
    candidate.stepCount > 0
  );
}

export async function readRetryRuns(workspace: ProjectWorkspace, runId?: string) {
  const pointer = await readLatestAutoRunStatePointer(workspace);
  if (pointer && !pointer.selectedRunId) return { current: null, effective: null };
  const current = pointer?.selectedRunId
    ? await readRawPersistedAutoRunState(workspace, pointer.selectedRunId)
    : (await listPersistedAutoRunStates(workspace))[0];

  const effective =
    current &&
    current.phase === "completed" &&
    current.stepCount === 0 &&
    runId &&
    runId !== current.runId
      ? (await listPersistedAutoRunStates(workspace)).find((run) =>
          effectiveAutoRunForCanvas(run, current.projectRoot, current.canvasId)
        )
      : current;
  return { current, effective };
}

export function retryRef(state: DesktopAutoRunState) {
  if (state.phase !== "blocked" && state.phase !== "failed") return null;
  const ref = state.explanation.nextAction.ref;
  if (ref && state.currentRef && ref !== state.currentRef) return null;
  return ref ?? state.currentRef;
}

export async function withRecordedRetryVersion(
  workspace: ProjectWorkspace,
  state: DesktopAutoRunState
) {
  const { retryBlock: _projection, retryBlockVersion: _version, ...facts } = state;
  const ref = retryRef(state);
  if (!ref) return facts;
  const record = await readBlockedRecord(workspace, ref);
  return record ? { ...facts, retryBlockVersion: record.version } : facts;
}

export async function withRetrySnapshot(
  workspace: ProjectWorkspace,
  state: DesktopAutoRunState,
  historical = false
) {
  const ref = retryRef(state);
  if (!ref) return state;
  const record = await readBlockedRecord(workspace, ref, state);
  let eligible = record?.blocked === true;
  if (eligible && historical) {
    const { effective } = await readRetryRuns(workspace, state.runId);
    eligible =
      !!effective &&
      sameAutoRunOwner(state, effective) &&
      effective.updatedAt === state.updatedAt &&
      effective.phase === state.phase;
  }
  return {
    ...state,
    retryBlockVersion: record?.version,
    retryBlock: { ref, reason: record?.reason ?? null, eligible }
  };
}
