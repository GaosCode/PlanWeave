import {
  controlState,
  behindVerification,
  isLaterRun,
  verificationReceipt,
  verificationOutcome
} from "./autoRunVerification";
import type {
  DesktopAutoRunEvent,
  DesktopAutoRunScope,
  DesktopAutoRunRetrospectiveSummary,
  DesktopAutoRunState,
  DesktopLatestAutoRunSummary
} from "@planweave-ai/runtime";
import {
  acceptsAutoRunCommand,
  sameAutoRunScope,
  isNonTerminalAutoRunPhase,
  isResourceTerminalAutoRunPhase,
  sameAutoRunOwner
} from "@planweave-ai/runtime/browser";
import {
  acceptsAutoRunSnapshot,
  sameExecution,
  compareRunProgress,
  autoRunEventMatchesProjectCanvas,
  hasTerminalEvent,
  acceptsRunEvent,
  matchingRunEvent,
  recordStartCandidate,
  retiredAutoRunOwners,
  matchesAutoRunHistory,
  usesEffectiveHistory,
  sameAutoRunVersion
} from "../autoRunEvents";
import {
  type ActiveLookup,
  createAutoRunEvidence,
  recordActiveLookup,
  retainActiveLookups,
  retireActiveLookups,
  settleActiveLookup
} from "./autoRunEvidence";
import { retryProjection } from "./autoRunNextActions";
import { createAutoRunRetryGrant, type AutoRunRetryGrant } from "./autoRunRetryGrant";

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

type VerificationRequest = {
  context: Request;
  target: DesktopAutoRunState;
  retried: boolean;
  projection?: number;
};

type RetryVerification = VerificationRequest & {
  purpose: "retry";
  grant?: AutoRunRetryGrant;
  observedVersion?: string;
  concurrent?: DesktopAutoRunState | "conflicting";
};

type ActiveVerification = VerificationRequest & {
  purpose: "active";
  lookup: ActiveLookup;
  requiresOwner: boolean;
  before: DesktopAutoRunState | null;
};

type Verification =
  | (VerificationRequest & { purpose: "handoff" })
  | ActiveVerification
  | RetryVerification;
export type AutoRunSummaryRead = (
  state?: DesktopAutoRunState | null
) => boolean | "evidence" | Verification;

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
      current?: AutoRunSummaryRead;
    }
  | { kind: "verified"; summary: DesktopLatestAutoRunSummary }
  | {
      kind: "history";
      record: DesktopAutoRunRetrospectiveSummary | null;
      projectRoot: string;
      canvasId: string;
      current: () => boolean;
    }
  | { kind: "summaryError"; current: AutoRunSummaryRead; error: unknown }
  | { kind: "historyError"; current: () => boolean; error: unknown }
  | {
      kind: "event";
      event: DesktopAutoRunEvent;
      request: Request;
      project: { rootPath: string; workspaceRoot: string };
      canvasId: string;
    }
  | { kind: "command" | "start"; state: DesktopAutoRunState; request: Request }
  | { kind: "reset"; reason?: "endpoint" };

function sameProjection(current: DesktopAutoRunState | null, next: DesktopAutoRunState | null) {
  const before = current?.retryBlock;
  const after = next?.retryBlock;
  return (
    sameAutoRunVersion(current, next) &&
    current?.explanation.nextAction.ref === next?.explanation.nextAction.ref &&
    before?.ref === after?.ref &&
    before?.reason === after?.reason &&
    before?.eligible === after?.eligible
  );
}

