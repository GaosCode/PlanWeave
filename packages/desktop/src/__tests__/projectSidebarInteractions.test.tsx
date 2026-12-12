/* @vitest-environment jsdom */

import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "../renderer/i18n";
import { AnimatedTreeRegion } from "../renderer/sidebar/AnimatedTreeRegion";
import { ProjectSidebar } from "../renderer/sidebar/ProjectSidebar";
import { orderProjectsByPinnedIds } from "../renderer/settings";
import type { DesktopGraphViewModel, DesktopProjectSummary } from "@planweave-ai/runtime";
import type { CanvasAccessRecord } from "@planweave-ai/collaboration-protocol/access/project";
import type { WorkspaceCanvasProjection } from "../shared/workspaceCanvasProjection";
import { WorkspaceCanvasCatalog } from "../renderer/sidebar/WorkspaceCanvasCatalog";
import { sidebarRenameScenarios, type RenameBridgeState } from "./helpers/sidebarRenameScenarios";
import { sidebarRenameNavigationScenarios } from "./helpers/sidebarRenameNavigationScenarios";
import { sidebarManagedRenameCanvasScenarios } from "./helpers/sidebarManagedRenameCanvasScenarios";
import { sidebarManagedRenameRefreshScenarios } from "./helpers/sidebarManagedRenameRefreshScenarios";
import { sidebarManagedRenamePinScenarios } from "./helpers/sidebarManagedRenamePinScenarios";
import { sidebarManagedRenameIdentityScenarios } from "./helpers/sidebarManagedRenameIdentityScenarios";
import { cleanupRendererTestEnvironment } from "./helpers/rendererTestEnvironment";

const renameBridge = vi.hoisted<RenameBridgeState>(() => ({ api: null }));
vi.mock("../renderer/bridge", async () => ({
  ...(await vi.importActual<typeof import("../renderer/bridge")>("../renderer/bridge")),
  get bridge() {
    return renameBridge.api;
  }
}));

afterEach(cleanupRendererTestEnvironment);

function replaceNavigatorForTest(value: {
  language?: string;
  platform?: string;
  userAgent?: string;
}): () => void {
  const originalNavigator = globalThis.navigator;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value
  });
  return () => {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: originalNavigator
    });
  };
}

