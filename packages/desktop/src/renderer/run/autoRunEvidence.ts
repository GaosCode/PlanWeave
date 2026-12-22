import type { DesktopAutoRunState } from "@planweave-ai/runtime";
import { isResourceTerminalAutoRunPhase } from "@planweave-ai/runtime/browser";
import {
  acceptsRunEvent,
  compareRunProgress,
  mergeRunEvidence,
  sameExecution
} from "../autoRunEvents";

const maximumUnconfirmedExecutions = 32;

export type ActiveLookup = {
  group: Set<ActiveLookup>;
  owner: DesktopAutoRunState;
};

export function recordActiveLookup(owner: DesktopAutoRunState, previous?: ActiveLookup) {
  const group = previous?.group ?? new Set<ActiveLookup>();
  for (const pending of group) if (sameExecution(pending.owner, owner)) return null;
  const request = { group, owner };
  group.add(request);
  return request;
}

export function settleActiveLookup(request: ActiveLookup) {
  if (!request.group.delete(request)) return "retired";
  return request.group.size ? "pending" : "settled";
}

export function retainActiveLookups(
  { group }: ActiveLookup,
  keep: (owner: DesktopAutoRunState) => boolean
): ActiveLookup | undefined {
  let newest: ActiveLookup | undefined;
  for (const request of group) {
    if (!keep(request.owner)) group.delete(request);
    else if (!newest || newest.owner.startedAt < request.owner.startedAt) newest = request;
  }
  return newest;
}

export function retireActiveLookups({ group }: ActiveLookup) {
  group.clear();
}

type Execution = Parameters<typeof sameExecution>[0];
type Progress = Parameters<typeof compareRunProgress>[0];

function identity({
  projectRoot,
  canvasId,
  runId,
  runSessionId,
  statePath,
  eventLogPath,
  scope,
  startedAt
}: Execution) {
  return { projectRoot, canvasId, runId, runSessionId, statePath, eventLogPath, scope, startedAt };
}

function progressFloor(state: Execution & Progress) {
  const { updatedAt, phase, stepCount, currentRef, latestRecordId, latestRecordPath } = state;
  return {
    ...identity(state),
    updatedAt,
    phase,
    stepCount,
    currentRef,
    latestRecordId,
    latestRecordPath
  };
}

type Observation<T = DesktopAutoRunState> = {
  state: T;
  witnessed: boolean;
  terminalReceipt: boolean;
  rejection?: { before: number };
  attempted?: symbol;
  interrupted?: boolean;
};

