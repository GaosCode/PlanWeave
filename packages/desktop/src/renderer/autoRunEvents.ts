import {
  isNonTerminalAutoRunPhase,
  isResourceTerminalAutoRunPhase,
  sameAutoRunOwner
} from "@planweave-ai/runtime/browser";
import type {
  DesktopAutoRunEvent,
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
    sameAutoRunOwner(current, next) &&
    eventType !== "run_started" &&
    next.updatedAt >= current.updatedAt &&
    !(terminal && current.phase === next.phase && current.updatedAt === next.updatedAt) &&
    (!terminal || isResourceTerminalAutoRunPhase(next.phase))
  );
}

export function matchingRunEvent(
  events: readonly DesktopAutoRunState[] | undefined,
  owner: DesktopAutoRunState
) {
  return events?.find((event) => sameAutoRunOwner(owner, event));
}

export function isActiveAutoRunState(state: DesktopAutoRunState | null): boolean {
  return state?.phase === "running" || state?.phase === "pausing";
}

export function recordStartCandidate(
  candidates: DesktopAutoRunState[],
  event: DesktopAutoRunEvent
) {
  const index = candidates.findIndex((candidate) => sameAutoRunOwner(candidate, event.state));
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
