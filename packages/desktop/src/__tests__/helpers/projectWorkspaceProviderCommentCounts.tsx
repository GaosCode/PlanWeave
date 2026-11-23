import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { acquireCollaborationReadModelController } from "../../renderer/collaboration/collaborationReadModelHub";
import { toCollaborationReadBridge } from "../../renderer/collaboration/collaborationReadBridge";
import { deferred } from "./commentsComposerFixture";
import { commentProjection, createApi, taskItem } from "./commentsPanelFixture";
import { graph } from "./graphFixtures";
import {
  bridges,
  cachedProjection,
  connectedWorkspaceStatus,
  locator,
  providerCollaborationBridge,
  ProviderHarness,
  workspaceSettings
} from "./projectWorkspaceProviderHarness";

export async function renderWorkspaceComments(
  setup: (fixture: ReturnType<typeof createApi>) => void
) {
  const fixture = createApi();
  const status = connectedWorkspaceStatus();
  const readPort = toCollaborationReadBridge(providerCollaborationBridge());
  const scope = status.session.operationScope;
  if (!readPort || !scope) throw new Error("Missing connected Workspace test bridge");
  bridges.liveCommentReads = true;
  bridges.status.current = status;
  fixture.emitStatus(status);
  Object.assign(bridges.collaboration.target, fixture.api, {
    upsertCollaborationProfile: vi.fn(),
    listWorkspaceConnectionMembers: fixture.api.listCollaborationMembers,
    listCollaborationAuthorizedProjects: vi.fn().mockResolvedValue({ items: [], nextCursor: null }),
    listCollaborationAuthorizedCanvases: vi.fn().mockResolvedValue({
      items: [
        {
          registry: {
            workspaceId: locator.workspaceId,
            projectId: locator.projectId,
            canvasId: locator.canvasId
          }
        }
      ],
      nextCursor: null
    })
  });
  const replica = cachedProjection();
  replica.content.tasks = [{ ...graph.tasks[0]!, taskId: taskItem.taskId }];
  bridges.collaboration.target.openWorkspaceCanvasSession = vi.fn().mockResolvedValue({
    locator,
    status: "accepted",
    authorityMode: "server_authoritative",
    readOnly: false,
    cachedAt: "2026-08-22T00:00:00.000Z",
    conflict: null,
    rejectCode: null,
    replica
  });
  const shared = acquireCollaborationReadModelController(readPort);
  setup(fixture);
  await shared.controller.setActiveProject({
    ...locator,
    profileId: scope.profileId,
    operationScope: scope
  });
  const graphView = render(
    <ProviderHarness
      initialSettings={workspaceSettings()}
      onSettings={vi.fn()}
      onValue={vi.fn()}
      showGraph
    />
  );
  return { fixture, shared, graphView, scope };
}

function workspaceComment(index: number, prefix = "comment") {
  const id = `${prefix}-${String(index + 1).padStart(3, "0")}`;
  return { ...commentProjection(id, id), createdAt: "2030-01-01T00:00:00.000Z" };
}

