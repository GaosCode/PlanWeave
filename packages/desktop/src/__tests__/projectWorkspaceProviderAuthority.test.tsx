// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceCanvasProjectionSignal } from "../shared/workspaceCanvasProjection";
import type { ProjectWorkspaceValue } from "../renderer/ProjectWorkspaceProvider";
import type { ProjectWorkspaceShellInput } from "../renderer/projectWorkspaceShell";
import { graph } from "./helpers/graphFixtures";
import { project, projectSnapshot } from "./helpers/desktopProjectFixtures";
import type { DesktopUiSettings } from "../renderer/types";
import { commentProjection, taskItem } from "./helpers/commentsPanelFixture";
import { deferred } from "./helpers/commentsComposerFixture";
import type { CommentListPage } from "@planweave-ai/collaboration-protocol/activity/comments";
import {
  bridges,
  endpointCatalogProbe,
  locator,
  ProviderHarness,
  workspaceSettings,
  cachedProjection,
  connectedWorkspaceStatus,
  installProviderHarness
} from "./helpers/projectWorkspaceProviderHarness";

import {
  registerProjectWorkspaceCommentCountTests,
  renderWorkspaceComments
} from "./helpers/projectWorkspaceProviderCommentCounts";

import { registerProjectWorkspaceHistoryTests } from "./helpers/projectWorkspaceProviderHistory";

installProviderHarness();

registerProjectWorkspaceHistoryTests();

registerProjectWorkspaceCommentCountTests();

it("publishes each task prompt conflict to the card and its originating canvas notification", async () => {
  const task = graph.tasks[0]!;
  const detail = (markdown: string) => ({
    ...task,
    promptMarkdown: markdown,
    graphVersion: markdown,
    promptHash: markdown
  });
  const conflict = {
    ok: false,
    diagnostics: [{ code: "graph_version_conflict", message: "Peer changed the prompt" }]
  };
  const update = vi
    .fn()
    .mockResolvedValueOnce(conflict)
    .mockResolvedValueOnce(conflict)
    .mockResolvedValue({ ok: true, diagnostics: [] });
  bridges.desktop.target.updateTaskPrompt = update;
  bridges.desktop.target.getTaskDetail = vi
    .fn()
    .mockResolvedValueOnce(detail("First peer body"))
    .mockResolvedValueOnce(detail("Next peer body"))
    .mockResolvedValue(detail("Draft"));
  bridges.desktop.target.getGraphViewModel = vi.fn().mockResolvedValue({
    ...graph,
    graphVersion: "Draft",
    tasks: [detail("Draft"), ...graph.tasks.slice(1)]
  });
  let current!: ProjectWorkspaceValue;
  render(
    <ProviderHarness
      initialSettings={{ ...workspaceSettings(), lastOpenedWorkspaceLocator: null }}
      onSettings={vi.fn()}
      onValue={(value) => {
        current = value;
      }}
      showGraph
    />
  );
  await act(async () => {
    await current.shell.loadProject(project, "canvas-main");
  });
  const input = await screen.findByRole("textbox", { name: `${task.taskId} prompt` });
  const notifications = () =>
    current.notifications.notificationItems.filter((item) => item.kind === "promptConflict");
  expect(notifications()).toHaveLength(0);
  fireEvent.change(input, { target: { value: "Draft" } });
  await act(async () => fireEvent.blur(input));
  expect(await screen.findByText("First peer body")).toBeTruthy();
  const [message] = notifications();
  expect(message?.id).toContain(JSON.stringify([project.rootPath, "canvas-main", task.taskId]));
  const confirm = () => fireEvent.click(screen.getByRole("button", { name: "Save Prompt" }));
  await act(async () => {
    confirm();
  });
  expect(await screen.findByText("Next peer body")).toBeTruthy();
  expect(screen.queryByText("First peer body")).toBeNull();
  expect(notifications().map((item) => item.id)).toEqual([message.id]);
  await act(async () => {
    confirm();
  });
  await waitFor(() => expect(screen.queryByText("Prompt not saved")).toBeNull());
  expect(notifications()).toHaveLength(0);
  expect((input as HTMLTextAreaElement).value).toBe("Draft");
  expect(update).toHaveBeenCalledTimes(3);
  expect(update.mock.calls.map((call) => call[3].basePromptHash)).toEqual([
    task.promptHash,
    "First peer body",
    "Next peer body"
  ]);
});

