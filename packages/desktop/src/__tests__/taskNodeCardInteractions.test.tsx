/* @vitest-environment jsdom */

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ReactFlow, useEdgesState, useNodesState } from "@xyflow/react";
import userEvent from "@testing-library/user-event";
import type {
  DesktopBridgeApi,
  DesktopGraphEditResult,
  DesktopGraphViewModel
} from "@planweave-ai/runtime";
import type { CSSProperties, MouseEventHandler } from "react";
import { useMemo, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TaskNodeCard } from "../renderer/graph/TaskNodeCard";
import { nodeTypes } from "../renderer/graph/flowModel";
import { useGraphFlowModel } from "../renderer/hooks/useGraphFlowModel";
import { taskNodeLabels } from "../renderer/graph/taskNodeLabels";
import { createTranslator } from "../renderer/i18n";
import type { AppFlowNode, TaskNodeData } from "../renderer/types";
import { createDesktopBridgeMock } from "./desktopBridgeMock";
import { deferred, project, projectSnapshot } from "./helpers/desktopProjectFixtures";

vi.mock("@xyflow/react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@xyflow/react")>()),
  Handle: ({
    className,
    "data-graph-interaction": graphInteraction,
    onClick,
    position,
    style,
    type
  }: {
    className?: string;
    "data-graph-interaction"?: string;
    onClick?: MouseEventHandler<HTMLDivElement>;
    position?: string;
    style?: CSSProperties;
    type?: string;
  }) => (
    <button
      type="button"
      className={className}
      data-graph-interaction={graphInteraction}
      data-testid={`handle-${type ?? "unknown"}`}
      data-position={position}
      onClick={onClick}
      style={style}
    />
  ),
  Position: {
    Left: "left",
    Right: "right"
  }
}));

