import type {
  DesktopAutoRunEvent,
  DesktopAutoRunRetrospectiveSummary,
  DesktopAutoRunState,
  DesktopLatestAutoRunSummary
} from "@planweave-ai/runtime";
import {
  acceptsAutoRunCommand,
  isNonTerminalAutoRunPhase,
  isResourceTerminalAutoRunPhase,
  sameAutoRunOwner
} from "@planweave-ai/runtime/browser";
import {
  acceptsAutoRunSnapshot,
  acceptsRunEvent,
  matchingRunEvent,
  recordStartCandidate,
  retiredAutoRunOwners,
  sameRetrySnapshot,
  autoRunHistoryKey,
  sameAutoRunVersion
} from "../autoRunEvents";

export type AutoRunStartObservation = {
  isCurrent: () => boolean;
  matchesRun: (run: DesktopAutoRunState) => boolean;
  cancelled: boolean;
  retired?: boolean;
  beforeStart?: DesktopAutoRunState | null;
  receivedRunEvent?: DesktopAutoRunState;
  candidates?: DesktopAutoRunState[];
  summaryOwner?: DesktopAutoRunState;
  onRetire?: () => void;
};

type Publication =
  | { kind: "summary" | "verified"; summary: DesktopLatestAutoRunSummary }
  | { kind: "event"; event: DesktopAutoRunEvent }
  | { kind: "command" | "start"; state: DesktopAutoRunState }
  | { kind: "reset" };

function startHandoff(
  start: AutoRunStartObservation,
  next: DesktopAutoRunState,
  source: "summary" | "start" | "progress"
) {
  const provisional = start.receivedRunEvent;
  if (!provisional || provisional.runId === next.runId || !isNonTerminalAutoRunPhase(next.phase))
    return null;
  if (next.startedAt < provisional.startedAt) return false;
  if (source === "summary") return true;
  const owners = start.candidates?.filter((candidate) => candidate.runId === provisional.runId);
  if (!owners?.length || owners.some((owner) => owner.startedAt > next.startedAt)) return false;
  if (source === "start")
    return owners.some((owner) => isResourceTerminalAutoRunPhase(owner.phase));
  return owners.every((owner) => isResourceTerminalAutoRunPhase(owner.phase));
}