describe("ProjectWorkspaceProvider comment recovery", () => {
  it.each([
    { from: 1, to: 0, scenario: "first refresh" },
    { from: 0, to: 1, scenario: "first refresh" },
    { from: 1, to: 0, scenario: "comment read retry" },
    { from: 0, to: 1, scenario: "comment read retry" },
    { from: 1, to: 0, scenario: "list-only 503" },
    { from: 0, to: 1, scenario: "list-only 503" },
    { from: 1, to: 0, scenario: "healthy manual refresh" },
    { from: 0, to: 1, scenario: "healthy manual refresh" },
    { from: 1, to: 1, scenario: "concurrent confirmation" },
    { from: 1, to: 0, scenario: "observer page covers recovery" },
    { from: 1, to: 1, scenario: "later invalidation needs recovery" }
  ])("updates the open panel and graph badge from $from to $to: $scenario", async ({
    from,
    to,
    scenario
  }) => {
    const { fixture, shared, graphView, scope } = await renderWorkspaceComments((fixture) => {
      fixture.listComments.mockResolvedValue({
        items: from ? [commentProjection("comment-1", "Before recovery")] : [],
        nextCursor: null
      });
    });
    try {
      fireEvent.click(await screen.findByTestId("work-item-comments-trigger"));
      const panelCount = () => screen.queryAllByTestId("comments-item-body").length;
      const badgeCount = () =>
        Number(screen.queryByTestId("work-item-comments-count")?.textContent ?? 0);
      await waitFor(() => {
        expect(fixture.listComments).toHaveBeenCalledTimes(2);
        expect(panelCount()).toBe(from);
        expect(badgeCount()).toBe(from);
      });
      const members = vi.mocked(fixture.api.listCollaborationMembers);
      const unavailable = {
        kind: "offline",
        code: "members_unavailable",
        message: "Members unavailable",
        httpStatus: 503,
        retryable: true
      };
      const listOnlyFailure = scenario === "list-only 503";
      const readySession = listOnlyFailure || scenario === "healthy manual refresh";
      const composer = screen.getByTestId("comments-body-input");
      const draft = "Draft during comment refresh";
      if (readySession) {
        fireEvent.change(composer, { target: { value: draft } });
      } else {
        members.mockRejectedValueOnce(unavailable);
        await act(async () => {
          await shared.controller.refreshAuthoritative();
        });
        expect(shared.controller.getSnapshot().syncPhase).toBe("error");
      }
      members.mockClear();
      vi.mocked(fixture.api.listCollaborationAssignments).mockClear();
      vi.mocked(fixture.api.listCollaborationActivity).mockClear();
      if (listOnlyFailure) {
        fixture.listComments.mockClear().mockRejectedValueOnce({
          ...unavailable,
          code: "comments_unavailable",
          message: "Comments unavailable"
        });
        await act(async () => fireEvent.click(screen.getByTestId("comments-refresh")));
        expect(fixture.listComments).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId("comments-error").textContent).toContain("comments_unavailable");
        expect(panelCount()).toBe(from);
        expect(badgeCount()).toBe(from);
      }
      if (readySession) {
        expect(shared.controller.getSnapshot().syncPhase).toBe("ready");
        expect((await fixture.api.getCollaborationStatus()).session.phase).toBe("connected");
        expect(screen.getByDisplayValue(draft)).toBe(composer);
      }
      const currentComment = commentProjection("comment-2", "After recovery");
      const currentPage = { items: to ? [currentComment] : [], nextCursor: null };
      fixture.listComments.mockClear().mockResolvedValue(currentPage);
      if (scenario === "comment read retry") {
        fixture.listComments.mockRejectedValueOnce({
          ...unavailable,
          code: "comments_unavailable"
        });
        await act(async () => fireEvent.click(screen.getByTestId("comments-refresh")));
        expect(shared.controller.getSnapshot().syncPhase).toBe("ready");
        expect(screen.getByRole("alert").textContent).toContain("comments_unavailable");
        expect(panelCount()).toBe(from);
        expect(badgeCount()).toBe(from);
        expect(fixture.listComments).toHaveBeenCalledTimes(1);
        fixture.listComments.mockClear();
      }
      const observer = scenario === "observer page covers recovery";
      const laterInvalidation = scenario === "later invalidation needs recovery";
      const confirmation = scenario === "concurrent confirmation";
      const oldPage =
        observer || laterInvalidation || confirmation ? deferred<CommentListPage>() : null;
      if (oldPage) {
        fixture.listComments.mockReturnValueOnce(oldPage.promise);
      }
      await act(async () => fireEvent.click(screen.getByTestId("comments-refresh")));
      if (confirmation) {
        expect(fixture.listComments).toHaveBeenCalledTimes(1);
        fixture.createComment.mockResolvedValueOnce(currentComment);
        await act(async () => {
          await shared.controller.createComment({ workItem: taskItem, body: currentComment.body });
        });
        expect(badgeCount()).toBe(2);
      }
      if (observer || laterInvalidation) {
        expect(fixture.listComments).toHaveBeenCalledTimes(1);
        fixture.listComments.mockResolvedValueOnce({ items: [], nextCursor: null });
        await act(async () =>
          fixture.emitObserver({
            type: "human.observer.event",
            profileId: scope.profileId,
            projectId: scope.projectId,
            event: {
              type: "human.observer.event",
              protocolVersion: 1,
              cursor: 1,
              previousCursor: 0,
              kind: "comment",
              workItem: taskItem,
              occurredAt: "2030-01-01T00:00:03.000Z"
            }
          })
        );
        expect(shared.controller.getSnapshot().observerCursor).toBe(1);
        expect(badgeCount()).toBe(0);
        expect(panelCount()).toBe(1);
      }
      const windowPage = laterInvalidation ? deferred<CommentListPage>() : null;
      let windowRefresh: Promise<unknown> | undefined;
      if (windowPage) {
        fixture.listComments.mockReturnValueOnce(windowPage.promise);
        await act(async () => {
          windowRefresh = shared.controller.refreshAuthoritative({
            reason: "observer_cursor_window"
          });
        });
        expect(fixture.listComments).toHaveBeenCalledTimes(3);
      }
      if (observer) {
        fixture.listComments.mockRejectedValue({ ...unavailable, code: "redundant_comments_read" });
      }
      if (oldPage) {
        await act(async () => {
          oldPage.resolve({
            items: [commentProjection("comment-1", "Before recovery")],
            nextCursor: null
          });
        });
      }
      if (windowPage) {
        expect(panelCount()).toBe(1);
        expect(badgeCount()).toBe(1);
        await act(async () => {
          windowPage.resolve({ items: [], nextCursor: null });
          await windowRefresh;
        });
      }
      expect(shared.controller.getSnapshot().syncPhase).toBe("ready");
      expect(members).toHaveBeenCalledTimes(readySession ? 0 : laterInvalidation ? 2 : 1);
      expect(panelCount()).toBe(to);
      if (to)
        expect(screen.getByTestId("comments-item-body").textContent).toBe(currentComment.body);
      expect(badgeCount()).toBe(to);
      expect(screen.getByTestId("work-item-comments-trigger").getAttribute("aria-label")).toBe(
        to ? `View ${to} comments` : "Add comment"
      );
      expect(screen.queryByRole("alert")).toBeNull();
      if (readySession) {
        expect((await fixture.api.getCollaborationStatus()).session.phase).toBe("connected");
        expect(screen.getByDisplayValue(draft)).toBe(composer);
        expect(fixture.api.listCollaborationAssignments).not.toHaveBeenCalled();
        expect(fixture.api.listCollaborationActivity).not.toHaveBeenCalled();
        expect(shared.controller.getSnapshot().observerCursor).toBe(0);
      }
      const expectedReads = laterInvalidation ? 4 : oldPage ? 2 : 1;
      expect(fixture.listComments.mock.calls).toEqual(
        Array.from({ length: expectedReads }, () => [
          expect.objectContaining({ operationScope: scope, workItem: taskItem, limit: 50 })
        ])
      );
      if (scenario === "comment read retry") {
        fixture.listComments.mockClear();
        await act(async () => fireEvent.click(screen.getByTestId("comments-refresh")));
        expect(fixture.listComments).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ operationScope: scope, workItem: taskItem, limit: 50 })
        );
        expect(members).toHaveBeenCalledTimes(1);
      }
    } finally {
      graphView.unmount();
      shared.release();
    }
  });
});

