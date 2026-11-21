import type { CommentListPage } from "@planweave-ai/collaboration-protocol/activity/comments";
import type { WorkItemRef } from "@planweave-ai/collaboration-protocol/core/primitives";
import {
  workItemKey,
  type CollaborationCommentListQueryInput
} from "../../shared/collaborationReadModels";
import type { InternalState } from "./collaborationReadModelState";
import { beginLoading } from "./loadingLease";

type CommentQuery = Omit<CollaborationCommentListQueryInput, "operationScope">;
export type TrackedCommentPage = { page: CommentListPage; coveredVersion: number };

export class TrackedCommentReads {
  private seq = 0;
  private readonly applied = new Map<
    string,
    { request: number; result: TrackedCommentPage | null }
  >();
  private readonly observerVersions = new Map<string, number>();

  clear(): void {
    this.applied.clear();
    this.observerVersions.clear();
  }

  reserveObserverVersion(key: string, version: number): void {
    this.observerVersions.set(key, version);
  }

  recordMutation(workItem: WorkItemRef): void {
    this.applied.set(workItemKey(workItem), { request: ++this.seq, result: null });
  }

  async read(input: {
    state: Pick<
      InternalState,
      "comments" | "commentInvalidationVersions" | "generation" | "loadingKinds"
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
    const versionAtReadStart = () =>
      Math.max(
        state.commentInvalidationVersions.get(key) ?? 0,
        this.observerVersions.get(key) ?? 0
      );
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
        const result = { page, coveredVersion };
        this.applied.set(key, { request, result });
        state.comments.set(key, page.items.slice(0, sharedLimit));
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
              page: { items: [...items, ...tail.items], nextCursor: tail.nextCursor },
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
