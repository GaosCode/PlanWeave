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
export type PublishCommentCount = (page: CommentListPage, coveredVersion: number) => void;
export type ObserveCommentMembership = (
  items: CommentListPage["items"],
  coveredVersion: number
) => void;
export type TrackedCommentPage = {
  page: CommentListPage;
  coveredVersion: number;
  publishCount: PublishCommentCount;
};

export type CommentMutationKind = Extract<
  CollaborationMutationKind,
  "comment_create" | "comment_edit" | "comment_tombstone"
>;

type CountEvidence = { request: number; coveredVersion: number; visibleIds?: Set<string> };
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
  }): PublishCommentCount {
    const key = workItemKey(input.workItem);
    const request = ++this.seq;
    return (page, version) => {
      const previous = input.state.visibleCommentCounts.get(key);
      this.publishCount(
        input.state,
        key,
        request,
        version,
        page,
        input.sharedLimit,
        input.isCurrent
      );
      if (previous !== input.state.visibleCommentCounts.get(key)) input.emit();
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
      this.counts.set(key, { request: prior.request, coveredVersion });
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
    { items, nextCursor, visibleTotal }: CommentListPage,
    sharedLimit: number,
    isCurrent: () => boolean
  ): void {
    const prior = this.counts.get(key);
    if (
      !isCurrent() ||
      coveredVersion < this.version(state, key) ||
      (prior && request < prior.request)
    )
      return;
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
        this.counts.set(key, { request: prior.request, coveredVersion });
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
      request,
      coveredVersion,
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
    const newerPublication = () => {
      const newer = this.applied.get(key);
      return newer && newer.request > request ? newer : null;
    };
    const query = { workItem, includeTombstoned: true };
    const versionAtReadStart = () => this.version(state, key);
    const publishCount: PublishCommentCount = (page, version) => {
      const previous = state.visibleCommentCounts.get(key);
      this.publishCount(state, key, request, version, page, sharedLimit, isCurrent);
      if (previous !== state.visibleCommentCounts.get(key)) emit();
    };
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
      let replacement = newerPublication();
      if (!replacement && page) {
        const result = { page, coveredVersion, publishCount };
        this.applied.set(key, { request, result });
        state.comments.set(key, page.items.slice(0, sharedLimit));
        this.publishCount(state, key, request, coveredVersion, page, sharedLimit, isCurrent);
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
          if (newerPublication() === replacement)
            return {
              page: { ...page, items: [...items, ...tail.items], nextCursor: tail.nextCursor },
              publishCount: replacement.result.publishCount,
              coveredVersion: Math.min(coveredVersion, tailVersion)
            };
        } catch (error) {
          if (!isCurrent()) return null;
          if (newerPublication() === replacement) throw error;
        }
        replacement = newerPublication();
      }
      return null;
    } finally {
      loading.release();
      if (isCurrent()) emit();
    }
  }
}
