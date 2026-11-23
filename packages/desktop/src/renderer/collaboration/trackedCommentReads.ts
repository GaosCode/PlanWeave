import type {
  CommentDisplayProjection,
  CommentListPage
} from "@planweave-ai/collaboration-protocol/activity/comments";
import { COMMENT_LIST_PAGE_MAX } from "@planweave-ai/collaboration-protocol/core/limits";
import type { WorkItemRef } from "@planweave-ai/collaboration-protocol/core/primitives";
import {
  workItemKey,
  type CollaborationCommentListQueryInput,
  type CollaborationMutationKind
} from "../../shared/collaborationReadModels";
import type { InternalState } from "./collaborationReadModelState";
import { beginLoading } from "./loadingLease";

type CommentQuery = Omit<CollaborationCommentListQueryInput, "operationScope">;
type CountState = Pick<InternalState, "visibleCommentCounts" | "commentInvalidationVersions">;
export type CommentCountRead = {
  publish(page: CommentListPage | null, coveredVersion: number, observedRevision?: number): void;
  newerRevision(
    threadRevision: number | undefined,
    coveredVersion: number
  ): { sharedPage?: CommentListPage } | undefined;
};
export type ObserveCommentMembership = (
  items: CommentListPage["items"],
  coveredVersion: number
) => void;
export type TrackedCommentPage = {
  page: CommentListPage;
  coveredVersion: number;
  countRead: CommentCountRead;
};

export type CommentMutationKind = Extract<
  CollaborationMutationKind,
  "comment_create" | "comment_edit" | "comment_tombstone"
>;

export function commentPageChanged(
  previous: Pick<CommentListPage, "threadRevision" | "visibleTotal">,
  latest: Pick<CommentListPage, "threadRevision" | "visibleTotal">
): boolean {
  return (
    (previous.threadRevision !== undefined &&
      latest.threadRevision !== undefined &&
      previous.threadRevision !== latest.threadRevision) ||
    (previous.visibleTotal !== undefined &&
      latest.visibleTotal !== undefined &&
      previous.visibleTotal !== latest.visibleTotal)
  );
}

type CountEvidence = {
  request: number;
  coveredVersion: number;
  threadRevision?: number;
  visibleIds?: Set<string>;
};

function compareRevisions(
  left: Pick<CountEvidence, "coveredVersion" | "threadRevision">,
  right: Pick<CountEvidence, "coveredVersion" | "threadRevision">
): number {
  return left.coveredVersion === right.coveredVersion &&
    left.threadRevision !== undefined &&
    right.threadRevision !== undefined
    ? left.threadRevision - right.threadRevision
    : 0;
}
type PartialCountEvidence = {
  coveredVersion: number;
  requestsByMinimum: Map<number, number>;
  observedMembership: Map<
    CommentDisplayProjection["commentId"],
    { request: number; visible: boolean }
  >;
  omittedMembershipThrough: number;
};

export class TrackedCommentReads {
  private seq = 0;
  private readonly applied = new Map<
    string,
    { request: number; result: TrackedCommentPage | null }
  >();
  private readonly observerVersions = new Map<string, number>();
  private readonly counts = new Map<string, CountEvidence>();
  private readonly partialCounts = new Map<string, PartialCountEvidence>();

  clear(): void {
    this.applied.clear();
    this.observerVersions.clear();
    this.counts.clear();
    this.partialCounts.clear();
  }

  reserveObserverVersion(key: string, version: number): void {
    this.observerVersions.set(key, version);
  }

  get sequence(): number {
    return this.seq;
  }

  recordMutation(
    state: CountState,
    projection: CommentDisplayProjection,
    kind: CommentMutationKind,
    mutationStartedAt: number,
    version: number
  ): void {
    const key = workItemKey(projection.workItem);
    const request = ++this.seq;
    this.applied.set(key, { request, result: null });
    const prior = this.counts.get(key);
    const visibleIds =
      prior &&
      prior.request <= mutationStartedAt &&
      prior.coveredVersion >= this.version(state, key)
        ? prior.visibleIds
        : undefined;
    const establishedIds =
      visibleIds && (kind === "comment_create" || visibleIds.has(projection.commentId))
        ? visibleIds
        : undefined;
    if (establishedIds) {
      if (projection.tombstoned) establishedIds.delete(projection.commentId);
      else establishedIds.add(projection.commentId);
      state.visibleCommentCounts.set(key, establishedIds.size);
    } else {
      state.visibleCommentCounts.delete(key);
    }
    this.counts.set(key, { request, coveredVersion: version, visibleIds: establishedIds });
    this.partialCounts.delete(key);
  }

  captureCountRead(input: {
    state: CountState;
    workItem: WorkItemRef;
    sharedLimit: number;
    isCurrent(): boolean;
    emit(): void;
  }): CommentCountRead {
    return this.countRead(input, workItemKey(input.workItem), ++this.seq);
  }

