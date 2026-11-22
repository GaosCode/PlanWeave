import { scopedProjectFixture } from "./helpers/collaborationOperationScopeFixture";
/* @vitest-environment jsdom */

import { webcrypto } from "node:crypto";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { exampleObserverCatchupRequired } from "@planweave-ai/collaboration-protocol/fixtures/collaboration";
import { COMMENT_LIST_PAGE_DEFAULT } from "@planweave-ai/collaboration-protocol/core/limits";
import type {
  CommentDisplayProjection,
  CommentListPage
} from "@planweave-ai/collaboration-protocol/activity/comments";
import type { WorkItemRef } from "@planweave-ai/collaboration-protocol/core/primitives";
import {
  commentIsAfterCursor,
  compareCommentOrder,
  nextCommentCursor
} from "../../../server/src/comments/cursor";
import { acquireCollaborationReadModelController } from "../renderer/collaboration/collaborationReadModelHub";
import { CollaborationReadModelController } from "../renderer/collaboration/CollaborationReadModelController";
import { resetCommentDraftStoreForTests } from "../renderer/collaboration/commentDraftStore";
import { useCommentsPanelController } from "../renderer/hooks/useCommentsPanelController";
import { createTranslator } from "../renderer/i18n";
import type { PlanWeaveCollaborationApi } from "../shared/collaboration";
import { workItemKey } from "../shared/collaborationReadModels";
import { taskItem, commentProjection, createApi } from "./helpers/commentsPanelFixture";
import { cleanupRendererTestEnvironment } from "./helpers/rendererTestEnvironment";

const releases: Array<() => void> = [];
const pageSize = COMMENT_LIST_PAGE_DEFAULT;
type Query = Parameters<PlanWeaveCollaborationApi["listCollaborationComments"]>[0];
const t = createTranslator("en");
const unavailableMembers = {
  kind: "offline",
  code: "members_unavailable",
  message: "Members temporarily unavailable",
  httpStatus: 503,
  retryable: true
};

