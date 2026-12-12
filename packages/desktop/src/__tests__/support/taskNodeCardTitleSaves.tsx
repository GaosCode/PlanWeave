import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEdgesState } from "@xyflow/react";
import userEvent from "@testing-library/user-event";
import type {
  DesktopBridgeApi,
  DesktopGraphEditResult,
  DesktopGraphViewModel
} from "@planweave-ai/runtime";
import { useLayoutEffect, useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { TaskNodeCard } from "../../renderer/graph/TaskNodeCard";
import { useGraphFlowModel } from "../../renderer/hooks/useGraphFlowModel";
import { createTranslator } from "../../renderer/i18n";
import type { AppFlowNode } from "../../renderer/types";
import { createDesktopBridgeMock } from "../desktopBridgeMock";
import { deferred, project, projectSnapshot } from "../helpers/desktopProjectFixtures";
import { graphTaskActions, nodeData, task } from "../helpers/taskNodeCardFixtures";
import {
  cloneDesktopGraphEditResult,
  getGraphViewModel,
  updateTaskTitle as persistTaskTitle
} from "../../../../runtime/src/desktop/index";
import {
  basicManifest,
  createTestWorkspace
} from "../../../../runtime/src/__tests__/promptTestHelpers";
import { inspectCanvasHistory } from "../../../../runtime/src/__tests__/canvasDependencyHistoryTestHelpers";
import {
  createSqlitePlanGraphStore,
  loadPlanGraphPackage
} from "../../../../runtime/src/plangraph/index";
import { resolveProjectCanvasWorkspace } from "../../../../runtime/src/projectGraph/index";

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
  const { useDesktopProject } = await import("../../renderer/hooks/useDesktopProject");
  const { usePromptDrafts } = await import("../../renderer/hooks/usePromptDrafts");
  const data = nodeData();
  const actions = graphTaskActions(data);
  const t = createTranslator("zh-CN");
  const selectedEndpoint = () => "local:manual";
  const runtimeAvailability = { kind: "not_applicable" } as const;
  const setError = vi.fn();
  const updateSettings = vi.fn();
  let refreshProjectSnapshot: () => Promise<void>;
  function TitleDraftCards() {
    const [nodes, setNodes] = useState<AppFlowNode[]>([]);
    const [, setEdges] = useEdgesState([]);
    const live = useDesktopProject({ planweaveHome: "", setError, t, updateSettings });
    useLayoutEffect(() => {
      refreshProjectSnapshot = live.refreshProjectDerivedState;
    }, [live.refreshProjectDerivedState]);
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
      return act(async () => refreshProjectSnapshot());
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
  it.each([
    "local",
    "peer",
    "awaiting receipt"
  ] as const)("uses only the acknowledged title before the graph read: %s", async (outcome) => {
    const manifest = basicManifest({ includeSecondTask: true });
    manifest.nodes[0].title = "A";
    const { root } = await createTestWorkspace(manifest);
    const workspace = await resolveProjectCanvasWorkspace(root, "default");
    const firstRead = deferred<DesktopGraphViewModel>();
    const firstReply = deferred<void>();
    const results: DesktopGraphEditResult[] = [];
    const save = vi.fn<DesktopBridgeApi["updateTaskTitle"]>(async (_ref, id, value, options) => {
      const first = save.mock.calls.length === 1;
      const result = cloneDesktopGraphEditResult(
        await persistTaskTitle(workspace, id, value, options)
      );
      results.push(result);
      if (first && outcome === "awaiting receipt") await firstReply.promise;
      return result;
    });
    const read = vi
      .fn<DesktopBridgeApi["getGraphViewModel"]>()
      .mockReturnValueOnce(firstRead.promise)
      .mockImplementation(() => getGraphViewModel(workspace));
    const { submit, title, version } = await renderTitleDraftCard(save, read);
    const { log } = await createSqlitePlanGraphStore({ projectRoot: workspace });
    await submit("T-001", "First local  ");
    await waitFor(() => expect(results[0]).toMatchObject({ ok: true }));
    if (outcome !== "awaiting receipt") {
      await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    } else {
      expect(read).not.toHaveBeenCalled();
    }
    expect(title()).toHaveValue("First local  ");
    expect(version()).toHaveTextContent("title-a");
    expect((await loadPlanGraphPackage(workspace)).manifest.nodes[0].title).toBe("First local");

    if (outcome === "peer") {
      await expect(persistTaskTitle(workspace, "T-001", "Peer later")).resolves.toMatchObject({
        ok: true
      });
    }
    const previous = await log.latestUndoable();
    if (!previous) throw new Error("Expected acknowledged title history");
    const before = await inspectCanvasHistory(workspace, previous.id);

    await submit("T-001", "Second local");
    await waitFor(() => expect(results).toHaveLength(2));
    expect.soft(save.mock.calls[1]?.[3]).toEqual({
      baseTitle: outcome === "awaiting receipt" ? "A" : "First local"
    });
    const disk = (await loadPlanGraphPackage(workspace)).manifest.nodes[0].title;
    if (outcome === "local") {
      expect.soft(results[1]).toMatchObject({ ok: true });
      expect.soft(disk).toBe("Second local");
      expect.soft((await log.latestUndoable())?.id).toBe(previous.id + 1);
      expect.soft(read).toHaveBeenCalledTimes(2);
      expect.soft(screen.queryByRole("alert")).not.toBeInTheDocument();
    } else {
      expect(results[1]).toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
      });
      expect(disk).toBe(outcome === "peer" ? "Peer later" : "First local");
      expect(await inspectCanvasHistory(workspace, previous.id)).toEqual(before);
      expect(await screen.findByRole("alert")).toHaveTextContent("标题未保存");
    }
    await act(async () => {
      firstReply.resolve();
      firstRead.resolve(titleGraph);
    });
    expect(title()).toHaveValue("Second local");
    if (outcome !== "local") {
      expect(screen.getByRole("alert")).toHaveTextContent("标题未保存");
    }
  });

  it("captures the displayed title if a new graph title arrives before the input updates", () => {
    const onTitleChange = vi.fn();
    const data = nodeData({
      task: { ...titleGraph.tasks[0], title: "Peer title" },
      titleDraft: "A",
      onTitleChange
    });
    render(<TaskNodeCard {...({ data, selected: false } as Parameters<typeof TaskNodeCard>[0])} />);
    const input = screen.getByRole("textbox", { name: "T-001 title" });
    expect(input).toHaveValue("A");
    fireEvent.change(input, { target: { value: "Local draft" } });
    expect(onTitleChange).toHaveBeenCalledWith("T-001", "Local draft", "A");
  });

  it("does not save an untouched title when Tab leaves the card before a peer update is read", async () => {
    const save = vi.fn<DesktopBridgeApi["updateTaskTitle"]>().mockResolvedValue(titleSaved);
    const read = vi.fn().mockResolvedValue(titleGraph);
    const { title, user, refreshSnapshot } = await renderTitleDraftCard(save, read);
    await user.click(title());
    expect(title()).toHaveValue("A");
    await user.tab();
    expect(save).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    await refreshSnapshot({
      ...titleGraph,
      tasks: [{ ...titleGraph.tasks[0], title: "Peer saved" }, titleGraph.tasks[1]]
    });
    expect(title()).toHaveValue("Peer saved");
  });

  it("submits a dirty title with its original base, then allows a deliberate retry with the peer base", async () => {
    const save = vi
      .fn<DesktopBridgeApi["updateTaskTitle"]>()
      .mockResolvedValueOnce(titleConflict)
      .mockResolvedValueOnce(titleSaved);
    const peerGraph = {
      ...titleGraph,
      tasks: [{ ...titleGraph.tasks[0], title: "Peer title" }, titleGraph.tasks[1]]
    };
    const read = vi.fn().mockResolvedValue({
      ...peerGraph,
      tasks: [{ ...peerGraph.tasks[0], title: "Local retry" }, peerGraph.tasks[1]]
    });
    const { title, user, submit, refreshSnapshot } = await renderTitleDraftCard(save, read);
    await user.clear(title());
    await user.type(title(), "Local draft");
    await refreshSnapshot(peerGraph);
    expect(title()).toHaveValue("Local draft");
    await user.tab();
    expect(save.mock.calls[0]?.slice(1)).toEqual(["T-001", "Local draft", { baseTitle: "A" }]);
    expect(await screen.findByRole("alert")).toHaveTextContent("标题未保存");
    expect(read).not.toHaveBeenCalled();
    await user.click(title());
    await user.tab();
    expect(save).toHaveBeenCalledTimes(1);
    await submit("T-001", "Local retry");
    expect(save.mock.calls[1]?.slice(1)).toEqual([
      "T-001",
      "Local retry",
      { baseTitle: "Peer title" }
    ]);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(title()).toHaveValue("Local retry");
  });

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
      {
        projectRoot: project.rootPath,
        canvasId: project.activeCanvasId,
        expectedIdentity: projectInstanceIdentity(project)
      },
      "T-001",
      "B",
      { baseTitle: "A" }
    );
    expect(title()).toHaveValue("B");
    expect(await screen.findByRole("alert")).toHaveTextContent("标题未保存");
    expect(title()).toHaveAccessibleDescription("标题未保存");
    expect(getGraphViewModel).not.toHaveBeenCalled();

    await submit("T-001", "A");

    expect(updateTaskTitle).toHaveBeenNthCalledWith(
      2,
      {
        projectRoot: project.rootPath,
        canvasId: project.activeCanvasId,
        expectedIdentity: projectInstanceIdentity(project)
      },
      "T-001",
      "A",
      { baseTitle: "A" }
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
