import { pendingStopState, pendingStopMessage } from "./autoRunStopCleanup.js";
import { resolveTaskCanvasWorkspace } from "./canvasApi.js";
import { listExecutorProfilesForManifest } from "../autoRun/executors.js";
import { loadPackage } from "../package/loadPackage.js";
import type { RunSessionAutoRunSummary } from "../runSessions/index.js";
import type { PackageWorkspaceRef, ProjectWorkspace, ValidationIssue } from "../types.js";
import {
  recoverAllPendingTransitions,
  recoverPendingTransition,
  type SessionSummaryBuilder,
  type TransitionDiagnostic
} from "./autoRunTransition.js";
import {
  listPersistedAutoRunStatesWithDiagnostics,
  listRunDirectories,
  readLatestPersistedAutoRunState,
  readPersistedAutoRunEventLog
} from "./runStateRepository.js";
import type {
  DesktopAutoRunEventLog,
  DesktopAutoRunState,
  DesktopLatestAutoRunSummary
} from "./types.js";
import { isNonTerminalAutoRunPhase, isRecoverableAutoRunPhase } from "./autoRunPhasePolicy.js";
import { cloneAutoRunState } from "./runStateStore.js";
import type { autoRunMemoryScope } from "./autoRunMemoryScope.js";
import { withRetrySnapshot } from "./autoRunRetrySnapshot.js";
type WorkspaceMemory = ReturnType<typeof autoRunMemoryScope>;
type DesktopRunSessionStopReason = RunSessionAutoRunSummary["stopReason"];

export const buildAutoRunSessionSummary: SessionSummaryBuilder = async (
  workspace,
  state,
  eventType
) => autoRunSessionSummary(workspace, state, stopReasonForAutoRunEvent(eventType));

function transitionValidationIssue(diagnostic: TransitionDiagnostic): ValidationIssue {
  return {
    code: diagnostic.code,
    message: diagnostic.message,
    ...(diagnostic.path ? { path: diagnostic.path } : {}),
    ...(diagnostic.transitionId ? { transitionId: diagnostic.transitionId } : {})
  };
}

async function autoRunSessionSummary(
  workspace: ProjectWorkspace,
  state: DesktopAutoRunState,
  stopReason: DesktopRunSessionStopReason
): Promise<RunSessionAutoRunSummary> {
  const { manifest } = await loadPackage(workspace);
  const profileEvidence = state.currentExecutor
    ? listExecutorProfilesForManifest(manifest).find(
        (profile) => profile.name === state.currentExecutor
      )
    : undefined;
  return {
    desktopRunId: state.runId,
    stepCount: state.stepCount,
    parallel: manifest.execution.parallel.enabled,
    executorOverride: state.options.executorOverride,
    effectiveExecutor: state.currentExecutor,
    agentId: profileEvidence?.agentId ?? null,
    runnerKind: profileEvidence?.runnerKind ?? null,
    stopReason
  };
}

function stopReasonForAutoRunEvent(eventType: string): DesktopRunSessionStopReason {
  return eventType === "step_limit_reached" ? "step_limit" : null;
}