afterEach(() => {
  cleanupRendererTestEnvironment();
  for (const release of releases.splice(0)) release();
  resetCommentDraftStoreForTests();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function records(count: number, item: WorkItemRef = taskItem): CommentDisplayProjection[] {
  return Array.from({ length: count }, (_, index) => ({
    ...commentProjection(`comment-${String(index + 1).padStart(4, "0")}`, `body-${index + 1}`),
    workItem: item,
    createdAt: "2030-01-01T00:00:00.000Z",
    updatedAt: "2030-01-01T00:00:00.000Z"
  }));
}

function readRecordsPage(
  currentRecords: CommentDisplayProjection[],
  query: Pick<Query, "workItem" | "limit" | "includeTombstoned" | "cursor">
): CommentListPage {
  const limit = query.limit ?? pageSize;
  const available = currentRecords
    .filter((record) => JSON.stringify(record.workItem) === JSON.stringify(query.workItem))
    .filter((record) => query.includeTombstoned || !record.tombstoned)
    .sort(compareCommentOrder)
    .filter((record) => !query.cursor || commentIsAfterCursor(record, query.cursor));
  const items = available.slice(0, limit);
  return { items, nextCursor: available.length > limit ? nextCommentCursor(items, limit) : null };
}

async function panel(count: number) {
  const fixture = createApi();
  let currentRecords = records(count);
  const readPage = (query: Pick<Query, "workItem" | "limit" | "includeTombstoned" | "cursor">) =>
    readRecordsPage(currentRecords, query);
  fixture.listComments.mockImplementation(async (query: Query) => readPage(query));
  const shell = acquireCollaborationReadModelController(fixture.api);
  releases.push(shell.release);
  await shell.controller.setActiveProject(
    scopedProjectFixture({
      profileId: "profile-1",
      projectId: "project-1",
      canvasId: "canvas-1"
    })
  );
  const hook = renderHook(
    ({ item, open }: { item: WorkItemRef; open: boolean }) =>
      useCommentsPanelController({ workItem: item, open, api: fixture.api, t }),
    { initialProps: { item: taskItem, open: true } }
  );
  await waitFor(() => expect(hook.result.current.rows).toHaveLength(Math.min(count, pageSize)));
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  let cursor = 0;
  const invalidate = (item: WorkItemRef = taskItem) => {
    cursor += 1;
    fixture.emitObserver({
      type: "human.observer.event",
      profileId: "profile-1",
      projectId: "project-1",
      event: {
        type: "human.observer.event",
        protocolVersion: 1,
        kind: "comment",
        workItem: item,
        cursor,
        previousCursor: cursor - 1,
        occurredAt: "2030-01-01T00:00:01.000Z"
      }
    });
  };
  const reads = () =>
    fixture.listComments.mock.calls
      .map(([query]) => query as Query)
      .filter((query) => query.limit === pageSize);
  return {
    ...fixture,
    ...hook,
    shell,
    readPage,
    reads,
    invalidate,
    setRecords: (next: CommentDisplayProjection[]) => {
      currentRecords = next;
    }
  };
}

async function loadPages(f: Awaited<ReturnType<typeof panel>>, depth: number) {
  for (let page = 1; page < depth; page += 1) await act(async () => f.result.current.loadMore());
}

async function failMembers(f: Awaited<ReturnType<typeof panel>>) {
  vi.mocked(f.api.listCollaborationMembers).mockRejectedValueOnce(unavailableMembers);
  await act(async () => {
    await f.shell.controller.refreshAuthoritative();
  });
  expect(f.result.current.canCompose).toBe(false);
  f.listComments.mockClear();
}

describe("comments recovery page coverage", () => {
  it.each([
    { count: 20, membersFailed: true },
    { count: 21, membersFailed: true },
    { count: 52, membersFailed: true },
    { count: 52, membersFailed: false }
  ])("refreshes $count ordered comments with one shared request and a correct next page (members failed=$membersFailed)", async ({
    count,
    membersFailed
  }) => {
    const f = await panel(pageSize * 2 + 2);
    await loadPages(f, 2);
    if (membersFailed) await failMembers(f);
    f.listComments.mockClear();
    const members = vi.mocked(f.api.listCollaborationMembers);
    members.mockClear();
    const next = records(count);
    f.setRecords([...next].reverse());
    await act(async () => f.result.current.refresh());
    expect(members).toHaveBeenCalledTimes(membersFailed ? 1 : 0);
    expect(f.listComments).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operationScope: scopedProjectFixture({ profileId: "profile-1", projectId: "project-1" })
          .operationScope,
        limit: 50,
        includeTombstoned: true,
        workItem: taskItem
      })
    );
    expect(f.shell.controller.getSnapshot().commentsByWorkItem[workItemKey(taskItem)]).toEqual(
      next.slice(0, 50)
    );
    expect(f.result.current.rows.map((row) => row.commentId)).toEqual(
      next.slice(0, pageSize).map((row) => row.commentId)
    );
    expect(f.result.current.hasMore).toBe(count > pageSize);

    if (count > pageSize) {
      await act(async () => f.result.current.loadMore());
      expect(f.listComments).toHaveBeenLastCalledWith(
        expect.objectContaining({
          limit: pageSize,
          cursor: nextCommentCursor(next.slice(0, pageSize), pageSize)
        })
      );
      expect(f.result.current.rows.map((row) => row.commentId)).toEqual(
        next.slice(0, pageSize * 2).map((row) => row.commentId)
      );
    }
  });

  it("respects a configured smaller shared page while loading a full panel page", async () => {
    const { api, listComments } = createApi();
    const controller = new CollaborationReadModelController({ api, pageLimit: 5 });
    releases.push(() => controller.dispose());
    await controller.setActiveProject(
      scopedProjectFixture({ profileId: "profile-1", projectId: "project-1", canvasId: "canvas-1" })
    );
    const input = records(pageSize + 1);
    listComments.mockImplementation(async (query: Query) => readRecordsPage(input, query));
    const page = await controller.trackWorkItemComments(taskItem, pageSize);
    expect(listComments).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ limit: pageSize })
    );
    expect(page?.page.items).toEqual(input.slice(0, pageSize));
    expect(controller.getSnapshot().commentsByWorkItem[workItemKey(taskItem)]).toEqual(
      input.slice(0, 5)
    );

    const late = deferred<CommentListPage>();
    listComments.mockClear().mockReturnValueOnce(late.promise);
    const recovering = controller.trackWorkItemComments(taskItem, pageSize);
    await controller.trackWorkItemComments(taskItem);
    late.resolve({ items: [], nextCursor: null });
    expect((await recovering)?.page).toEqual(page?.page);
    expect(listComments.mock.calls.map(([query]) => query.limit)).toEqual([
      pageSize,
      5,
      pageSize - 5
    ]);
    expect(listComments).toHaveBeenLastCalledWith(
      expect.objectContaining({
        cursor: nextCommentCursor(input.slice(0, 5), 5)
      })
    );
  });

  it.each([
    { newestLimit: 5, additionalQueries: [15] },
    { newestLimit: pageSize, additionalQueries: [] }
  ])("adopts a newer $newestLimit-item shared read during recovery tail loading", async ({
    newestLimit,
    additionalQueries
  }) => {
    const { api, listComments } = createApi();
    const controller = new CollaborationReadModelController({ api, pageLimit: 5 });
    releases.push(() => controller.dispose());
    await controller.setActiveProject(
      scopedProjectFixture({ profileId: "profile-1", projectId: "project-1", canvasId: "canvas-1" })
    );
    const intermediate = records(pageSize + 2);
    const latest = intermediate
      .slice(1)
      .map((item) => ({ ...item, body: `Latest ${item.body}`, revision: 2 }));
    const initial = deferred<CommentListPage>();
    const tail = deferred<CommentListPage>();
    const intermediateCursor = nextCommentCursor(intermediate.slice(0, 5), 5);
    listComments
      .mockReturnValueOnce(initial.promise)
      .mockImplementationOnce(async (query: Query) => readRecordsPage(intermediate, query))
      .mockReturnValueOnce(tail.promise)
      .mockImplementation(async (query: Query) => readRecordsPage(latest, query));
    const recovering = controller.trackWorkItemComments(taskItem, pageSize);
    await controller.trackWorkItemComments(taskItem);
    initial.resolve({ items: [], nextCursor: null });
    await waitFor(() =>
      expect(listComments).toHaveBeenLastCalledWith(
        expect.objectContaining({ limit: pageSize - 5, cursor: intermediateCursor })
      )
    );
    await controller.trackWorkItemComments(taskItem, newestLimit);
    tail.resolve(
      readRecordsPage(intermediate, {
        workItem: taskItem,
        limit: pageSize - 5,
        cursor: intermediateCursor ?? undefined
      })
    );
    expect(controller.getSnapshot().commentsByWorkItem[workItemKey(taskItem)]).toEqual(
      latest.slice(0, 5)
    );
    expect((await recovering)?.page).toEqual({
      items: latest.slice(0, pageSize),
      nextCursor: nextCommentCursor(latest.slice(0, pageSize), pageSize)
    });
    expect(listComments.mock.calls.map(([query]) => query.limit)).toEqual([
      pageSize,
      5,
      pageSize - 5,
      newestLimit,
      ...additionalQueries
    ]);
    if (additionalQueries.length) {
      expect(listComments).toHaveBeenLastCalledWith(
        expect.objectContaining({ cursor: nextCommentCursor(latest.slice(0, 5), 5) })
      );
    }
  });

  it("keeps the recovered shared comments when an existing tracked read completes late", async () => {
    const f = await panel(1);
    await failMembers(f);
    const { controller } = f.shell;
    const held = deferred<CommentListPage>();
    f.listComments.mockReturnValueOnce(held.promise);
    let oldRead: ReturnType<typeof controller.trackWorkItemComments> | undefined;
    await act(async () => {
      oldRead = controller.trackWorkItemComments(taskItem);
    });
    expect(f.listComments).toHaveBeenCalledTimes(1);
    const previousPage = f.readPage({ workItem: taskItem, limit: 50 });
    const latest = [{ ...records(1)[0]!, body: "Recovered" }];
    f.setRecords(latest);
    await act(async () => f.result.current.refresh());
    expect(f.listComments).toHaveBeenCalledTimes(2);
    await act(async () => {
      held.resolve(previousPage);
      await oldRead;
    });
    expect(f.listComments).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().commentsByWorkItem[workItemKey(taskItem)]).toEqual(latest);
    expect(f.result.current.rows.map((row) => row.body)).toEqual(["Recovered"]);
  });

  it.each([
    "observer",
    "mutation",
    "project"
  ] as const)("retires an in-flight recovery page after a current %s update", async (update) => {
    const f = await panel(1);
    await failMembers(f);
    const { controller } = f.shell;
    const previousPage = f.readPage({ workItem: taskItem, limit: 50 });
    const held = deferred<CommentListPage>();
    f.listComments.mockReturnValueOnce(held.promise);
    let refreshing: Promise<void> | undefined;
    await act(async () => {
      refreshing = f.result.current.refresh();
    });
    await waitFor(() => expect(f.listComments).toHaveBeenCalledTimes(1));
    const projectId = update === "project" ? "project-2" : "project-1";
    const latest = [
      {
        ...records(1)[0]!,
        projectId,
        body: "Current project comment",
        revision: 2
      }
    ];
    f.setRecords(latest);
    await act(async () => {
      if (update === "observer") f.invalidate();
      else if (update === "mutation") {
        f.editComment.mockResolvedValueOnce(latest[0]);
        await controller.editComment({
          commentId: latest[0]!.commentId,
          body: latest[0]!.body,
          expectedRevision: 1
        });
      } else {
        f.changeStatus(projectId);
        await controller.setActiveProject(
          scopedProjectFixture({ profileId: "profile-1", projectId, canvasId: "canvas-1" })
        );
      }
    });
    expect(controller.getSnapshot().commentsByWorkItem[workItemKey(taskItem)]).toEqual(latest);
    await act(async () => {
      held.resolve(previousPage);
      await refreshing;
    });
    expect(controller.getSnapshot().commentsByWorkItem[workItemKey(taskItem)]).toEqual(latest);
    expect(f.result.current.rows.map((row) => row.body)).toEqual(["Current project comment"]);
    expect(f.result.current.actionError).toBeNull();
  });
});