describe("ProjectWorkspaceProvider startup authority", () => {
  it.each([
    null,
    "unrelated_operation_failure"
  ])("retires only its own Canvas error and preserves %s", async (unrelatedError) => {
    bridges.collaboration.target.openWorkspaceCanvasSession = vi.fn(async (requested) => {
      if (requested.canvasId === locator.canvasId) throw new Error("current_canvas_failure");
      return {
        locator: requested,
        status: "accepted",
        authorityMode: "offline_cache_readonly",
        readOnly: true,
        cachedAt: "2026-08-22T00:00:00.000Z",
        conflict: null,
        rejectCode: null,
        replica: { ...cachedProjection(), canvasId: requested.canvasId }
      };
    });
    let error: string | null = null;
    const onError: ProjectWorkspaceShellInput["setError"] = (update) => {
      error = typeof update === "function" ? update(error) : update;
    };
    let current: ProjectWorkspaceValue | null = null;
    render(
      <ProviderHarness
        initialSettings={workspaceSettings()}
        onError={onError}
        onSettings={vi.fn()}
        onValue={(value) => {
          current = value;
        }}
      />
    );
    await waitFor(() => expect(error).toBe("current_canvas_failure"));
    if (unrelatedError) error = unrelatedError;
    act(() => current!.shell.openWorkspaceCanvasLocator({ ...locator, canvasId: "canvas-next" }));
    await waitFor(() =>
      expect(current?.graphWorkspace.graph?.projectTitle).toBe("Cached Workspace")
    );
    expect(error).toBe(unrelatedError);
  });

  it.each([
    false,
    true
  ])("shows Task and Block comment entry points on a Workspace canvas without a Local selection (connected=%s)", async (connected) => {
    const replica = cachedProjection();
    const task = graph.tasks[0]!;
    const block = {
      ref: `${task.taskId}#B-001`,
      blockId: "B-001",
      type: "implementation" as const,
      title: "Implementation",
      status: "ready" as const,
      executor: null,
      requiredCapabilities: [],
      promptMissing: false,
      exceptionReason: null,
      dispatchable: false,
      remoteExecution: null
    };
    replica.content.tasks = [{ ...task, blocks: [block], blockPreview: [block] }];
    if (connected) {
      bridges.status.current = connectedWorkspaceStatus();
      bridges.collaboration.target.listCollaborationAuthorizedProjects = vi
        .fn()
        .mockResolvedValue({ items: [], nextCursor: null });
      bridges.collaboration.target.listCollaborationAuthorizedCanvases = vi.fn().mockResolvedValue({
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
      });
    }
    bridges.collaboration.target.openWorkspaceCanvasSession = vi.fn().mockResolvedValue({
      locator,
      status: "accepted",
      authorityMode: connected ? "server_authoritative" : "offline_cache_readonly",
      readOnly: !connected,
      cachedAt: "2026-08-22T00:00:00.000Z",
      conflict: null,
      rejectCode: null,
      replica
    });
    render(
      <ProviderHarness
        initialSettings={workspaceSettings()}
        onSettings={vi.fn()}
        onValue={vi.fn()}
        showGraph
      />
    );
    await screen.findByDisplayValue(task.title);
    const commentTriggers = screen.getAllByTestId("work-item-comments-trigger");
    expect(commentTriggers).toHaveLength(2);
    fireEvent.click(commentTriggers[0]!);
    await screen.findByTestId("work-item-comments-popover");
    expect(
      screen.getByTestId("work-item-collaboration-panel").getAttribute("data-work-item-kind")
    ).toBe("task");
    expect(bridges.desktop.target.getDesktopProjectSnapshot).not.toHaveBeenCalled();
  });

  it("keeps a persisted Workspace cache authoritative after the Local project list resolves", async () => {
    const replica = cachedProjection();
    bridges.collaboration.target.openWorkspaceCanvasSession = vi.fn().mockResolvedValue({
      locator,
      status: "accepted",
      authorityMode: "offline_cache_readonly",
      readOnly: true,
      cachedAt: "2026-08-22T00:00:00.000Z",
      conflict: null,
      rejectCode: null,
      replica
    });
    let current: ProjectWorkspaceValue | null = null;
    render(
      <ProviderHarness
        initialSettings={workspaceSettings()}
        onSettings={vi.fn()}
        onValue={(value) => {
          current = value;
        }}
      />
    );

    await waitFor(() =>
      expect(current?.graphWorkspace.graph?.projectTitle).toBe("Cached Workspace")
    );
    expect(current?.graphWorkspace.workspaceCanvasOffline).toBe(true);
    expect(current?.graphWorkspace.runtimeAvailability).toEqual({
      kind: "checking"
    });
    expect(bridges.desktop.target.listProjects).toHaveBeenCalled();
    expect(bridges.desktop.target.getDesktopProjectSnapshot).not.toHaveBeenCalled();
    expect(bridges.collaboration.target.openWorkspaceCanvasSession).toHaveBeenCalledWith(locator);
    expect(Reflect.has(bridges.collaboration.target, "submitWorkspaceCanvasCommand")).toBe(false);
  });

  it("keeps the remote identity and surfaces a missing-cache error without Local fallback", async () => {
    bridges.collaboration.target.openWorkspaceCanvasSession = vi
      .fn()
      .mockRejectedValue(new Error("workspace_canvas_offline_cache_unavailable"));
    const onError = vi.fn();
    let current: ProjectWorkspaceValue | null = null;
    let settings = workspaceSettings();
    render(
      <ProviderHarness
        initialSettings={settings}
        onError={onError}
        onSettings={(next) => {
          settings = next;
        }}
        onValue={(value) => {
          current = value;
        }}
      />
    );

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith("workspace_canvas_offline_cache_unavailable")
    );
    expect(settings.lastOpenedWorkspaceLocator).toEqual(locator);
    expect(current?.graphWorkspace.graph).toBeNull();
    expect(bridges.desktop.target.getDesktopProjectSnapshot).not.toHaveBeenCalled();
  });

  it("replaces the persisted Workspace authority when the user explicitly opens Local", async () => {
    bridges.collaboration.target.openWorkspaceCanvasSession = vi.fn().mockResolvedValue({
      locator,
      status: "accepted",
      authorityMode: "offline_cache_readonly",
      readOnly: true,
      cachedAt: "2026-08-22T00:00:00.000Z",
      conflict: null,
      rejectCode: null,
      replica: cachedProjection()
    });
    let current: ProjectWorkspaceValue | null = null;
    let settings = workspaceSettings();
    const onSettings = (next: DesktopUiSettings) => {
      settings = next;
    };
    const mounted = render(
      <ProviderHarness
        initialSettings={settings}
        onSettings={onSettings}
        onValue={(value) => {
          current = value;
        }}
      />
    );
    await waitFor(() => expect(current?.graphWorkspace.workspaceCanvasOffline).toBe(true));

    await act(async () => {
      await current?.shell.loadProject(project, "canvas-main");
    });
    await waitFor(() => expect(settings.lastOpenedWorkspaceLocator).toBeNull());
    expect(bridges.desktop.target.getDesktopProjectSnapshot).toHaveBeenCalled();

    mounted.unmount();
    vi.mocked(bridges.desktop.target.getDesktopProjectSnapshot).mockClear();
    vi.mocked(bridges.collaboration.target.openWorkspaceCanvasSession).mockClear();
    render(
      <ProviderHarness
        initialSettings={settings}
        onSettings={onSettings}
        onValue={(value) => {
          current = value;
        }}
      />
    );
    await waitFor(() =>
      expect(bridges.desktop.target.getDesktopProjectSnapshot).toHaveBeenCalled()
    );
    expect(bridges.collaboration.target.openWorkspaceCanvasSession).not.toHaveBeenCalled();
  });

  it("drops a revoked cached locator after reconnect authorization completes", async () => {
    bridges.collaboration.target.openWorkspaceCanvasSession = vi.fn().mockResolvedValue({
      locator,
      status: "accepted",
      authorityMode: "offline_cache_readonly",
      readOnly: true,
      cachedAt: "2026-08-22T00:00:00.000Z",
      conflict: null,
      rejectCode: null,
      replica: cachedProjection()
    });
    bridges.collaboration.target.listCollaborationAuthorizedProjects = vi
      .fn()
      .mockResolvedValue({ items: [], nextCursor: null });
    bridges.collaboration.target.listCollaborationAuthorizedCanvases = vi
      .fn()
      .mockResolvedValue({ items: [], nextCursor: null });
    let current: ProjectWorkspaceValue | null = null;
    let settings = workspaceSettings();
    const props = {
      initialSettings: settings,
      onSettings: (next: DesktopUiSettings) => {
        settings = next;
      },
      onValue: (value: ProjectWorkspaceValue) => {
        current = value;
      }
    };
    const mounted = render(<ProviderHarness {...props} />);
    await waitFor(() => expect(current?.graphWorkspace.workspaceCanvasOffline).toBe(true));

    bridges.status.current = connectedWorkspaceStatus();
    mounted.rerender(<ProviderHarness {...props} />);

    await waitFor(() => expect(settings.lastOpenedWorkspaceLocator).toBeNull());
    await waitFor(() => expect(current?.graphWorkspace.graph).toBeNull());
    expect(bridges.desktop.target.getDesktopProjectSnapshot).not.toHaveBeenCalled();
  });

  it("keeps normal Local startup when no Workspace authority is persisted", async () => {
    let current: ProjectWorkspaceValue | null = null;
    render(
      <ProviderHarness
        initialSettings={{
          ...workspaceSettings(),
          lastOpenedWorkspaceLocator: null
        }}
        onSettings={vi.fn()}
        onValue={(value) => {
          current = value;
        }}
      />
    );

    await waitFor(() =>
      expect(bridges.desktop.target.getDesktopProjectSnapshot).toHaveBeenCalled()
    );
    await waitFor(() => expect(current?.shell.selectedProject?.projectId).toBe(project.projectId));
    expect(Reflect.has(bridges.collaboration.target, "openWorkspaceCanvasSession")).toBe(false);
  });

  it("loads the Local canvas endpoint catalog with the graph authority project id", async () => {
    bridges.desktop.target.getDesktopProjectSnapshot = vi.fn().mockResolvedValue(
      projectSnapshot({
        graph: { ...projectSnapshot().graph, projectId: "authority-project-1" }
      })
    );

    render(
      <ProviderHarness
        initialSettings={{ ...workspaceSettings(), lastOpenedWorkspaceLocator: null }}
        onSettings={vi.fn()}
        onValue={vi.fn()}
      />
    );

    await waitFor(() =>
      expect(endpointCatalogProbe.input).toMatchObject({
        locator: { projectId: "authority-project-1", canvasId: "canvas-main" },
        enabled: true,
        operatorProfileId: "profile-remote-owner",
        fleetCatalogBlockedCode: null
      })
    );
  });

  it("refreshes the Server-authorized canvas catalog with the Local project catalog", async () => {
    bridges.status.current = connectedWorkspaceStatus();
    bridges.collaboration.target.listCollaborationAuthorizedProjects = vi
      .fn()
      .mockResolvedValue({ items: [], nextCursor: null });
    bridges.collaboration.target.listCollaborationAuthorizedCanvases = vi
      .fn()
      .mockResolvedValue({ items: [], nextCursor: null });
    let current: ProjectWorkspaceValue | null = null;
    render(
      <ProviderHarness
        initialSettings={{ ...workspaceSettings(), lastOpenedWorkspaceLocator: null }}
        onSettings={vi.fn()}
        onValue={(value) => {
          current = value;
        }}
      />
    );

    await waitFor(() =>
      expect(
        bridges.collaboration.target.listCollaborationAuthorizedCanvases
      ).toHaveBeenCalledOnce()
    );
    vi.mocked(bridges.desktop.target.listProjects).mockClear();
    vi.mocked(bridges.collaboration.target.listCollaborationAuthorizedProjects).mockClear();
    vi.mocked(bridges.collaboration.target.listCollaborationAuthorizedCanvases).mockClear();

    await act(async () => {
      await current?.projectSidebar.handleRefreshProjects();
    });

    expect(bridges.desktop.target.listProjects).toHaveBeenCalledOnce();
    expect(bridges.collaboration.target.listCollaborationAuthorizedProjects).toHaveBeenCalledOnce();
    expect(bridges.collaboration.target.listCollaborationAuthorizedCanvases).toHaveBeenCalledOnce();
  });
});

