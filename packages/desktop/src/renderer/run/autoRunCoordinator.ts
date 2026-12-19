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
  purpose: "handoff" | "retry";
  observedVersion?: string;
  context: Request;
  recovery?: DesktopAutoRunState;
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
  | {
      kind: "summary";
      summary: DesktopLatestAutoRunSummary;
      current?: (state: DesktopAutoRunState | null) => boolean;
    }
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
  | { kind: "reset"; reason?: "endpoint" };

function sameExecution(a: DesktopAutoRunState, b: DesktopAutoRunState) {
  return a.startedAt === b.startedAt && sameAutoRunOwner(a, b);
}

function sameProjection(current: DesktopAutoRunState | null, next: DesktopAutoRunState | null) {
  const before = current?.retryBlock;
  const after = next?.retryBlock;
  return (
    sameAutoRunVersion(current, next) &&
    before?.ref === after?.ref &&
    before?.reason === after?.reason &&
    before?.eligible === after?.eligible
  );
}

function candidateFor(check: Verification | undefined, owner: DesktopAutoRunState) {
  return check?.candidates.find((state) => sameExecution(state, owner));
}

function handoffCandidates(check: Verification | undefined, target: DesktopAutoRunState) {
  const candidates = [target];
  if (check?.purpose !== "handoff") return candidates;
  const displaced = check.candidates.find((state) => !sameExecution(state, target));
  if (displaced) candidates.push(displaced);
  const oldest = [...check.candidates].reverse();
  const retained = oldest.find((state) => isResourceTerminalAutoRunPhase(state.phase)) ?? oldest[0];
  if (retained && !candidates.some((state) => sameExecution(state, retained)))
    candidates.push(retained);
  return candidates;
}