function isRetryOwner(state: DesktopAutoRunState | null) {
  return state?.phase === "blocked" || state?.phase === "failed";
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
  let readSequence = 0;
  let contextEpoch = 0;
  let observationContext: Request | undefined;
  let verification: Verification | undefined;
  const evidence = createAutoRunEvidence(() =>
    verification?.purpose === "active" ? verification.lookup : undefined
  );
  let lookupWave = Symbol();
  let outstanding = new WeakSet<Verification>();
  let verify: ((request: Verification) => void) | undefined;
  let projectionEpoch = 0;
  let retryReady = true;
  const retryListeners = new Set<() => void>();
  function setRetryReady(value: boolean) {
    if (retryReady === value) return;
    retryReady = value;
    for (const listener of retryListeners) listener();
  }
  function suspendRetry() {
    retryGrant?.refreshProjection();
    setRetryReady(false);
  }
  function isRetired(state: DesktopAutoRunState) {
    return evidence.isRetired(state) || !!matchingRunEvent(retired, state);
  }
  let rejection = { before: Infinity };
  function endVerification(displaced = false, continuation?: "replace" | "retry") {
    if (verification?.purpose === "active") retireActiveLookups(verification.lookup);
    if (verification?.purpose === "handoff") {
      const boundary = continuation === "retry" ? { before: readSequence + 1 } : rejection;
      evidence.rejectHandoff(verification.target, boundary, displaced);
      if (!continuation) {
        rejection.before = readSequence + 1;
        rejection = { before: Infinity };
      }
    }
    verification = undefined;
  }
  function beginVerification(check: Verification, previous?: Verification): PublicationDecision {
    if (
      verification?.purpose === "retry" &&
      check.purpose === "retry" &&
      sameExecution(verification.target, check.target)
    ) {
      check.concurrent = verification.concurrent;
      check.retried = verification.retried;
      check.grant = verification.grant;
    } else {
      if (check.purpose !== "active" || verification?.purpose !== "active")
        endVerification(true, check.purpose === "handoff" ? "replace" : undefined);
      if (!previous || !sameExecution(previous.target, check.target)) summaryEpoch++;
      if (check.purpose === "retry") projectionEpoch++;
    }
    verification = check;
    outstanding.add(check);
    check.projection = projectionEpoch;
    if (check.purpose === "retry" && retryGrant && !retryGrant.revoked) check.grant = retryGrant;
    if (check.purpose === "retry" || isRetryOwner(summary.state)) suspendRetry();
    verify?.(check);
    return { verify: check };
  }
  function reconcileRetry(
    check: RetryVerification,
    target: DesktopAutoRunState
  ): PublicationDecision {
    if (check.retried) {
      projectionEpoch++;
      retryGrant?.release();
      setRetryReady(false);
      return "ignored";
    }
    return beginVerification(
      {
        purpose: "retry",
        grant: check.grant,
        target,
        context: check.context,
        observedVersion: check.observedVersion,
        retried: true
      },
      check
    );
  }
  function confirmsTarget(check: Verification, owner: DesktopAutoRunState) {
    return (
      sameExecution(check.target, owner) ||
      (check.purpose === "handoff" &&
        owner.runId === check.target.runId &&
        evidence.facts(owner)?.witnessed === true)
    );
  }
  function eligibleSuccessor(check: Verification, owner: DesktopAutoRunState) {
    return (
      check.context.matchesRun(owner) &&
      !isRetired(owner) &&
      (confirmsTarget(check, owner) || isLaterRun(check.target, owner))
    );
  }
  let stopping: { owner: DesktopAutoRunState; request: Request } | undefined;
  let retryGrant: AutoRunRetryGrant | undefined;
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
    if (start.summaryOwner && (!confirmed || !sameExecution(start.summaryOwner, confirmed)))
      return false;
    return (
      sameAutoRunVersion(summary.state, start.beforeStart) ||
      (start.receivedRunEvent !== undefined &&
        sameAutoRunVersion(summary.state, start.receivedRunEvent))
    );
  }
  function retireExpiredContext() {
    if (observationContext && !observationContext.isCurrent()) {
      contextEpoch++;
      endVerification();
      retryGrant?.release();
      observationContext = undefined;
      outstanding = new WeakSet();
      evidence.clear();
      setRetryReady(true);
    }
  }
  function publish(input: Publication): PublicationDecision {
    retireExpiredContext();
    if ("summary" in input) {
      const { state, controlOwner, diagnostics } = input.summary;
      const owner = controlState(state, controlOwner);
      if (owner !== state) {
        if (
          state &&
          (!owner || !sameExecution(owner, state)) &&
          summary.state &&
          sameExecution(summary.state, state) &&
          compareRunProgress(summary.state, state) === "newer" &&
          ((input.kind === "summary" && input.current?.(state) === true) ||
            (input.kind === "confirmation" &&
              outstanding.has(input.check) &&
              input.request.isCurrent() &&
              input.check.context.isCurrent()))
        )
          publish({ kind: "verified", summary: { state, diagnostics } });
        input = { ...input, summary: { state: owner, diagnostics } };
      }
    }
    const suspended = retryReady ? undefined : retryGrant;
    const decision = transition(input);
    if (suspended && (retryReady || !verification)) {
      suspended.finishProjection(
        retryReady &&
          decision === "published" &&
          (input.kind === "confirmation" || input.kind === "summary") &&
          !input.summary.diagnostics.length
          ? summary.state
          : null
      );
    }
    return decision;
  }
  function transition(input: Publication): PublicationDecision {
    const current = summary.state;
    if (input.kind === "history" || input.kind === "historyError") {
      if (!input.current()) return "ignored";
      const effective = usesEffectiveHistory(current);
      if (effective) retryGrant?.observeHistory(input.kind === "history" ? input.record : null);
      if (input.kind === "historyError") return { error: input.error };
      const { record, projectRoot, canvasId } = input;
      if (
        record &&
        !matchesAutoRunHistory(record, projectRoot, canvasId, effective ? null : current)
      )
        return "ignored";
      return "published";
    }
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
    const read = input.kind === "summary" ? input.current?.(input.summary.state) : undefined;
    if (read === false) return "ignored";
    if (
      input.kind === "summary" &&
      input.summary.state &&
      observationContext &&
      !observationContext.matchesRun(input.summary.state)
    )
      return "ignored";
    if (read === "evidence" && input.kind === "summary") {
      const state = input.summary.state;
      if (state) {
        const prior = evidence.facts(state)?.state;
        const target = verification?.target;
        if (target && sameExecution(target, state)) evidence.strengthen(state, target, target);
        else if (prior) evidence.strengthen(state, prior, target);
      }
      return "ignored";
    }
    if (input.kind === "event") observationContext = input.request;
    let outcome: ReturnType<typeof verificationOutcome> | undefined;
    if (input.kind === "failure" || input.kind === "confirmation") {
      const { check } = input;
      if (!outstanding.delete(check)) return "ignored";
      const settlement =
        check.purpose === "active" &&
        verification?.purpose === "active" &&
        verification.lookup.group === check.lookup.group
          ? settleActiveLookup(check.lookup)
          : check === verification
            ? "settled"
            : "retired";
      if (!input.request.isCurrent() || !check.context.isCurrent()) {
        if (settlement === "settled") endVerification();
        return "ignored";
      }
      const reply = input.kind === "confirmation" ? input.summary.state : null;
      if (reply && (!check.context.matchesRun(reply) || !input.request.matchesRun(reply))) {
        if (settlement === "settled") endVerification();
        return "ignored";
      }
      const receipt = reply ? verificationReceipt(current, check.target, reply) : null;
      if (receipt === "progress" && input.kind === "confirmation") {
        const result = publish({ kind: "verified", summary: input.summary });
        if (settlement === "retired" || check !== verification) return result;
      }
      if (settlement === "retired") {
        if (
          receipt === "candidate" &&
          reply &&
          (!current || reply.startedAt >= current.startedAt) &&
          !isRetired(reply)
        )
          evidence.strengthen(reply, check.target, verification?.target);
        return "ignored";
      }
      if (input.kind === "confirmation")
        outcome = verificationOutcome(
          !!reply && eligibleSuccessor(check, reply),
          !!reply && confirmsTarget(check, reply),
          check.retried
        );
      if (settlement === "settled")
        endVerification(false, outcome === "replace" || outcome === "retry" ? outcome : undefined);
      if (input.kind === "failure") {
        if (check.purpose === "retry" && check.grant?.revoked) return "ignored";
        if (check.purpose === "active") {
          const prior = evidence.facts(check.target);
          const message = input.error instanceof Error ? input.error.message : String(input.error);
          const missing = message.includes(`Auto Run '${check.target.runId}' does not exist.`);
          if (missing && evidence.mayPrecedeReset(check.target)) {
            retired = evidence.retireMissing(retired, check.target);
            return "ignored";
          }
          if (current && (!check.before || !sameExecution(check.before, current))) return "ignored";
          if (
            missing &&
            settlement === "settled" &&
            prior?.witnessed &&
            isResourceTerminalAutoRunPhase(prior.state.phase)
          )
            return beginVerification({ ...check, purpose: "handoff", retried: true }, check);
        }
        return settlement === "settled" && input.request.isLatestOperation()
          ? { error: input.error }
          : "ignored";
      }
      if (
        input.check.purpose === "active" &&
        (!input.summary.state || !sameExecution(input.check.target, input.summary.state))
      )
        return "ignored";
    }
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
    const observed = snapshot.state;
    if (
      current &&
      observed &&
      (input.kind === "summary" ||
        input.kind === "confirmation" ||
        (input.kind === "event" && current.phase === observed.phase)) &&
      sameExecution(current, observed) &&
      compareRunProgress(current, observed) === "uncertain"
    ) {
      if (verification || !verify || !observationContext || input.kind === "confirmation")
        return "ignored";
      return beginVerification({
        purpose: "handoff",
        target: current,
        context: observationContext,
        retried: true
      });
    }
    const activeRead =
      input.kind === "confirmation" && input.check.purpose === "active"
        ? input.check.lookup
        : undefined;
    const uncertainAfterReset =
      observed &&
      evidence.mayPrecedeReset(observed) &&
      (!current || (observed.runId !== current.runId && observed.startedAt >= current.startedAt)) &&
      input.kind !== "start";
    const displaced =
      observed &&
      ((!current && uncertainAfterReset) ||
        (current &&
          current.runId !== observed.runId &&
          current.projectRoot === observed.projectRoot &&
          current.canvasId === observed.canvasId &&
          observed.startedAt >= current.startedAt)) &&
      !isRetired(observed);
    const known = displaced ? evidence.facts(observed) : undefined;
    const behind =
      verification &&
      !activeRead &&
      input.kind !== "reset" &&
      !(input.kind === "summary" && observed && confirmsTarget(verification, observed)) &&
      behindVerification(verification, current, observed, Boolean(known), read === verification);
    const observation =
      displaced && (input.kind === "event" || "summary" in input)
        ? evidence.observe(
            observed,
            verification?.target,
            input.kind === "event" ? input.event.eventType : undefined
          )
        : undefined;

    const next = observation?.state ?? observed;
    const recheckedCurrent =
      input.kind === "confirmation" &&
      input.check.purpose === "handoff" &&
      input.check.retried &&
      !retryReady &&
      isRetryOwner(current) &&
      input.check.projection === projectionEpoch &&
      !snapshot.diagnostics.length;
    const emptyConfirmation =
      input.kind === "confirmation" &&
      (input.check.purpose === "retry" || recheckedCurrent) &&
      input.check.retried &&
      !observed &&
      !snapshot.diagnostics.length;
    if (input.kind === "confirmation" && !emptyConfirmation) {
      const { check } = input;
      if (outcome !== "confirmed") {
        if (outcome === "retry" || outcome === "replace") {
          if (observed && outcome === "replace")
            return beginVerification(
              {
                purpose: "handoff",
                target: observed,
                context: check.context,
                retried: true
              },
              check
            );
          return check.purpose === "retry"
            ? reconcileRetry(check, check.target)
            : beginVerification({ ...check, retried: true }, check);
        }
        const acceptsProjection =
          recheckedCurrent &&
          current &&
          observed &&
          sameExecution(current, observed) &&
          compareRunProgress(current, observed) === "equal" &&
          retryProjection(observed, null).kind !== "unknown";
        if (!acceptsProjection && (observed || !snapshot.diagnostics.length)) return "ignored";
      } else if (
        check.purpose === "retry" &&
        check.concurrent &&
        (check.concurrent === "conflicting" || !sameProjection(check.concurrent, observed))
      ) {
        return reconcileRetry(check, check.target);
      }
    }
    if ("summary" in input && !observed && snapshot.diagnostics.length) {
      summary = { state: current, diagnostics: snapshot.diagnostics };
      for (const listener of listeners) listener();
      return "published";
    }
    if (behind) return "ignored";
    const emptyRefresh =
      !pending && (emptyConfirmation || (input.kind === "summary" && !observed && !!input.current));
    if (
      !observed &&
      current &&
      !emptyRefresh &&
      (input.kind === "summary" || input.kind === "confirmation")
    )
      return "ignored";
    if (next && ((resetBefore && next.startedAt < resetBefore) || isRetired(next)))
      return "ignored";
    const archived = observation === null && next ? evidence.floor(next) : undefined;
    const live = activeRead ? observed : (archived?.state ?? next);
    if (uncertainAfterReset && (!live || !isNonTerminalAutoRunPhase(live.phase))) return "ignored";
    if (
      (displaced || uncertainAfterReset) &&
      next &&
      (observation === null || uncertainAfterReset) &&
      !activeRead
    ) {
      if (
        !observationContext ||
        (input.kind !== "summary" &&
          input.kind !== "confirmation" &&
          !(uncertainAfterReset && input.kind === "event"))
      )
        return "ignored";
      const entry = observation ?? archived;
      if (entry) {
        if (entry.attempted === lookupWave) return "ignored";
        entry.attempted = lookupWave;
      }
      const lookup = recordActiveLookup(
        next,
        verification?.purpose === "active" ? verification.lookup : undefined
      );
      if (!lookup) return "ignored";
      return beginVerification({
        purpose: "active",
        lookup,
        requiresOwner: input.kind === "event",
        before: current,
        target: next,
        context: observationContext,
        retried: true
      });
    }
    if (observation === null) return "ignored";
    if (input.kind === "summary" && observed) {
      if (displaced && !known && evidence.hasConflict(observed)) return "ignored";
      if (current && sameExecution(current, observed)) {
        const order = compareRunProgress(current, observed);
        if (order === "equal" && verification?.purpose === "retry") {
          if (
            read === verification &&
            verification.grant?.waiting &&
            (current.retryBlockVersion !== observed.retryBlockVersion ||
              snapshot.diagnostics.length ||
              retryProjection(observed, null).kind === "unknown" ||
              (sameProjection(current, observed) && !verification.concurrent))
          ) {
            if (snapshot.diagnostics.length || retryProjection(observed, null).kind === "unknown")
              verification.grant.release();
            else {
              endVerification();
              return transition({ kind: "verified", summary: snapshot });
            }
          }
          const previous = verification.concurrent;
          verification.concurrent =
            previous && (previous === "conflicting" || !sameProjection(previous, observed))
              ? "conflicting"
              : observed;
          return "ignored";
        }
        if (
          order === "equal" &&
          typeof read === "object" &&
          read.purpose === "retry" &&
          !sameProjection(current, observed)
        )
          return reconcileRetry(read, current);
        if (
          !verification &&
          verify &&
          observationContext &&
          current.retryBlock &&
          !observed.retryBlock &&
          sameAutoRunVersion(current, observed)
        )
          return beginVerification({
            purpose: "retry",
            observedVersion: observed.retryBlockVersion,
            context: observationContext,
            target: current,
            retried: false
          });
      }
    }
    let handoff = false;
    if (input.kind === "event") {
      const { event } = input;
      const candidate = event.state;
      const successor =
        pending &&
        startHandoff(pending, candidate, event.eventType === "run_started" ? "start" : "progress");
      if (
        current &&
        sameExecution(current, candidate) &&
        compareRunProgress(current, candidate) === "equal" &&
        current.retryBlockVersion !== candidate.retryBlockVersion &&
        isRetryOwner(current)
      ) {
        if (verification && verification.purpose !== "retry") {
          projectionEpoch++;
          suspendRetry();
          return "ignored";
        }
        if (verification && verification.observedVersion === candidate.retryBlockVersion)
          return "ignored";
        return beginVerification({
          purpose: "retry",
          observedVersion: candidate.retryBlockVersion,
          context: input.request,
          target: current,
          retried: false
        });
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
          (known && isNonTerminalAutoRunPhase(candidate.phase)) ||
          evidence.hasConflict(candidate) ||
          verification?.target.runId === candidate.runId) &&
        candidate.startedAt >= current.startedAt
      ) {
        if (verification && sameExecution(verification.target, candidate)) return "ignored";
        return beginVerification({
          purpose: "handoff",
          context: input.request,
          target: candidate,
          retried: false
        });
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
        (input.kind === "verified" ||
          input.kind === "confirmation" ||
          (input.kind === "summary" &&
            verification?.purpose === "handoff" &&
            observed &&
            confirmsTarget(verification, observed))) &&
        current &&
        next &&
        current.runId !== next.runId &&
        current.startedAt === next.startedAt;
      if (!confirmedHandoff && !acceptsAutoRunSnapshot(current, next)) return "ignored";
      handoff = Boolean(next && pending && startHandoff(pending, next, "summary"));
    }
    if (input.kind !== "summary" && !canCommit()) return "ignored";
    const externalReset = emptyRefresh && (current !== null || verification?.purpose === "active");
    const reset = input.kind === "reset" || externalReset;
    const projectionChanged = !sameProjection(current, next);
    const refreshEffectiveHistory =
      input.kind === "summary" &&
      input.current &&
      next &&
      usesEffectiveHistory(next) &&
      !projectionChanged;
    if (emptyRefresh || input.kind === "reset" || refreshEffectiveHistory) historyEpoch++;
    if (reset) {
      contextEpoch++;
      const invalidate = externalReset || (input.kind === "reset" && input.reason !== "endpoint");
      outstanding = new WeakSet();
      const candidates = evidence.clear(invalidate);
      if (invalidate) {
        if (current) resetBefore = current.startedAt;
        const owners = [...retired];
        for (const owner of [
          current,
          verification?.target,
          ...candidates,
          ...(pending?.candidates ?? [])
        ]) {
          if (owner && !matchingRunEvent(owners, owner)) owners.push(owner);
        }
        retired = owners.filter((owner) => !resetBefore || owner.startedAt >= resetBefore);
      }
    } else if (next && (!current || !sameExecution(current, next))) {
      retired = retiredAutoRunOwners(retired, current, next);
      evidence.advance(next, current);
    }
    retired = evidence.retainRetired(retired, current, verification?.target);
    if (
      verification &&
      (!next ||
        !current ||
        !sameExecution(current, next) ||
        sameExecution(verification.target, next))
    ) {
      const retained =
        activeRead && next && verification.purpose === "active"
          ? retainActiveLookups(
              verification.lookup,
              (owner) => isLaterRun(next, owner) && !isRetired(owner)
            )
          : undefined;
      if (retained && verification.purpose === "active")
        verification = { ...verification, lookup: retained, target: retained.owner };
      else endVerification(!reset);
    }
    if (pending && (handoff || input.kind === "reset")) retire(pending);
    else if (
      pending &&
      next &&
      (input.kind === "event" || "summary" in input) &&
      (!pending.beforeStart || !sameExecution(next, pending.beforeStart))
    ) {
      if (input.kind !== "event" && !pending.receivedRunEvent) pending.summaryOwner = next;
      pending.receivedRunEvent = next;
      if (input.kind !== "event") {
        pending.candidates ??= [];
        recordStartCandidate(pending.candidates, { state: next, eventType: "summary" });
      }
    }
    const projectionOnly =
      (input.kind === "summary" ||
        (input.kind === "confirmation" && input.check.purpose === "retry")) &&
      current &&
      next &&
      sameExecution(current, next) &&
      compareRunProgress(current, next) === "equal";
    if (reset || (!projectionOnly && projectionChanged)) summaryEpoch++;
    if (!sameAutoRunVersion(current, next) || reset) revision++;
    if (reset) retryGrant?.release();
    else {
      if (emptyRefresh || refreshEffectiveHistory) retryGrant?.refreshHistory();
      if (next && projectionChanged) retryGrant?.observeRun(next);
    }
    summary = { ...snapshot, state: next };
    if (input.kind === "summary" && projectionChanged) projectionEpoch++;
    if (!verification) setRetryReady(true);
    else if (verification.purpose !== "retry" && isRetryOwner(next)) {
      if (
        read === verification &&
        current &&
        next &&
        sameExecution(current, next) &&
        isRetryOwner(current)
      ) {
        if (!snapshot.diagnostics.length && retryProjection(next, null).kind !== "unknown")
          setRetryReady(true);
        else {
          retryGrant?.release();
          setRetryReady(false);
        }
      } else if (projectionChanged) suspendRetry();
    }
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
    bindVerifier(context: Request, listener: (check: Verification) => void) {
      retireExpiredContext();
      observationContext = context;
      verify = listener;
      return () => {
        if (verify === listener) verify = undefined;
      };
    },
    subscribeRetry(listener: () => void) {
      retryListeners.add(listener);
      return () => {
        retryListeners.delete(listener);
      };
    },
    canRetry: (state = summary.state, epoch = historyEpoch) =>
      retryReady && epoch === historyEpoch && sameProjection(state, summary.state),
    retireExpiredContext,
    snapshot: () => summary,
    historyEpoch: () => historyEpoch,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    captureSummaryRead(current: () => boolean, refresh?: "project"): AutoRunSummaryRead {
      const context = contextEpoch;
      const sequence = ++readSequence;
      const epoch = summaryEpoch;
      const history = historyEpoch;
      const projection = projectionEpoch;
      const overlapping = verification;
      return (state) => {
        if (
          !current() ||
          context !== contextEpoch ||
          (state !== undefined && history !== historyEpoch)
        )
          return false;
        if (refresh && state !== undefined) {
          lookupWave = Symbol();
          refresh = undefined;
        }
        const latest = summary.state;
        if (!state) {
          if (epoch !== summaryEpoch) return false;
          return state === null && verification?.purpose === "handoff" ? verification : true;
        }
        if (
          epoch === summaryEpoch &&
          overlapping?.purpose === "active" &&
          (!latest || !sameExecution(latest, state) || projection === projectionEpoch) &&
          overlapping === verification
        )
          return overlapping;
        if (!latest) return epoch === summaryEpoch;
        if (sameAutoRunOwner(latest, state)) {
          if (!sameExecution(latest, state)) return false;
          if (compareRunProgress(latest, state) === "newer") return true;
          if (epoch !== summaryEpoch || projection !== projectionEpoch) return false;
          return overlapping?.purpose === "retry" || (overlapping && overlapping === verification)
            ? overlapping
            : true;
        }
        if (evidence.rejectsRead(state, sequence)) return "evidence";
        if (verification?.purpose === "handoff" && confirmsTarget(verification, state))
          return overlapping === verification ? true : "evidence";
        if (epoch === summaryEpoch) return true;
        if (verification)
          return (
            eligibleSuccessor(verification, state) ||
            (verification.purpose === "handoff" && isLaterRun(latest, state) && !isRetired(state))
          );
        return isLaterRun(latest, state) && !isRetired(state);
      };
    },
    captureVersion(owner: DesktopAutoRunState | null, allowStopped = false) {
      const version = revision;
      return () =>
        (revision === version && sameAutoRunVersion(owner, summary.state)) ||
        (allowStopped &&
          owner !== null &&
          summary.state?.phase === "stopped" &&
          sameExecution(owner, summary.state));
    },
    ownsStartView,
    retryAuthority(
      state: DesktopAutoRunState | null,
      history: DesktopAutoRunRetrospectiveSummary | null
    ) {
      retryGrant?.release();
      retryGrant = createAutoRunRetryGrant(state, history);
      if (summary.state && !sameProjection(state, summary.state))
        retryGrant.observeRun(summary.state);
      return retryGrant;
    },
    commandAuthority(
      command: "pause" | "resume" | "stop",
      owner: DesktopAutoRunState,
      beginRequest: () => Request,
      cancelledStart?: AutoRunStartObservation
    ) {
      const ownsView = () => summary.state !== null && sameExecution(owner, summary.state);
      const validCommand = () =>
        summary.state &&
        ownsView() &&
        acceptsAutoRunCommand(command, summary.state.phase, owner.phase);
      const stillCurrent = (request: { isCurrent: () => boolean }) =>
        request.isCurrent() &&
        (ownsView() || (cancelledStart && ownsStartView(cancelledStart, owner)));
      const ordinaryStop = command === "stop" && !cancelledStart;
      if (!cancelledStart && !validCommand()) return null;
      if (ordinaryStop && stopping?.request.isCurrent() && sameExecution(owner, stopping.owner))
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
          if (!request.matchesRun(current) || !sameExecution(owner, current))
            throw new Error("auto_run_scope_mismatch");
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
          if (!sameExecution(owner, next)) throw new Error("auto_run_scope_mismatch");
          if (hasTerminalEvent(cancelledStart?.candidates, owner)) return false;
          const latest = summary.state;
          if (!latest || !sameExecution(latest, owner)) return true;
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
