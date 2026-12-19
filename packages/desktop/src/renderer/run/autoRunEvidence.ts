import type { DesktopAutoRunState } from "@planweave-ai/runtime";
import { isResourceTerminalAutoRunPhase } from "@planweave-ai/runtime/browser";
import {
  acceptsRunEvent,
  compareRunProgress,
  mergeRunEvidence,
  sameExecution
} from "../autoRunEvents";

const maximumUnconfirmedExecutions = 32;

export type ActiveLookup = { owner: DesktopAutoRunState; pending: boolean };

export function recordActiveLookup(owner: DesktopAutoRunState, previous?: ActiveLookup[]) {
  if (previous?.some((entry) => sameExecution(entry.owner, owner))) return null;
  const attempts = previous && previous.length < maximumUnconfirmedExecutions ? previous : [];
  attempts.push({ owner, pending: true });
  return attempts;
}

export function settleActiveLookup(attempts: ActiveLookup[], owner: DesktopAutoRunState) {
  const entry = attempts.find((item) => sameExecution(item.owner, owner));
  if (!entry?.pending) return "retired";
  entry.pending = false;
  return attempts.some((item) => item.pending) ? "pending" : "settled";
}

type Observation = {
  state: DesktopAutoRunState;
  witnessed: boolean;
};

export function createAutoRunEvidence() {
  let observations: Observation[] = [];
  let terminalThrough: string | undefined;
  let compactedThrough: string | undefined;
  let resetThrough: string | undefined;
  const confirmedRetirements = new WeakSet<DesktopAutoRunState>();
  const mayPrecedeReset = (state: DesktopAutoRunState) =>
    resetThrough !== undefined && state.startedAt <= resetThrough;
  function retainRetired(
    owners: readonly DesktopAutoRunState[],
    current: DesktopAutoRunState | null,
    target?: DesktopAutoRunState
  ) {
    if (owners.length <= maximumUnconfirmedExecutions) return owners;
    const pinned = (state: DesktopAutoRunState) =>
      (current && sameExecution(current, state)) || (target && sameExecution(target, state));
    const archived = owners.filter((state) => !pinned(state));
    if (archived.length <= maximumUnconfirmedExecutions) return owners;
    const compare = (a: DesktopAutoRunState, b: DesktopAutoRunState) =>
      Number(confirmedRetirements.has(a)) - Number(confirmedRetirements.has(b)) ||
      a.startedAt.localeCompare(b.startedAt);
    const cutoff = archived.sort(compare)[archived.length - maximumUnconfirmedExecutions - 1];
    return owners.filter((state) => {
      if (pinned(state) || compare(state, cutoff) > 0) return true;
      if (!resetThrough || state.startedAt > resetThrough) resetThrough = state.startedAt;
      return false;
    });
  }
  function retireMissing(owners: readonly DesktopAutoRunState[], owner: DesktopAutoRunState) {
    confirmedRetirements.add(owner);
    return retainRetired([...owners, owner], null);
  }
  const find = (state: DesktopAutoRunState) =>
    observations.find((entry) => sameExecution(entry.state, state));
  function canRestore(state: DesktopAutoRunState) {
    return (
      !terminalThrough ||
      state.startedAt > terminalThrough ||
      isResourceTerminalAutoRunPhase(state.phase)
    );
  }
  function strengthen(state: DesktopAutoRunState) {
    const prior = find(state);
    if (prior && compareRunProgress(prior.state, state) === "newer") prior.state = state;
  }
  function observe(state: DesktopAutoRunState, target?: DesktopAutoRunState, eventType?: string) {
    const prior = find(state);
    if (prior) {
      if (eventType) {
        prior.witnessed = true;
        if (acceptsRunEvent(prior.state, state, eventType)) prior.state = state;
      } else prior.state = mergeRunEvidence(prior.state, state);
      return prior.state;
    }
    observations.push({ state, witnessed: eventType !== undefined });
    if (observations.length > maximumUnconfirmedExecutions) {
      const active = target && find(target);
      const oldest = observations
        .filter((entry) => entry !== active)
        .map(({ state }) => state.startedAt)
        .reduce((min, time) => (time < min ? time : min));
      if (!compactedThrough || oldest > compactedThrough) compactedThrough = oldest;
      observations = observations.filter((entry) => {
        const { state } = entry;
        if (entry === active || state.startedAt > oldest) return true;
        if (
          isResourceTerminalAutoRunPhase(state.phase) &&
          (!terminalThrough || oldest > terminalThrough)
        )
          terminalThrough = oldest;
        return false;
      });
    }
    return state;
  }
  function advance(owner: DesktopAutoRunState) {
    const displaced: DesktopAutoRunState[] = [];
    observations = observations.filter(({ state }) => {
      if (sameExecution(state, owner)) return false;
      if (state.startedAt === owner.startedAt) {
        confirmedRetirements.add(state);
        displaced.push(state);
      }
      return state.startedAt > owner.startedAt;
    });
    if (terminalThrough && owner.startedAt > terminalThrough) terminalThrough = undefined;
    if (compactedThrough && owner.startedAt > compactedThrough) compactedThrough = undefined;
    if (resetThrough && owner.startedAt > resetThrough) resetThrough = undefined;
    return displaced;
  }
  function clear(reset = false) {
    const previous = observations.map(({ state }) => state);
    if (reset && compactedThrough && (!resetThrough || compactedThrough > resetThrough))
      resetThrough = compactedThrough;
    compactedThrough = undefined;
    observations = [];
    terminalThrough = undefined;
    return previous;
  }
  function hasConflict(owner: DesktopAutoRunState) {
    return observations.some(
      ({ state }) => state.runId === owner.runId && !sameExecution(state, owner)
    );
  }
  return {
    find,
    hasConflict,
    observe,
    strengthen,
    canRestore,
    mayPrecedeReset,
    retainRetired,
    retireMissing,
    advance,
    clear
  };
}