vi.mock("../renderer/team/WorkItemCollaborationPanel", () => ({
  WorkItemCollaborationPanel: ({
    workItem
  }: {
    workItem: { kind: "task"; taskId: string } | { kind: "block"; blockRef: string };
  }) => (
    <div data-testid="mock-comments-panel">
      {workItem.kind === "task" ? workItem.taskId : workItem.blockRef}
    </div>
  )
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubSelectLayoutApis() {
  Object.defineProperty(window.HTMLElement.prototype, "hasPointerCapture", {
    configurable: true,
    value: vi.fn(() => false)
  });
  Object.defineProperty(window.HTMLElement.prototype, "setPointerCapture", {
    configurable: true,
    value: vi.fn()
  });
  Object.defineProperty(window.HTMLElement.prototype, "releasePointerCapture", {
    configurable: true,
    value: vi.fn()
  });
  Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn()
  });
}

function task(promptMarkdown: string): DesktopGraphViewModel["tasks"][number] {
  return {
    taskId: "T-001",
    title: "Task",
    status: "ready",
    executor: null,
    executorLabel: "manual",
    promptMarkdown,
    promptPreview: "Prompt",
    sharedResources: [],
    blocks: [],
    blockPreview: [],
    hiddenBlockRefs: [],
    overflowBlockCount: 0,
    exceptions: []
  };
}

function nodeData(patch: Partial<TaskNodeData> = {}): TaskNodeData {
  return {
    task: task("# Prompt"),
    titleDraft: "Task",
    promptDraft: "# Prompt",
    saveState: "idle",
    agentEndpoints: [
      {
        id: "local:manual",
        source: "local",
        executorName: "manual",
        displayName: "Manual",
        locationName: "",
        capabilities: [],
        available: true,
        unavailableReason: null,
        localExecutorName: "manual"
      }
    ],
    selectedAgentEndpointId: "local:manual",
    agentEndpointFleetCatalogError: null,
    runtimeOperationsAllowed: true,
    runtimeStatusKnown: true,
    labels: taskNodeLabels(createTranslator("en")),
    selectedBlock: null,
    commentUi: null,
    onTitleChange: vi.fn(),
    onTitleSave: vi.fn(),
    onAgentEndpointChange: vi.fn(),
    onPromptChange: vi.fn(),
    onPromptSave: vi.fn(),
    onPromptHistoryRedo: vi.fn().mockResolvedValue(undefined),
    onPromptHistoryUndo: vi.fn().mockResolvedValue(undefined),
    onBlockSelect: vi.fn(),
    onBlockWorkspaceOpen: vi.fn(),
    onOverflowBlockSelect: vi.fn(),
    onTaskOpen: vi.fn(),
    onTaskWorkspaceOpen: vi.fn(),
    onAgentPromptCopy: vi.fn(),
    onRevealTaskInFinder: vi.fn(),
    onAutoRunScopeStart: vi.fn().mockResolvedValue(undefined),
    onTaskDelete: vi.fn(),
    onBlockDelete: vi.fn(),
    onSelectedBlockChange: vi.fn(),
    onBlockTitleSave: vi.fn(),
    onBlockPromptSave: vi.fn(),
    onOpenRunRecord: vi.fn(),
    ...patch
  };
}

function renderTaskNode(data: TaskNodeData) {
  render(<TaskNodeCard {...({ data, selected: false } as Parameters<typeof TaskNodeCard>[0])} />);
}

function graphTaskActions(data: TaskNodeData) {
  return {
    handleDeleteBlock: data.onBlockDelete,
    handleDeleteTaskNode: data.onTaskDelete,
    handleOpenBlockInspector: data.onBlockSelect,
    handleOpenBlockWorkspace: data.onBlockWorkspaceOpen,
    handleOpenRunRecord: data.onOpenRunRecord,
    handleOpenTaskInspector: data.onTaskOpen,
    handleOpenTaskWorkspace: data.onTaskWorkspaceOpen,
    handleCopyAgentPrompt: data.onAgentPromptCopy,
    handleRevealTaskInFinder: data.onRevealTaskInFinder,
    handlePromptChange: data.onPromptChange,
    handlePromptHistoryRedo: data.onPromptHistoryRedo,
    handlePromptHistoryUndo: data.onPromptHistoryUndo,
    handlePromptSave: data.onPromptSave,
    handleTaskAgentEndpointChange: data.onAgentEndpointChange,
    handleTitleChange: data.onTitleChange,
    handleTitleSave: data.onTitleSave,
    startAutoRunWithScope: data.onAutoRunScopeStart
  };
}

const titleConflict: DesktopGraphEditResult = {
  ok: false,
  affectedTasks: [],
  diagnostics: [{ code: "graph_version_conflict", message: "The canvas has changed." }]
};

const titleSaved: DesktopGraphEditResult = {
  ok: true,
  affectedTasks: ["T-001"],
  diagnostics: []
};

const titleGraph: DesktopGraphViewModel = {
  projectId: project.projectId,
  projectTitle: project.name,
  graphVersion: "title-a",
  packageFingerprint: "title-a",
  executorOptions: ["manual"],
  tasks: [
    { ...task("# Prompt"), title: "A" },
    { ...task("# Prompt"), taskId: "T-002", title: "Second" }
  ],
  edges: [],
  sharedResourceGroups: [],
  diagnostics: [],
  dirtyPromptRefs: []
};

async function renderTitleDraftCard(
  updateTaskTitle: DesktopBridgeApi["updateTaskTitle"],
  getGraphViewModel: DesktopBridgeApi["getGraphViewModel"]
) {
  const getDesktopProjectSnapshot = vi
    .fn()
    .mockResolvedValue(projectSnapshot({ graph: titleGraph }));
  vi.stubGlobal(
    "planweave",
    createDesktopBridgeMock({
      listProjects: vi.fn().mockResolvedValue([project]),
      getDesktopProjectSnapshot,
      getGraphViewModel,
      updateTaskTitle
    })
  );
  vi.resetModules();
  const { useDesktopProject } = await import("../renderer/hooks/useDesktopProject");
  const { usePromptDrafts } = await import("../renderer/hooks/usePromptDrafts");
  const data = nodeData();
  const actions = graphTaskActions(data);
  const t = createTranslator("zh-CN");
  const selectedEndpoint = () => "local:manual";
  const runtimeAvailability = { kind: "not_applicable" } as const;
  const setError = vi.fn();
  const updateSettings = vi.fn();
  function TitleDraftCards() {
    const [nodes, setNodes] = useState<AppFlowNode[]>([]);
    const [, setEdges] = useEdgesState([]);
    const live = useDesktopProject({ planweaveHome: "", setError, t, updateSettings });
    const drafts = usePromptDrafts({ ...live, setError });
    useGraphFlowModel({
      source: {
        agentEndpoints: data.agentEndpoints,
        selectedAgentEndpointIdForTask: selectedEndpoint,
        graph: live.graph,
        layout: live.layout,
        selectedBlock: null,
        runtimeAvailability,
        t
      },
      drafts,
      flowState: { setNodes, setEdges, setSelectedBlock: data.onSelectedBlockChange },
      taskActions: {
        ...actions,
        handleTitleChange: drafts.handleTitleChange,
        handleTitleSave: drafts.handleTitleSave
      },
      blockActions: {
        saveSelectedBlockTitle: data.onBlockTitleSave,
        saveSelectedBlockPrompt: data.onBlockPromptSave
      }
    });
    return (
      <>
        <button
          type="button"
          onClick={() => void live.loadProject({ ...project, rootPath: "/tmp/other-project" })}
        >
          Open another project
        </button>
        <button type="button" onClick={() => void live.refreshProjectDerivedState()}>
          Refresh project snapshot
        </button>
        <output aria-label="graph version">{live.graph?.graphVersion}</output>
        {nodes
          .filter((node) => node.type === "task")
          .map((node) => (
            <TaskNodeCard
              key={node.id}
              {...({ data: node.data, selected: false } as Parameters<typeof TaskNodeCard>[0])}
            />
          ))}
      </>
    );
  }
  render(<TitleDraftCards />);
  const user = userEvent.setup();
  const title = (id = "T-001") => screen.getByRole("textbox", { name: `${id} title` });
  await screen.findByRole("textbox", { name: "T-001 title" });
  return {
    user,
    title,
    switchProject: () => user.click(screen.getByRole("button", { name: "Open another project" })),
    refreshSnapshot: (graph: DesktopGraphViewModel) => {
      getDesktopProjectSnapshot.mockResolvedValueOnce(projectSnapshot({ graph }));
      return user.click(screen.getByRole("button", { name: "Refresh project snapshot" }));
    },
    version: () => screen.getByRole("status", { name: "graph version" }),
    setError,
    submit: async (id: string, value: string) => {
      await user.clear(title(id));
      await user.type(title(id), value);
      await user.tab();
    }
  };
}

describe("TaskNodeCard title saves", () => {
  it("keeps the rejected draft and warns until the original title is saved and refreshed", async () => {
    const updateTaskTitle = vi
      .fn<DesktopBridgeApi["updateTaskTitle"]>()
      .mockResolvedValueOnce(titleConflict)
      .mockResolvedValueOnce(titleSaved);
    const refresh = deferred<DesktopGraphViewModel>();
    const getGraphViewModel = vi.fn(() => refresh.promise);
    const { submit, title } = await renderTitleDraftCard(updateTaskTitle, getGraphViewModel);

    expect(title()).toHaveValue("A");
    await submit("T-001", "B");

    expect(updateTaskTitle).toHaveBeenNthCalledWith(
      1,
      { projectRoot: project.rootPath, canvasId: project.activeCanvasId },
      "T-001",
      "B"
    );
    expect(title()).toHaveValue("B");
    expect(await screen.findByRole("alert")).toHaveTextContent("标题未保存");
    expect(title()).toHaveAccessibleDescription("标题未保存");
    expect(getGraphViewModel).not.toHaveBeenCalled();

    await submit("T-001", "A");

    expect(updateTaskTitle).toHaveBeenNthCalledWith(
      2,
      { projectRoot: project.rootPath, canvasId: project.activeCanvasId },
      "T-001",
      "A"
    );
    expect(getGraphViewModel).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toHaveTextContent("标题未保存");
    await act(async () => refresh.resolve(titleGraph));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(title()).toHaveValue("A");
  });

  it("ignores a late title rejection after replacing the project with the same canvas and task IDs", async () => {
    const previousSave = deferred<DesktopGraphEditResult>();
    const updateTaskTitle = vi.fn<DesktopBridgeApi["updateTaskTitle"]>(() => previousSave.promise);
    const getGraphViewModel = vi.fn().mockResolvedValue(titleGraph);
    const { submit, switchProject, title, user } = await renderTitleDraftCard(
      updateTaskTitle,
      getGraphViewModel
    );

    await submit("T-001", "B");
    expect(updateTaskTitle).toHaveBeenCalledTimes(1);

    await switchProject();
    expect(title()).toHaveValue("A");
    await user.clear(title());
    await user.type(title(), "Current draft");
    await act(async () => previousSave.resolve(titleConflict));

    expect(title()).toHaveValue("Current draft");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(getGraphViewModel).not.toHaveBeenCalled();
  });

  it("retains the warning from a newer submission when a previous title refresh completes", async () => {
    const updateTaskTitle = vi
      .fn<DesktopBridgeApi["updateTaskTitle"]>()
      .mockResolvedValueOnce(titleSaved)
      .mockResolvedValueOnce(titleConflict);
    const previousRefresh = deferred<DesktopGraphViewModel>();
    const getGraphViewModel = vi.fn(() => previousRefresh.promise);
    const { submit, title, version } = await renderTitleDraftCard(
      updateTaskTitle,
      getGraphViewModel
    );

    await submit("T-001", "B");
    expect(getGraphViewModel).toHaveBeenCalledTimes(1);

    await submit("T-001", "C");
    expect(updateTaskTitle).toHaveBeenCalledTimes(2);
    await act(async () => previousRefresh.resolve({ ...titleGraph, graphVersion: "stale" }));

    expect(title()).toHaveValue("C");
    expect(version()).toHaveTextContent("title-a");
    expect(getGraphViewModel).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toHaveTextContent("标题未保存");
  });

  it.each([
    "publishes",
    "fails"
  ] as const)("keeps the warning when its graph read is discarded, then a newer read %s", async (newerOutcome) => {
    const updateTaskTitle = vi
      .fn<DesktopBridgeApi["updateTaskTitle"]>()
      .mockResolvedValueOnce(titleConflict)
      .mockResolvedValue(titleSaved);
    const olderRead = deferred<DesktopGraphViewModel>();
    const newerRead = deferred<DesktopGraphViewModel>();
    const getGraphViewModel = vi
      .fn<DesktopBridgeApi["getGraphViewModel"]>()
      .mockReturnValueOnce(olderRead.promise)
      .mockReturnValueOnce(newerRead.promise);
    const { submit, refreshSnapshot, version, setError } = await renderTitleDraftCard(
      updateTaskTitle,
      getGraphViewModel
    );

    await submit("T-001", "B");
    expect(await screen.findByRole("alert")).toHaveTextContent("标题未保存");
    await submit("T-001", "A");
    expect(getGraphViewModel).toHaveBeenCalledTimes(1);
    await submit("T-002", "C");
    expect(getGraphViewModel).toHaveBeenCalledTimes(2);
    expect(updateTaskTitle.mock.calls.map(([, id, title]) => [id, title])).toEqual([
      ["T-001", "B"],
      ["T-001", "A"],
      ["T-002", "C"]
    ]);

    await act(async () => olderRead.resolve({ ...titleGraph, graphVersion: "discarded" }));
    expect(version()).toHaveTextContent("title-a");
    expect.soft(screen.queryByRole("alert")).toHaveTextContent("标题未保存");

    const published = { ...titleGraph, graphVersion: "after-save" };
    if (newerOutcome === "fails") {
      await act(async () => newerRead.reject(new Error("newer read failed")));
      expect(setError).toHaveBeenLastCalledWith("newer read failed");
      expect(version()).toHaveTextContent("title-a");
      expect.soft(screen.queryByRole("alert")).toHaveTextContent("标题未保存");
      await refreshSnapshot(published);
      expect(getGraphViewModel).toHaveBeenCalledTimes(2);
      expect(setError).toHaveBeenLastCalledWith("newer read failed");
    } else {
      await act(async () => newerRead.resolve(published));
    }
    expect(version()).toHaveTextContent("after-save");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("TaskNodeCard prompt history shortcuts", () => {
  it("lets wheel events scroll the prompt without being consumed by canvas zoom", () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    try {
      render(
        <ReactFlow
          nodes={[{ id: "T-001", type: "task", position: { x: 0, y: 0 }, data: nodeData() }]}
          nodeTypes={{ task: TaskNodeCard }}
          style={{ width: 600, height: 400 }}
        />
      );
      const input = screen.getByLabelText("T-001 prompt");
      const promptWheel = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: 80
      });
      fireEvent(input, promptWheel);
      expect(promptWheel.defaultPrevented).toBe(false);
      const pane = document.querySelector(".react-flow__pane");
      expect(pane).not.toBeNull();
      const canvasWheel = new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        deltaY: 80
      });
      if (pane) fireEvent(pane, canvasWheel);
      expect(canvasWheel.defaultPrevented).toBe(true);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("keeps the measured editor visible and focused through draft, saving and graph refreshes", async () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    const data = nodeData();
    const t = createTranslator("en");
    const initialGraph: DesktopGraphViewModel = {
      projectId: "P-001",
      projectTitle: "Demo",
      graphVersion: "before-save",
      packageFingerprint: "before-save",
      executorOptions: ["manual"],
      tasks: [task("# Prompt")],
      edges: [],
      sharedResourceGroups: [],
      diagnostics: [],
      dirtyPromptRefs: []
    };
    const taskActions = graphTaskActions(data);
    const selectedEndpoint = () => "local:manual";
    const runtimeAvailability = { kind: "not_applicable" } as const;
    let measureNodes!: () => void;
    function GraphDraftHarness({
      graph,
      draft,
      saveState
    }: {
      graph: DesktopGraphViewModel;
      draft: string;
      saveState: TaskNodeData["saveState"];
    }) {
      const [nodes, setNodes, onNodesChange] = useNodesState<AppFlowNode>([]);
      const [edges, setEdges, onEdgesChange] = useEdgesState([]);
      const drafts = useMemo(
        () => ({
          promptDrafts: { "T-001": draft },
          saveStates: { "T-001": saveState },
          titleDrafts: {},
          titleSaveErrors: {}
        }),
        [draft, saveState]
      );
      measureNodes = () =>
        onNodesChange([
          { id: "T-001", type: "dimensions", dimensions: { width: 320, height: 400 } }
        ]);
      useGraphFlowModel({
        source: {
          agentEndpoints: data.agentEndpoints,
          selectedAgentEndpointIdForTask: selectedEndpoint,
          graph,
          layout: null,
          selectedBlock: null,
          runtimeAvailability,
          t
        },
        drafts,
        flowState: { setNodes, setEdges, setSelectedBlock: data.onSelectedBlockChange },
        taskActions,
        blockActions: {
          saveSelectedBlockTitle: data.onBlockTitleSave,
          saveSelectedBlockPrompt: data.onBlockPromptSave
        }
      });
      return (
        <ReactFlow
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          nodeTypes={nodeTypes}
          style={{ width: 600, height: 400 }}
        />
      );
    }
    try {
      const { rerender } = render(
        <GraphDraftHarness graph={initialGraph} draft="# Prompt" saveState="idle" />
      );
      act(() => measureNodes());
      const input = screen.getByRole("textbox", { name: "T-001 prompt" });
      expect(input).toBeVisible();
      await userEvent.type(input, " first");
      for (const saveState of ["idle", "saving", "saved"] as const) {
        const graph =
          saveState === "saved"
            ? { ...initialGraph, graphVersion: "after-save", tasks: [task("# Prompt first")] }
            : initialGraph;
        rerender(<GraphDraftHarness graph={graph} draft="# Prompt first" saveState={saveState} />);
        expect(screen.getByLabelText("T-001 prompt")).toBe(input);
        expect(input).toBeVisible();
        expect(input).toHaveFocus();
        expect(input).toHaveProperty("selectionStart", "# Prompt first".length);
      }
      await userEvent.keyboard(" 接着输入");
      expect(input).toHaveValue("# Prompt first 接着输入");
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("marks Chinese candidates as composing until the final text is committed", () => {
    const onPromptChange = vi.fn();
    renderTaskNode(nodeData({ onPromptChange }));
    const input = screen.getByRole("textbox", { name: "T-001 prompt" });
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "# Prompt zhongwen" } });
    expect(input).toHaveValue("# Prompt zhongwen");
    expect(onPromptChange).toHaveBeenLastCalledWith("T-001", "# Prompt zhongwen", {
      isComposing: true
    });
    fireEvent.change(input, { target: { value: "# Prompt 中文" } });
    fireEvent.compositionEnd(input, { data: "中文" });
    expect(onPromptChange).toHaveBeenLastCalledWith("T-001", "# Prompt 中文");
  });

  it("cancels unconfirmed candidates when the canvas editor unmounts", () => {
    const onPromptChange = vi.fn();
    const data = nodeData({ onPromptChange });
    const view = render(
      <TaskNodeCard {...({ data, selected: false } as Parameters<typeof TaskNodeCard>[0])} />
    );
    const input = screen.getByLabelText("T-001 prompt");
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "# Prompt zhongwen" } });
    view.unmount();
    expect(onPromptChange).toHaveBeenLastCalledWith("T-001", "# Prompt");
  });

  it("renders stopped shared tasks with a neutral badge instead of an exception", () => {
    renderTaskNode(
      nodeData({
        task: {
          ...task("# Prompt"),
          blocks: [
            {
              ref: "T-001#B-001",
              blockId: "B-001",
              type: "implementation",
              title: "Implementation",
              status: "blocked",
              stopped: true,
              executor: null,
              promptMissing: false,
              exceptionReason: null,
              dispatchable: false
            }
          ]
        },
        labels: taskNodeLabels(createTranslator("zh-CN"))
      })
    );
    expect(screen.getByTestId("task-node-status-marker")).toHaveAttribute(
      "data-status-tone",
      "neutral"
    );
    expect(screen.getByText("任务已停止")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: createTranslator("zh-CN")("taskException") })
    ).toBeNull();
  });

  it("explains stopped execution without showing raw diagnostics as the reason", async () => {
    const reason = "[execution_cancelled] Remote execution was cancelled.";
    renderTaskNode(
      nodeData({
        task: {
          ...task("# Prompt"),
          exceptions: [{ ref: "T-001#B-001", source: "blocked", reason }]
        },
        labels: taskNodeLabels(createTranslator("zh-CN"))
      })
    );
    fireEvent.click(
      screen.getByRole("button", { name: createTranslator("zh-CN")("taskException") })
    );
    expect(await screen.findByText(/运行已停止，任务尚未提交完成/)).toBeInTheDocument();
    const details = screen.getByText(reason).closest("details");
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");
  });

  it("routes undo to PlanGraph history when the prompt draft is clean", () => {
    const onPromptHistoryUndo = vi.fn().mockResolvedValue(undefined);
    renderTaskNode(nodeData({ onPromptHistoryUndo }));

    fireEvent.keyDown(screen.getByRole("textbox", { name: "T-001 prompt" }), {
      key: "z",
      metaKey: true
    });

    expect(onPromptHistoryUndo).toHaveBeenCalledTimes(1);
  });

  it("keeps native text undo when the prompt draft is dirty", () => {
    const onPromptHistoryUndo = vi.fn().mockResolvedValue(undefined);
    renderTaskNode(nodeData({ promptDraft: "# Unsaved prompt", onPromptHistoryUndo }));

    fireEvent.keyDown(screen.getByRole("textbox", { name: "T-001 prompt" }), {
      key: "z",
      metaKey: true
    });

    expect(onPromptHistoryUndo).not.toHaveBeenCalled();
  });
});

