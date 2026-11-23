import type {
  CommentDisplayProjection,
  CommentListCursor,
  CommentListPage
} from "@planweave-ai/collaboration-protocol/activity/comments";
import {
  commentPageChanged,
  type CommentCountRead,
  type ObserveCommentMembership,
  type TrackedCommentPage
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

type CommentWindow = {
  page: CommentListPage;
  depth: number;
  changed: boolean;
  first?: CommentListPage;
};

function terminalCountMatches({ items, nextCursor, visibleTotal }: CommentListPage): boolean {
  if (nextCursor || visibleTotal === undefined) return true;
  const latest = new Map<string, CommentDisplayProjection>();
  for (const item of items) {
    const previous = latest.get(item.commentId);
    if (!previous || previous.revision <= item.revision) latest.set(item.commentId, item);
  }
  return [...latest.values()].filter((item) => !item.tombstoned).length === visibleTotal;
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
  private countRead: CommentCountRead | undefined;
  private visibleTotal: number | undefined;
  private threadRevision: number | undefined;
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
      pageSize: number;
      listPage(cursor: CommentListCursor | undefined, limit: number): Promise<CommentListPage>;
      captureReadScope?(): () => boolean;
      captureCommentCountRead?(): CommentCountRead;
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
    this.countRead = undefined;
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
          let coveredVersion = version;
          let countRead = this.countRead;
          let window: CommentWindow | undefined;
          const targetDepth = replace ? limit : this.pageDepth + 1;
          if (readRefreshPage) {
            const result = await readRefreshPage();
            if (!current() || !result || result.coveredVersion < this.dirtyVersion) continue;
            window = { page: result.page, depth: 1, changed: !terminalCountMatches(result.page) };
            countRead = result.countRead;
            coveredVersion = result.coveredVersion;
            this.readRefreshPage = undefined;
          } else if (replace) {
            countRead = this.options.captureCommentCountRead?.();
            window = await this.readWindow(targetDepth, version, current);
          } else {
            window = await this.readWindow(targetDepth, version, current, {
              page: {
                items: this.rawItems,
                nextCursor: this.snapshot.nextCursor,
                visibleTotal: this.visibleTotal,
                threadRevision: this.threadRevision
              },
              depth: this.pageDepth,
              changed: false
            });
          }
          if (!current() || !window || coveredVersion < this.dirtyVersion) continue;
          let reconciled = false;
          const newer = countRead?.newerRevision(window.page.threadRevision, coveredVersion);
          if (window.changed || newer) {
            countRead = this.options.captureCommentCountRead?.();
            if (!newer) countRead?.publish(null, coveredVersion, window.page.threadRevision);
            const fromShared = (page: CommentListPage) =>
              this.readThroughSharedPage(page, targetDepth, coveredVersion, current);
            const known = newer?.sharedPage ? await fromShared(newer.sharedPage) : undefined;
            if (!current() || coveredVersion < this.dirtyVersion) continue;
            window = known ?? (await this.readWindow(targetDepth, coveredVersion, current));
            if (!current() || !window || coveredVersion < this.dirtyVersion) continue;
            const latest = countRead?.newerRevision(
              window.page.threadRevision,
              coveredVersion
            )?.sharedPage;
            if (!known && latest) window = (await fromShared(latest)) ?? window;
            if (!current() || coveredVersion < this.dirtyVersion) continue;
            reconciled = true;
          }
          this.resetRequested = false;
          this.appliedVersion = Math.max(this.appliedVersion, coveredVersion);
          const superseded = countRead?.newerRevision(window.page.threadRevision, coveredVersion);
          if (window.changed || superseded) {
            if (!superseded) countRead?.publish(null, coveredVersion, window.page.threadRevision);
            if (this.pageDepth === 0 && window.first) {
              this.pageDepth = 1;
              this.publish(window.first.items, window.first.nextCursor);
            }
            this.requestedDepth = this.pageDepth;
            continue;
          }
          const { page, depth } = window;
          const { items, nextCursor, visibleTotal, threadRevision } = page;
          this.pageDepth = depth;
          this.requestedDepth = nextCursor === null ? depth : Math.max(this.requestedDepth, depth);
          this.countRead = countRead;
          this.visibleTotal = visibleTotal;
          this.threadRevision = threadRevision;
          this.publish(items, nextCursor);
          if (((replace || reconciled) && visibleTotal !== undefined) || nextCursor === null) {
            countRead?.publish({ ...page, items: this.rawItems }, coveredVersion);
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

  private readThroughSharedPage(
    sharedPage: CommentListPage,
    depth: number,
    version: number,
    isCurrent: () => boolean
  ): Promise<CommentWindow | undefined> | CommentWindow | undefined {
    const { pageSize } = this.options;
    const targetSize = depth * pageSize;
    const sharedSize = sharedPage.items.length;
    if (!sharedPage.nextCursor || sharedSize >= targetSize) {
      const page = takeCommentPage(sharedPage, targetSize);
      return {
        page,
        depth: Math.max(1, Math.ceil(page.items.length / pageSize)),
        changed: !terminalCountMatches(page)
      };
    }
    if (sharedSize === 0) return undefined;
    return this.readWindow(depth, version, isCurrent, {
      page: sharedPage,
      depth: Math.floor(sharedSize / pageSize),
      changed: false
    });
  }

  private async readWindow(
    limit: number,
    version: number,
    isCurrent: () => boolean,
    initial?: CommentWindow
  ): Promise<CommentWindow | undefined> {
    let window = initial;
    const items = initial ? [...initial.page.items] : [];
    for (let depth = (window?.depth ?? 0) + 1; depth <= limit; depth += 1) {
      const pageSize = this.options.pageSize;
      const remaining = Math.min(pageSize, depth * pageSize - items.length);
      const next = await this.readPage(
        window?.page.nextCursor ?? null,
        remaining,
        version,
        isCurrent
      );
      if (!isCurrent()) return undefined;
      const previous = window?.page;
      items.push(...next.items);
      const page = {
        ...next,
        items,
        visibleTotal: next.nextCursor
          ? (next.visibleTotal ?? previous?.visibleTotal)
          : next.visibleTotal,
        threadRevision: next.threadRevision ?? previous?.threadRevision
      };
      const missingEndpointRevision =
        previous &&
        !next.nextCursor &&
        (previous.threadRevision === undefined) !== (next.threadRevision === undefined);
      const changed =
        Boolean(missingEndpointRevision) ||
        (previous !== undefined && commentPageChanged(previous, next)) ||
        !terminalCountMatches(page);
      window = { page, depth, changed, first: previous ? window?.first : next };
      if (changed || next.nextCursor === null) break;
    }
    return window;
  }

  private async readPage(
    cursor: CommentListCursor | null,
    limit: number,
    version: number,
    isCurrent: () => boolean
  ) {
    const observe = this.options.captureCommentMembershipRead?.();
    const page = await this.options.listPage(cursor ?? undefined, limit);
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
