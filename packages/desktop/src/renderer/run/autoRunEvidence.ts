import type { DesktopAutoRunState } from "@planweave-ai/runtime";
import { isResourceTerminalAutoRunPhase } from "@planweave-ai/runtime/browser";
import {
  acceptsRunEvent,
  compareRunProgress,
  mergeRunEvidence,
  sameExecution
} from "../autoRunEvents";

const maximumUnconfirmedExecutions = 32;

type Observation = {
  state: DesktopAutoRunState;
  witnessed: boolean;
};

export function createAutoRunEvidence() {
  let observations: Observation[] = [];
  let terminalThrough: string | undefined;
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
      if (state.startedAt === owner.startedAt) displaced.push(state);
      return state.startedAt > owner.startedAt;
    });
    if (terminalThrough && owner.startedAt > terminalThrough) terminalThrough = undefined;
    return displaced;
  }
  function clear() {
    const previous = observations.map(({ state }) => state);
    observations = [];
    terminalThrough = undefined;
    return previous;
  }
  function hasConflict(owner: DesktopAutoRunState) {
    return observations.some(
      ({ state }) => state.runId === owner.runId && !sameExecution(state, owner)
    );
  }
  return { find, hasConflict, observe, strengthen, canRestore, advance, clear };
}
