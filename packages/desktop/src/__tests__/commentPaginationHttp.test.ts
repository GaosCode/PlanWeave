import { rm } from "node:fs/promises";
import type { Server } from "node:http";
import { z } from "zod";
import { afterEach, expect, it } from "vitest";
import {
  COMMENT_VISIBLE_TOTAL_HEADER,
  commentDisplayProjectionSchema,
  commentListPageSchema,
  type CommentListCursor,
  type CommentListWireQuery,
  type CommentDisplayProjection
} from "@planweave-ai/collaboration-protocol/activity/comments";
import { CollaborationClient } from "../main/collaboration/CollaborationClient";
import type { DistributedServerComposition } from "../../../server/src/serverComposition";
import { setupServerCompositionFixture } from "../../../server/src/__tests__/support/serverCompositionFixture";
import {
  CommentPaginationSession,
  emptyCommentPaginationSnapshot
} from "../renderer/collaboration/commentPaginationSession";

const directories: string[] = [];
const httpServers: Server[] = [];
const compositions: DistributedServerComposition[] = [];
afterEach(async () => {
  for (const composition of compositions.splice(0)) await composition.close();
  await Promise.all(
    httpServers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
  );
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
  );
});

async function openCommentHttpFixture(clock?: () => Date) {
  const fixture = await setupServerCompositionFixture({
    directories,
    httpServers,
    compositions,
    clock
  });
  const base = `${fixture.origin}/api/v1/projects/${fixture.projectId}`;
  const bootstrap = await fetch(`${base}/human/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Pagination owner", humanPrincipalId: "pagination-owner" })
  });
  expect(bootstrap.status).toBe(201);
  const { deviceToken } = z.object({ deviceToken: z.string() }).parse(await bootstrap.json());
  const headers = { Authorization: `Bearer ${deviceToken}`, "content-type": "application/json" };
  const workItem = { kind: "task", canvasId: "default", taskId: "T-001" } as const;
  const client = new CollaborationClient({
    profile: {
      profileId: "comment-pagination",
      displayName: "Comment pagination",
      serverBaseUrl: fixture.origin,
      projectId: fixture.projectId,
      allowInsecureTransport: true,
      endpoint: {
        topology: "loopback_http",
        serverOrigin: fixture.origin,
        allowedClientOrigins: [fixture.origin],
        tlsTrust: "not_applicable"
      }
    },
    credential: { getDeviceToken: () => deviceToken }
  });
  const pageQuery: CommentListWireQuery = { workItem, limit: 2, includeTombstoned: true };
  const firstUrl = `${base}/comments?${new URLSearchParams({
    workItem: JSON.stringify(workItem),
    limit: String(pageQuery.limit),
    includeTombstoned: "true"
  })}`;
  const create = async (body: string): Promise<CommentDisplayProjection> => {
    const response = await fetch(`${base}/comments`, {
      method: "POST",
      headers,
      body: JSON.stringify({ workItem, body })
    });
    expect(response.status).toBe(201);
    return commentDisplayProjectionSchema.parse(await response.json());
  };
  return { base, client, create, firstUrl, headers, pageQuery };
}

it("revalidates raw pages using real Server ASC keysets and bounds exhausted tail discovery", async () => {
  const { base, client, create, firstUrl, headers, pageQuery } = await openCommentHttpFixture();
  const created: CommentDisplayProjection[] = [];
  for (let index = 0; index < 7; index += 1) created.push(await create(`body ${index}`));
  let snapshot = emptyCommentPaginationSnapshot();
  const cursors: Array<CommentListCursor | undefined> = [];
  const session = new CommentPaginationSession({
    initialVersion: 0,
    pageSize: pageQuery.limit,
    listPage: (cursor, limit) => {
      cursors.push(cursor);
      return client.listComments({ ...pageQuery, cursor, limit });
    },
    onChange: (next) => {
      snapshot = next;
    },
    onError: (error) => {
      throw error;
    },
    onRequestStart: () => {}
  });
  try {
    await session.start();
    for (let page = 1; page < 4; page += 1) await session.loadMore();
    const initialOrder = snapshot.items.map((item) => item.commentId);
    expect(new Set(initialOrder).size).toBe(7);
    expect(snapshot.nextCursor).toBeNull();
    const later = snapshot.items[5]!;
    const head = snapshot.items[0]!;
    const edited = await fetch(`${base}/comments/${later.commentId}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ body: "later revised", expectedRevision: 1 })
    });
    expect(edited.status).toBe(200);
    const deleted = await fetch(`${base}/comments/${head.commentId}/tombstone`, {
      method: "POST",
      headers,
      body: JSON.stringify({ expectedRevision: 1 })
    });
    expect(deleted.status).toBe(200);
    const first = await client.listComments(pageQuery);
    expect(first.items[0]).toMatchObject({ commentId: head.commentId, tombstoned: true });
    expect(first.visibleTotal).toBe(6);
    expect(first.threadRevision).toBe(9);
    expect(
      (await client.listComments({ ...pageQuery, includeTombstoned: false })).visibleTotal
    ).toBe(6);
    const cursor = first.nextCursor;
    if (!cursor) throw new Error("Expected a continuation cursor");
    const continuationUrl = `${firstUrl}&${new URLSearchParams({ cursor: JSON.stringify(cursor) })}`;
    const optIn = await fetch(continuationUrl, {
      headers: { ...headers, [COMMENT_VISIBLE_TOTAL_HEADER]: "1" }
    });
    expect(optIn.status).toBe(200);
    const legacyPage = commentListPageSchema.parse(await optIn.json());
    expect(legacyPage.visibleTotal).toBe(6);
    expect(legacyPage).not.toHaveProperty("threadRevision");
    const next = await client.listComments({ ...pageQuery, cursor });
    expect(next).not.toHaveProperty("visibleTotal");
    expect(next).not.toHaveProperty("threadRevision");
    expect(await client.listComments({ ...pageQuery, cursor, limit: 50 })).toMatchObject({
      nextCursor: null,
      visibleTotal: 6,
      threadRevision: 9
    });
    const oldClient = await fetch(firstUrl, { headers });
    expect(oldClient.status).toBe(200);
    expect(await oldClient.json()).toEqual({ items: first.items, nextCursor: cursor });
    cursors.length = 0;
    await session.invalidate(1);
    expect(cursors).toHaveLength(4);
    expect(snapshot.items.map((item) => item.commentId)).toEqual(initialOrder);
    expect(snapshot.items[0]?.tombstoned).toBe(true);
    expect(snapshot.items[5]).toMatchObject({ body: "later revised", revision: 2 });
    for (let index = 7; index < 15; index += 1) await create(`body ${index}`);
    cursors.length = 0;
    await session.invalidate(2);
    expect(cursors).toHaveLength(5);
    expect(snapshot.items).toHaveLength(10);
    expect(new Set(snapshot.items.map((item) => item.commentId)).size).toBe(10);
    expect(snapshot.nextCursor).not.toBeNull();
    const serverCursor = snapshot.nextCursor;
    await session.loadMore();
    expect(cursors.at(-1)).toEqual(serverCursor);
    expect(snapshot.items).toHaveLength(12);
  } finally {
    session.dispose();
    client.dispose();
  }
});