export function registerProjectWorkspaceCommentCountTests() {
  describe("ProjectWorkspaceProvider visible comment totals", () => {
    it.each([
      { name: "sequential", schedule: "sequential", total: 52 },
      { name: "late old", schedule: "late old", total: 52 },
      { name: "late new", schedule: "late new", total: 52 },
      { name: "deep sequential", schedule: "sequential", total: 72 },
      { name: "deep late old", schedule: "late old", total: 72 },
      { name: "deep stopped at requested budget", schedule: "late old", total: 72, addedCount: 12 },
      {
        name: "deep short with continuation",
        schedule: "late old",
        total: 72,
        addedCount: 12,
        shortCatchup: true
      }
    ] as const)("keeps the requested window and shared summary on the newest proven revision ($name)", async (testCase) => {
      const { schedule, total } = testCase;
      const addedCount = "addedCount" in testCase ? testCase.addedCount : 1;
      const shortCatchup = "shortCatchup" in testCase;
      const paused = deferred<void>();
      const resume = deferred<void>();
      const initialDepth = Math.floor(total / 20);
      const items = Array.from({ length: total }, (_, index) => workspaceComment(index));
      const added = Array.from({ length: addedCount }, (_, index) =>
        workspaceComment(index, "added")
      );
      const revisedTotal = total - 1 + addedCount;
      let phase = 0;
      let terminalReads = 0;
      let pausedFirstPage = false;
      const { fixture, shared, graphView } = await renderWorkspaceComments((fixture) => {
        fixture.listComments.mockImplementation(async ({ cursor, limit }) => {
          if (
            schedule === "late new" &&
            phase === 1 &&
            !cursor &&
            limit === 20 &&
            !pausedFirstPage
          ) {
            pausedFirstPage = true;
            paused.resolve();
            await resume.promise;
          }
          const current =
            phase === 0
              ? items
              : items.map((item, index) =>
                  index === total - 1
                    ? {
                        ...item,
                        tombstoned: true,
                        body: null,
                        tombstonedAt: item.createdAt,
                        revision: 2
                      }
                    : item
                );
          const rows = phase === 2 ? [...added, ...current] : current;
          const remaining = rows.filter((item) => !cursor || item.commentId > cursor.commentId);
          const servedLimit = shortCatchup && phase === 2 && limit === 10 ? 5 : limit;
          const page = remaining.slice(0, servedLimit);
          const last = page.at(-1);
          const nextCursor =
            last && remaining.length > servedLimit
              ? { createdAt: last.createdAt, commentId: last.commentId }
              : null;
          const result = {
            items: page,
            nextCursor,
            ...(!cursor || !nextCursor
              ? {
                  visibleTotal: rows.filter((item) => !item.tombstoned).length,
                  threadRevision: rows.reduce((sum, item) => sum + item.revision, 0)
                }
              : {})
          };
          if (
            schedule === "late old" &&
            phase === 1 &&
            cursor?.commentId === `comment-${String(initialDepth * 20).padStart(3, "0")}` &&
            ++terminalReads === 2
          ) {
            paused.resolve();
            await resume.promise;
          }
          return result;
        });
      });
      try {
        const trigger = await screen.findByTestId("work-item-comments-trigger");
        fireEvent.click(trigger);
        await screen.findByTestId("comments-load-more");
        for (let index = 1; index < initialDepth; index += 1) {
          await act(async () => fireEvent.click(screen.getByTestId("comments-load-more")));
        }
        expect(screen.getAllByTestId("comments-item-body")).toHaveLength(initialDepth * 20);
        expect(trigger.getAttribute("aria-label")).toBe(`View ${total} comments`);
        fireEvent.change(screen.getByTestId("comments-body-input"), {
          target: { value: "Keep this unsent draft" }
        });
        const beforeLoadMore = fixture.listComments.mock.calls.length;
        phase = 1;
        if (schedule === "sequential") {
          await act(async () => fireEvent.click(screen.getByTestId("comments-load-more")));
        } else {
          fireEvent.click(screen.getByTestId("comments-load-more"));
          await paused.promise;
          await waitFor(() => expect(trigger.getAttribute("aria-label")).toBe("View comments"));
          if (schedule === "late old") phase = 2;
          const before = fixture.listComments.mock.calls.length;
          await act(async () => {
            expect(
              await shared.controller.refreshAuthoritative({ reason: "assignee_picker_refresh" })
            ).toEqual({ status: "applied" });
          });
          expect(
            fixture.listComments.mock.calls
              .slice(before)
              .map(([query]) => [query.limit, query.cursor])
          ).toEqual([[50, undefined]]);
          expect(trigger.getAttribute("aria-label")).toBe(
            schedule === "late old" ? `View ${revisedTotal} comments` : `View ${total - 1} comments`
          );
          phase = 2;
          await act(async () => resume.resolve());
        }
        const continuation = screen.queryByTestId("comments-load-more");
        const visible = screen.getAllByTestId("comments-item-body").map((row) => row.textContent);
        const reads = fixture.listComments.mock.calls.slice(beforeLoadMore).map(([query]) => ({
          cursor: query.cursor?.commentId ?? null,
          limit: query.limit,
          workItem: query.workItem,
          includeTombstoned: query.includeTombstoned
        }));
        expect(
          {
            complete: !continuation,
            count: visible.length,
            includesNew: added.every((item) => visible.includes(item.body)),
            badge: trigger.textContent,
            label: trigger.getAttribute("aria-label")
          },
          `One final click from ${initialDepth * 20} rows. Requests ${JSON.stringify(reads)}`
        ).toEqual(
          schedule === "sequential"
            ? {
                complete: true,
                count: total - 1,
                includesNew: false,
                badge: String(total - 1),
                label: `View ${total - 1} comments`
              }
            : {
                complete: addedCount === 1,
                count: addedCount === 1 ? total : shortCatchup ? 75 : 80,
                includesNew: true,
                badge: String(revisedTotal),
                label: `View ${revisedTotal} comments`
              }
        );
        expect(screen.getByTestId("comments-body-input")).toHaveProperty(
          "value",
          "Keep this unsent draft"
        );
        const requests = fixture.listComments.mock.calls.slice(beforeLoadMore);
        expect(requests).toHaveLength(
          schedule === "sequential"
            ? initialDepth + 2
            : schedule === "late new"
              ? 5
              : total === 52
                ? 6
                : 8
        );
        if (schedule === "late old") {
          expect(
            requests
              .slice(-(total === 52 ? 1 : 2))
              .map(([query]) => [query.cursor?.commentId, query.limit])
          ).toEqual(
            total === 52
              ? [["comment-049", 10]]
              : addedCount === 1
                ? [
                    ["comment-049", 10],
                    ["comment-059", 20]
                  ]
                : [
                    ["comment-038", 10],
                    [shortCatchup ? "comment-043" : "comment-048", 20]
                  ]
          );
        }
        if (addedCount > 1) {
          expect(visible).not.toContain("comment-069");
          await act(async () => fireEvent.click(screen.getByTestId("comments-load-more")));
          expect(screen.getAllByTestId("comments-item-body")).toHaveLength(83);
          expect(screen.queryByTestId("comments-load-more")).toBeNull();
          expect(trigger.getAttribute("aria-label")).toBe("View 83 comments");
        }
      } finally {
        resume.resolve();
        graphView.unmount();
        shared.release();
      }
    });
    it.each([
      { hidden: 0, mutation: "delete unread", expected: 51 },
      { hidden: 50, mutation: "delete unread", expected: 1 },
      { hidden: 0, mutation: "delete read", expected: 51 },
      { hidden: 0, mutation: "add before cursor", expected: 53 },
      { hidden: 0, mutation: "add after cursor", expected: 53 },
      { hidden: 0, mutation: "unstable", expected: 50 }
    ])("converges at the terminal page after $mutation with $hidden hidden", async ({
      hidden,
      mutation,
      expected
    }) => {
      const items = Array.from({ length: 52 }, (_, index) => workspaceComment(index));
      const tombstone = (item: ReturnType<typeof workspaceComment>) => ({
        ...item,
        body: null,
        tombstoned: true,
        tombstonedAt: item.createdAt,
        revision: 2
      });
      let comments = items.map((item, index) => (index < hidden ? tombstone(item) : item));
      let terminalChanges = 0;
      const { fixture, shared, graphView } = await renderWorkspaceComments((fixture) => {
        fixture.listComments.mockImplementation(async ({ cursor, limit }) => {
          if (
            mutation === "unstable" &&
            cursor?.commentId === "comment-040" &&
            terminalChanges < 2
          ) {
            const target = 51 - terminalChanges++;
            comments = comments.map((item, index) => (index === target ? tombstone(item) : item));
          }
          const remaining = comments.filter((item) => !cursor || item.commentId > cursor.commentId);
          const rows = remaining.slice(0, limit);
          const last = rows.at(-1);
          const nextCursor =
            last && remaining.length > limit
              ? { commentId: last.commentId, createdAt: last.createdAt }
              : null;
          return {
            items: rows,
            nextCursor,
            ...(!cursor || !nextCursor
              ? {
                  visibleTotal: comments.filter((item) => !item.tombstoned).length,
                  threadRevision: comments.reduce((sum, item) => sum + item.revision, 0)
                }
              : {})
          };
        });
      });
      const load = () => act(async () => fireEvent.click(screen.getByTestId("comments-load-more")));
      const added = mutation.startsWith("add")
        ? workspaceComment(0, mutation === "add before cursor" ? "added" : "late")
        : undefined;
      try {
        const trigger = await screen.findByTestId("work-item-comments-trigger");
        fireEvent.click(trigger);
        await screen.findByTestId("comments-load-more");
        await load();
        expect(trigger.getAttribute("aria-label")).toBe(`View ${52 - hidden} comments`);
        if (added)
          comments = [...comments, added].sort((left, right) =>
            left.commentId.localeCompare(right.commentId)
          );
        else if (mutation !== "unstable")
          comments = comments.map((item, index) =>
            index === (mutation === "delete read" ? 0 : 51) ? tombstone(item) : item
          );
        const before = fixture.listComments.mock.calls.length;
        await load();
        if (mutation === "unstable") {
          expect(fixture.listComments.mock.calls.length - before).toBe(4);
          expect(screen.getAllByTestId("comments-item-body")).toHaveLength(40);
          expect(screen.queryByTestId("work-item-comments-count")).toBeNull();
          expect(trigger.getAttribute("aria-label")).toBe("View comments");
          await load();
        } else {
          expect(fixture.listComments.mock.calls.length - before).toBeLessThanOrEqual(4);
        }
        expect(screen.queryByTestId("comments-load-more")).toBeNull();
        expect(screen.getAllByTestId("comments-item-body")).toHaveLength(expected);
        expect(screen.getByTestId("work-item-comments-count").textContent).toBe(String(expected));
        expect(trigger.getAttribute("aria-label")).toBe(`View ${expected} comments`);
        if (added) expect(screen.getByText(added.body)).toBeTruthy();
      } finally {
        graphView.unmount();
        shared.release();
      }
    });

    it.each([
      { stored: 52, hidden: 0, expected: 52, serverTotal: true, early: 52, continuations: 2 },
      { stored: 52, hidden: 50, expected: 2, serverTotal: true, early: 2, continuations: 2 },
      { stored: 52, hidden: 0, expected: 52, serverTotal: false, early: null, continuations: 2 },
      { stored: 52, hidden: 50, expected: 2, serverTotal: false, early: null, continuations: 2 },
      { stored: 30, hidden: 0, expected: 30, serverTotal: false, early: 30, continuations: 1 },
      {
        stored: 52,
        hidden: 0,
        expected: 52,
        serverTotal: false,
        early: null,
        continuations: 2,
        assigneeRefresh: "after final page"
      },
      {
        stored: 52,
        hidden: 50,
        expected: 2,
        serverTotal: false,
        early: null,
        continuations: 2,
        assigneeRefresh: "before final page"
      },
      {
        stored: 52,
        hidden: 0,
        expected: 52,
        serverTotal: true,
        early: 52,
        continuations: 2,
        assigneeRefresh: "after final page"
      }
    ])("shows $expected visible comments (server total $serverTotal, assignee refresh $assigneeRefresh)", async ({
      stored,
      hidden,
      expected,
      serverTotal,
      early,
      continuations,
      assigneeRefresh
    }) => {
      const pendingTail = assigneeRefresh === "before final page" ? deferred<void>() : null;
      const revalidation = deferred<void>();
      let tombstoneLast = false;
      const { fixture, shared, graphView } = await renderWorkspaceComments((fixture) => {
        const items = Array.from({ length: stored }, (_, index) => {
          const item = workspaceComment(index);
          return index < hidden
            ? { ...item, tombstoned: true, body: null, tombstonedAt: item.createdAt }
            : item;
        });
        fixture.listComments.mockImplementation(async ({ cursor, limit, includeTombstoned }) => {
          if (pendingTail && cursor?.commentId === "comment-040") await pendingTail.promise;
          if (tombstoneLast && !cursor && limit === 20) await revalidation.promise;
          const remaining = items
            .map((item) =>
              tombstoneLast && item.commentId === "comment-052"
                ? {
                    ...item,
                    tombstoned: true,
                    body: null,
                    tombstonedAt: item.createdAt,
                    revision: 2
                  }
                : item
            )
            .filter(
              (item) =>
                (!cursor || item.commentId > cursor.commentId) &&
                (includeTombstoned || !item.tombstoned)
            );
          const rows = remaining.slice(0, limit);
          const last = rows.at(-1);
          return {
            items: rows,
            nextCursor:
              last && remaining.length > rows.length
                ? { commentId: last.commentId, createdAt: last.createdAt }
                : null,
            ...(serverTotal && !cursor ? { visibleTotal: expected } : {})
          };
        });
      });
      try {
        const trigger = await screen.findByTestId("work-item-comments-trigger");
        fireEvent.click(trigger);
        await screen.findByTestId("comments-load-more");
        const earlyBadge = screen.queryByTestId("work-item-comments-count")?.textContent;
        const earlyLabel = trigger.getAttribute("aria-label");
        for (let index = 0; index < continuations; index += 1) {
          expect(trigger.getAttribute("aria-label")).toBe(earlyLabel);
          await act(async () => fireEvent.click(screen.getByTestId("comments-load-more")));
        }
        if (assigneeRefresh === "after final page") {
          expect(screen.getByTestId("work-item-comments-count").textContent).toBe(String(expected));
        }
        if (assigneeRefresh) {
          const before = fixture.listComments.mock.calls.length;
          await act(async () => {
            expect(
              await shared.controller.refreshAuthoritative({ reason: "assignee_picker_refresh" })
            ).toEqual({ status: "applied" });
          });
          expect(
            fixture.listComments.mock.calls.slice(before).map(([query]) => ({
              limit: query.limit,
              cursor: query.cursor
            }))
          ).toEqual([{ limit: 50, cursor: undefined }]);
          if (pendingTail) await act(async () => pendingTail.resolve());
        }
        expect(screen.queryByTestId("comments-load-more")).toBeNull();
        expect(screen.getAllByTestId("comments-item-body")).toHaveLength(expected);
        expect({
          badge: screen.queryByTestId("work-item-comments-count")?.textContent ?? null,
          label: trigger.getAttribute("aria-label")
        }).toEqual({ badge: String(expected), label: `View ${expected} comments` });
        expect(earlyBadge).toBe(early === null ? undefined : String(early));
        expect(earlyLabel).toBe(early === null ? "View comments" : `View ${early} comments`);
        expect(fixture.listComments.mock.calls.filter(([query]) => query.cursor)).toHaveLength(
          continuations
        );

        if (assigneeRefresh === "after final page" && !serverTotal) {
          tombstoneLast = true;
          await act(async () => {
            await shared.controller.refreshAuthoritative({ reason: "observer_cursor_window" });
          });
          expect(screen.queryByTestId("work-item-comments-count")).toBeNull();
          expect(trigger.getAttribute("aria-label")).toBe("View comments");
          await act(async () => revalidation.resolve());
          await waitFor(() => {
            expect(screen.getAllByTestId("comments-item-body")).toHaveLength(51);
            expect(screen.getByTestId("work-item-comments-count").textContent).toBe("51");
            expect(trigger.getAttribute("aria-label")).toBe("View 51 comments");
          });
        }
      } finally {
        pendingTail?.resolve();
        revalidation.resolve();
        graphView.unmount();
        shared.release();
      }
    });
    it.each([
      false,
      true
    ])("withdraws a contradicted legacy total (old tail pending %s)", async (pending) => {
      let added = false;
      const tail = deferred<void>();
      const { fixture, shared, graphView } = await renderWorkspaceComments((fixture) => {
        const items = Array.from({ length: pending ? 52 : 2 }, (_, index) => {
          const item = workspaceComment(index);
          return pending && index < 50
            ? { ...item, body: null, tombstoned: true, tombstonedAt: item.createdAt }
            : item;
        });
        const arrivals = Array.from({ length: 50 }, (_, index) => workspaceComment(index, "added"));
        fixture.listComments.mockImplementation(async ({ limit, cursor }) => {
          const remaining = (added ? [...arrivals, ...items] : items).filter(
            (item) => !cursor || item.commentId > cursor.commentId
          );
          if (pending && !added && cursor?.commentId === "comment-040") await tail.promise;
          const rows = remaining.slice(0, limit);
          const last = rows.at(-1);
          return {
            items: rows,
            nextCursor:
              last && remaining.length > limit
                ? { commentId: last.commentId, createdAt: last.createdAt }
                : null
          };
        });
      });
      const showMore = async (pages: number) => {
        for (let page = 0; page < pages; page += 1) {
          await act(async () => fireEvent.click(screen.getByTestId("comments-load-more")));
        }
      };
      try {
        const trigger = await screen.findByTestId("work-item-comments-trigger");
        fireEvent.click(trigger);
        if (pending) {
          await screen.findByTestId("comments-load-more");
          await showMore(2);
          expect(screen.queryByTestId("work-item-comments-count")).toBeNull();
        } else {
          expect(await screen.findAllByTestId("comments-item-body")).toHaveLength(2);
          expect(trigger.getAttribute("aria-label")).toBe("View 2 comments");
        }
        added = true;
        const before = fixture.listComments.mock.calls.length;
        await act(async () => {
          expect(
            await shared.controller.refreshAuthoritative({ reason: "assignee_picker_refresh" })
          ).toEqual({ status: "applied" });
        });
        expect(
          fixture.listComments.mock.calls
            .slice(before)
            .map(([query]) => [query.limit, query.cursor])
        ).toEqual([[50, undefined]]);
        await act(async () => tail.resolve());
        expect(screen.getAllByTestId("comments-item-body")).toHaveLength(2);
        expect(screen.queryByTestId("work-item-comments-count")).toBeNull();
        expect(trigger.getAttribute("aria-label")).toBe("View comments");
        await act(async () => fireEvent.click(screen.getByTestId("comments-refresh")));
        await showMore(pending ? 5 : 2);
        expect(screen.getAllByTestId("comments-item-body")).toHaveLength(52);
        expect(screen.getByTestId("work-item-comments-count").textContent).toBe("52");
        expect(trigger.getAttribute("aria-label")).toBe("View 52 comments");
      } finally {
        tail.resolve();
        graphView.unmount();
        shared.release();
      }
    });

    it.each([
      { scenario: "replacement shown", after: 1 },
      { scenario: "new visible ID shown", after: 2 },
      { scenario: "new ID on panel continuation", after: 2 },
      { scenario: "tombstone before old tail", after: 0 },
      { scenario: "unseen deletion", after: 1 },
      { scenario: "valid known deletion", after: 1 }
    ])("uses current membership proof for a deletion ($scenario)", async ({ scenario, after }) => {
      const pending = scenario === "tombstone before old tail";
      const replacement = scenario === "replacement shown" || scenario === "unseen deletion";
      const panelOnly = scenario === "new ID on panel continuation";
      const addition = scenario === "new visible ID shown" || panelOnly;
      const stable = scenario === "valid known deletion";
      const tail = deferred<void>();
      const revalidation = deferred<void>();
      let changed = false;
      let deleted = false;
      const added = {
        ...workspaceComment(0, "added"),
        ...(panelOnly ? { commentId: "comment-020-new" } : {})
      };
      const firstVisible = workspaceComment(replacement ? 50 : 0);
      const lastVisible = workspaceComment(51);
      const target = replacement ? added : pending ? lastVisible : firstVisible;
      const tombstone = (item: ReturnType<typeof workspaceComment>) => ({
        ...item,
        body: null,
        tombstoned: true,
        tombstonedAt: item.createdAt,
        revision: 2
      });
      const original = Array.from({ length: 52 }, (_, index) => workspaceComment(index));
      const rows = () =>
        [...(changed && (replacement || addition) ? [added] : []), ...original].map((item) => {
          const initiallyVisible = [
            firstVisible.commentId,
            lastVisible.commentId,
            added.commentId
          ].includes(item.commentId);
          const externallyDeleted =
            changed && (replacement || pending) && item.commentId === firstVisible.commentId;
          return !initiallyVisible ||
            externallyDeleted ||
            (deleted && item.commentId === target.commentId)
            ? tombstone(item)
            : item;
        });
      const { fixture, shared, graphView } = await renderWorkspaceComments((fixture) => {
        fixture.listComments.mockImplementation(async ({ limit, cursor }) => {
          if (deleted && !cursor) await revalidation.promise;
          const matching = rows()
            .filter((item) => !cursor || item.commentId > cursor.commentId)
            .sort((left, right) => left.commentId.localeCompare(right.commentId));
          if (pending && !changed && cursor?.commentId === "comment-040") await tail.promise;
          const items = matching.slice(0, limit);
          const last = items.at(-1);
          return {
            items,
            nextCursor:
              last && matching.length > limit
                ? { commentId: last.commentId, createdAt: last.createdAt }
                : null
          };
        });
        fixture.tombstoneComment.mockImplementation(async ({ commentId }) => {
          expect(commentId).toBe(target.commentId);
          deleted = true;
          return tombstone(target);
        });
      });
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
      const loadPage = () =>
        act(async () => fireEvent.click(screen.getByTestId("comments-load-more")));
      try {
        const trigger = await screen.findByTestId("work-item-comments-trigger");
        fireEvent.click(trigger);
        await screen.findByTestId("comments-load-more");
        await loadPage();
        await loadPage();
        if (pending) expect(screen.queryByTestId("work-item-comments-count")).toBeNull();
        else expect(trigger.getAttribute("aria-label")).toBe("View 2 comments");
        if (panelOnly)
          await act(async () => fireEvent.click(screen.getByTestId("comments-refresh")));
        changed = true;
        if (panelOnly) {
          const before = fixture.listComments.mock.calls.length;
          await loadPage();
          expect(
            fixture.listComments.mock.calls.slice(before).map(([query]) => query.cursor?.commentId)
          ).toEqual(["comment-020"]);
          expect(screen.getByText(added.body)).toBeTruthy();
        } else if (pending) {
          await act(async () => {
            await shared.controller.refreshAuthoritative({ reason: "assignee_picker_refresh" });
          });
          await act(async () => tail.resolve());
        } else if (scenario !== "unseen deletion" && !stable) {
          await act(async () => fireEvent.click(screen.getByTestId("comments-refresh")));
        }
        expect(trigger.getAttribute("aria-label")).toBe("View 2 comments");
        if (scenario === "unseen deletion") {
          await act(async () => {
            await shared.controller.tombstoneComment({
              commentId: target.commentId,
              expectedRevision: 1
            });
          });
        } else {
          const row = screen
            .getAllByTestId("comments-item")
            .find((item) => within(item).queryByText(target.body));
          if (!row) throw new Error("Expected the comment to delete");
          await act(async () => fireEvent.click(within(row).getByTestId("comments-tombstone")));
        }
        expect(fixture.tombstoneComment).toHaveBeenCalledTimes(1);
        expect(rows().filter((item) => !item.tombstoned)).toHaveLength(after);
        expect(screen.queryByTestId("work-item-comments-count")?.textContent ?? null).toBe(
          stable ? "1" : null
        );
        expect(trigger.getAttribute("aria-label")).toBe(
          stable ? "View 1 comments" : "View comments"
        );
        await act(async () => revalidation.resolve());
        while (screen.queryByTestId("comments-load-more")) await loadPage();
        expect(screen.queryAllByTestId("comments-item-body")).toHaveLength(after);
        expect(screen.queryByTestId("work-item-comments-count")?.textContent ?? null).toBe(
          after ? String(after) : null
        );
        expect(trigger.getAttribute("aria-label")).toBe(
          after ? `View ${after} comments` : "Add comment"
        );
      } finally {
        tail.resolve();
        revalidation.resolve();
        confirm.mockRestore();
        graphView.unmount();
        shared.release();
      }
    });
  });
}
