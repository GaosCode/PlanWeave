import type {
  DesktopAutoRunEvent,
  DesktopAutoRunScope,
  DesktopAutoRunRetrospectiveSummary,
  DesktopAutoRunState,
  DesktopLatestAutoRunSummary
} from "@planweave-ai/runtime";
import {
  acceptsAutoRunCommand,
  assertAutoRunOwner,
  sameAutoRunScope,
  isNonTerminalAutoRunPhase,
  isResourceTerminalAutoRunPhase,
  sameAutoRunOwner
} from "@planweave-ai/runtime/browser";
import {
  acceptsAutoRunSnapshot,
  mergeRunEvidence,
  compareRunProgress,
  autoRunEventMatchesProjectCanvas,
  hasTerminalEvent,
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

type Verification = {
  context: Request;
  successor?: DesktopAutoRunState;
  target: DesktopAutoRunState;
  candidates: DesktopAutoRunState[];
  checking: boolean;
  retried: boolean;
};

type Request = Pick<AutoRunStartObservation, "isCurrent" | "matchesRun">;

type PublicationDecision = "ignored" | "published" | { verify: Verification } | { error: unknown };

type Publication =
  | {
      kind: "confirmation";
      check: Verification;
      request: Request;
      summary: DesktopLatestAutoRunSummary;
    }
  | {
      kind: "failure";
      check: Verification;
      request: Request & { isLatestOperation: () => boolean };
      error: unknown;
    }
  | { kind: "summary"; summary: DesktopLatestAutoRunSummary; current?: () => boolean }
  | { kind: "verified"; summary: DesktopLatestAutoRunSummary }
  | { kind: "summaryError"; current: () => boolean; error: unknown }
  | {
      kind: "event";
      event: DesktopAutoRunEvent;
      request: Request;
      project: { rootPath: string; workspaceRoot: string };
      canvasId: string;
    }
  | { kind: "command" | "start"; state: DesktopAutoRunState; request: Request }
  | { kind: "reset" };

function verificationEvidence(
  check: Verification,
  owner: DesktopAutoRunState | null,
  current: DesktopAutoRunState | null,
  retired: readonly DesktopAutoRunState[]
) {
  if (!owner || !check.context.matchesRun(owner) || matchingRunEvent(retired, owner)) return null;
  if (owner.runId === check.target.runId)
    return matchingRunEvent(check.candidates, owner) ? owner : null;
  if (
    owner.runId === current?.runId ||
    owner.startedAt <= check.target.startedAt ||
    !owner.runId ||
    !owner.statePath ||
    !owner.eventLogPath
  )
    return null;
  return owner;
}

function behindVerification(
  check: Verification,
  current: DesktopAutoRunState | null,
  next: DesktopAutoRunState | null
) {
  if (!next) return true;
  if (current && sameAutoRunOwner(current, next)) return false;
  if (next.runId === check.target.runId) return false;
  return next.startedAt < check.target.startedAt || !!matchingRunEvent(check.candidates, next);
}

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
  let verification: Verification | undefined;
  let stopping: { owner: DesktopAutoRunState; request: Request } | undefined;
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
  function retireExpiredContext() {
    if (verification && !verification.context.isCurrent()) verification = undefined;
  }
  function publish(input: Publication): PublicationDecision {
    retireExpiredContext();
    const current = summary.state;
    if (input.kind === "event") {
      const { event, request, project, canvasId } = input;
      if (
        !request.isCurrent() ||
        !request.matchesRun(event.state) ||
        !autoRunEventMatchesProjectCanvas(
          event,
          project.rootPath,
          canvasId,
          project.workspaceRoot
        ) ||
        event.runId !== event.state.runId ||
        event.phase !== event.state.phase
      )
        return "ignored";
    }
    if ("state" in input && (!input.request.isCurrent() || !input.request.matchesRun(input.state)))
      return "ignored";
    if (input.kind === "summaryError") return input.current() ? { error: input.error } : "ignored";
    if (input.kind === "summary" && input.current?.() === false) return "ignored";
    if (input.kind === "failure" || input.kind === "confirmation") {
      if (input.check !== verification || !input.check.checking) return "ignored";
      input.check.checking = false;
      if (!input.request.isCurrent()) return "ignored";
      if (input.kind === "failure")
        return input.request.isLatestOperation() ? { error: input.error } : "ignored";
      const owner = verificationEvidence(input.check, input.summary.state, current, retired);
      const successor = owner && owner.runId !== input.check.target.runId ? owner : undefined;
      if (
        !owner ||
        (successor &&
          (!input.check.successor ||
            !sameAutoRunOwner(input.check.successor, successor) ||
            input.check.successor.startedAt !== successor.startedAt))
      ) {
        if (input.check.retried) return "ignored";
        verification = { ...input.check, checking: true, retried: true, successor };
        return { verify: verification };
      }
    }
    const pending = localStart.current?.isCurrent() ? localStart.current : null;
    let snapshot =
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
    const observed = snapshot.state;
    const buffered = observed && matchingRunEvent(verification?.candidates, observed);
    if (
      verification &&
      input.kind !== "reset" &&
      (behindVerification(verification, current, observed) ||
        (input.kind !== "event" && observed?.runId === verification.target.runId && !buffered))
    ) {
      if (input.kind === "event" && buffered)
        recordStartCandidate(verification.candidates, input.event);
      return "ignored";
    }
    if ("summary" in input && observed) {
      const successor = verification?.successor;
      const evidence =
        buffered ?? (successor && sameAutoRunOwner(successor, observed) ? successor : undefined);
      if (evidence) snapshot = { ...snapshot, state: mergeRunEvidence(evidence, observed) };
    }
    if (
      input.kind === "summary" &&
      current &&
      (!observed ||
        (sameAutoRunOwner(current, observed) &&
          current.phase !== observed.phase &&
          compareRunProgress(current, observed) === "uncertain"))
    )
      return "ignored";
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
        (isNonTerminalAutoRunPhase(current.phase) ||
          verification?.target.runId === candidate.runId) &&
        candidate.startedAt >= current.startedAt
      ) {
        const first = verification?.target;
        if (!verification || first?.runId !== candidate.runId) {
          verification = {
            context: input.request,
            target: candidate,
            candidates:
              verification?.candidates.filter((owner) => owner.startedAt === candidate.startedAt) ??
              [],
            checking: false,
            retried: false
          };
        }
        recordStartCandidate(verification.candidates, event);
        if (verification.checking) return "ignored";
        verification = { ...verification, checking: true, retried: false };
        return { verify: verification };
      }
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
        (input.kind === "verified" || input.kind === "confirmation" || buffered) &&
        current &&
        next &&
        current.runId !== next.runId &&
        current.startedAt === next.startedAt;
      if (!confirmedHandoff && !acceptsAutoRunSnapshot(current, next)) return "ignored";
      handoff = Boolean(next && pending && startHandoff(pending, next, "summary"));
    }
    if (input.kind !== "summary" && !canCommit()) return "ignored";
    retired = retiredAutoRunOwners(retired, current, next);
    if (verification && (!next || !current || !sameAutoRunOwner(current, next))) {
      for (const candidate of verification.candidates) {
        if (candidate.startedAt === next?.startedAt)
          retired = retiredAutoRunOwners(retired, candidate, next);
      }
      verification = undefined;
    }
    if (pending && (handoff || input.kind === "reset")) retire(pending);
    else if (
      pending &&
      next &&
      (input.kind === "event" || "summary" in input) &&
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
    beginStart(observation: AutoRunStartObservation, onRetire: () => void) {
      observation.beforeStart = summary.state;
      observation.onRetire = onRetire;
      localStart.current = observation;
    },
    syncSelection(state: DesktopAutoRunState | null, request: Request) {
      if (!request.isCurrent() || (state && !request.matchesRun(state))) return;
      const before = summary.state?.retryBlock;
      const after = state?.retryBlock;
      if (
        !sameAutoRunVersion(summary.state, state) ||
        before?.ref !== after?.ref ||
        before?.reason !== after?.reason ||
        before?.eligible !== after?.eligible
      )
        publish({ kind: "verified", summary: { state, diagnostics: [] } });
    },
    publish,
    retireExpiredContext,
    snapshot: () => summary,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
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
      beginRequest: () => Request,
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
      const ordinaryStop = command === "stop" && !cancelledStart;
      if (!cancelledStart && !validCommand()) return null;
      if (ordinaryStop && stopping?.request.isCurrent() && sameAutoRunOwner(owner, stopping.owner))
        return null;
      const request = cancelledStart ?? beginRequest();
      if (ordinaryStop) stopping = { owner, request };
      let confirmed: DesktopAutoRunState | undefined;
      let atDispatch: DesktopAutoRunState | null = null;
      return {
        release() {
          if (stopping?.request === request) stopping = undefined;
        },
        failure() {
          if (!stillCurrent(request) || (!cancelledStart && !validCommand())) return null;
          return { restore: cancelledStart?.receivedRunEvent ? undefined : confirmed };
        },
        prepare(current: DesktopAutoRunState) {
          if (!cancelledStart && (!stillCurrent(request) || !validCommand())) return "ignore";
          if (!request.matchesRun(current)) throw new Error("auto_run_scope_mismatch");
          assertAutoRunOwner(owner, current);
          if (cancelledStart) {
            if (cancelledStart.retired || hasTerminalEvent(cancelledStart.candidates, owner))
              return "ignore";
            if (isResourceTerminalAutoRunPhase(current.phase))
              return stillCurrent(request) ? "publish" : "ignore";
            if (!isNonTerminalAutoRunPhase(current.phase))
              throw new Error("auto_run_scope_mismatch");
            confirmed = current;
          } else if (!acceptsAutoRunCommand(command, current.phase, owner.phase)) {
            return acceptsAutoRunSnapshot(summary.state, current) &&
              (sameAutoRunVersion(owner, summary.state) ||
                isResourceTerminalAutoRunPhase(current.phase))
              ? "publish"
              : "ignore";
          }
          atDispatch = summary.state;
          return "dispatch";
        },
        acceptsReceipt(next: DesktopAutoRunState) {
          if (!stillCurrent(request)) return false;
          confirmed = undefined;
          assertAutoRunOwner(owner, next);
          if (hasTerminalEvent(cancelledStart?.candidates, owner)) return false;
          const latest = summary.state;
          if (!latest || !sameAutoRunOwner(latest, owner)) return true;
          return (
            acceptsAutoRunSnapshot(latest, next) &&
            (sameAutoRunVersion(latest, atDispatch) ||
              compareRunProgress(latest, next) === "newer" ||
              (isNonTerminalAutoRunPhase(latest.phase) &&
                isResourceTerminalAutoRunPhase(next.phase)))
          );
        }
      };
    },
    resolveStart(
      start: AutoRunStartObservation,
      started: DesktopAutoRunState,
      scope: DesktopAutoRunScope
    ) {
      if (start.retired || (!start.cancelled && !start.isCurrent())) return null;
      const candidate = matchingRunEvent(start.candidates, started);
      const latest = start.receivedRunEvent;
      const canPublish =
        ownsStartView(start, started) &&
        (!latest ||
          latest.runId === started.runId ||
          (!candidate && latest.startedAt <= started.startedAt));
      if (start.cancelled) {
        if (
          !started.runId ||
          !started.statePath ||
          !started.eventLogPath ||
          !start.matchesRun(started) ||
          !sameAutoRunScope(scope, started.scope)
        )
          throw new Error("auto_run_scope_mismatch");
        if (!candidate || !isResourceTerminalAutoRunPhase(candidate.phase))
          return { compensate: true, result: null, publish: undefined };
      }
      const resolved = candidate ?? started;
      return {
        compensate: false,
        result: start.cancelled ? null : resolved,
        publish:
          canPublish && (!candidate || !sameAutoRunVersion(candidate, summary.state))
            ? resolved
            : undefined,
        refresh: Boolean(candidate)
      };
    }
  };
}

export type AutoRunCoordinator = ReturnType<typeof createAutoRunCoordinator>;