export function createAutoRunEvidence(active: () => ActiveLookup | undefined) {
  let observations: Observation[] = [];
  const floors = new Map<string, Observation<ReturnType<typeof progressFloor>>[]>();
  function floor(state: DesktopAutoRunState) {
    return floors.get(state.runId)?.find((entry) => sameExecution(entry.state, state));
  }
  const tied = new Map<string, Execution[]>();
  let tiedAt: string | undefined;
  function isRetired(state: Execution) {
    return tied.get(state.runId)?.some((owner) => sameExecution(owner, state)) === true;
  }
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
  function find(state: DesktopAutoRunState) {
    return observations.find((item) => sameExecution(item.state, state));
  }
  function facts(state: DesktopAutoRunState) {
    return find(state) ?? floor(state);
  }
  function rejectHandoff(
    state: DesktopAutoRunState,
    rejection: { before: number },
    interrupted = false
  ) {
    const entry = facts(state);
    if (!entry) return;
    if (interrupted) entry.interrupted = true;
    entry.rejection = rejection;
  }
  function rejectsRead(state: DesktopAutoRunState, sequence: number) {
    return sequence < (facts(state)?.rejection?.before ?? 0);
  }
  function strengthen(
    state: DesktopAutoRunState,
    original: Parameters<typeof compareRunProgress>[0],
    target?: DesktopAutoRunState
  ) {
    const prior = find(state);
    const order = compareRunProgress(prior?.state ?? floor(state)?.state ?? original, state);
    if (order !== "newer" && order !== "equal") return;
    const terminal = isResourceTerminalAutoRunPhase(state.phase);
    if (prior) {
      if (order === "newer") {
        prior.attempted = undefined;
        prior.state = state;
      }
      if (terminal) prior.terminalReceipt = true;
    } else {
      const restored = observe(state, target);
      if (restored && terminal) restored.terminalReceipt = true;
    }
  }
  function observe(state: DesktopAutoRunState, target?: DesktopAutoRunState, eventType?: string) {
    const prior = find(state);
    if (prior) {
      const previous = prior.state;
      if (eventType) {
        prior.witnessed = true;
        if (acceptsRunEvent(prior.state, state, eventType)) prior.state = state;
      } else prior.state = mergeRunEvidence(prior.state, state);
      if (compareRunProgress(previous, prior.state) === "newer") prior.attempted = undefined;
      return prior;
    }
    const archived = floor(state);
    if (archived) {
      const order = compareRunProgress(archived.state, state);
      if (order === "older" || order === "uncertain") return null;
      if (order === "newer") archived.attempted = undefined;
      const rest = floors.get(state.runId)?.filter((entry) => entry !== archived);
      if (rest?.length) floors.set(state.runId, rest);
      else floors.delete(state.runId);
    }
    return remember(
      {
        ...archived,
        state,
        witnessed: archived?.witnessed || eventType !== undefined,
        terminalReceipt: archived?.terminalReceipt ?? false
      },
      target
    );
  }
  function remember(observation: Observation, target?: DesktopAutoRunState) {
    observations.push(observation);
    if (observations.length > maximumUnconfirmedExecutions) {
      const activeLookups = active();
      const pinned = target && find(target);
      const available = observations.filter((entry) => entry !== pinned && entry !== observation);
      const pending = Array.from(activeLookups?.group ?? []);
      const strength = (entry: Observation) =>
        Number(pending.some((request) => sameExecution(request.owner, entry.state))) +
        Number(entry.state.stepCount > 0 || entry.state.phase !== "running") +
        Number(isResourceTerminalAutoRunPhase(entry.state.phase)) +
        Number(entry.terminalReceipt);
      const settled = available.filter((entry) => !entry.interrupted);
      const pool = settled.length ? settled : available;
      const weakest = Math.min(...pool.map(strength));
      const candidates = pool.filter((entry) => strength(entry) === weakest);
      const oldest = candidates
        .map(({ state }) => state.startedAt)
        .reduce((min, time) => (time < min ? time : min));
      if (!compactedThrough || oldest > compactedThrough) compactedThrough = oldest;
      observations = observations.filter((entry) => {
        const { state } = entry;
        if (!candidates.includes(entry) || state.startedAt > oldest) return true;
        const bucket = floors.get(state.runId) ?? [];
        bucket.push({ ...entry, state: progressFloor(state) });
        floors.set(state.runId, bucket);
        return false;
      });
    }
    return observation;
  }
  function advance(owner: DesktopAutoRunState, previous: DesktopAutoRunState | null) {
    if (tiedAt !== owner.startedAt) {
      tied.clear();
      tiedAt = owner.startedAt;
    }
    function retain({ state }: { state: Execution }) {
      if (
        state.startedAt === owner.startedAt &&
        !sameExecution(state, owner) &&
        !isRetired(state)
      ) {
        const peers = tied.get(state.runId) ?? [];
        peers.push(identity(state));
        tied.set(state.runId, peers);
      }
      return state.startedAt > owner.startedAt;
    }
    if (previous) retain({ state: previous });
    observations = observations.filter(retain);
    for (const [id, entries] of floors) {
      const remaining = entries.filter(retain);
      if (remaining.length) floors.set(id, remaining);
      else floors.delete(id);
    }
    if (compactedThrough && owner.startedAt > compactedThrough) compactedThrough = undefined;
    if (resetThrough && owner.startedAt > resetThrough) resetThrough = undefined;
  }
  function clear(reset = false) {
    floors.clear();
    if (!reset) {
      tied.clear();
      tiedAt = undefined;
    }
    const previous = observations.map(({ state }) => state);
    if (reset && compactedThrough && (!resetThrough || compactedThrough > resetThrough))
      resetThrough = compactedThrough;
    compactedThrough = undefined;
    observations = [];
    return previous;
  }
  function hasConflict(owner: DesktopAutoRunState) {
    return (
      floors.get(owner.runId)?.some((entry) => !sameExecution(entry.state, owner)) ||
      observations.some(({ state }) => state.runId === owner.runId && !sameExecution(state, owner))
    );
  }
  return {
    isRetired,
    facts,
    floor,
    hasConflict,
    rejectHandoff,
    rejectsRead,
    observe,
    strengthen,
    mayPrecedeReset,
    retainRetired,
    retireMissing,
    advance,
    clear
  };
}