describe("desktop renderer component interactions", () => {
  it("shows Workspace canvas names and expands the active canvas tasks with the local tree pattern", async () => {
    const project: DesktopProjectSummary = {
      projectId: "local-project-1",
      name: "tiny-notes-agent-board",
      createdAt: "2026-05-23T00:00:00.000Z",
      rootPath: "/tmp/tiny-notes-agent-board",
      workspaceRoot: "/tmp/tiny-notes-agent-board",
      activeCanvasId: "default",
      taskCanvases: [
        {
          canvasId: "default",
          name: "Tiny Notes Agent Board",
          taskCount: 1,
          diagnostics: [],
          createdAt: "2026-08-23T00:00:00.000Z",
          updatedAt: "2026-08-23T00:00:00.000Z"
        }
      ]
    };
    const remoteCanvas = {
      schemaVersion: "project-access/v1",
      registry: {
        projectRegistryId: "project-registry-1",
        canvasRegistryId: "canvas-registry-1",
        workspaceId: "workspace-1",
        projectId: "workspace-project-1",
        canvasId: "default"
      },
      visibility: "shared",
      acl: { revision: 1, updatedAt: "2026-08-23T00:00:00.000Z" },
      owner: "human-1",
      publishSource: {
        localProjectId: project.projectId,
        localCanvasId: "default"
      },
      updatedAt: "2026-08-23T00:00:00.000Z"
    } as CanvasAccessRecord;
    const workspaceProjection = {
      locator: {
        kind: "workspace",
        connectionProfileId: "profile-1",
        workspaceId: "workspace-1",
        projectId: "workspace-project-1",
        canvasId: "default"
      },
      status: "accepted",
      authorityMode: "server_authoritative",
      readOnly: false,
      cachedAt: null,
      conflict: null,
      rejectCode: null,
      initialRuntimeAvailability: null,
      replica: {
        authorityId: "workspace:workspace-1:workspace-project-1:default",
        bindingKind: "remote",
        workspaceId: "workspace-1",
        projectId: "workspace-project-1",
        canvasId: "default",
        revision: 4,
        contentDigest: "a".repeat(64),
        canEdit: true,
        optimisticOperationIds: [],
        rejections: [],
        content: {
          projectTitle: "Tiny Notes Agent Board",
          graphVersion: "1",
          packageFingerprint: `pkg-${"b".repeat(64)}`,
          tasks: [
            {
              taskId: "T-001",
              title: "Create JavaScript",
              status: "ready",
              executor: null,
              executorLabel: "inherit",
              promptMarkdown: "# Create JavaScript",
              promptMissing: false,
              promptPreview: "Create JavaScript",
              sharedResources: [],
              blocks: [],
              blockPreview: [],
              hiddenBlockRefs: [],
              overflowBlockCount: 0,
              exceptions: []
            }
          ],
          edges: [],
          sharedResourceGroups: [],
          diagnostics: [],
          layout: {
            version: "desktop-layout/v1",
            projectId: "workspace-project-1",
            nodes: [],
            updatedAt: "2026-08-23T00:00:00.000Z"
          },
          blockDependenciesByRef: {},
          taskOpenFeedbackCountByTaskId: {},
          blockPromptMarkdownByRef: {}
        }
      }
    } satisfies WorkspaceCanvasProjection;
    const onTaskSelect = vi.fn();

    render(
      <WorkspaceCanvasCatalog
        canvases={[remoteCanvas]}
        localProjects={[project]}
        selectedCanvas={remoteCanvas.registry}
        selectedTaskId={null}
        workspaceCanvasReplica={workspaceProjection.replica}
        onTaskSelect={onTaskSelect}
        t={createTranslator("zh-CN")}
      />
    );

    expect(screen.getByRole("button", { name: "tiny-notes-agent-board" })).toBeVisible();
    expect(screen.getByRole("button", { name: /Tiny Notes Agent Board\s*1/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: "default" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Create JavaScript\s*T-001/ })).toBeVisible();

    await userEvent.click(screen.getByRole("button", { name: /Create JavaScript\s*T-001/ }));
    expect(onTaskSelect).toHaveBeenCalledWith("T-001");

    await userEvent.click(screen.getByRole("button", { name: "收起任务画布" }));
    expect(
      screen.queryByRole("button", { name: /Create JavaScript\s*T-001/ })
    ).not.toBeInTheDocument();
  });

  it("groups Workspace canvases inside the project area instead of a standalone remote section", async () => {
    class ResizeObserverMock {
      disconnect = vi.fn();
      observe = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverMock);
    const remoteCanvas = {
      schemaVersion: "project-access/v1",
      registry: {
        projectRegistryId: "project-registry-1",
        canvasRegistryId: "canvas-registry-1",
        workspaceId: "workspace-1",
        projectId: "project-a",
        canvasId: "canvas-alpha"
      },
      visibility: "shared",
      acl: { revision: 1, updatedAt: "2030-01-01T00:00:00.000Z" },
      owner: "human-1",
      updatedAt: "2030-01-01T00:00:00.000Z"
    } as CanvasAccessRecord;
    const otherProjectCanvas = {
      ...remoteCanvas,
      registry: {
        ...remoteCanvas.registry,
        projectRegistryId: "project-registry-2",
        canvasRegistryId: "canvas-registry-2",
        projectId: "project-b"
      }
    } as CanvasAccessRecord;
    const onRemoteCanvasSelect = vi.fn();
    const handleTaskPanelSelect = vi.fn();

    render(
      <ProjectSidebar
        activeView="graph"
        collapsed={false}
        expandedProjectId={null}
        graph={null}
        handleDeleteProject={vi.fn().mockResolvedValue(undefined)}
        handleDeleteTaskCanvas={vi.fn().mockResolvedValue(undefined)}
        handleDuplicateTaskCanvas={vi.fn().mockResolvedValue(undefined)}
        handleDeleteTaskNode={vi.fn().mockResolvedValue(undefined)}
        handleOpenProject={vi.fn().mockResolvedValue(undefined)}
        handleProjectNewGraph={vi.fn().mockResolvedValue(undefined)}
        handleRefreshProjects={vi.fn().mockResolvedValue(undefined)}
        handleRenameTaskCanvas={vi.fn().mockResolvedValue({ status: "saved" })}
        handleRevealProject={vi.fn().mockResolvedValue(undefined)}
        handleTaskPanelSelect={handleTaskPanelSelect}
        loadProject={vi.fn().mockResolvedValue(undefined)}
        notificationItems={[]}
        onRemoteCanvasSelect={onRemoteCanvasSelect}
        onToggleSidebar={vi.fn()}
        onTogglePinnedProject={vi.fn()}
        pinnedProjectIds={new Set()}
        projectRefreshing={false}
        projects={[]}
        remoteCanvases={[remoteCanvas, otherProjectCanvas]}
        resetLayout={vi.fn().mockResolvedValue(undefined)}
        selectedProject={null}
        selectedCanvasId={null}
        selectedWorkspaceCanvas={{ projectId: "project-a", canvasId: "canvas-alpha" }}
        selectedTaskPanelId={null}
        setActiveView={vi.fn()}
        t={createTranslator("zh-CN")}
      />
    );

    expect(screen.queryByTestId("remote-canvas-catalog")).not.toBeInTheDocument();
    expect(screen.getByTestId("workspace-canvas-catalog")).toBeVisible();
    expect(screen.getByText("Workspace 画布")).toBeVisible();
    const projectRow = screen.getByRole("button", { name: "project-a" });
    expect(projectRow).toBeVisible();
    expect(projectRow).toHaveAttribute("aria-expanded", "true");
    expect(projectRow.querySelector('[data-slot="badge"]')).toHaveTextContent("1");
    expect(screen.getAllByRole("button", { name: "canvas-alpha" })).toHaveLength(2);
    expect(screen.getAllByRole("button", { name: "canvas-alpha" })[0]).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(screen.getAllByRole("button", { name: "canvas-alpha" })[1]).not.toHaveAttribute(
      "aria-current"
    );

    await userEvent.click(screen.getAllByRole("button", { name: "canvas-alpha" })[0]);
    expect(handleTaskPanelSelect).toHaveBeenCalledWith(null);
    expect(onRemoteCanvasSelect).toHaveBeenCalledWith(remoteCanvas);

    await userEvent.click(projectRow);
    expect(projectRow).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps sidebar tree labels visible while right-side controls collapse rows", async () => {
    class ResizeObserverMock {
      disconnect = vi.fn();
      observe = vi.fn();
      unobserve = vi.fn();
    }
    vi.stubGlobal("ResizeObserver", ResizeObserverMock);
    const project: DesktopProjectSummary = {
      projectId: "P-001",
      name: "frontend-example",
      createdAt: "2026-05-23T00:00:00.000Z",
      rootPath: "/tmp/frontend-example",
      workspaceRoot: "/tmp/frontend-example",
      activeCanvasId: "default",
      taskCanvases: [
        {
          canvasId: "default",
          name: "frontend-example",
          taskCount: 2,
          diagnostics: [],
          createdAt: "2026-05-22T00:00:00.000Z",
          updatedAt: "2026-05-22T00:00:00.000Z"
        }
      ]
    };
    const graph: DesktopGraphViewModel = {
      projectId: project.projectId,
      projectTitle: project.name,
      graphVersion: "pgv-test",
      packageFingerprint: "pkg-test",
      executorOptions: ["manual"],
      tasks: [
        {
          taskId: "T-TASK",
          title: "新",
          status: "ready",
          executor: null,
          executorLabel: "inherit",
          promptMarkdown: "# 新 Task",
          promptPreview: "新 Task",
          sharedResources: [],
          blocks: [],
          blockPreview: [],
          hiddenBlockRefs: [],
          overflowBlockCount: 0,
          exceptions: []
        },
        {
          taskId: "T-002",
          title: "新 Task",
          status: "ready",
          executor: null,
          executorLabel: "inherit",
          promptMarkdown: "# 新 Task",
          promptPreview: "新 Task",
          sharedResources: [],
          blocks: [],
          blockPreview: [],
          hiddenBlockRefs: [],
          overflowBlockCount: 0,
          exceptions: []
        }
      ],
      edges: [],
      sharedResourceGroups: [],
      diagnostics: [],
      dirtyPromptRefs: []
    };

    vi.useFakeTimers();
    const { container } = render(
      <ProjectSidebar
        activeView="graph"
        collapsed={false}
        expandedProjectId={project.projectId}
        graph={graph}
        handleDeleteProject={vi.fn().mockResolvedValue(undefined)}
        handleDeleteTaskCanvas={vi.fn().mockResolvedValue(undefined)}
        handleDuplicateTaskCanvas={vi.fn().mockResolvedValue(undefined)}
        handleDeleteTaskNode={vi.fn().mockResolvedValue(undefined)}
        handleOpenProject={vi.fn().mockResolvedValue(undefined)}
        handleProjectNewGraph={vi.fn().mockResolvedValue(undefined)}
        handleRefreshProjects={vi.fn().mockResolvedValue(undefined)}
        handleRenameTaskCanvas={vi.fn().mockResolvedValue({ status: "saved" })}
        handleRevealProject={vi.fn().mockResolvedValue(undefined)}
        handleTaskPanelSelect={vi.fn()}
        loadProject={vi.fn().mockResolvedValue(undefined)}
        notificationItems={[]}
        onToggleSidebar={vi.fn()}
        onTogglePinnedProject={vi.fn()}
        pinnedProjectIds={new Set()}
        projectRefreshing={false}
        projects={[project]}
        resetLayout={vi.fn().mockResolvedValue(undefined)}
        selectedProject={project}
        selectedCanvasId={null}
        selectedTaskPanelId={null}
        setActiveView={vi.fn()}
        t={createTranslator("zh-CN")}
      />
    );

    expect(container.querySelector(".app-drag-region")).toHaveClass("border-b", "border-border/80");
    expect(screen.getByRole("button", { name: "frontend-example" })).toBeVisible();
    expect(screen.getByRole("button", { name: /frontend-example\s*2/ })).toBeVisible();
    expect(screen.getByRole("button", { name: "收起任务画布" })).toBeVisible();
    expect(screen.getByRole("button", { name: /新\s*T-TASK/ })).toBeVisible();
    expect(screen.getByRole("button", { name: /新 Task\s*T-002/ })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "收起任务画布" }));

    expect(screen.getByRole("button", { name: "展开任务画布" })).toHaveAttribute(
      "aria-expanded",
      "false"
    );
    expect(screen.queryByRole("button", { name: /新\s*T-TASK/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /新 Task\s*T-002/ })).not.toBeInTheDocument();
    expect(container.querySelector('[aria-hidden="true"][inert]')).toBeInTheDocument();
    expect(screen.getByText("T-TASK")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(180);
    });

    expect(screen.queryByText("T-TASK")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "展开任务画布" }));

    expect(screen.getByRole("button", { name: "收起任务画布" })).toHaveAttribute(
      "aria-expanded",
      "true"
    );
    expect(screen.getByRole("button", { name: /新\s*T-TASK/ })).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "收起项目" }));

    expect(screen.getByRole("button", { name: "frontend-example" })).toBeVisible();
    expect(screen.getByRole("button", { name: "展开项目" })).toHaveAttribute(
      "aria-expanded",
      "false"
    );
    expect(screen.queryByRole("button", { name: /frontend-example\s*2/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /新\s*T-TASK/ })).not.toBeInTheDocument();
    expect(screen.getByText("T-TASK")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(180);
    });

    expect(screen.queryByText("T-TASK")).not.toBeInTheDocument();
  });

  it("uses the loaded graph task count for the active canvas badge", () => {
    const project: DesktopProjectSummary = {
      projectId: "P-COUNT",
      name: "count-example",
      createdAt: "2026-05-23T00:00:00.000Z",
      rootPath: "/tmp/count-example",
      workspaceRoot: "/tmp/count-example",
      activeCanvasId: "canvas-main",
      taskCanvases: [
        {
          canvasId: "canvas-main",
          name: "Main canvas",
          taskCount: 3,
          diagnostics: [],
          createdAt: "2026-05-22T00:00:00.000Z",
          updatedAt: "2026-05-22T00:00:00.000Z"
        }
      ]
    };
    const graph: DesktopGraphViewModel = {
      projectId: project.projectId,
      projectTitle: project.name,
      graphVersion: "pgv-test",
      packageFingerprint: "pkg-test",
      executorOptions: ["manual"],
      tasks: Array.from({ length: 7 }, (_, index) => ({
        taskId: `T-${String(index + 1).padStart(3, "0")}`,
        title: `Task ${index + 1}`,
        status: "planned" as const,
        executor: null,
        executorLabel: "inherit",
        promptMarkdown: "",
        promptPreview: "",
        sharedResources: [],
        blocks: [],
        blockPreview: [],
        hiddenBlockRefs: [],
        overflowBlockCount: 0,
        exceptions: []
      })),
      edges: [],
      sharedResourceGroups: [],
      diagnostics: [],
      dirtyPromptRefs: []
    };

    render(
      <ProjectSidebar
        activeView="graph"
        collapsed={false}
        expandedProjectId={project.projectId}
        graph={graph}
        handleDeleteProject={vi.fn().mockResolvedValue(undefined)}
        handleDeleteTaskCanvas={vi.fn().mockResolvedValue(undefined)}
        handleDuplicateTaskCanvas={vi.fn().mockResolvedValue(undefined)}
        handleDeleteTaskNode={vi.fn().mockResolvedValue(undefined)}
        handleOpenProject={vi.fn().mockResolvedValue(undefined)}
        handleProjectNewGraph={vi.fn().mockResolvedValue(undefined)}
        handleRefreshProjects={vi.fn().mockResolvedValue(undefined)}
        handleRenameTaskCanvas={vi.fn().mockResolvedValue({ status: "saved" })}
        handleRevealProject={vi.fn().mockResolvedValue(undefined)}
        handleTaskPanelSelect={vi.fn()}
        loadProject={vi.fn().mockResolvedValue(undefined)}
        notificationItems={[]}
        onToggleSidebar={vi.fn()}
        onTogglePinnedProject={vi.fn()}
        pinnedProjectIds={new Set()}
        projectRefreshing={false}
        projects={[project]}
        resetLayout={vi.fn().mockResolvedValue(undefined)}
        selectedProject={project}
        selectedCanvasId="canvas-main"
        selectedTaskPanelId={null}
        setActiveView={vi.fn()}
        t={createTranslator("zh-CN")}
      />
    );

    expect(screen.getByRole("button", { name: /Main canvas\s*7/ })).toBeVisible();
  });

  it("immediately unmounts collapsed tree content when reduced motion is requested", () => {
    const reducedMotionMediaQuery: MediaQueryList = {
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
      matches: true,
      media: "(prefers-reduced-motion: reduce)",
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn()
    };
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => reducedMotionMediaQuery)
    );

    const { rerender } = render(
      <AnimatedTreeRegion expanded unmountOnExit className="flex flex-col">
        <button type="button">Collapsed task</button>
      </AnimatedTreeRegion>
    );

    expect(screen.getByRole("button", { name: "Collapsed task" })).toBeInTheDocument();

    rerender(
      <AnimatedTreeRegion expanded={false} unmountOnExit className="flex flex-col">
        <button type="button">Collapsed task</button>
      </AnimatedTreeRegion>
    );

    expect(screen.queryByRole("button", { name: "Collapsed task" })).not.toBeInTheDocument();
  });

  it("routes project refresh from the sidebar header", async () => {
    const project: DesktopProjectSummary = {
      projectId: "P-REFRESH",
      name: "refresh-example",
      createdAt: "2026-05-23T00:00:00.000Z",
      rootPath: "/tmp/refresh-example",
      workspaceRoot: "/tmp/refresh-example",
      activeCanvasId: "default",
      taskCanvases: [
        {
          canvasId: "default",
          name: "refresh-example",
          taskCount: 0,
          diagnostics: [],
          createdAt: "2026-05-22T00:00:00.000Z",
          updatedAt: "2026-05-22T00:00:00.000Z"
        }
      ]
    };
    const handleRefreshProjects = vi.fn().mockResolvedValue(undefined);

    render(
      <ProjectSidebar
        activeView="graph"
        collapsed={false}
        expandedProjectId={project.projectId}
        graph={null}
        handleDeleteProject={vi.fn().mockResolvedValue(undefined)}
        handleDeleteTaskCanvas={vi.fn().mockResolvedValue(undefined)}
        handleDuplicateTaskCanvas={vi.fn().mockResolvedValue(undefined)}
        handleDeleteTaskNode={vi.fn().mockResolvedValue(undefined)}
        handleOpenProject={vi.fn().mockResolvedValue(undefined)}
        handleProjectNewGraph={vi.fn().mockResolvedValue(undefined)}
        handleRefreshProjects={handleRefreshProjects}
        handleRenameTaskCanvas={vi.fn().mockResolvedValue({ status: "saved" })}
        handleRevealProject={vi.fn().mockResolvedValue(undefined)}
        handleTaskPanelSelect={vi.fn()}
        loadProject={vi.fn().mockResolvedValue(undefined)}
        notificationItems={[]}
        onToggleSidebar={vi.fn()}
        onTogglePinnedProject={vi.fn()}
        pinnedProjectIds={new Set()}
        projectRefreshing={false}
        projects={[project]}
        resetLayout={vi.fn().mockResolvedValue(undefined)}
        selectedProject={project}
        selectedCanvasId="default"
        selectedTaskPanelId={null}
        setActiveView={vi.fn()}
        t={createTranslator("zh-CN")}
      />
    );

    await userEvent.click(screen.getByRole("button", { name: "刷新项目" }));

    expect(handleRefreshProjects).toHaveBeenCalledTimes(1);
  });

  it("uses platform-aware file manager labels in project context menus", async () => {
    const restoreNavigator = replaceNavigatorForTest({
      language: "zh-CN",
      platform: "Win32",
      userAgent: "Windows NT"
    });
    const project: DesktopProjectSummary = {
      projectId: "P-FILE-MANAGER",
      name: "windows-example",
      createdAt: "2026-05-23T00:00:00.000Z",
      rootPath: "/tmp/windows-example",
      workspaceRoot: "/tmp/windows-example/.planweave",
      kind: "managed",
      sourceRoot: "/tmp/windows-example/source",
      activeCanvasId: "default",
      taskCanvases: [
        {
          canvasId: "default",
          name: "windows-example",
          taskCount: 0,
          diagnostics: [],
          createdAt: "2026-05-22T00:00:00.000Z",
          updatedAt: "2026-05-22T00:00:00.000Z"
        }
      ]
    };

    try {
      render(
        <ProjectSidebar
          activeView="graph"
          collapsed={false}
          expandedProjectId={project.projectId}
          graph={null}
          handleBindSourceRoot={vi.fn().mockResolvedValue(undefined)}
          handleCopyCanvasToNewProject={vi.fn().mockResolvedValue(null)}
          handleDeleteProject={vi.fn().mockResolvedValue(undefined)}
          handleDeleteTaskCanvas={vi.fn().mockResolvedValue(undefined)}
          handleDuplicateTaskCanvas={vi.fn().mockResolvedValue(undefined)}
          handleDeleteTaskNode={vi.fn().mockResolvedValue(undefined)}
          handleDropSourceRoot={vi.fn().mockResolvedValue(undefined)}
          handleOpenProject={vi.fn().mockResolvedValue(undefined)}
          handleProjectNewGraph={vi.fn().mockResolvedValue(undefined)}
          handleRefreshProjects={vi.fn().mockResolvedValue(undefined)}
          handleRenameProject={vi.fn().mockResolvedValue({ status: "saved" })}
          handleRenameTaskCanvas={vi.fn().mockResolvedValue({ status: "saved" })}
          handleRevealPlanWorkspace={vi.fn().mockResolvedValue(undefined)}
          handleRevealProject={vi.fn().mockResolvedValue(undefined)}
          handleRevealSourceRoot={vi.fn().mockResolvedValue(undefined)}
          handleRevealTaskCanvas={vi.fn().mockResolvedValue(undefined)}
          handleUnlinkSourceRoot={vi.fn().mockResolvedValue(undefined)}
          handleTaskPanelSelect={vi.fn()}
          loadProject={vi.fn().mockResolvedValue(undefined)}
          notificationItems={[]}
          onToggleSidebar={vi.fn()}
          onTogglePinnedProject={vi.fn()}
          pinnedProjectIds={new Set()}
          projectRefreshing={false}
          projects={[project]}
          resetLayout={vi.fn().mockResolvedValue(undefined)}
          selectedProject={project}
          selectedCanvasId="default"
          selectedTaskPanelId={null}
          setActiveView={vi.fn()}
          t={createTranslator("zh-CN")}
        />
      );

      fireEvent.contextMenu(screen.getByRole("button", { name: "windows-example" }));

      expect(await screen.findByText("在文件资源管理器中打开计划工作区")).toBeInTheDocument();
      expect(screen.getByText("在文件资源管理器中打开代码仓库")).toBeInTheDocument();
    } finally {
      restoreNavigator();
    }
  });

  it("reveals a task canvas workspace from its context menu", async () => {
    const restoreNavigator = replaceNavigatorForTest({
      language: "zh-CN",
      platform: "MacIntel",
      userAgent: "Mac OS X"
    });
    const project: DesktopProjectSummary = {
      projectId: "P-OPEN",
      name: "open-example",
      createdAt: "2026-05-23T00:00:00.000Z",
      rootPath: "/tmp/open-example",
      workspaceRoot: "/tmp/open-example",
      activeCanvasId: "canvas-main",
      taskCanvases: [
        {
          canvasId: "canvas-main",
          name: "Main canvas",
          taskCount: 0,
          diagnostics: [],
          createdAt: "2026-05-22T00:00:00.000Z",
          updatedAt: "2026-05-22T00:00:00.000Z"
        }
      ]
    };
    const loadProject = vi.fn().mockResolvedValue(undefined);
    const handleRevealTaskCanvas = vi.fn().mockResolvedValue(undefined);

    try {
      render(
        <ProjectSidebar
          activeView="canvas-map"
          collapsed={false}
          expandedProjectId={project.projectId}
          graph={null}
          handleDeleteProject={vi.fn().mockResolvedValue(undefined)}
          handleDeleteTaskCanvas={vi.fn().mockResolvedValue(undefined)}
          handleDuplicateTaskCanvas={vi.fn().mockResolvedValue(undefined)}
          handleDeleteTaskNode={vi.fn().mockResolvedValue(undefined)}
          handleOpenProject={vi.fn().mockResolvedValue(undefined)}
          handleProjectNewGraph={vi.fn().mockResolvedValue(undefined)}
          handleRefreshProjects={vi.fn().mockResolvedValue(undefined)}
          handleRenameTaskCanvas={vi.fn().mockResolvedValue({ status: "saved" })}
          handleRevealProject={vi.fn().mockResolvedValue(undefined)}
          handleRevealTaskCanvas={handleRevealTaskCanvas}
          handleTaskPanelSelect={vi.fn()}
          loadProject={loadProject}
          notificationItems={[]}
          onToggleSidebar={vi.fn()}
          onTogglePinnedProject={vi.fn()}
          pinnedProjectIds={new Set()}
          projectRefreshing={false}
          projects={[project]}
          resetLayout={vi.fn().mockResolvedValue(undefined)}
          selectedProject={project}
          selectedCanvasId={null}
          selectedTaskPanelId={null}
          setActiveView={vi.fn()}
          t={createTranslator("zh-CN")}
        />
      );

      fireEvent.contextMenu(screen.getByRole("button", { name: /Main canvas\s*0/ }));
      await userEvent.click(await screen.findByText("在 Finder 中打开任务画布"));

      expect(handleRevealTaskCanvas).toHaveBeenCalledWith(project, "canvas-main");
      expect(loadProject).not.toHaveBeenCalled();
    } finally {
      restoreNavigator();
    }
  });

  it("reveals a task node directory from the sidebar task context menu", async () => {
    const restoreNavigator = replaceNavigatorForTest({
      language: "zh-CN",
      platform: "MacIntel",
      userAgent: "Mac OS X"
    });
    const canvas: DesktopProjectSummary["taskCanvases"][number] = {
      canvasId: "canvas-main",
      name: "Main canvas",
      packageDir: "canvases/main/package",
      executionPolicy: null,
      taskCount: 1,
      missingPromptCount: 0,
      diagnostics: [],
      createdAt: "2026-05-22T00:00:00.000Z",
      updatedAt: "2026-05-22T00:00:00.000Z"
    };
    const project: DesktopProjectSummary = {
      projectId: "P-TASK-OPEN",
      name: "task-open-example",
      createdAt: "2026-05-23T00:00:00.000Z",
      kind: "managed",
      rootPath: "/tmp/task-open-example",
      sourceRoot: "/tmp/source",
      workspaceRoot: "/tmp/task-open-example",
      activeCanvasId: "canvas-main",
      taskCanvases: [canvas]
    };
    const graph: DesktopGraphViewModel = {
      projectId: project.projectId,
      projectTitle: project.name,
      graphVersion: "pgv-test",
      packageFingerprint: "pkg-test",
      executorOptions: [],
      tasks: [
        {
          taskId: "T-001",
          title: "Mock task",
          status: "ready",
          executor: null,
          executorLabel: "manual",
          promptMarkdown: "# Mock task",
          promptPreview: "Mock task",
          sharedResources: [],
          blocks: [],
          blockPreview: [],
          hiddenBlockRefs: [],
          overflowBlockCount: 0,
          exceptions: []
        }
      ],
      edges: [],
      sharedResourceGroups: [],
      diagnostics: [],
      dirtyPromptRefs: []
    };
    const handleRevealTaskNode = vi.fn();

    try {
      render(
        <ProjectSidebar
          activeView="graph"
          collapsed={false}
          expandedProjectId={project.projectId}
          graph={graph}
          handleBindSourceRoot={vi.fn().mockResolvedValue(undefined)}
          handleCopyCanvasToNewProject={vi.fn().mockResolvedValue(null)}
          handleDeleteProject={vi.fn().mockResolvedValue(undefined)}
          handleDeleteTaskCanvas={vi.fn().mockResolvedValue(undefined)}
          handleDuplicateTaskCanvas={vi.fn().mockResolvedValue(undefined)}
          handleDeleteTaskNode={vi.fn().mockResolvedValue(undefined)}
          handleDropSourceRoot={vi.fn().mockResolvedValue(undefined)}
          handleOpenProject={vi.fn().mockResolvedValue(undefined)}
          handleProjectNewGraph={vi.fn().mockResolvedValue(undefined)}
          handleRefreshProjects={vi.fn().mockResolvedValue(undefined)}
          handleRenameProject={vi.fn().mockResolvedValue({ status: "saved" })}
          handleRenameTaskCanvas={vi.fn().mockResolvedValue({ status: "saved" })}
          handleRevealPlanWorkspace={vi.fn().mockResolvedValue(undefined)}
          handleRevealProject={vi.fn().mockResolvedValue(undefined)}
          handleRevealSourceRoot={vi.fn().mockResolvedValue(undefined)}
          handleRevealTaskCanvas={vi.fn().mockResolvedValue(undefined)}
          handleRevealTaskNode={handleRevealTaskNode}
          handleUnlinkSourceRoot={vi.fn().mockResolvedValue(undefined)}
          handleTaskPanelSelect={vi.fn()}
          loadProject={vi.fn().mockResolvedValue(undefined)}
          notificationItems={[]}
          onToggleSidebar={vi.fn()}
          onTogglePinnedProject={vi.fn()}
          pinnedProjectIds={new Set()}
          projectRefreshing={false}
          projects={[project]}
          resetLayout={vi.fn().mockResolvedValue(undefined)}
          selectedProject={project}
          selectedCanvasId="canvas-main"
          selectedTaskPanelId={null}
          setActiveView={vi.fn()}
          t={createTranslator("zh-CN")}
        />
      );

      fireEvent.contextMenu(screen.getByRole("button", { name: /Mock task/ }));
      await userEvent.click(await screen.findByText("在 Finder 中打开任务"));

      expect(handleRevealTaskNode).toHaveBeenCalledWith(project, canvas, "T-001");
    } finally {
      restoreNavigator();
    }
  });

  it("orders pinned projects before unpinned projects without changing unpinned order", () => {
    const projects = [
      { projectId: "P-1", name: "first" },
      { projectId: "P-2", name: "second" },
      { projectId: "P-3", name: "third" }
    ];

    expect(
      orderProjectsByPinnedIds(projects, ["P-3", "P-1"]).map((project) => project.projectId)
    ).toEqual(["P-3", "P-1", "P-2"]);
  });
});

describe("sidebar rename persistence", () => sidebarRenameScenarios(renameBridge));
describe("sidebar rename navigation", () => sidebarRenameNavigationScenarios(renameBridge));
describe("sidebar managed rename canvas recovery", () =>
  sidebarManagedRenameCanvasScenarios(renameBridge));
describe("sidebar managed rename refresh recovery", () =>
  sidebarManagedRenameRefreshScenarios(renameBridge));
describe("sidebar managed rename pin recovery", () =>
  sidebarManagedRenamePinScenarios(renameBridge));

describe("sidebar managed rename directory identity", () =>
  sidebarManagedRenameIdentityScenarios(renameBridge));
