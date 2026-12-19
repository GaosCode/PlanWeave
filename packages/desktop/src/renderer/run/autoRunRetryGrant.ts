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

type History = DesktopAutoRunRetrospectiveSummary;
type GrantState = "granted" | "revoked" | { waiting: Promise<void>; wake: () => void };

export function createAutoRunRetryGrant(
  state: DesktopAutoRunState | null,
  history: History | null
) {
  const fromHistory = history && usesEffectiveHistory(state);
  const key = history && autoRunHistoryKey(history);
  let status: GrantState = "granted";
  let releasing = false;

  function settle(allowed: boolean) {
    if (status === "revoked") return;
    const prior = status;
    status = allowed ? "granted" : "revoked";
    if (typeof prior === "object") prior.wake();
  }
  function acceptsBlock(block: History["retryBlock"]) {
    return (
      !!history &&
      !!block &&
      block.ref === history.blockedRef &&
      (block.eligible === true || (releasing && block.eligible === false && block.reason === null))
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
      if (!fromHistory || status !== "granted") return;
      let wake!: () => void;
      const waiting = new Promise<void>((resolve) => {
        wake = resolve;
      });
      status = { waiting, wake };
    },
    observeHistory(latest: History | null) {
      if (fromHistory) settle(!!latest && matches(latest));
    },
    observeRun(next: DesktopAutoRunState) {
      if (sameAutoRunVersion(state, next)) return;
      settle(sameRetrySnapshot(history, next) && (!fromHistory || acceptsBlock(next.retryBlock)));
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
