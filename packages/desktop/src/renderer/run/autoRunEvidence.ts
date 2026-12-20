import type { DesktopAutoRunState } from "@planweave-ai/runtime";
import { isResourceTerminalAutoRunPhase } from "@planweave-ai/runtime/browser";
import {
  acceptsRunEvent,
  compareRunProgress,
  mergeRunEvidence,
  sameExecution
} from "../autoRunEvents";

const maximumUnconfirmedExecutions = 32;

type ActiveGroup = {
  pending: WeakRef<ActiveLookup>[];
  recent: DesktopAutoRunState[];
};

export type ActiveLookup = {
  group: ActiveGroup;
  owner: DesktopAutoRunState;
  observation: Observation;
};

function pendingObservation(group: ActiveGroup | undefined, owner: DesktopAutoRunState) {
  if (!group) return;
  for (const entry of group.pending) {
    const request = entry.deref();
    if (request && sameExecution(request.owner, owner)) return request.observation;
  }
}

export function recordActiveLookup(observation: Observation, previous?: ActiveLookup) {
  const owner = observation.state;
  const group: ActiveGroup = previous?.group ?? { pending: [], recent: [] };
  group.pending = group.pending.filter((entry) => entry.deref());
  if (group.recent.some((entry) => sameExecution(entry, owner)) || pendingObservation(group, owner))
    return null;
  const request = { group, owner, observation };
  group.pending.push(new WeakRef(request));
  return request;
}

export function settleActiveLookup(request: ActiveLookup) {
  const { group } = request;
  const index = group.pending.findIndex((entry) => entry.deref() === request);
  if (index < 0) return "retired";
  group.pending.splice(index, 1);
  if (group.recent.length >= maximumUnconfirmedExecutions) group.recent.shift();
  group.recent.push(request.owner);
  return group.pending.some((entry) => entry.deref()) ? "pending" : "settled";
}

export function retainActiveLookups(
  { group }: ActiveLookup,
  keep: (owner: DesktopAutoRunState) => boolean
): ActiveLookup | undefined {
  let newest: ActiveLookup | undefined;
  group.pending = group.pending.filter((entry) => {
    const request = entry.deref();
    if (!request || !keep(request.owner)) return false;
    if (!newest || newest.owner.startedAt < request.owner.startedAt) newest = request;
    return true;
  });
  group.recent = group.recent.filter(keep);
  return newest;
}

export function retireActiveLookups({ group }: ActiveLookup) {
  group.pending = [];
  group.recent = [];
}

type Observation = {
  state: DesktopAutoRunState;
  witnessed: boolean;
  terminalReceipt: boolean;
  rejectedBefore?: number;
};

export function createAutoRunEvidence(active: () => ActiveLookup | undefined) {
  let observations: Observation[] = [];
  let compactedRejections: { before: number; through: string } | undefined;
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
    pendingObservation(active()?.group, state) ??
    observations.find((entry) => sameExecution(entry.state, state));
  function rejectHandoff(state: DesktopAutoRunState, before: number) {
    const entry = find(state) ?? observe(state, state);
    entry.rejectedBefore = before;
  }
  function rejectsRead(state: DesktopAutoRunState, epoch: number) {
    return (
      epoch < (find(state)?.rejectedBefore ?? 0) ||
      (compactedRejections !== undefined &&
        epoch < compactedRejections.before &&
        state.startedAt <= compactedRejections.through)
    );
  }
  function canRestore(state: DesktopAutoRunState) {
    return (
      !terminalThrough ||
      state.startedAt > terminalThrough ||
      isResourceTerminalAutoRunPhase(state.phase)
    );
  }
  function strengthen(
    state: DesktopAutoRunState,
    original: DesktopAutoRunState,
    target?: DesktopAutoRunState
  ) {
    const prior = find(state);
    const order = compareRunProgress(prior?.state ?? original, state);
    if (order !== "newer" && order !== "equal") return;
    const terminal = isResourceTerminalAutoRunPhase(state.phase);
    if (prior) {
      if (order === "newer") prior.state = state;
      if (terminal) prior.terminalReceipt = true;
    } else if (terminal) remember({ state, witnessed: false, terminalReceipt: true }, target);
  }
  function observe(
    state: DesktopAutoRunState,
    target?: DesktopAutoRunState,
    eventType?: string,
    prior = find(state)
  ) {
    if (prior) {
      if (eventType) {
        prior.witnessed = true;
        if (acceptsRunEvent(prior.state, state, eventType)) prior.state = state;
      } else prior.state = mergeRunEvidence(prior.state, state);
      return prior;
    }
    return remember({ state, witnessed: eventType !== undefined, terminalReceipt: false }, target);
  }
  function remember(observation: Observation, target?: DesktopAutoRunState) {
    observations.push(observation);
    if (observations.length > maximumUnconfirmedExecutions) {
      const active = target && find(target);
      const available = observations.filter((entry) => entry !== active);
      const strength = (entry: Observation) =>
        Number(isResourceTerminalAutoRunPhase(entry.state.phase)) + Number(entry.terminalReceipt);
      const weakest = Math.min(...available.map(strength));
      const candidates = available.filter((entry) => strength(entry) === weakest);
      const oldest = candidates
        .map(({ state }) => state.startedAt)
        .reduce((min, time) => (time < min ? time : min));
      if (!compactedThrough || oldest > compactedThrough) compactedThrough = oldest;
      observations = observations.filter((entry) => {
        const { state } = entry;
        if (!candidates.includes(entry) || state.startedAt > oldest) return true;
        if (entry.rejectedBefore !== undefined) {
          compactedRejections = {
            before: Math.max(compactedRejections?.before ?? 0, entry.rejectedBefore),
            through:
              compactedRejections && compactedRejections.through > oldest
                ? compactedRejections.through
                : oldest
          };
        }
        if (
          isResourceTerminalAutoRunPhase(state.phase) &&
          (!terminalThrough || oldest > terminalThrough)
        )
          terminalThrough = oldest;
        return false;
      });
    }
    return observation;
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
    if (compactedRejections && owner.startedAt > compactedRejections.through)
      compactedRejections = undefined;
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
    compactedRejections = undefined;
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
    rejectHandoff,
    rejectsRead,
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