  private countRead(
    {
      state,
      sharedLimit,
      isCurrent,
      emit
    }: {
      state: CountState;
      sharedLimit: number;
      isCurrent(): boolean;
      emit(): void;
    },
    key: string,
    request: number
  ): CommentCountRead {
    return {
      publish: (page, version, observedRevision) => {
        const previous = state.visibleCommentCounts.get(key);
        this.publishCount(
          state,
          key,
          request,
          version,
          page,
          sharedLimit,
          isCurrent,
          observedRevision
        );
        if (previous !== state.visibleCommentCounts.get(key)) emit();
      },
      newerRevision: (threadRevision, coveredVersion) => {
        if (!isCurrent() || coveredVersion < this.version(state, key)) return undefined;
        const prior = this.counts.get(key);
        if (!prior || compareRevisions(prior, { threadRevision, coveredVersion }) <= 0)
          return undefined;
        const tracked = this.applied.get(key)?.result;
        return {
          sharedPage:
            tracked?.coveredVersion === coveredVersion &&
            tracked.page.threadRevision === prior.threadRevision
              ? tracked.page
              : undefined
        };
      }
    };
  }

  captureMembershipRead(
    state: CountState,
    workItem: WorkItemRef,
    isCurrent: () => boolean
  ): ObserveCommentMembership {
    const key = workItemKey(workItem);
    const request = ++this.seq;
    return (items, version) => {
      if (isCurrent() && version >= this.version(state, key)) {
        this.observeMembership(key, request, version, items);
      }
    };
  }

  private partialEvidence(key: string, coveredVersion: number): PartialCountEvidence {
    const prior = this.partialCounts.get(key);
    if (prior?.coveredVersion === coveredVersion) return prior;
    const evidence = {
      coveredVersion,
      requestsByMinimum: new Map(),
      observedMembership: new Map(),
      omittedMembershipThrough: 0
    };
    this.partialCounts.set(key, evidence);
    return evidence;
  }

  private observeMembership(
    key: string,
    request: number,
    coveredVersion: number,
    items: CommentListPage["items"]
  ): void {
    const prior = this.counts.get(key);
    if (prior && request < prior.request) return;
    const evidence = this.partialEvidence(key, coveredVersion);
    for (const item of items) {
      const seen = evidence.observedMembership.get(item.commentId);
      if (!seen || request >= seen.request) {
        evidence.observedMembership.set(item.commentId, { request, visible: !item.tombstoned });
      }
    }
    if (evidence.observedMembership.size > 2 * COMMENT_LIST_PAGE_MAX) {
      for (const observation of evidence.observedMembership.values()) {
        evidence.omittedMembershipThrough = Math.max(
          evidence.omittedMembershipThrough,
          observation.request
        );
      }
      evidence.observedMembership.clear();
    }
    const priorIds = prior?.visibleIds;
    if (
      prior &&
      prior.coveredVersion === coveredVersion &&
      priorIds &&
      items.some((item) => priorIds.has(item.commentId) === item.tombstoned)
    ) {
      this.counts.set(key, { ...prior, visibleIds: undefined });
    }
  }

  private version(state: CountState, key: string): number {
    return Math.max(
      state.commentInvalidationVersions.get(key) ?? 0,
      this.observerVersions.get(key) ?? 0
    );
  }

  private publishCount(
    state: CountState,
    key: string,
    request: number,
    coveredVersion: number,
    page: CommentListPage | null,
    sharedLimit: number,
    isCurrent: () => boolean,
    observedRevision?: number
  ): void {
    const prior = this.counts.get(key);
    const revision = page?.threadRevision ?? observedRevision;
    const order = prior ? compareRevisions({ coveredVersion, threadRevision: revision }, prior) : 0;
    if (
      !isCurrent() ||
      coveredVersion < this.version(state, key) ||
      order < 0 ||
      (order === 0 && prior && request < prior.request)
    )
      return;
    const evidence = {
      request: Math.max(request, prior?.request ?? 0),
      coveredVersion,
      threadRevision: revision
    };
    if (!page) {
      if (
        revision !== undefined &&
        prior?.coveredVersion === coveredVersion &&
        prior.threadRevision === revision
      )
        return;
      state.visibleCommentCounts.delete(key);
      this.counts.set(key, evidence);
      return;
    }
    const { items, nextCursor, visibleTotal } = page;
    const visibleIds = new Set(
      items.filter((item) => !item.tombstoned).map((item) => item.commentId)
    );
    const partial = this.partialCounts.get(key);
    const currentPartial = partial?.coveredVersion === coveredVersion ? partial : undefined;
    const bounds = currentPartial?.requestsByMinimum;
    if (visibleTotal === undefined && nextCursor !== null) {
      this.observeMembership(key, request, coveredVersion, items);
      const minimum = visibleIds.size;
      const { requestsByMinimum } = this.partialEvidence(key, coveredVersion);
      if (minimum > 0) {
        requestsByMinimum.set(minimum, Math.max(request, requestsByMinimum.get(minimum) ?? 0));
      }
      const priorTotal = state.visibleCommentCounts.get(key);
      if (!prior || prior.coveredVersion < coveredVersion) {
        state.visibleCommentCounts.delete(key);
        this.counts.delete(key);
      } else if (priorTotal !== undefined && priorTotal < minimum) {
        state.visibleCommentCounts.delete(key);
        this.counts.set(key, { ...prior, visibleIds: undefined });
      }
      return;
    }
    const total = visibleTotal ?? visibleIds.size;
    if (
      bounds &&
      [...bounds].some(([minimum, partialRequest]) => partialRequest > request && minimum > total)
    )
      return;
    for (const [minimum, partialRequest] of bounds ?? []) {
      if (partialRequest <= request) bounds?.delete(minimum);
    }
    let membershipDisproved = false;
    if (currentPartial) {
      membershipDisproved = currentPartial.omittedMembershipThrough > request;
      for (const [commentId, observation] of currentPartial.observedMembership) {
        if (observation.request <= request) currentPartial.observedMembership.delete(commentId);
        else if (visibleIds.has(commentId) !== observation.visible) membershipDisproved = true;
      }
      if (
        !currentPartial.observedMembership.size &&
        !bounds?.size &&
        currentPartial.omittedMembershipThrough <= request
      ) {
        this.partialCounts.delete(key);
      }
    } else {
      this.partialCounts.delete(key);
    }
    state.visibleCommentCounts.set(key, total);
    this.counts.set(key, {
      ...evidence,
      visibleIds:
        !membershipDisproved && total === visibleIds.size && total <= sharedLimit
          ? visibleIds
          : undefined
    });
  }