describe("comments panel initial tracking", () => {
  const forbidden = {
    kind: "forbidden",
    code: "initial_comments_forbidden",
    message: "Initial comments forbidden",
    httpStatus: 403,
    retryable: false
  };

  async function reopenWithPendingTrack() {
    const f = await panel(1);
    f.rerender({ item: taskItem, open: false });
    const tracked = deferred<CommentListPage>();
    f.listComments.mockClear().mockReturnValueOnce(tracked.promise);
    f.rerender({ item: taskItem, open: true });
    await waitFor(() => expect(f.listComments).toHaveBeenCalledTimes(1));
    expect(f.reads()).toHaveLength(0);
    expect(f.result.current.loading).toBe(true);
    return { ...f, tracked };
  }

  it.each([
    "success",
    "403"
  ])("loads one first page after a retired tracking %s", async (outcome) => {
    const f = await reopenWithPendingTrack();
    const latest = commentProjection("comment-1", "current after catchup", 2);
    f.setRecords([latest]);
    const firstPage = deferred<CommentListPage>();
    f.listComments.mockImplementation(async (query: Query) =>
      query.limit === pageSize ? firstPage.promise : f.readPage(query)
    );
    await act(async () => {
      f.emitObserver({
        ...exampleObserverCatchupRequired,
        profileId: "profile-1",
        projectId: "project-1"
      });
    });
    expect(f.shell.controller.getSnapshot().syncPhase).toBe("ready");
    expect(Object.values(f.shell.controller.getSnapshot().commentsByWorkItem)).toEqual([[latest]]);

    await act(async () => {
      if (outcome === "403") f.tracked.reject(forbidden);
      else {
        f.tracked.resolve({
          items: [commentProjection("comment-1", "retired from previous generation", 99)],
          nextCursor: null
        });
      }
    });
    expect(f.result.current).toMatchObject({
      mode: "loading",
      loading: true,
      actionError: null,
      canCompose: true,
      rows: []
    });
    expect(f.reads()).toEqual([expect.objectContaining({ workItem: taskItem, cursor: undefined })]);
    expect(Object.values(f.shell.controller.getSnapshot().commentsByWorkItem)).toEqual([[latest]]);

    await act(async () => firstPage.resolve({ items: [latest], nextCursor: null }));
    expect(f.result.current).toMatchObject({
      mode: "ready",
      loading: false,
      actionError: null,
      canCompose: true,
      rows: [expect.objectContaining({ body: latest.body, revision: 2 })]
    });
    expect(f.reads()).toHaveLength(1);
  });

  it.each([
    { error: forbidden, mode: "forbidden" },
    {
      error: { ...forbidden, kind: "auth", code: "initial_comments_expired", httpStatus: 401 },
      mode: "auth_expired"
    }
  ])("keeps comments readonly when current tracking returns $error.httpStatus", async ({
    error,
    mode
  }) => {
    const f = await reopenWithPendingTrack();
    act(() => f.result.current.setDraftBody("unsent draft"));
    await act(async () => f.tracked.reject(error));
    expect(f.result.current).toMatchObject({
      mode,
      loading: false,
      canCompose: false,
      draft: { body: "unsent draft" }
    });
    expect(f.result.current.actionError).toContain(error.code);
    expect(f.listComments).toHaveBeenCalledTimes(1);
  });

  it.each([
    "project switch",
    "unmount"
  ])("discards a tracking denial after %s", async (transition) => {
    const f = await reopenWithPendingTrack();
    if (transition === "unmount") f.unmount();
    else {
      f.setRecords([
        { ...commentProjection("comment-1", "project B comment"), projectId: "project-B" }
      ]);
      await act(async () => {
        f.changeStatus("project-B");
        await f.shell.controller.setActiveProject(
          scopedProjectFixture({
            profileId: "profile-1",
            projectId: "project-B",
            canvasId: "canvas-1"
          })
        );
      });
      await waitFor(() => expect(f.result.current.rows[0]?.body).toBe("project B comment"));
      act(() => f.result.current.setDraftBody("project B draft"));
    }
    f.listComments.mockClear();
    await act(async () => f.tracked.reject(forbidden));
    expect(f.listComments).not.toHaveBeenCalled();
    if (transition === "project switch") {
      expect(f.result.current).toMatchObject({
        mode: "ready",
        canCompose: true,
        loading: false,
        actionError: null,
        draft: { body: "project B draft" },
        rows: [expect.objectContaining({ body: "project B comment" })]
      });
    }
  });
});