describe("Workspace runtime exception notifications", () => {
  it.each([
    "blocked",
    "diverged"
  ] as const)("shows %s from the real Workspace authority and isolates remote switching while retiring late projections after Local opens", async (exceptionStatus) => {
    const replica = cachedProjection();
    const task = graph.tasks[0];
    const block = {
      ref: `${task.taskId}#B-001`,
      blockId: "B-001",
      type: "implementation" as const,
      title: "Implementation",
      status: "ready" as const,
      executor: null,
      requiredCapabilities: [],
      promptMissing: false,
      exceptionReason: null,
      dispatchable: false,
      remoteExecution: null
    };
    replica.content.tasks = [{ ...task, blocks: [block], blockPreview: [block] }];
    const runtimeStatus = {
      schemaVersion: "canvas-runtime-status/v2" as const,
      scope: {
        workspaceId: locator.workspaceId,
        projectId: locator.projectId,
        canvasId: locator.canvasId
      },
      packageFingerprint: replica.content.packageFingerprint,
      capturedAt: "2026-08-22T00:00:00.000Z",
      tasks: [{ taskId: task.taskId, status: "ready" as const, openFeedbackCount: 0 }],
      blocks: [
        {
          ref: block.ref,
          status: exceptionStatus,
          completionReason: null,
          blockedReason: exceptionStatus === "blocked" ? "remote blocked" : null,
          divergenceReason: exceptionStatus === "diverged" ? "remote diverged" : null,
          dispatchable: false
        }
      ]
    };
    const projection = {
      locator,
      status: "accepted" as const,
      authorityMode: "server_authoritative" as const,
      readOnly: false,
      cachedAt: null,
      conflict: null,
      rejectCode: null,
      replica,
      initialRuntimeAvailability: {
        schemaVersion: "canvas-runtime-view/v2" as const,
        authority: {
          revision: 1,
          sourceRevision: "source-1",
          graphFingerprint: replica.content.packageFingerprint
        },
        state: { kind: "initialized" as const, runtimeRevision: 1, status: runtimeStatus },
        execution: {
          schemaVersion: "canvas-runtime-availability/v1" as const,
          kind: "available" as const,
          status: runtimeStatus,
          sourceRevision: "source-1",
          graphFingerprint: replica.content.packageFingerprint
        }
      }
    };
    bridges.status.current = connectedWorkspaceStatus();
    bridges.collaboration.target.listCollaborationAuthorizedProjects = vi
      .fn()
      .mockResolvedValue({ items: [], nextCursor: null });
    bridges.collaboration.target.listCollaborationAuthorizedCanvases = vi
      .fn()
      .mockResolvedValue({ items: [{ registry: runtimeStatus.scope }], nextCursor: null });
    bridges.collaboration.target.openWorkspaceCanvasSession = vi.fn().mockResolvedValue(projection);
    let lateSignal: ((signal: WorkspaceCanvasProjectionSignal) => void) | null = null;
    bridges.collaboration.target.onWorkspaceCanvasProjectionSignal = vi.fn((listener) => {
      lateSignal = listener;
      return () => undefined;
    });
    let current: ProjectWorkspaceValue | null = null;
    let settings = workspaceSettings();
    const onValue = (value: ProjectWorkspaceValue) => {
      current = value;
    };
    const onSettings = (value: DesktopUiSettings) => {
      settings = value;
    };
    const mount = () =>
      render(
        <ProviderHarness initialSettings={settings} onSettings={onSettings} onValue={onValue} />
      );
    const mounted = mount();
    await waitFor(() => expect(current?.graphWorkspace.graph?.tasks[0].exceptions).toHaveLength(1));
    expect(current?.notifications.notificationItems).toHaveLength(1);
    const notification = current!.notifications.notificationItems[0];
    expect(notification.read).toBe(false);
    expect(notification.navigationIntent).toEqual({
      kind: "task-workspace",
      target: {
        authority: "workspace",
        connectionProfileId: locator.connectionProfileId,
        workspaceId: locator.workspaceId,
        projectId: locator.projectId,
        canvasId: locator.canvasId,
        taskId: task.taskId,
        blockRef: block.ref
      }
    });
    act(() => current!.notifications.onMarkNotificationRead(notification.id));
    expect(current!.notifications.notificationItems.filter((item) => !item.read)).toHaveLength(0);
    const otherLocator = { ...locator, canvasId: "canvas-other" };
    const otherStatus = {
      ...runtimeStatus,
      scope: { ...runtimeStatus.scope, canvasId: otherLocator.canvasId }
    };
    const otherProjection = {
      ...projection,
      locator: otherLocator,
      replica: { ...replica, canvasId: otherLocator.canvasId },
      initialRuntimeAvailability: {
        ...projection.initialRuntimeAvailability,
        state: { ...projection.initialRuntimeAvailability.state, status: otherStatus },
        execution: { ...projection.initialRuntimeAvailability.execution, status: otherStatus }
      }
    };
    bridges.collaboration.target.openWorkspaceCanvasSession = vi
      .fn()
      .mockImplementation((opened) =>
        Promise.resolve(opened.canvasId === otherLocator.canvasId ? otherProjection : projection)
      );
    const retiredSignal = lateSignal;
    act(() => current!.shell.openWorkspaceCanvasLocator(otherLocator));
    await waitFor(() => expect(current?.notifications.notificationItems[0]?.read).toBe(false));
    const otherId = current!.notifications.notificationItems[0].id;
    expect(otherId).not.toBe(notification.id);
    act(() => retiredSignal?.({ type: "workspace.canvas.projection", projection }));
    expect(current!.notifications.notificationItems[0].id).toBe(otherId);
    expect(current!.notifications.notificationItems[0].navigationIntent).toMatchObject({
      target: { canvasId: otherLocator.canvasId }
    });
    act(() => current!.shell.openWorkspaceCanvasLocator(locator));
    await waitFor(() => expect(current?.notifications.notificationItems[0]?.read).toBe(true));
    mounted.unmount();
    const restored = mount();
    await waitFor(() => expect(current?.notifications.notificationItems[0]?.read).toBe(true));
    await act(async () => {
      await current!.shell.loadProject(project, "canvas-main");
    });
    await waitFor(() => expect(settings.lastOpenedWorkspaceLocator).toBeNull());
    act(() => lateSignal?.({ type: "workspace.canvas.projection", projection }));
    expect(current!.notifications.notificationItems).toHaveLength(0);
    expect(current!.graphWorkspace.graph?.projectId).toBe(projectSnapshot().graph.projectId);
    restored.unmount();
  });
});
