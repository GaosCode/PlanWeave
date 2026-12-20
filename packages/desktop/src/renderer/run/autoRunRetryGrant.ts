import type {
  DesktopAutoRunRetrospectiveSummary,
  DesktopAutoRunState
} from "@planweave-ai/runtime";
import {
  autoRunHistoryKey,
  sameAutoRunVersion,
  sameRetrySnapshot,
  usesEffectiveHistory
} from "../autoRunEvents";
import { retryProjection } from "./autoRunNextActions";

type History = DesktopAutoRunRetrospectiveSummary;
type GrantState =
  | "granted"
  | "revoked"
  | { source: "history" | "projection"; waiting: Promise<void>; wake: () => void };

export function createAutoRunRetryGrant(
  state: DesktopAutoRunState | null,
  history: History | null
) {
  const fromHistory = history && usesEffectiveHistory(state);
  const key = history && autoRunHistoryKey(history);
  const ref = history?.blockedRef ?? state?.currentRef;
  let status: GrantState = "granted";
  let releasing = false;

  function settle(allowed: boolean) {
    if (status === "revoked") return;
    const prior = status;
    status = allowed ? "granted" : "revoked";
    if (typeof prior === "object") prior.wake();
  }
  function suspend(source: "history" | "projection") {
    if (status === "revoked") return;
    if (typeof status === "object") {
      if (source === "projection") status.source = source;
      return;
    }
    let wake!: () => void;
    const waiting = new Promise<void>((resolve) => {
      wake = resolve;
    });
    status = { source, waiting, wake };
  }
  function checkingProjection() {
    return typeof status === "object" && status.source === "projection";
  }
  function acceptsBlock(block: History["retryBlock"] | null) {
    return (
      !!ref &&
      !!block &&
      block.ref === ref &&
      (block.eligible === true || (releasing && block.eligible === false && block.reason === null))
    );
  }
  function acceptsProjection(next: DesktopAutoRunState | null) {
    return (
      !!next?.retryBlockVersion &&
      (sameAutoRunVersion(state, next) || sameRetrySnapshot(history, next)) &&
      acceptsBlock(retryProjection(next, null).block)
    );
  }
  function matches(latest: History) {
    if (!history) return sameRetrySnapshot(latest, state);
    return key === autoRunHistoryKey(latest) && acceptsBlock(latest.retryBlock);
  }
  return {
    get revoked() {
      return status === "revoked";
    },
    get waiting() {
      return typeof status === "object" ? status.waiting : undefined;
    },
    current(latest: History | null) {
      return status === "granted" && (!latest || matches(latest));
    },
    release() {
      settle(false);
    },
    beginRelease() {
      releasing = true;
    },
    refreshHistory() {
      if (fromHistory) suspend("history");
    },
    refreshProjection() {
      suspend("projection");
    },
    finishProjection(next: DesktopAutoRunState | null) {
      if (!checkingProjection()) return;
      settle(acceptsProjection(next));
    },
    observeHistory(latest: History | null) {
      if (fromHistory && !checkingProjection()) settle(!!latest && matches(latest));
    },
    observeRun(next: DesktopAutoRunState) {
      if (checkingProjection()) return;
      if ((!ref || fromHistory) && sameAutoRunVersion(state, next)) return;
      settle(acceptsProjection(next));
    }
  };
}

export type AutoRunRetryGrant = ReturnType<typeof createAutoRunRetryGrant>;

export function afterRetryCheck<T>(
  grant: AutoRunRetryGrant | undefined,
  effect: () => Promise<T>
): Promise<T> {
  const pending = grant?.waiting;
  return pending ? pending.then(() => afterRetryCheck(grant, effect)) : effect();
}
