import {
  isNonTerminalAutoRunPhase,
  isResourceTerminalAutoRunPhase,
  sameAutoRunOwner,
  sameAutoRunScope
} from "@planweave-ai/runtime/browser";
import type {
  DesktopAutoRunEvent,
  DesktopAutoRunRetrospectiveSummary,
  DesktopAutoRunPhase,
  DesktopAutoRunState
} from "@planweave-ai/runtime";

export function autoRunEventMatchesInspectorCanvas(
  event: DesktopAutoRunEvent,
  projectRoot: string,
  canvasId: string | null
): boolean {
  return event.projectRoot === projectRoot && (event.canvasId ?? null) === (canvasId ?? null);
}

export function autoRunEventMatchesProjectCanvas(
  event: DesktopAutoRunEvent,
  projectRoot: string,
  canvasId: string | null,
  workspaceRoot: string
): boolean {
  return (
    event.workspaceRoot === workspaceRoot &&
    autoRunEventMatchesInspectorCanvas(event, projectRoot, canvasId)
  );
}

export function shouldRefreshGraphForAutoRunEvent(event: DesktopAutoRunEvent): boolean {
  return event.eventType === "step_finish" || isAutoRunSettledPhase(event.phase);
}

export function isAutoRunSettledPhase(phase: DesktopAutoRunPhase): boolean {
  return phase !== "running" && phase !== "pausing";
}

export function usesEffectiveHistory(state: DesktopAutoRunState | null) {
  return !state || (state.phase === "completed" && state.stepCount === 0);
}

export function autoRunHistoryKey(summary: DesktopAutoRunRetrospectiveSummary) {
  return JSON.stringify([
    summary.projectRoot,
    summary.canvasId,
    summary.runId,
    summary.runSessionId,
    summary.statePath,
    summary.eventLogPath,
    summary.scope,
    summary.phase,
    summary.startedAt,
    summary.updatedAt,
    summary.stepCount,
    summary.latestRecordId,
    summary.latestRecordPath,
    summary.blockedRef,
    summary.retryBlockVersion,
    summary.nextAction.kind,
    summary.nextAction.ref,
    summary.nextAction.command,
    summary.nextAction.targetPath
  ]);
}

export function matchesAutoRunHistory(
  summary: DesktopAutoRunRetrospectiveSummary,
  projectRoot: string,
  canvasId: string,
  state: DesktopAutoRunState | null
) {
  return (
    summary.projectRoot === projectRoot &&
    summary.canvasId === canvasId &&
    (!state ||
      (summary.runId === state.runId &&
        (summary.runSessionId ?? null) === (state.runSessionId ?? null) &&
        (!summary.statePath || summary.statePath === state.statePath) &&
        (!summary.eventLogPath || summary.eventLogPath === state.eventLogPath) &&
        (summary.retryBlockVersion === state.retryBlockVersion ||
          matchesLegacyRetry(summary, state)) &&
        sameAutoRunScope(summary.scope, state.scope)))
  );
}

export function missingAutoRunStateError(caught: unknown, runId: string): boolean {
  const message = caught instanceof Error ? caught.message : String(caught);
  return message.includes(`Auto Run '${runId}'`) && message.includes("auto_run_state_missing");
}

type RunProgress = Pick<
  DesktopAutoRunState,
  | "startedAt"
  | "updatedAt"
  | "phase"
  | "stepCount"
  | "currentRef"
  | "latestRecordId"
  | "latestRecordPath"
>;

function autoRunFacts(state: RunProgress | DesktopAutoRunRetrospectiveSummary) {
  return JSON.stringify([
    state.startedAt,
    state.updatedAt,
    state.phase,
    state.stepCount,
    "blockedRef" in state ? state.blockedRef : state.currentRef,
    state.latestRecordId,
    state.latestRecordPath
  ]);
}

function autoRunRevision(state: DesktopAutoRunState | DesktopAutoRunRetrospectiveSummary) {
  return JSON.stringify([autoRunFacts(state), state.retryBlockVersion]);
}

export function sameRetrySnapshot(
  summary: DesktopAutoRunRetrospectiveSummary | null,
  state: DesktopAutoRunState | null
) {
  if (!summary?.statePath || !summary.eventLogPath || !summary.retryBlockVersion || !state)
    return false;
  return (
    sameAutoRunOwner(
      { ...summary, statePath: summary.statePath, eventLogPath: summary.eventLogPath },
      state
    ) &&
    autoRunRevision(summary) === autoRunRevision(state) &&
    summary.nextAction.kind === state.explanation.nextAction.kind &&
    summary.nextAction.ref === state.explanation.nextAction.ref
  );
}

export function matchesLegacyRetry(
  summary: DesktopAutoRunRetrospectiveSummary | null,
  state: DesktopAutoRunState | null
) {
  return Boolean(
    state &&
      !state.retryBlockVersion &&
      summary?.retryBlockVersion &&
      sameRetrySnapshot(summary, { ...state, retryBlockVersion: summary.retryBlockVersion })
  );
}

