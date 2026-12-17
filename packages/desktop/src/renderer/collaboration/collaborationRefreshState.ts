import {
  workItemKey,
  type CollaborationBoundaryErrorView,
  type CollaborationMutationKind,
  type CollaborationSyncPhase,
  type WorkItemRef
} from "../../shared/collaborationReadModels.js";
import { syncPhaseAfterCollaborationBoundaryError } from "./collaborationBoundaryError.js";
import type { InternalState } from "./collaborationReadModelState.js";
import type {
  AuthoritativeRefreshArbitrator,
  AuthoritativeRefreshResource
} from "./refreshArbitration.js";

type FailureOwner =
  | AuthoritativeRefreshResource
  | `authority:${string}`
  | "observer"
  | "comments"
  | `mutation:${string}`;
export type MutationSubject = { workItem: WorkItemRef } | { commentId: string };
type Mutation = { kind: CollaborationMutationKind } & MutationSubject;
type Failure = {
  error: CollaborationBoundaryErrorView;
  phase: CollaborationSyncPhase;
  mutation?: Mutation;
};

export type ActivityRecovery = {
  error: CollaborationBoundaryErrorView;
  pending: boolean;
  retry(): Promise<void>;
};

function sessionBlocked(state: InternalState) {
  return state.sessionAccessDenied || state.syncPhase === "auth_expired";
}

function priority(phase: CollaborationSyncPhase) {
  if (phase === "auth_expired") return 3;
  if (phase === "forbidden") return 2;
  if (phase === "stale_conflict") return 1;
  return 0;
}

function refreshCoversMutation(
  state: InternalState,
  mutation: Mutation,
  deferredCommentKey?: string
) {
  if ("commentId" in mutation) return false;
  const { kind, workItem } = mutation;
  const key = workItemKey(workItem);
  if (kind === "assignment") return !state.canvasId || workItem.canvasId === state.canvasId;
  if (kind === "responsibility" || kind === "reviewer" || kind === "execution_target")
    return state.trackedAuthorityWorkItems.has(key);
  return deferredCommentKey !== key && state.trackedCommentWorkItems.has(key);
}

export class CollaborationRefreshState {
  private readonly failures = new Map<FailureOwner, Failure>();
  private readonly aggregateErrors = new Map<
    FailureOwner,
    { failure: Failure; covered: boolean }
  >();
  private errorAtStart: CollaborationBoundaryErrorView | null = null;
  private retrying: Failure | null = null;
  private failedActivityToken = 0;

  constructor(private readonly arbitration: AuthoritativeRefreshArbitrator) {}

  reset(): void {
    this.failures.clear();
    this.aggregateErrors.clear();
    this.errorAtStart = null;
    this.retrying = null;
  }

  changeGeneration(state: InternalState): void {
    if (!sessionBlocked(state)) state.syncPhase = "loading";
  }

  captureMutation(state: InternalState, input: Mutation) {
    const { kind } = input;
    const mutation: Mutation =
      "commentId" in input
        ? { kind, commentId: input.commentId }
        : { kind, workItem: input.workItem };
    const key = "commentId" in input ? input.commentId : workItemKey(input.workItem);
    const owner = `mutation:${kind}:${key}` as const;
    const previous = this.failures.get(owner);
    return {
      onConfirmed: () => {
        if (previous && this.failures.get(owner) === previous) this.recover(state, owner);
      },
      onError: (error: CollaborationBoundaryErrorView) => this.fail(state, owner, error, mutation)
    };
  }

  begin(state: InternalState, deferredCommentKey?: string): void {
    this.errorAtStart = state.lastError;
    this.aggregateErrors.clear();
    for (const [owner, failure] of this.failures) {
      if (owner !== "observer" && owner !== "comments" && !failure.mutation) continue;
      const covered =
        !failure.mutation || refreshCoversMutation(state, failure.mutation, deferredCommentKey);
      this.aggregateErrors.set(owner, { failure, covered });
    }
    if (!priority(state.syncPhase) && state.syncPhase !== "reconnecting")
      state.syncPhase = "loading";
  }

  coverComments(items: readonly { commentId: string }[]): void {
    for (const entry of this.aggregateErrors.values()) {
      const mutation = entry.failure.mutation;
      if (
        mutation &&
        "commentId" in mutation &&
        items.some((item) => item.commentId === mutation.commentId)
      )
        entry.covered = true;
    }
  }

  fail(
    state: InternalState,
    owner: FailureOwner,
    error: CollaborationBoundaryErrorView,
    mutation?: Mutation
  ): void {
    if (sessionBlocked(state)) return;
    const current = priority(state.syncPhase) ? "ready" : state.syncPhase;
    const phase = syncPhaseAfterCollaborationBoundaryError(current, error);
    this.failures.delete(owner);
    this.failures.set(owner, { error, phase, mutation });
    if (owner === "activity") this.failedActivityToken = this.arbitration.latestToken("activity");
    const latest = this.latest();
    if (latest) {
      state.lastError = latest.error;
      state.syncPhase = latest.phase;
    }
  }

  incomplete(state: InternalState): void {
    if (priority(state.syncPhase) || state.syncPhase === "reconnecting") return;
    state.syncPhase = "error";
    const latest = this.latest();
    if (latest && latest.error === state.lastError) latest.phase = "error";
  }

  recover(state: InternalState, owner: FailureOwner): void {
    const failure = this.failures.get(owner);
    if (!failure) return;
    this.failures.delete(owner);
    if (failure.error !== state.lastError) return;
    this.reconcile(state);
  }

  complete(state: InternalState): void {
    let removedCurrent = false;
    for (const [owner, { failure, covered }] of this.aggregateErrors) {
      if (!covered || this.failures.get(owner) !== failure) continue;
      removedCurrent ||= state.lastError === failure.error;
      this.failures.delete(owner);
    }
    if (
      removedCurrent ||
      !state.lastError ||
      state.lastError === this.errorAtStart ||
      this.latest()?.error === state.lastError
    )
      this.reconcile(state);
  }

  activityRecovery(
    state: InternalState,
    current: () => boolean,
    refresh: () => Promise<unknown>
  ): ActivityRecovery | null {
    const failure = this.failures.get("activity");
    const available = () =>
      current() &&
      this.failures.get("activity") === failure &&
      !sessionBlocked(state) &&
      state.syncPhase !== "reconnecting";
    if (!failure || !available()) return null;
    const pending = () =>
      this.retrying === failure ||
      state.loadingKinds.has("snapshot") ||
      !this.arbitration.isLatest("activity", this.failedActivityToken);
    return {
      error: failure.error,
      pending: pending(),
      retry: async () => {
        if (!failure.error.retryable || !available() || pending()) return;
        this.retrying = failure;
        try {
          await refresh();
        } finally {
          if (this.retrying === failure) this.retrying = null;
        }
      }
    };
  }

  private latest(): Failure | undefined {
    let latest: Failure | undefined;
    for (const failure of this.failures.values()) {
      if (!latest || priority(failure.phase) >= priority(latest.phase)) latest = failure;
    }
    return latest;
  }

  private reconcile(state: InternalState): void {
    if (sessionBlocked(state) || state.syncPhase === "reconnecting") return;
    const latest = this.latest();
    state.lastError = latest?.error ?? null;
    state.syncPhase =
      latest?.phase ??
      (this.arbitration.awaitingReplacement || state.loadingKinds.has("snapshot")
        ? "loading"
        : "ready");
  }
}