export async function getLatestAutoRunSummaryInWorkspace(
  projectRoot: string,
  normalizedCanvasId: string | null,
  workspace: ProjectWorkspace,
  memory: WorkspaceMemory,
  rehydratePersistedRun: (
    state: DesktopAutoRunState,
    workspace: ProjectWorkspace
  ) => DesktopAutoRunState
): Promise<Required<DesktopLatestAutoRunSummary>> {
  const latest = memory
    .values()
    .filter((run) => run.projectRoot === projectRoot && run.canvasId === normalizedCanvasId)
    .sort((left, right) => left.updatedAt.localeCompare(right.updatedAt))
    .at(-1);
  const { state: persistedLatest, diagnostics } = await readLatestPersistedAutoRunState(workspace, {
    hasActiveLoop: memory.hasActiveLoop,
    matches: (run) =>
      (run.projectRoot === projectRoot || run.projectRoot === workspace.rootPath) &&
      run.canvasId === normalizedCanvasId
  });

  // Always recover pending transitions before returning — memory hits must not skip healing.
  const recoveryTargets = new Set<string>();
  if (latest) recoveryTargets.add(latest.runId);
  if (persistedLatest) recoveryTargets.add(persistedLatest.runId);
  // Also scan for unreadable/incomplete intents on other runs (start-gate / diagnostics).
  try {
    const remaining = await recoverAllPendingTransitions(
      workspace,
      () => listRunDirectories(workspace),
      memory.get,
      {
        buildSessionSummary: buildAutoRunSessionSummary,
        onRecoveredAuthority: memory.updateRecovered
      }
    );
    for (const d of remaining) {
      diagnostics.push(transitionValidationIssue(d));
    }
  } catch (e) {
    diagnostics.push({
      code: "auto_run_transition_recovery_error",
      message: `Transition recovery error: ${e instanceof Error ? e.message : String(e)}`
    });
  }
  // Targeted recover for known latest (covers race where directory list lagged)
  for (const runId of recoveryTargets) {
    try {
      const rec = await recoverPendingTransition(workspace, runId, memory.get, {
        buildSessionSummary: buildAutoRunSessionSummary
      });
      if (rec.recovered && rec.authorityState) {
        memory.updateRecovered(rec.authorityState);
      }
      for (const d of rec.diagnostics) {
        if (!diagnostics.some((x) => x.code === d.code && x.message === d.message)) {
          diagnostics.push(transitionValidationIssue(d));
        }
      }
    } catch (e) {
      diagnostics.push({
        code: "auto_run_transition_recovery_error",
        message: `Transition recovery error for '${runId}': ${e instanceof Error ? e.message : String(e)}`
      });
    }
  }

  const pending = await pendingStopState(workspace);
  if (pending) {
    memory.updateRecovered(pending);
    if (pending.phase === "pausing") {
      diagnostics.push({ code: "auto_run_cleanup_pending", message: pendingStopMessage });
      if (!memory.get(pending.runId)) rehydratePersistedRun(pending, workspace);
    }
    return {
      state: cloneAutoRunState(pending),
      controlOwner: isNonTerminalAutoRunPhase(pending.phase) ? cloneAutoRunState(pending) : null,
      diagnostics
    };
  }
  const currentLatest = latest ? memory.get(latest.runId) : null;
  const active = () => memory.values().filter((run) => isNonTerminalAutoRunPhase(run.phase));
  let owners = active();
  let display = currentLatest ?? persistedLatest;
  if (!owners.length && display) {
    const disk = await listPersistedAutoRunStatesWithDiagnostics(workspace, {
      hasActiveLoop: memory.hasActiveLoop
    });
    for (const issue of disk.diagnostics) {
      if (!diagnostics.some((d) => d.code === issue.code && d.path === issue.path))
        diagnostics.push(issue);
    }
    const matching = disk.states.filter(
      (run) =>
        (run.projectRoot === projectRoot || run.projectRoot === workspace.rootPath) &&
        run.canvasId === normalizedCanvasId
    );
    display = currentLatest ?? matching[0] ?? persistedLatest;
    owners = active();
    if (!owners.length) {
      owners = matching.filter((run) => isRecoverableAutoRunPhase(run.phase));
      if (owners.length === 1) owners = [rehydratePersistedRun(owners[0], workspace)];
    }
  }
  if (owners.length > 1)
    diagnostics.push({
      code: "auto_run_owner_conflict",
      message: "Multiple non-terminal Auto Runs own this workspace."
    });
  const owner = owners.length === 1 ? owners[0] : null;
  if (owner && owner.runId === display?.runId) display = owner;
  return {
    state: display ? await withRetrySnapshot(workspace, cloneAutoRunState(display)) : null,
    controlOwner: owner && !diagnostics.length ? cloneAutoRunState(owner) : null,
    diagnostics
  };
}

/**
 * Whether the workspace already has a non-terminal Auto Run that owns it.
 * Phase ownership is decided solely by {@link isNonTerminalAutoRunPhase}.
 * `activeLoops` is additional in-process loop evidence and must not redefine phase meaning.
 */
export async function hasAutoRunInWorkspace(
  workspace: ProjectWorkspace,
  memory: WorkspaceMemory
): Promise<boolean> {
  // Pending transition evidence must be inspected before any other start-gate result so
  // diagnostics retain the transition identity even when authority state is unreadable.
  const remaining = await recoverAllPendingTransitions(
    workspace,
    () => listRunDirectories(workspace),
    memory.get,
    {
      buildSessionSummary: buildAutoRunSessionSummary,
      onRecoveredAuthority: memory.updateRecovered
    }
  );
  const blocking = remaining.filter(
    (d) =>
      d.code === "auto_run_pending_transition_unreadable" ||
      d.code === "auto_run_pending_transition_incomplete" ||
      d.code === "auto_run_authority_state_unreadable" ||
      d.code.includes("heal_failed")
  );
  if (blocking.length > 0) {
    throw new Error(
      `Cannot start Auto Run because pending transition evidence is unreadable or unrecovered: ${blocking
        .map((d) => d.message)
        .join("; ")}`
    );
  }

  const pending = await pendingStopState(workspace);
  if (pending?.phase === "pausing") return true;
  if (pending) memory.updateRecovered(pending);
  if (
    memory
      .values()
      .some((run) => isNonTerminalAutoRunPhase(run.phase) || memory.hasActiveLoop(run.runId))
  ) {
    return true;
  }
  const persisted = await listPersistedAutoRunStatesWithDiagnostics(workspace, {
    hasActiveLoop: memory.hasActiveLoop
  });
  if (persisted.diagnostics.length > 0) {
    throw new Error(
      `Cannot start Auto Run because persisted Auto Run state is unreadable: ${persisted.diagnostics
        .map((diagnostic) => diagnostic.message)
        .join("; ")}`
    );
  }

  return persisted.states.some((state) => isNonTerminalAutoRunPhase(state.phase));
}

export async function listAutoRunEvents(
  projectRoot: PackageWorkspaceRef,
  canvasId: string | null | undefined,
  runId: string
): Promise<DesktopAutoRunEventLog> {
  const workspace =
    typeof projectRoot === "string"
      ? await resolveTaskCanvasWorkspace(projectRoot, canvasId)
      : projectRoot;
  return readPersistedAutoRunEventLog(workspace, runId);
}
