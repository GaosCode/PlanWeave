import type {
  CommentDisplayProjection,
  CommentListCursor,
  CommentListPage
} from "@planweave-ai/collaboration-protocol/activity/comments";
import type {
  ObserveCommentMembership,
  PublishCommentCount,
  TrackedCommentPage
} from "./trackedCommentReads";

export type CommentPaginationSnapshot = {
  items: CommentDisplayProjection[];
  nextCursor: CommentListCursor | null;
  loading: boolean;
  loadingMore: boolean;
};

export function emptyCommentPaginationSnapshot(): CommentPaginationSnapshot {
  return { items: [], nextCursor: null, loading: false, loadingMore: false };
}

export function takeCommentPage(page: CommentListPage, limit: number): CommentListPage {
  if (page.items.length <= limit) return page;
  const items = page.items.slice(0, limit);
  const { createdAt, commentId } = items[items.length - 1]!;
  return { ...page, items, nextCursor: { createdAt, commentId } };
}

function compareOrder(left: CommentDisplayProjection, right: CommentDisplayProjection): number {
  const time = Date.parse(left.createdAt) - Date.parse(right.createdAt);
  if (time !== 0) return time;
  return left.commentId === right.commentId ? 0 : left.commentId < right.commentId ? -1 : 1;
}

/** One open thread's raw page range; the Server owns keyset cursors and tombstone slots. */
export class CommentPaginationSession {
  private snapshot = emptyCommentPaginationSnapshot();
  private rawItems: CommentDisplayProjection[] = [];
  private publishCount: PublishCommentCount | undefined;
  private visibleTotal: number | undefined;
  private readonly confirmed = new Map<string, CommentDisplayProjection>();
  private pageDepth = 0;
  private requestedDepth = 1;
  private dirtyVersion: number;
  private appliedVersion: number;
  private resetRequested = false;
  private readRefreshPage: (() => Promise<TrackedCommentPage | null>) | undefined;
  private started = false;
  private retired = false;
  private generation = 0;
  private active: Promise<void> | null = null;

  constructor(
    private readonly options: {
      initialVersion: number;
      listPage(cursor?: CommentListCursor): Promise<CommentListPage>;
      captureReadScope?(): () => boolean;
      captureCommentCountRead?(): PublishCommentCount;
      captureCommentMembershipRead?(): ObserveCommentMembership;
      onChange(snapshot: CommentPaginationSnapshot): void;
      onError(error: unknown): void;
      onRequestStart(): void;
      onPageApplied?(): void;
    }
  ) {
    this.dirtyVersion = options.initialVersion;
    this.appliedVersion = options.initialVersion;
  }

  start(): Promise<void> {
    this.started = true;
    return this.drain();
  }

  invalidate(version: number): Promise<void> {
    if (version <= this.dirtyVersion || this.retired) return this.active ?? Promise.resolve();
    this.dirtyVersion = version;
    return this.started ? this.drain() : Promise.resolve();
  }

  loadMore(): Promise<void> {
    if (this.retired || this.snapshot.nextCursor === null) return this.active ?? Promise.resolve();
    this.requestedDepth = Math.max(this.requestedDepth, this.pageDepth + 1);
    return this.drain();
  }

  refresh(readPage?: () => Promise<TrackedCommentPage | null>): Promise<void> {
    if (this.retired) return Promise.resolve();
    this.generation += 1;
    this.resetRequested = true;
    if (readPage) this.readRefreshPage = readPage;
    this.requestedDepth = 1;
    this.started = true;
    return this.drain();
  }

  confirm(projection: CommentDisplayProjection): void {
    if (this.retired) return;
    const previous = this.confirmed.get(projection.commentId);
    if (!previous || projection.revision >= previous.revision) {
      this.confirmed.set(projection.commentId, projection);
    }
    this.publish(this.rawItems, this.snapshot.nextCursor);
  }

  dispose(): void {
    this.retired = true;
    this.readRefreshPage = undefined;
    this.publishCount = undefined;
    this.generation += 1;
  }

  private needsWork(): boolean {
    return (
      !this.retired &&
      this.started &&
      (this.resetRequested ||
        this.pageDepth === 0 ||
        this.dirtyVersion > this.appliedVersion ||
        (this.requestedDepth > this.pageDepth && this.snapshot.nextCursor !== null))
    );
  }

  private drain(): Promise<void> {
    if (this.retired || !this.started) return Promise.resolve();
    if (this.active) return this.active;
    // Install the flight before callbacks can synchronously request another operation.
    this.active = Promise.resolve().then(() => this.run());
    return this.active;
  }