it.each([
  false,
  true
])("reconciles a real comment inserted before the consumed keyset (same visible total %s)", async (replace) => {
  let now = Date.now();
  const { base, client, create, headers, pageQuery } = await openCommentHttpFixture(
    () => new Date(now)
  );
  const created: CommentDisplayProjection[] = [];
  for (let index = 0; index < 52; index += 1) {
    now += 1000;
    created.push(await create(`original ${index}`));
  }
  let snapshot = emptyCommentPaginationSnapshot();
  const session = new CommentPaginationSession({
    initialVersion: 0,
    pageSize: 20,
    listPage: (cursor, limit) => client.listComments({ ...pageQuery, cursor, limit }),
    onChange: (next) => {
      snapshot = next;
    },
    onError: (error) => {
      throw error;
    },
    onRequestStart: () => {}
  });
  try {
    await session.start();
    await session.loadMore();
    expect(snapshot.items).toHaveLength(40);
    const consumed = snapshot.nextCursor;
    if (!consumed) throw new Error("Expected the second keyset cursor");
    if (replace) {
      const removed = await fetch(`${base}/comments/${created[2]!.commentId}/tombstone`, {
        method: "POST",
        headers,
        body: JSON.stringify({ expectedRevision: 1 })
      });
      expect(removed.status).toBe(200);
    }
    now = Date.parse(created[10]!.createdAt);
    const afterCursorMutation = await create("new reply in the already consumed range");
    expect(Date.parse(afterCursorMutation.createdAt)).toBeLessThan(Date.parse(consumed.createdAt));
    const before = await client.listComments({ ...pageQuery, limit: 50, includeTombstoned: false });
    expect(before.visibleTotal).toBe(replace ? 52 : 53);
    await session.loadMore();
    expect(snapshot.nextCursor).toBeNull();
    const visible = snapshot.items.filter((comment) => !comment.tombstoned);
    expect(visible.map((comment) => comment.commentId)).toContain(afterCursorMutation.commentId);
    if (replace)
      expect(visible.map((comment) => comment.commentId)).not.toContain(created[2]!.commentId);
    expect(visible).toHaveLength(replace ? 52 : 53);
  } finally {
    session.dispose();
    client.dispose();
  }
});