describe("comments panel paginated revalidation", () => {
  it("refreshes later-page edits and tombstones without dropping raw history, drafts or attachments", async () => {
    const f = await panel(pageSize * 3 + 5);
    await loadPages(f, 4);
    vi.stubGlobal("crypto", webcrypto);
    vi.mocked(f.api.createCollaborationPendingAttachment).mockResolvedValue({
      pendingUploadId: "pending-image"
    });
    vi.mocked(f.api.uploadCollaborationPendingAttachment).mockResolvedValue(undefined);
    vi.mocked(f.api.finalizeCollaborationPendingAttachment).mockImplementation(async (command) => ({
      pendingUploadId: command.pendingUploadId,
      digestSha256: command.expectedDigestSha256,
      sizeBytes: 4,
      mediaType: "image/png"
    }));
    await act(async () => {
      f.result.current.setDraftBody("unsent body");
      await f.result.current.stageFiles([
        {
          name: "draft.png",
          type: "image/png",
          size: 4,
          arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer
        }
      ]);
    });
    await waitFor(() => expect(f.result.current.stagedAttachments[0]?.phase).toBe("ready"));
    const attachments = f.result.current.stagedAttachments;
    const editScope = f.result.current.editScope;
    const next = records(pageSize * 3 + 5);
    next[pageSize * 2 + 12] = {
      ...next[pageSize * 2 + 12]!,
      body: "second page edited",
      revision: 2
    };
    for (const index of [0, pageSize + 4, next.length - 1])
      next[index] = {
        ...next[index]!,
        body: null,
        tombstoned: true,
        revision: 2,
        tombstonedAt: "2030-01-01T00:00:02.000Z"
      };
    f.setRecords(next);
    f.listComments.mockClear();
    act(() => f.invalidate());
    await waitFor(() =>
      expect(
        f.result.current.rows.find((row) => row.commentId === next[pageSize * 2 + 12]!.commentId)
          ?.body
      ).toBe("second page edited")
    );
    expect(f.result.current.rows).toHaveLength(next.length - 3);
    expect(f.result.current.rows.map((row) => row.commentId)).toEqual(
      next.filter((record) => !record.tombstoned).map((record) => record.commentId)
    );
    expect(f.result.current.draft.body).toBe("unsent body");
    expect(f.result.current.stagedAttachments).toEqual(attachments);
    expect(f.result.current.editScope).toBe(editScope);
    expect(f.reads()).toHaveLength(4);
    expect(f.reads().every((query) => query.includeTombstoned)).toBe(true);
    next[pageSize * 2 + 12] = { ...next[pageSize * 2 + 12]!, body: "catchup revised", revision: 3 };
    f.listComments.mockClear();
    act(() =>
      f.emitObserver({
        ...exampleObserverCatchupRequired,
        type: "human.observer.catchup_required",
        profileId: "profile-1",
        projectId: "project-1"
      })
    );
    await waitFor(() =>
      expect(
        f.result.current.rows.find((row) => row.commentId === next[pageSize * 2 + 12]!.commentId)
          ?.body
      ).toBe("catchup revised")
    );
    expect(f.reads()).toHaveLength(4);
    expect(f.result.current.draft.body).toBe("unsent body");
    expect(f.result.current.stagedAttachments).toEqual(attachments);
    expect(f.result.current.editScope).toBe(editScope);
  });

  it("discovers one bounded tail page after exhaustion and restores loadMore for a large append", async () => {
    const f = await panel(pageSize * 2 + 5);
    await loadPages(f, 3);
    expect(f.result.current.hasMore).toBe(false);
    f.setRecords(records(pageSize * 6));
    f.listComments.mockClear();
    act(() => f.invalidate());
    await waitFor(() => expect(f.result.current.rows).toHaveLength(pageSize * 4));
    expect(f.result.current.hasMore).toBe(true);
    expect(f.reads()).toHaveLength(4);
    expect(new Set(f.result.current.rows.map((row) => row.commentId)).size).toBe(pageSize * 4);
    await act(async () => f.result.current.loadMore());
    expect(f.result.current.rows).toHaveLength(pageSize * 5);
    expect(f.reads()).toHaveLength(5);
  });

  it("keeps an empty active first page loadable because tombstones occupy raw cursor depth", async () => {
    const f = await panel(pageSize + 2);
    const next = records(pageSize + 2);
    for (let index = 0; index < pageSize; index += 1)
      next[index] = {
        ...next[index]!,
        body: null,
        revision: 2,
        tombstoned: true,
        tombstonedAt: "2030-01-01T00:00:02.000Z"
      };
    f.setRecords(next);
    f.listComments.mockClear();
    act(() => f.invalidate());
    await waitFor(() => expect(f.result.current.rows).toHaveLength(0));
    expect(f.result.current.hasMore).toBe(true);
    expect(f.reads()).toHaveLength(1);
    await act(async () => f.result.current.loadMore());
    expect(f.result.current.rows.map((row) => row.commentId)).toEqual(
      next.slice(pageSize).map((record) => record.commentId)
    );
    expect(f.result.current.hasMore).toBe(false);
  });

  it("serializes a pending loadMore before coalesced invalidations without losing its target depth", async () => {
    const f = await panel(pageSize * 3 + 2);
    const pending = deferred<CommentListPage>();
    const stalePage = f.readPage({
      workItem: taskItem,
      limit: pageSize,
      includeTombstoned: true,
      cursor: {
        createdAt: "2030-01-01T00:00:00.000Z",
        commentId: `comment-${String(pageSize).padStart(4, "0")}`
      }
    });
    f.listComments.mockImplementation(async (query: Query) =>
      query.limit === pageSize && query.cursor ? pending.promise : f.readPage(query)
    );
    let load!: Promise<void>;
    act(() => {
      load = f.result.current.loadMore();
    });
    await waitFor(() => expect(f.result.current.loadingMore).toBe(true));
    const next = records(pageSize * 3 + 2);
    next[pageSize + 2] = { ...next[pageSize + 2]!, body: "latest body", revision: 3 };
    f.setRecords(next);
    f.listComments.mockClear();
    act(() => {
      f.invalidate();
      f.invalidate();
      f.invalidate();
    });
    await waitFor(() => expect(f.shell.controller.getSnapshot().observerCursor).toBe(3));
    expect(f.reads()).toHaveLength(0);
    f.listComments.mockImplementation(async (query: Query) => f.readPage(query));
    await act(async () => {
      pending.resolve(stalePage);
      await load;
    });
    await waitFor(() =>
      expect(
        f.result.current.rows.find((row) => row.commentId === next[pageSize + 2]!.commentId)?.body
      ).toBe("latest body")
    );
    expect(f.result.current.rows).toHaveLength(pageSize * 2);
    expect(f.reads()).toHaveLength(2);
  });

  it("drains an Observer comment invalidation after member recovery fails again", async () => {
    const f = await panel(pageSize + 2);
    const { controller } = f.shell;
    const members = vi.mocked(f.api.listCollaborationMembers);
    const unavailable = {
      kind: "offline",
      code: "members_unavailable",
      message: "Members temporarily unavailable",
      httpStatus: 503,
      retryable: true
    };
    members.mockRejectedValueOnce(unavailable);
    await act(async () => {
      f.result.current.setDraftBody("same draft");
      await controller.refreshAuthoritative();
    });
    expect(f.result.current.canCompose).toBe(false);
    members.mockClear();
    const retry = deferred<Awaited<ReturnType<typeof members>>>();
    members.mockReturnValueOnce(retry.promise);
    f.listComments.mockClear();
    let refreshing!: Promise<void>;
    act(() => {
      refreshing = f.result.current.refresh();
    });
    await waitFor(() => expect(members).toHaveBeenCalledTimes(1));

    const next = records(pageSize + 2);
    next[0] = { ...next[0]!, body: "edited while recovering", revision: 2 };
    f.setRecords(next);
    act(() => f.invalidate());
    await waitFor(() => expect(controller.getSnapshot().observerCursor).toBe(1));
    expect(f.reads()).toHaveLength(0);
    await act(async () => {
      retry.reject(unavailable);
      await refreshing;
    });

    expect(f.result.current.rows[0]?.body).toBe("edited while recovering");
    expect(f.reads()).toHaveLength(1);
    expect(f.result.current.loading).toBe(false);
    expect(f.result.current.actionError).toContain("members_unavailable");
    expect(f.result.current.canCompose).toBe(false);
    expect(f.result.current.draft.body).toBe("same draft");
  });

  it.each([
    { operation: "refresh", stale: "resolution", expectedDepth: 1 },
    { operation: "loadMore", stale: "rejection", expectedDepth: 2 }
  ] as const)("drains same-project catchup after stale $operation $stale", async ({
    operation,
    stale,
    expectedDepth
  }) => {
    const f = await panel(pageSize * 2 + 2);
    const pending = deferred<CommentListPage>();
    f.listComments.mockClear().mockReturnValueOnce(pending.promise);
    let reading!: Promise<void>;
    act(() => {
      reading = f.result.current[operation]();
    });
    const pendingLimit = operation === "refresh" ? 50 : pageSize;
    await waitFor(() =>
      expect(f.listComments).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ limit: pendingLimit })
      )
    );

    const next = records(pageSize * 2 + 2);
    next[0] = { ...next[0]!, body: "caught-up comment", revision: 2 };
    f.setRecords(next);
    const current = deferred<CommentListPage>();
    f.listComments
      .mockImplementationOnce(async (query: Query) => f.readPage(query))
      .mockImplementation(async (query: Query) =>
        query.limit === pendingLimit && !query.cursor ? current.promise : f.readPage(query)
      );
    await act(async () => {
      f.emitObserver({
        ...exampleObserverCatchupRequired,
        profileId: "profile-1",
        projectId: "project-1"
      });
    });
    expect(f.shell.controller.getSnapshot().syncPhase).toBe("ready");

    await act(async () => {
      if (stale === "resolution") {
        pending.resolve({
          items: [{ ...next[0]!, body: "retired response", revision: 99 }],
          nextCursor: null
        });
      } else {
        pending.reject({
          kind: "forbidden",
          code: "retired_read",
          message: "Retired read",
          retryable: false
        });
      }
    });
    await waitFor(() => expect(f.listComments).toHaveBeenCalledTimes(3));
    expect(f.result.current.loading).toBe(true);
    expect(f.result.current.rows[0]?.body).toBe("body-1");
    expect(f.result.current.actionError).toBeNull();
    await act(async () => {
      current.resolve(
        f.readPage({ workItem: taskItem, limit: pendingLimit, includeTombstoned: true })
      );
      await reading;
    });
    expect(f.result.current.rows).toHaveLength(pageSize * expectedDepth);
    expect(f.result.current.rows[0]?.body).toBe("caught-up comment");
    expect(f.result.current.canCompose).toBe(true);
    expect(f.result.current.loading || f.result.current.loadingMore).toBe(false);
  });

  it("preserves append intent arriving during revalidation and does not publish a partial failed refresh", async () => {
    const f = await panel(pageSize * 3 + 2);
    await loadPages(f, 2);
    const pending = deferred<CommentListPage>();
    f.listComments.mockImplementation(async (query: Query) =>
      query.limit === pageSize && !query.cursor ? pending.promise : f.readPage(query)
    );
    f.listComments.mockClear();
    act(() => f.invalidate());
    await waitFor(() => expect(f.reads()).toHaveLength(1));
    let load!: Promise<void>;
    act(() => {
      load = f.result.current.loadMore();
    });
    const next = records(pageSize * 3 + 2);
    next[2] = { ...next[2]!, body: "updated first page", revision: 2 };
    f.setRecords(next);
    f.listComments.mockImplementation(async (query: Query) => f.readPage(query));
    await act(async () => {
      pending.resolve(f.readPage({ workItem: taskItem, limit: pageSize, includeTombstoned: true }));
      await load;
    });
    expect(f.result.current.rows).toHaveLength(pageSize * 3);
    expect(f.result.current.rows[2]?.body).toBe("updated first page");
    const before = f.result.current.rows;
    f.listComments.mockImplementation(async (query: Query) => {
      if (query.limit === pageSize && query.cursor)
        throw { kind: "network", code: "page_failed", message: "page_failed", retryable: true };
      return f.readPage(query);
    });
    act(() => f.invalidate());
    await waitFor(() => expect(f.result.current.actionError).toContain("page_failed"));
    expect(f.result.current.rows).toEqual(before);
    expect(f.result.current.hasMore).toBe(true);
    f.listComments.mockImplementation(async (query: Query) => f.readPage(query));
    await act(async () => f.result.current.refresh());
    expect(f.result.current.rows).toHaveLength(pageSize);
    expect(f.result.current.hasMore).toBe(true);
  });

  it("drains newer invalidations arriving mid-read and never rolls back a confirmed revision", async () => {
    const f = await panel(pageSize * 3 + 2);
    await loadPages(f, 2);
    const pending = deferred<CommentListPage>();
    const stale = f.readPage({ workItem: taskItem, limit: pageSize, includeTombstoned: true });
    f.listComments.mockImplementation(async (query: Query) =>
      query.limit === pageSize && !query.cursor ? pending.promise : f.readPage(query)
    );
    f.listComments.mockClear();
    act(() => f.invalidate());
    await waitFor(() => expect(f.reads()).toHaveLength(1));
    const next = records(pageSize * 3 + 2);
    next[1] = { ...next[1]!, body: "latest during read", revision: 3 };
    f.setRecords(next);
    act(() => {
      f.invalidate();
      f.invalidate();
    });
    await waitFor(() => expect(f.shell.controller.getSnapshot().observerCursor).toBe(3));
    expect(f.reads()).toHaveLength(1);
    f.listComments.mockImplementation(async (query: Query) => f.readPage(query));
    await act(async () => pending.resolve(stale));
    await waitFor(() => expect(f.result.current.loading).toBe(false));
    expect(f.reads()).toHaveLength(4);
    expect(f.result.current.rows[1]).toMatchObject({ body: "latest during read", revision: 3 });
    f.editComment.mockResolvedValue({ ...next[1]!, body: "confirmed revision", revision: 4 });
    await act(async () => {
      expect(await f.result.current.editComment(next[1]!.commentId, "confirmed revision", 3)).toBe(
        true
      );
    });
    await waitFor(() => expect(f.result.current.loading).toBe(false));
    expect(f.result.current.rows[1]).toMatchObject({ body: "confirmed revision", revision: 4 });
    f.listComments.mockClear();
    act(() => f.invalidate({ kind: "task", canvasId: "canvas-1", taskId: "unrelated" }));
    await waitFor(() => expect(f.shell.controller.getSnapshot().observerCursor).toBe(4));
    expect(f.reads()).toHaveLength(0);
    expect(f.result.current.rows[1]).toMatchObject({ body: "confirmed revision", revision: 4 });
  });

  it.each([
    "profile",
    "unmount"
  ])("rejects a delayed raw page after %s retirement", async (transition) => {
    const f = await panel(pageSize + 2);
    const pending = deferred<CommentListPage>();
    f.listComments.mockImplementationOnce(() => pending.promise);
    let loading!: Promise<void>;
    act(() => {
      loading = f.result.current.loadMore();
    });
    await waitFor(() => expect(f.result.current.loadingMore).toBe(true));
    if (transition === "unmount") f.unmount();
    else {
      f.setRecords(records(2));
      await act(async () => {
        f.changeStatus("project-1", "profile-2");
        await f.shell.controller.setActiveProject(
          scopedProjectFixture({
            profileId: "profile-2",
            projectId: "project-1",
            canvasId: "canvas-1"
          })
        );
      });
      await waitFor(() => expect(f.result.current.rows).toHaveLength(2));
      await act(async () => f.result.current.setDraftBody("profile two draft"));
    }
    await act(async () => {
      pending.resolve({
        items: [{ ...records(1)[0]!, body: "retired raw page", revision: 99 }],
        nextCursor: null
      });
      await loading;
    });
    expect(f.result.current.rows.some((row) => row.body === "retired raw page")).toBe(false);
    if (transition === "profile") {
      expect(f.result.current.rows).toHaveLength(2);
      expect(f.result.current.draft.body).toBe("profile two draft");
    }
  });

  it("fences a delayed list across work-item A-B-A and close without erasing new composer state", async () => {
    const f = await panel(pageSize + 2);
    const old = deferred<CommentListPage>();
    f.listComments.mockImplementationOnce(() => old.promise);
    let loading!: Promise<void>;
    act(() => {
      loading = f.result.current.loadMore();
    });
    const b: WorkItemRef = { kind: "task", canvasId: "canvas-1", taskId: "T-B" };
    await waitFor(() => expect(f.result.current.loadingMore).toBe(true));
    f.setRecords([...records(pageSize + 2), ...records(2, b)]);
    f.rerender({ item: b, open: true });
    await waitFor(() => expect(f.result.current.rows).toHaveLength(2));
    f.rerender({ item: taskItem, open: true });
    await waitFor(() => expect(f.result.current.rows).toHaveLength(pageSize));
    await act(async () => f.result.current.setDraftBody("current A draft"));
    await act(async () => {
      old.resolve({
        items: [{ ...records(1)[0]!, body: "retired page", revision: 99 }],
        nextCursor: null
      });
      await loading;
    });
    expect(f.result.current.rows).toHaveLength(pageSize);
    expect(f.result.current.rows.some((row) => row.body === "retired page")).toBe(false);
    expect(f.result.current.draft.body).toBe("current A draft");
    f.rerender({ item: taskItem, open: false });
    expect(f.result.current.rows).toEqual([]);
    f.rerender({ item: taskItem, open: true });
    await waitFor(() => expect(f.result.current.rows).toHaveLength(pageSize));
  });
});