  private async run(): Promise<void> {
    try {
      while (this.needsWork()) {
        const generation = this.generation;
        const isCurrentRead = this.options.captureReadScope?.();
        const current = () => generation === this.generation && (isCurrentRead?.() ?? true);
        if (!current()) break;
        const version = this.dirtyVersion;
        const reset = this.resetRequested;
        const readRefreshPage = reset ? this.readRefreshPage : undefined;
        const replace = reset || this.pageDepth === 0 || version > this.appliedVersion;
        const limit =
          reset || this.pageDepth === 0
            ? 1
            : this.pageDepth + (this.snapshot.nextCursor === null ? 1 : 0);
        this.snapshot = { ...this.snapshot, loading: replace, loadingMore: !replace };
        this.options.onRequestStart();
        this.options.onChange(this.snapshot);
        try {
          let items: CommentDisplayProjection[];
          let cursor: CommentListCursor | null;
          let depth: number;
          let coveredVersion = version;
          let publishCount = this.publishCount;
          let visibleTotal = this.visibleTotal;
          if (readRefreshPage) {
            const result = await readRefreshPage();
            if (!current() || !result || result.coveredVersion < this.dirtyVersion) continue;
            ({ items, nextCursor: cursor, visibleTotal } = result.page);
            publishCount = result.publishCount;
            coveredVersion = result.coveredVersion;
            depth = 1;
            this.readRefreshPage = undefined;
          } else if (replace) {
            publishCount = this.options.captureCommentCountRead?.();
            visibleTotal = undefined;
            items = [];
            cursor = null;
            depth = 0;
            for (let pageIndex = 0; pageIndex < limit; pageIndex += 1) {
              const page = await this.readPage(cursor, version, current);
              if (!current()) break;
              if (pageIndex === 0) visibleTotal = page.visibleTotal;
              items.push(...page.items);
              cursor = page.nextCursor;
              depth += 1;
              if (cursor === null) break;
            }
          } else {
            const page = await this.readPage(this.snapshot.nextCursor, version, current);
            items = [...this.rawItems, ...page.items];
            cursor = page.nextCursor;
            depth = this.pageDepth + 1;
          }
          if (!current()) continue;
          this.resetRequested = false;
          this.pageDepth = depth;
          this.appliedVersion = Math.max(this.appliedVersion, coveredVersion);
          this.requestedDepth = cursor === null ? depth : Math.max(this.requestedDepth, depth);
          this.publishCount = publishCount;
          this.visibleTotal = visibleTotal;
          this.publish(items, cursor);
          if ((replace && visibleTotal !== undefined) || cursor === null) {
            publishCount?.(
              { items: this.rawItems, nextCursor: cursor, visibleTotal },
              coveredVersion
            );
          }
          this.options.onPageApplied?.();
        } catch (error) {
          if (!current()) continue;
          this.resetRequested = readRefreshPage !== undefined && version < this.dirtyVersion;
          this.options.onError(error);
          if (version === this.dirtyVersion) break;
        }
      }
    } finally {
      this.active = null;
      if (!this.retired) {
        this.snapshot = { ...this.snapshot, loading: false, loadingMore: false };
        this.options.onChange(this.snapshot);
      }
    }
  }

  private async readPage(
    cursor: CommentListCursor | null,
    version: number,
    isCurrent: () => boolean
  ) {
    const observe = this.options.captureCommentMembershipRead?.();
    const page = await this.options.listPage(cursor ?? undefined);
    if (isCurrent()) observe?.(page.items, version);
    return page;
  }

  private publish(items: CommentDisplayProjection[], cursor: CommentListCursor | null): void {
    const existing = new Map(this.snapshot.items.map((item) => [item.commentId, item]));
    const raw = new Map<string, CommentDisplayProjection>();
    for (const item of items) {
      const known = raw.get(item.commentId) ?? existing.get(item.commentId);
      raw.set(item.commentId, known && known.revision > item.revision ? known : item);
    }
    this.rawItems = [...raw.values()].sort(compareOrder);
    const visible = new Map(raw);
    for (const [id, confirmed] of this.confirmed) {
      const loaded = raw.get(id);
      if (loaded && loaded.revision >= confirmed.revision) {
        this.confirmed.delete(id);
      } else {
        visible.set(id, confirmed);
      }
    }
    this.snapshot = {
      ...this.snapshot,
      items: [...visible.values()].sort(compareOrder),
      nextCursor: cursor
    };
    this.options.onChange(this.snapshot);
  }
}