export function autoRunRetryOwner(
  owner: DesktopAutoRunState | DesktopAutoRunRetrospectiveSummary | null
) {
  if (!owner) return null;
  return {
    ...(owner.retryBlockVersion ? { retryBlockVersion: owner.retryBlockVersion } : {}),
    runId: owner.runId,
    runSessionId: owner.runSessionId ?? null,
    scope: owner.scope,
    ...(owner.statePath && owner.eventLogPath
      ? { statePath: owner.statePath, eventLogPath: owner.eventLogPath }
      : {})
  };
}

export function autoRunVersionKey(autoRunState: DesktopAutoRunState | null) {
  return (
    autoRunState &&
    JSON.stringify([
      autoRunState.projectRoot,
      autoRunState.canvasId,
      autoRunState.runId,
      autoRunState.runSessionId,
      autoRunState.statePath,
      autoRunState.eventLogPath,
      autoRunState.scope,
      autoRunState.retryBlock?.ref,
      autoRunState.retryBlock?.eligible,
      autoRunRevision(autoRunState)
    ])
  );
}

export function sameAutoRunVersion(
  current: DesktopAutoRunState | null,
  next: DesktopAutoRunState | null
) {
  if (!current || !next) return current === next;
  return sameAutoRunOwner(current, next) && autoRunRevision(current) === autoRunRevision(next);
}

type Execution = Parameters<typeof sameAutoRunOwner>[0] & Pick<DesktopAutoRunState, "startedAt">;

export function sameExecution(a: Execution, b: Execution) {
  return a.startedAt === b.startedAt && sameAutoRunOwner(a, b);
}

export function compareRunProgress(current: RunProgress, next: RunProgress) {
  if (isResourceTerminalAutoRunPhase(current.phase) && !isResourceTerminalAutoRunPhase(next.phase))
    return "older";
  if (next.stepCount !== current.stepCount)
    return next.stepCount > current.stepCount ? "newer" : "older";
  if (current.updatedAt !== next.updatedAt)
    return next.updatedAt > current.updatedAt ? "newer" : "older";
  if (!isResourceTerminalAutoRunPhase(current.phase) && isResourceTerminalAutoRunPhase(next.phase))
    return "newer";
  const recorded = (state: RunProgress) => Boolean(state.latestRecordId && state.latestRecordPath);
  if (recorded(current) !== recorded(next)) return recorded(next) ? "newer" : "older";
  return autoRunFacts(current) === autoRunFacts(next) ? "equal" : "uncertain";
}

export function mergeRunEvidence(buffered: DesktopAutoRunState, snapshot: DesktopAutoRunState) {
  const order = compareRunProgress(buffered, snapshot);
  return order === "older" || order === "uncertain" ? buffered : snapshot;
}

export function acceptsAutoRunSnapshot(
  current: DesktopAutoRunState | null,
  next: DesktopAutoRunState | null
) {
  if (!current || !next) return true;
  if (current.runId !== next.runId) {
    return (
      next.startedAt > current.startedAt ||
      (next.startedAt === current.startedAt &&
        !(isNonTerminalAutoRunPhase(current.phase) && isResourceTerminalAutoRunPhase(next.phase)))
    );
  }
  return sameExecution(current, next) && compareRunProgress(current, next) !== "older";
}

export function acceptsRunEvent(
  current: DesktopAutoRunState | null,
  next: DesktopAutoRunState,
  eventType: string
) {
  if (!current) return true;
  const terminal = isResourceTerminalAutoRunPhase(current.phase);
  if (current.runId !== next.runId) {
    if (isActiveAutoRunState(current) || next.startedAt < current.startedAt) return false;
    return (
      next.startedAt > current.startedAt ||
      eventType === "run_started" ||
      (terminal && isNonTerminalAutoRunPhase(next.phase))
    );
  }
  return (
    acceptsAutoRunSnapshot(current, next) &&
    eventType !== "run_started" &&
    !(terminal && compareRunProgress(current, next) !== "newer" && current.phase === next.phase)
  );
}

export function retiredAutoRunOwners(
  retired: readonly DesktopAutoRunState[],
  previous: DesktopAutoRunState | null,
  next: DesktopAutoRunState | null
) {
  if (!next) return retired;
  if (!previous || previous.startedAt !== next.startedAt)
    return retired.filter((owner) => owner.startedAt >= next.startedAt);
  if (previous.runId === next.runId || matchingRunEvent(retired, previous)) return retired;
  return [...retired, previous];
}

export function matchingRunEvent(
  events: readonly DesktopAutoRunState[] | undefined,
  owner: DesktopAutoRunState
) {
  return events?.find((event) => sameExecution(owner, event));
}

export function isActiveAutoRunState(state: DesktopAutoRunState | null): boolean {
  return state?.phase === "running" || state?.phase === "pausing";
}

export function recordStartCandidate(
  candidates: DesktopAutoRunState[],
  event: Pick<DesktopAutoRunEvent, "state" | "eventType">
) {
  const index = candidates.findIndex((candidate) => sameExecution(candidate, event.state));
  if (index < 0) candidates.push(event.state);
  else if (acceptsRunEvent(candidates[index], event.state, event.eventType)) {
    candidates[index] = event.state;
  }
}

export function hasTerminalEvent(
  candidates: readonly DesktopAutoRunState[] | undefined,
  owner: DesktopAutoRunState
) {
  const candidate = matchingRunEvent(candidates, owner);
  return candidate !== undefined && isResourceTerminalAutoRunPhase(candidate.phase);
}
