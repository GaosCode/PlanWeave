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
      return { version: release.version, reason: null };
    return undefined;
  }
  if (block.blockedRecordId) return { version: block.blockedRecordId, reason: block.blockedReason };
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
    reason: block.blockedReason
  };
}

export async function withRetrySnapshot(workspace: ProjectWorkspace, state: DesktopAutoRunState) {
  if (state.phase !== "blocked" && state.phase !== "failed") return state;
  const ref = state.explanation.nextAction.ref ?? state.currentRef;
  if (!ref) return state;
  const record = await readBlockedRecord(workspace, ref, state);
  if (!record || record.version === state.retryBlockVersion) return state;
  const error = record.reason ?? state.error;
  const latestOutputSummary = error ?? state.latestOutputSummary;
  return {
    ...state,
    retryBlockVersion: record.version,
    error,
    latestOutputSummary,
    explanation: {
      ...state.explanation,
      error,
      latestOutputSummary,
      nextAction: {
        ...state.explanation.nextAction,
        message: error ?? state.explanation.nextAction.message
      }
    }
  };
}
