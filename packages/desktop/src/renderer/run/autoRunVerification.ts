import { isNonTerminalAutoRunPhase } from "@planweave-ai/runtime/browser";
import type { DesktopAutoRunState, DesktopLatestAutoRunSummary } from "@planweave-ai/runtime";
import { compareRunProgress, sameExecution } from "../autoRunEvents";

export function controlState(
  state: DesktopAutoRunState | null,
  owner: DesktopLatestAutoRunSummary["controlOwner"]
) {
  if (owner === null && state && isNonTerminalAutoRunPhase(state.phase)) return null;
  return owner ?? state;
}

export function verificationOutcome(eligible: boolean, confirms: boolean, retried: boolean) {
  if (eligible && confirms) return "confirmed";
  if (retried) return "denied";
  return eligible ? "replace" : "retry";
}

export function verificationReceipt(
  current: DesktopAutoRunState | null,
  target: DesktopAutoRunState,
  reply: DesktopAutoRunState
) {
  if (current && sameExecution(current, reply))
    return compareRunProgress(current, reply) === "newer" ? "progress" : "current";
  return sameExecution(target, reply) ? "candidate" : "other";
}

export function isLaterRun(previous: DesktopAutoRunState, next: DesktopAutoRunState) {
  return Boolean(
    next.runId &&
      next.runId !== previous.runId &&
      next.statePath &&
      next.eventLogPath &&
      next.projectRoot === previous.projectRoot &&
      next.canvasId === previous.canvasId &&
      next.startedAt > previous.startedAt
  );
}

export function behindVerification(
  check: { target: DesktopAutoRunState; purpose: "handoff" | "active" | "retry" },
  current: DesktopAutoRunState | null,
  next: DesktopAutoRunState | null,
  seen: boolean,
  freshSummary: boolean
) {
  if (!next) return check.purpose === "handoff" && !freshSummary;
  if (current && sameExecution(current, next)) return false;
  if (sameExecution(check.target, next)) return false;
  if (check.purpose === "active" && freshSummary) return false;
  if (check.purpose === "active" && next.startedAt === check.target.startedAt) return !freshSummary;
  if (next.runId === check.target.runId) return true;
  return (
    next.startedAt < check.target.startedAt || (next.startedAt === check.target.startedAt && seen)
  );
}