export function createAutoRunCoordinator(canCommit: () => boolean = () => true) {
  let summary: DesktopLatestAutoRunSummary = { state: null, diagnostics: [] };
  let retired: readonly DesktopAutoRunState[] = [];
  const localStart: { current: AutoRunStartObservation | null } = { current: null };
  let revision = 0;
  let verification = 0;
  let acceptsRetry: ((next: DesktopAutoRunState) => boolean) | null = null;
  const listeners = new Set<() => void>();
  function retire(start: AutoRunStartObservation) {
    localStart.current = null;
    start.retired = true;
    start.onRetire?.();
  }
  function ownsStartView(start: AutoRunStartObservation, confirmed?: DesktopAutoRunState) {
    if (!start.isCurrent()) return false;
    if (start.beforeStart === undefined) return true;
    if (localStart.current !== start) return false;
    if (start.summaryOwner && (!confirmed || !sameAutoRunOwner(start.summaryOwner, confirmed)))
      return false;
    return (
      sameAutoRunVersion(summary.state, start.beforeStart) ||
      (start.receivedRunEvent !== undefined &&
        sameAutoRunVersion(summary.state, start.receivedRunEvent))
    );
  }
  function publish(input: Publication) {
    const current = summary.state;
    const pending = localStart.current?.isCurrent() ? localStart.current : null;
    const snapshot =
      "summary" in input
        ? input.summary
        : {
            state:
              input.kind === "event"
                ? input.event.state
                : input.kind === "reset"
                  ? null
                  : input.state,
            diagnostics: []
          };
    const next = snapshot.state;
    if (next && matchingRunEvent(retired, next)) return "ignored";
    let handoff = false;
    if (input.kind === "event") {
      const { event } = input;
      const candidate = event.state;
      const successor =
        pending &&
        startHandoff(pending, candidate, event.eventType === "run_started" ? "start" : "progress");
      if (pending) {
        pending.candidates ??= [];
        recordStartCandidate(pending.candidates, event);
      }
      if (
        !successor &&
        current &&
        current.runId !== candidate.runId &&
        isNonTerminalAutoRunPhase(current.phase) &&
        isNonTerminalAutoRunPhase(candidate.phase) &&
        candidate.startedAt >= current.startedAt
      )
        return "verify";
      if (
        successor === false ||
        (!successor && !acceptsRunEvent(current, candidate, event.eventType))
      )
        return "ignored";
      handoff = Boolean(successor);
    } else if (input.kind === "start") {
      if (!pending || !ownsStartView(pending, input.state)) return "ignored";
    } else if (input.kind !== "reset") {
      const confirmedHandoff =
        input.kind === "verified" &&
        current &&
        next &&
        current.runId !== next.runId &&
        current.startedAt === next.startedAt;
      if (!confirmedHandoff && !acceptsAutoRunSnapshot(current, next)) return "ignored";
      handoff = Boolean(next && pending && startHandoff(pending, next, "summary"));
    }
    if (input.kind !== "summary" && !canCommit()) return "ignored";
    if (pending && (handoff || input.kind === "reset")) retire(pending);
    else if (
      pending &&
      next &&
      (input.kind === "event" || input.kind === "summary" || input.kind === "verified") &&
      (!pending.beforeStart || !sameAutoRunOwner(next, pending.beforeStart))
    ) {
      if (input.kind !== "event" && !pending.receivedRunEvent) pending.summaryOwner = next;
      pending.receivedRunEvent = next;
      if (input.kind !== "event") {
        pending.candidates ??= [];
        recordStartCandidate(pending.candidates, { state: next, eventType: "summary" });
      }
    }
    if (!sameAutoRunVersion(current, next) || input.kind === "reset") revision++;
    retired = retiredAutoRunOwners(retired, current, next);
    if (input.kind === "reset" || (next && acceptsRetry && !acceptsRetry(next)))
      acceptsRetry = null;
    summary = snapshot;
    for (const listener of listeners) listener();
    return "published";
  }
  return {
    get current() {
      return summary.state;
    },
    localStart,
    publish,
    snapshot: () => summary,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    verify() {
      const token = ++verification;
      const version = revision;
      return () => verification === token && revision === version;
    },
    captureVersion(owner: DesktopAutoRunState | null, allowStopped = false) {
      const version = revision;
      return () =>
        (revision === version && sameAutoRunVersion(owner, summary.state)) ||
        (allowStopped &&
          owner !== null &&
          summary.state?.phase === "stopped" &&
          sameAutoRunOwner(owner, summary.state));
    },
    ownsStartView,
    retryAuthority(
      state: DesktopAutoRunState | null,
      history: DesktopAutoRunRetrospectiveSummary | null
    ) {
      const matches = (next: DesktopAutoRunState) =>
        sameAutoRunVersion(state, next) || sameRetrySnapshot(history, next);
      acceptsRetry = !summary.state || matches(summary.state) ? matches : null;
      return {
        current(latest: DesktopAutoRunRetrospectiveSummary | null) {
          if (acceptsRetry !== matches) return false;
          if (!latest) return true;
          return history
            ? autoRunHistoryKey(latest) === autoRunHistoryKey(history)
            : sameRetrySnapshot(latest, state);
        },
        release() {
          if (acceptsRetry === matches) acceptsRetry = null;
        }
      };
    },
    commandAuthority(
      command: "pause" | "resume" | "stop",
      owner: DesktopAutoRunState,
      cancelledStart?: AutoRunStartObservation
    ) {
      const ownsView = () => summary.state !== null && sameAutoRunOwner(owner, summary.state);
      const validCommand = () =>
        summary.state &&
        ownsView() &&
        acceptsAutoRunCommand(command, summary.state.phase, owner.phase);
      const stillCurrent = (request: { isCurrent: () => boolean }) =>
        request.isCurrent() &&
        (ownsView() || (cancelledStart && ownsStartView(cancelledStart, owner)));
      return {
        validCommand,
        stillCurrent,
        acceptsReceipt(next: DesktopAutoRunState, atDispatch: DesktopAutoRunState | null) {
          const latest = summary.state;
          if (!latest || !sameAutoRunOwner(latest, owner)) return true;
          return (
            acceptsAutoRunSnapshot(latest, next) &&
            (sameAutoRunVersion(latest, atDispatch) ||
              next.updatedAt > latest.updatedAt ||
              (isNonTerminalAutoRunPhase(latest.phase) &&
                isResourceTerminalAutoRunPhase(next.phase)))
          );
        }
      };
    },
    resolveStart(start: AutoRunStartObservation, started: DesktopAutoRunState) {
      const candidate = matchingRunEvent(start.candidates, started);
      const latest = start.receivedRunEvent;
      const canPublish =
        ownsStartView(start, started) &&
        (!latest ||
          latest.runId === started.runId ||
          (!candidate && latest.startedAt <= started.startedAt));
      return { candidate, canPublish };
    }
  };
}

export type AutoRunCoordinator = ReturnType<typeof createAutoRunCoordinator>;