describe("TaskNodeCard executor options", () => {
  it("keeps catalog failures inside the picker and allows local selection", async () => {
    stubSelectLayoutApis();
    const onAgentEndpointChange = vi.fn();
    const data = nodeData();
    const hint = "Remote executors are unavailable. Check Settings → Connections & Devices.";
    renderTaskNode(
      nodeData({
        agentEndpointFleetCatalogError: hint,
        selectedAgentEndpointId: "remote:offline",
        agentEndpoints: [
          ...data.agentEndpoints,
          {
            id: "remote:offline",
            source: "remote",
            executorName: "codex",
            displayName: "Codex",
            locationName: "Remote Host",
            capabilities: [],
            available: false,
            unavailableReason: "agent_endpoint_request_failed",
            remoteEndpointId: "offline"
          }
        ],
        onAgentEndpointChange
      })
    );
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("combobox"));
    expect(screen.getByText(hint)).toHaveAttribute("role", "status");
    const remote = screen.getByRole("option", { name: /Codex/ });
    expect(remote).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(remote);
    expect(onAgentEndpointChange).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("option", { name: "Manual" }));
    expect(onAgentEndpointChange).toHaveBeenCalledWith("T-001", "local:manual");
  });

  it("allows selecting a compatible remote Task Endpoint", async () => {
    stubSelectLayoutApis();
    const onAgentEndpointChange = vi.fn();
    const data = Object.assign(nodeData(), {
      agentEndpoints: [
        {
          id: "local:codex",
          source: "local" as const,
          executorName: "codex",
          displayName: "Codex",
          locationName: "This device",
          capabilities: ["acp.codex"],
          available: true,
          unavailableReason: null,
          localExecutorName: "codex"
        },
        {
          id: "remote:endpoint-windows",
          source: "remote" as const,
          executorName: "codex",
          displayName: "Codex",
          locationName: "LINANIML",
          capabilities: ["acp.codex"],
          available: true,
          unavailableReason: null,
          remoteEndpointId: "endpoint-windows"
        }
      ],
      selectedAgentEndpointId: "local:codex",
      onAgentEndpointChange
    });
    renderTaskNode(data);

    await userEvent.click(screen.getByRole("combobox"));

    expect(await screen.findByRole("option", { name: "Codex" })).toBeInTheDocument();
    const remoteOption = screen.getByRole("option", { name: "Codex · LINANIML" });
    expect(remoteOption).not.toHaveAttribute("aria-disabled", "true");
    await userEvent.click(remoteOption);
    expect(onAgentEndpointChange).toHaveBeenCalledWith("T-001", "remote:endpoint-windows");
  });

  it("keeps built-in and remote Endpoints when a Plan Package adds a custom executor", async () => {
    stubSelectLayoutApis();
    renderTaskNode(
      nodeData({
        agentEndpoints: [
          ...nodeData().agentEndpoints,
          {
            id: "local:codex",
            source: "local",
            executorName: "codex",
            displayName: "Codex",
            locationName: "",
            capabilities: ["acp.codex"],
            available: true,
            unavailableReason: null,
            localExecutorName: "codex"
          },
          {
            id: "local:custom-shell",
            source: "local",
            executorName: "custom-shell",
            displayName: "custom-shell",
            locationName: "",
            capabilities: [],
            available: true,
            unavailableReason: null,
            localExecutorName: "custom-shell"
          },
          {
            id: "remote:endpoint-windows",
            source: "remote",
            executorName: "codex",
            displayName: "Codex",
            locationName: "LINANIML",
            capabilities: ["acp.codex"],
            available: true,
            unavailableReason: null,
            remoteEndpointId: "endpoint-windows"
          }
        ]
      })
    );

    await userEvent.click(screen.getByRole("combobox"));

    expect(await screen.findByRole("option", { name: "custom-shell" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Codex" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Codex · LINANIML/ })).toBeInTheDocument();
  });

  it("disables unavailable Agent Endpoints in the task node dropdown", async () => {
    stubSelectLayoutApis();
    renderTaskNode(
      nodeData({
        agentEndpoints: [
          ...nodeData().agentEndpoints,
          {
            id: "local:pi",
            source: "local",
            executorName: "pi",
            displayName: "Pi",
            locationName: "",
            capabilities: [],
            available: false,
            unavailableReason: "not found",
            localExecutorName: "pi"
          }
        ]
      })
    );

    await userEvent.click(screen.getByRole("combobox"));

    expect(await screen.findByRole("option", { name: /pi/i })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    expect(screen.queryByRole("option", { name: "pi-auto" })).not.toBeInTheDocument();
  });
});

describe("TaskNodeCard context menu", () => {
  it("shows unknown Runtime state and disables Task Run when Runtime is unavailable", async () => {
    const onAutoRunScopeStart = vi.fn().mockResolvedValue(undefined);
    renderTaskNode(
      nodeData({
        runtimeOperationsAllowed: false,
        runtimeStatusKnown: false,
        onAutoRunScopeStart
      })
    );

    expect(screen.getByTestId("task-node-status-marker")).toHaveTextContent(
      "Runtime status unknown"
    );
    fireEvent.contextMenu(screen.getByTestId("task-node-card"));
    const runItem = (await screen.findByText("Run This Task")).closest('[role="menuitem"]');
    if (!runItem) throw new Error("task_run_menu_item_missing");
    expect(runItem).toHaveAttribute("data-disabled");
    await userEvent.click(runItem);
    expect(onAutoRunScopeStart).not.toHaveBeenCalled();
  });

  it("leaves ordinary card clicks to ReactFlow task selection", () => {
    const onParentClick = vi.fn();
    const onTaskWorkspaceOpen = vi.fn();
    const data = nodeData({ onTaskWorkspaceOpen });

    render(
      <form onClick={onParentClick} onKeyDown={onParentClick}>
        <TaskNodeCard {...({ data, selected: false } as Parameters<typeof TaskNodeCard>[0])} />
      </form>
    );

    fireEvent.click(screen.getByTestId("task-node-card"));

    expect(onTaskWorkspaceOpen).not.toHaveBeenCalled();
    expect(onParentClick).toHaveBeenCalledTimes(1);
  });

  it("opens a Block workspace without bubbling into Task or ReactFlow selection", () => {
    const onParentClick = vi.fn();
    const onBlockWorkspaceOpen = vi.fn();
    const onTaskWorkspaceOpen = vi.fn();
    const data = nodeData({
      onBlockWorkspaceOpen,
      onTaskWorkspaceOpen,
      task: {
        ...task("# Prompt"),
        blocks: [
          {
            ref: "T-001#B-001",
            blockId: "B-001",
            type: "implementation",
            title: "Implement workspace",
            status: "ready",
            executor: null,
            promptMissing: false,
            exceptionReason: null,
            dispatchable: true
          }
        ]
      }
    });

    render(
      <form onClick={onParentClick} onKeyDown={onParentClick}>
        <TaskNodeCard {...({ data, selected: false } as Parameters<typeof TaskNodeCard>[0])} />
      </form>
    );

    const blockButton = screen.getByTestId("task-node-block");
    expect(blockButton.tagName).toBe("BUTTON");

    fireEvent.click(blockButton);

    expect(onBlockWorkspaceOpen).toHaveBeenCalledWith("T-001#B-001");
    expect(onTaskWorkspaceOpen).not.toHaveBeenCalled();
    expect(onParentClick).not.toHaveBeenCalled();
  });

  it("reveals the task node directory from the context menu", async () => {
    const onRevealTaskInFinder = vi.fn();
    const data = nodeData({ onRevealTaskInFinder });
    renderTaskNode(data);

    fireEvent.contextMenu(screen.getByRole("textbox", { name: "T-001 title" }));
    const menuItems = await screen.findAllByRole("menuitem");
    expect(menuItems).toHaveLength(5);
    for (const menuItem of menuItems) {
      expect(menuItem.querySelector("[data-icon='inline-start']")).toBeInTheDocument();
    }
    await userEvent.click(
      screen.getByRole("menuitem", { name: data.labels.openTaskInFileManager })
    );

    expect(onRevealTaskInFinder).toHaveBeenCalledWith("T-001");
  });

  it("keeps the task inspector behind its explicit context-menu action", async () => {
    const onTaskOpen = vi.fn();
    const onTaskWorkspaceOpen = vi.fn();
    renderTaskNode(nodeData({ onTaskOpen, onTaskWorkspaceOpen }));

    fireEvent.contextMenu(screen.getByTestId("task-node-card"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "Open task inspector" }));

    expect(onTaskOpen).toHaveBeenCalledWith("T-001");
    expect(onTaskWorkspaceOpen).not.toHaveBeenCalled();
  });

  it("opens Task comments from the annotation badge and context menu", async () => {
    const t = createTranslator("en");
    renderTaskNode(
      nodeData({
        commentUi: {
          canvasId: "default",
          taskCommentCount: 101,
          blockCommentCounts: {},
          t
        }
      })
    );

    const trigger = screen.getByRole("button", { name: "View 101 comments" });
    expect(screen.getByTestId("work-item-comments-count")).toHaveTextContent("101");

    await userEvent.click(trigger);
    expect(await screen.findByTestId("mock-comments-panel")).toHaveTextContent("T-001");

    await userEvent.click(trigger);
    fireEvent.contextMenu(screen.getByTestId("task-node-card"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "View 101 comments" }));
    expect(await screen.findByTestId("mock-comments-panel")).toHaveTextContent("T-001");
  });

  it("does not bubble a double click from the Task comment UI", async () => {
    const onParentDoubleClick = vi.fn();
    const t = createTranslator("en");

    render(
      <div role="application" onDoubleClick={onParentDoubleClick}>
        <TaskNodeCard
          data={nodeData({
            commentUi: {
              canvasId: "default",
              taskCommentCount: 1,
              blockCommentCounts: {},
              t
            }
          })}
        />
      </div>
    );

    const trigger = screen.getByRole("button", { name: "View 1 comments" });
    fireEvent.doubleClick(trigger);
    expect(onParentDoubleClick).not.toHaveBeenCalled();

    await userEvent.click(trigger);
    fireEvent.doubleClick(await screen.findByTestId("work-item-comments-popover"));
    expect(onParentDoubleClick).not.toHaveBeenCalled();
  });

  it("opens Block comments from the Block context menu", async () => {
    const blockRef = "T-001#B-001";
    const t = createTranslator("en");
    renderTaskNode(
      nodeData({
        task: {
          ...task("# Prompt"),
          blocks: [
            {
              ref: blockRef,
              blockId: "B-001",
              type: "implementation",
              title: "Implement workspace",
              status: "ready",
              executor: null,
              promptMissing: false,
              exceptionReason: null,
              dispatchable: true
            }
          ]
        },
        commentUi: {
          canvasId: "default",
          taskCommentCount: 0,
          blockCommentCounts: { [blockRef]: 1 },
          t
        }
      })
    );

    fireEvent.contextMenu(screen.getByTestId("task-node-block"));
    await userEvent.click(await screen.findByRole("menuitem", { name: "View 1 comments" }));

    expect(await screen.findByTestId("mock-comments-panel")).toHaveTextContent(blockRef);
  });

  it("shows an unknown Block badge and disables Block Run when Runtime is unavailable", async () => {
    const blockRef = "T-001#B-001";
    const onAutoRunScopeStart = vi.fn().mockResolvedValue(undefined);
    renderTaskNode(
      nodeData({
        task: {
          ...task("# Prompt"),
          blocks: [
            {
              ref: blockRef,
              blockId: "B-001",
              type: "implementation",
              title: "Implement workspace",
              status: "planned",
              executor: null,
              promptMissing: false,
              exceptionReason: null,
              dispatchable: false
            }
          ]
        },
        runtimeOperationsAllowed: false,
        runtimeStatusKnown: false,
        onAutoRunScopeStart
      })
    );

    expect(screen.getByText("B-001 · Runtime status unknown")).toHaveAttribute(
      "data-runtime-status-known",
      "false"
    );
    fireEvent.contextMenu(screen.getByTestId("task-node-block"));
    const runItem = (await screen.findByText("Run This Block")).closest('[role="menuitem"]');
    if (!runItem) throw new Error("block_run_menu_item_missing");
    expect(runItem).toHaveAttribute("data-disabled");
    await userEvent.click(runItem);
    expect(onAutoRunScopeStart).not.toHaveBeenCalled();
  });
});