  async read(input: {
    state: Pick<
      InternalState,
      | "comments"
      | "visibleCommentCounts"
      | "commentInvalidationVersions"
      | "generation"
      | "loadingKinds"
    >;
    workItem: WorkItemRef;
    sharedLimit: number;
    minimumLimit: number;
    isCurrent(): boolean;
    emit(): void;
    list(query: CommentQuery): Promise<CommentListPage>;
  }): Promise<TrackedCommentPage | null> {
    const { state, workItem, sharedLimit, minimumLimit, isCurrent, emit, list } = input;
    const key = workItemKey(workItem);
    const request = ++this.seq;
    const loading = beginLoading(state, `comments:${key}`);
    const newerPublication = (
      candidate?: Pick<CountEvidence, "coveredVersion" | "threadRevision">
    ) => {
      const newer = this.applied.get(key);
      if (!newer) return null;
      const latest = newer.result;
      const order =
        latest && candidate
          ? compareRevisions(
              { threadRevision: latest.page.threadRevision, coveredVersion: latest.coveredVersion },
              candidate
            )
          : 0;
      return order > 0 || (order === 0 && newer.request > request) ? newer : null;
    };
    const query = { workItem, includeTombstoned: true };
    const versionAtReadStart = () => this.version(state, key);
    const countRead = this.countRead(input, key, request);
    emit();
    try {
      const coveredVersion = versionAtReadStart();
      let page: CommentListPage | undefined;
      try {
        page = await list({ ...query, limit: Math.max(sharedLimit, minimumLimit) });
      } catch (error) {
        if (!isCurrent()) return null;
        if (!newerPublication()) throw error;
      }
      if (!isCurrent()) return null;
      const candidate = page && { threadRevision: page.threadRevision, coveredVersion };
      let replacement = newerPublication(candidate);
      if (!replacement && page) {
        const result = { page, coveredVersion, countRead };
        if (!countRead.newerRevision(page.threadRevision, coveredVersion)) {
          this.applied.set(key, {
            request: Math.max(request, this.applied.get(key)?.request ?? 0),
            result
          });
          state.comments.set(key, page.items.slice(0, sharedLimit));
          this.publishCount(state, key, request, coveredVersion, page, sharedLimit, isCurrent);
        }
        return result;
      }
      while (replacement?.result && isCurrent()) {
        const { page, coveredVersion } = replacement.result;
        const { items, nextCursor } = page;
        if (items.length >= minimumLimit || !nextCursor) return replacement.result;
        const tailVersion = versionAtReadStart();
        try {
          const tail = await list({
            ...query,
            cursor: nextCursor,
            limit: minimumLimit - items.length
          });
          if (!isCurrent()) return null;
          if (newerPublication(candidate) === replacement) {
            if (commentPageChanged(page, tail)) return replacement.result;
            return {
              page: {
                items: [...items, ...tail.items],
                nextCursor: tail.nextCursor,
                visibleTotal: tail.nextCursor
                  ? (tail.visibleTotal ?? page.visibleTotal)
                  : tail.visibleTotal,
                threadRevision: tail.threadRevision ?? page.threadRevision
              },
              countRead: replacement.result.countRead,
              coveredVersion: Math.min(coveredVersion, tailVersion)
            };
          }
        } catch (error) {
          if (!isCurrent()) return null;
          if (newerPublication(candidate) === replacement) throw error;
        }
        replacement = newerPublication(candidate);
      }
      return null;
    } finally {
      loading.release();
      if (isCurrent()) emit();
    }
  }
}