function isLaterRun(previous: DesktopAutoRunState, next: DesktopAutoRunState) {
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

function verificationEvidence(
  check: Verification,
  owner: DesktopAutoRunState | null,
  current: DesktopAutoRunState | null,
  retired: readonly DesktopAutoRunState[]
) {
  if (!owner || !check.context.matchesRun(owner) || matchingRunEvent(retired, owner)) return null;
  if (owner.runId === check.target.runId) {
    return candidateFor(check, owner) ? owner : null;
  }
  if (owner.runId === current?.runId || !isLaterRun(check.target, owner)) return null;
  const prior = candidateFor(check, owner);
  return prior ? mergeRunEvidence(prior, owner) : owner;
}

function behindVerification(
  check: Verification,
  current: DesktopAutoRunState | null,
  next: DesktopAutoRunState | null
) {
  if (!next) return check.purpose === "handoff";
  if (current && sameAutoRunOwner(current, next)) return false;
  if (next.runId === check.target.runId) return !candidateFor(check, next);
  return (
    next.startedAt < check.target.startedAt ||
    (next.startedAt === check.target.startedAt && !!candidateFor(check, next))
  );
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
  let resetBefore: string | undefined;
  const localStart: { current: AutoRunStartObservation | null } = { current: null };
  let revision = 0;
  let historyEpoch = 0;
  let summaryEpoch = 0;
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
    if (verification && !verification.context.isCurrent()) {
      summaryEpoch++;
      verification = undefined;
    }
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
    if (input.kind === "summary" && input.current?.(input.summary.state) === false)
      return "ignored";
    if (input.kind === "failure" || input.kind === "confirmation") {
      if (input.check !== verification || !input.check.checking) return "ignored";
      const alternative = input.check.recovery;
      input.check.recovery = undefined;
      input.check.checking = false;
      if (!input.request.isCurrent()) return "ignored";
      if (input.kind === "failure")
        return input.request.isLatestOperation() ? { error: input.error } : "ignored";
      if (alternative && input.summary.state && sameExecution(alternative, input.summary.state))
        input.check.candidates = handoffCandidates(input.check, alternative);
      const owner = verificationEvidence(input.check, input.summary.state, current, retired);
      if (!owner || owner.runId !== input.check.target.runId) {
        if (input.check.retried) return "ignored";
        verification = {
          ...input.check,
          purpose: owner ? "handoff" : input.check.purpose,
          target: owner ?? input.check.target,
          candidates: owner ? handoffCandidates(input.check, owner) : input.check.candidates,
          checking: true,
          retried: true
        };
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
    if (input.kind === "summary" && !observed && input.summary.diagnostics.length) {
      summary = { state: current, diagnostics: input.summary.diagnostics };
      for (const listener of listeners) listener();
      return "published";
    }
    const buffered = observed && candidateFor(verification, observed);
    if (
      buffered &&
      input.kind === "event" &&
      !acceptsRunEvent(buffered, input.event.state, input.event.eventType)
    )
      snapshot.state = buffered;
    if (
      verification?.checking &&
      input.kind !== "reset" &&
      behindVerification(verification, current, observed)
    ) {
      if (buffered && snapshot.state) {
        verification.candidates[verification.candidates.indexOf(buffered)] =
          input.kind === "event" ? snapshot.state : mergeRunEvidence(buffered, snapshot.state);
      } else if (
        input.kind === "event" &&
        verification.purpose === "handoff" &&
        !verification.retried &&
        input.event.runId === verification.target.runId
      ) {
        const prior = verification.recovery;
        if (
          !prior ||
          (sameExecution(prior, input.event.state) &&
            acceptsRunEvent(prior, input.event.state, input.event.eventType))
        )
          verification.recovery = input.event.state;
      }
      return "ignored";
    }
    const emptyRefresh = input.kind === "summary" && !observed && !!input.current && !pending;
    if (input.kind === "summary" && !observed && current && !emptyRefresh) return "ignored";
    if ("summary" in input && observed) {
      let evidence = buffered;
      if (
        input.kind === "summary" &&
        verification &&
        !verification.checking &&
        observed.runId === verification.target.runId &&
        !buffered
      ) {
        const prior = verification.recovery;
        if (!prior || !sameExecution(prior, observed)) {
          verification.recovery = observed;
          return "ignored";
        }
        evidence = prior;
      }
      if (evidence) snapshot = { ...snapshot, state: mergeRunEvidence(evidence, observed) };
      if (
        input.kind === "summary" &&
        current &&
        sameAutoRunOwner(current, observed) &&
        current.phase !== observed.phase &&
        compareRunProgress(current, observed) === "uncertain"
      )
        return "ignored";
    }
    const next = snapshot.state;
    if (next && ((resetBefore && next.startedAt < resetBefore) || matchingRunEvent(retired, next)))
      return "ignored";
    let handoff = false;
    if (input.kind === "event") {
      const { event } = input;
      const candidate = event.state;
      const successor =
        pending &&
        startHandoff(pending, candidate, event.eventType === "run_started" ? "start" : "progress");
      if (
        current &&
        sameAutoRunOwner(current, candidate) &&
        compareRunProgress(current, candidate) === "equal" &&
        current.retryBlockVersion !== candidate.retryBlockVersion &&
        (current.phase === "blocked" || current.phase === "failed")
      ) {
        if (
          verification?.checking &&
          (verification.purpose === "handoff" ||
            verification.observedVersion === candidate.retryBlockVersion)
        )
          return "ignored";
        summaryEpoch++;
        verification = {
          purpose: "retry",
          observedVersion: candidate.retryBlockVersion,
          context: input.request,
          target: current,
          candidates: [current],
          checking: true,
          retried: false
        };
        return { verify: verification };
      }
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
        if (verification?.checking && buffered && verification.target.runId === candidate.runId) {
          verification.candidates[verification.candidates.indexOf(buffered)] = next ?? candidate;
          return "ignored";
        }
        summaryEpoch++;
        verification = {
          purpose: "handoff",
          context: input.request,
          target: candidate,
          candidates: handoffCandidates(verification, next ?? candidate),
          checking: true,
          retried: false
        };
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
    const externalReset = emptyRefresh && current !== null;
    const reset = input.kind === "reset" || externalReset;
    if (emptyRefresh || input.kind === "reset") historyEpoch++;
    if (externalReset || (input.kind === "reset" && input.reason !== "endpoint")) {
      if (current) resetBefore = current.startedAt;
      const owners = [...retired];
      for (const owner of [
        current,
        ...(verification?.candidates ?? []),
        verification?.recovery,
        ...(pending?.candidates ?? [])
      ]) {
        if (owner && !matchingRunEvent(owners, owner)) owners.push(owner);
      }
      retired = owners.filter((owner) => !resetBefore || owner.startedAt >= resetBefore);
    } else if (next) retired = retiredAutoRunOwners(retired, current, next);
    if (
      verification &&
      (!next ||
        !current ||
        !sameAutoRunOwner(current, next) ||
        sameAutoRunOwner(verification.target, next))
    ) {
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
    const confirmsProjection =
      input.kind === "confirmation" &&
      input.check.purpose === "retry" &&
      current &&
      next &&
      sameExecution(current, next) &&
      compareRunProgress(current, next) === "equal";
    if (
      input.kind !== "summary" &&
      (reset || (!confirmsProjection && !sameProjection(current, next)))
    )
      summaryEpoch++;
    if (!sameAutoRunVersion(current, next) || reset) revision++;
    if (reset || (next && acceptsRetry && !acceptsRetry(next))) acceptsRetry = null;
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
      summaryEpoch++;
      observation.beforeStart = summary.state;
      observation.onRetire = onRetire;
      localStart.current = observation;
    },
    syncSelection(state: DesktopAutoRunState | null, request: Request) {
      if (!request.isCurrent() || (state && !request.matchesRun(state))) return;
      if (!sameProjection(summary.state, state))
        publish({ kind: "verified", summary: { state, diagnostics: [] } });
    },
    publish,
    retireExpiredContext,
    snapshot: () => summary,
    historyEpoch: () => historyEpoch,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    captureSummaryRead(current: () => boolean) {
      const epoch = summaryEpoch;
      const history = historyEpoch;
      return (state?: DesktopAutoRunState | null) => {
        if (!current() || (state !== undefined && history !== historyEpoch)) return false;
        const latest = summary.state;
        if (!state || !latest) return epoch === summaryEpoch;
        if (sameAutoRunOwner(latest, state))
          return (
            sameExecution(latest, state) &&
            (epoch === summaryEpoch || compareRunProgress(latest, state) === "newer")
          );
        if (epoch === summaryEpoch) return true;
        if (verification?.checking)
          return !!verificationEvidence(verification, state, latest, retired);
        return isLaterRun(latest, state) && !matchingRunEvent(retired, state);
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