describe("TaskNodeCard connection handles", () => {
  it("renders stable dependency handles with offset source and target anchors", () => {
    renderTaskNode(nodeData());
    const targetHandles = screen.getAllByTestId("handle-target");
    const sourceHandles = screen.getAllByTestId("handle-source");

    expect(targetHandles).toHaveLength(1);
    expect(targetHandles[0].style.top).toBe("56%");
    expect(targetHandles[0]).toHaveAttribute("data-position", "left");
    expect(targetHandles[0]).toHaveAttribute("data-graph-interaction", "dependency-handle");
    expect(targetHandles[0]).toHaveClass("size-3");

    expect(sourceHandles).toHaveLength(1);
    expect(sourceHandles[0].style.top).toBe("44%");
    expect(sourceHandles[0]).toHaveAttribute("data-position", "right");
    expect(sourceHandles[0]).toHaveAttribute("data-graph-interaction", "dependency-handle");
    expect(sourceHandles[0]).toHaveClass("size-3");
  });

  it("does not open Task Workspace when either dependency handle is clicked", () => {
    const onTaskWorkspaceOpen = vi.fn();
    renderTaskNode(nodeData({ onTaskWorkspaceOpen }));

    fireEvent.click(screen.getByTestId("handle-target"));
    fireEvent.click(screen.getByTestId("handle-source"));

    expect(onTaskWorkspaceOpen).not.toHaveBeenCalled();
  });
});
