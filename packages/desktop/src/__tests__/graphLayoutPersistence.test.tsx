/* @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import type * as React from "react";
import type { DesktopLayout } from "@planweave-ai/runtime";
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getDesktopLayout,
  getProjectOverview,
  resetDesktopLayout,
  resolveTaskCanvasWorkspace,
  saveDesktopLayout
} from "../../../runtime/src/desktop/index.js";
import { withDesktopWorkspaceWrite } from "../../../runtime/src/desktop/workspaceWrite.js";
import {
  basicManifest,
  createTestWorkspace
} from "../../../runtime/src/__tests__/promptTestHelpers.js";
import { layoutPublicationCases } from "./support/layoutPublicationCases";
import { createDesktopBridgeMock } from "./desktopBridgeMock";
import { deferred, project } from "./helpers/desktopProjectFixtures";
import { graph } from "./helpers/graphFixtures";
import { cleanupRendererTestEnvironment } from "./helpers/rendererTestEnvironment";
import { createTranslator } from "../renderer/i18n";
import { defaultDesktopSettings } from "../renderer/settings";
import type { AppFlowNode } from "../renderer/types";

afterEach(cleanupRendererTestEnvironment);

describe("local layout publication", layoutPublicationCases);

describe("layout drag selection ownership", () => {
  it.each([
    "canvas",
    "project",
    "round-trip",
    "reopen",
    "refresh",
    "old-handler",
    "new-drag",
    "position"
  ])("checks the drag before applying positions or saving after %s", async (mode) => {
    const api = createDesktopBridgeMock({
      saveDesktopLayout: vi.fn(async (_reference, value) => value)
    });
    vi.stubGlobal("planweave", api);
    vi.resetModules();
    const { useGraphLayoutActions } = await import("../renderer/hooks/useGraphLayoutActions");
    const { useLerpedNodeDrag } = await import("../renderer/hooks/useLerpedNodeDrag");
    const { useNodesState } = await import("@xyflow/react");
    const setLayout = vi.fn();
    const setError = vi.fn();
    const id = "T-001";
    const initial = { selectedProject: project, canvas: "default", x: 10 };
    let selection = 0;
    const hook = renderHook(
      ({ selectedProject, canvas, x }) => {
        const [nodes, setNodes, onNodesChange] = useNodesState<AppFlowNode>([]);
        const drag = useLerpedNodeDrag({
          nodes,
          setNodes,
          onNodesChange,
          enabled: true,
          scopeKey: selectedProject.projectId + canvas
        });
        const actions = useGraphLayoutActions({
          captureProjectSelection: () => {
            const captured = selection;
            return { isCurrent: () => captured === selection };
          },
          canvasLocator: null,
          selectedProject,
          selectedCanvasId: canvas,
          graph,
          layout: {
            version: "desktop-layout/v1",
            projectId: selectedProject.projectId,
            updatedAt: selectedProject.createdAt,
            nodes: [{ nodeId: id, x, y: 30 }]
          },
          nodes,
          getLayoutNodes: drag.commitDragTargets,
          onNodesChange: drag.onNodesChange,
          setError,
          setLayout,
          workspaceCanvas: null,
          t: createTranslator("en")
        });
        return { ...actions, nodes, setNodes };
      },
      { initialProps: initial }
    );
    const position = (x: number) => ({ x, y: 30 });
    const show = (x: number) =>
      act(() => hook.result.current.setNodes([{ id, position: position(x) }] as AppFlowNode[]));
    const stop = (actions: typeof hook.result.current, x: number) => {
      const node = { id, position: position(x), data: {} };
      return actions.handleNodeDragStop({} as React.MouseEvent, node, [node]);
    };
    show(10);
    const original = hook.result.current;
    act(() => original.handleNodeDragStart());
    if (mode !== "refresh") selection++;
    hook.rerender({
      selectedProject: mode === "project" ? { ...project, projectId: "P-002" } : project,
      canvas: ["project", "refresh", "reopen"].includes(mode) ? "default" : "other",
      x: 520
    });
    if (mode === "round-trip") {
      selection++;
      hook.rerender({ ...initial, x: 520 });
    }
    show(520);
    if (mode === "new-drag") {
      act(() => hook.result.current.handleNodeDragStart());
      hook.rerender({ ...initial, canvas: "other", x: 540 });
    }
    if (mode === "position") {
      await act(async () => {
        hook.result.current.handleNodesChange([
          { type: "position", id, position: position(525), dragging: false },
          { type: "select", id, selected: true }
        ]);
      });
      expect(hook.result.current.nodes[0]).toMatchObject({
        selected: true,
        position: position(525)
      });
    }
    await act(async () => {
      if (mode === "position") {
        for (const dragging of [true, false]) {
          hook.result.current.handleNodesChange([
            { type: "position", id, position: position(158), dragging }
          ]);
        }
      }
      await stop(["old-handler", "new-drag"].includes(mode) ? original : hook.result.current, 158);
    });
    if (mode === "refresh") {
      expect(vi.mocked(api.saveDesktopLayout).mock.calls[0][2]?.base.nodes[0].x).toBe(10);
      expect(hook.result.current.nodes[0].position).toEqual(position(158));
      return;
    }
    expect(api.saveDesktopLayout).not.toHaveBeenCalled();
    expect(hook.result.current.nodes[0].position).toEqual(
      position(mode === "position" ? 525 : 520)
    );
    expect(setLayout).not.toHaveBeenCalled();
    expect(setError).not.toHaveBeenCalled();
    if (mode !== "new-drag") act(() => hook.result.current.handleNodeDragStart());
    await act(async () => stop(hook.result.current, 640));
    expect(api.saveDesktopLayout).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.saveDesktopLayout).mock.calls[0][2]?.base.nodes[0].x).toBe(520);
    expect(hook.result.current.nodes[0].position).toEqual(position(640));
  });
});

describe("layout intent persistence order", () => {
  it.each([
    "mouseup",
    "touchend",
    "touchcancel",
    "external"
  ])("keeps an active preview across its predecessor's confirmation before %s", async (end) => {
    const gate = deferred<void>();
    const save = vi.fn<ReturnType<typeof createDesktopBridgeMock>["saveDesktopLayout"]>(
      async (_ref, value) => {
        await gate.promise;
        return value;
      }
    );
    vi.stubGlobal("planweave", createDesktopBridgeMock({ saveDesktopLayout: save }));
    vi.resetModules();
    const { localLayoutProjectionHarness } = await import(
      "./helpers/workspaceLayoutIntentsHarness"
    );
    const h = localLayoutProjectionHarness();
    const event = {
      type: end.startsWith("touch") ? "touchmove" : "mousemove",
      changedTouches: [{ identifier: 3 }]
    };
    const move = (x: number) => {
      const { actions, node } = h.result.current;
      const position = { x, y: 80 };
      act(() => {
        actions.handleNodeDragStart(event, node, [node]);
        actions.handleNodesChange([{ type: "position", id: node.id, position, dragging: true }]);
        actions.handleNodeDrag(event);
      });
    };
    const release = (x: number, type: string) => {
      const { actions, node } = h.result.current;
      const moved = { ...node, position: { x, y: 80 } };
      actions.handleNodesChange([
        { type: "position", id: node.id, position: moved.position, dragging: false }
      ]);
      return actions.handleNodeDragStop({ ...event, type }, moved, [moved]);
    };
    move(110);
    let first!: Promise<void>;
    act(() => {
      first = release(110, event.type === "mousemove" ? "mouseup" : "touchend");
    });
    move(140);
    expect(h.result.current.node.position.x).toBe(140);
    await act(async () => {
      gate.resolve();
      await first;
    });
    expect(h.result.current.layout?.nodes[0].x).toBe(110);
    expect(h.result.current.node).toMatchObject({ position: { x: 140 }, dragging: true });
    if (end === "external") {
      const { layout, setLayout } = h.result.current;
      if (!layout) throw new Error("Missing saved layout");
      act(() => setLayout({ ...layout, nodes: [{ ...layout.nodes[0], x: 335 }] }));
    }
    await act(async () => release(140, end === "external" ? "mouseup" : end));
    const expected = end === "external" ? 335 : end === "touchcancel" ? 110 : 140;
    expect(h.result.current.node.position.x).toBe(expected);
    expect(h.result.current.node.dragging).toBeFalsy();
    expect(save.mock.calls.map((call) => call[1].nodes[0].x)).toEqual(
      expected === 140 ? [110, 140] : [110]
    );
    h.unmount();
  });

  it.each([
    ["save", "reset", "after-stop"],
    ["reset", "save", "after-stop"],
    ["save", "save", "before-start"],
    ["save", "save", "during-drag"],
    ["save", "save", "after-stop"],
    ["save", "save", "rejected-during-drag"],
    ["save", "save", "three-queued"]
  ] as const)("persists the final intent for %s then %s with ack %s", async (first, last, timing) => {
    const { root } = await createTestWorkspace();
    const selectedProject = await getProjectOverview(root);
    const owner = {
      projectRoot: selectedProject.rootPath,
      expectedIdentity: projectInstanceIdentity(selectedProject),
      checkSession: () => true
    };
    const workspace = await resolveTaskCanvasWorkspace(root, "default");
    const initial = await getDesktopLayout(workspace);
    const releaseFirst = deferred<void>();
    const enteredFirst = deferred<void>();
    let calls = 0;
    let secondStartedEarly = false;
    let released = false;
    const orderedIo = async (write: () => Promise<DesktopLayout>) => {
      calls += 1;
      if (calls === 1) {
        enteredFirst.resolve();
        await releaseFirst.promise;
        if (timing === "rejected-during-drag") throw new Error("First write rejected");
      } else if (!released) secondStartedEarly = true;
      return write();
    };
    const api = createDesktopBridgeMock({
      saveDesktopLayout: vi.fn((_reference, value, intent) =>
        orderedIo(() =>
          withDesktopWorkspaceWrite(owner, () => saveDesktopLayout(workspace, value, intent))
        )
      ),
      resetDesktopLayout: vi.fn((_reference, intent) =>
        orderedIo(() =>
          withDesktopWorkspaceWrite(owner, () => resetDesktopLayout(workspace, intent))
        )
      )
    });
    vi.stubGlobal("planweave", api);
    vi.resetModules();
    const { useGraphPaletteActions } = await import("../renderer/hooks/useGraphPaletteActions");
    const setLayout = vi.fn();
    const setError = vi.fn();
    const hook = renderHook(
      ({ view }) =>
        useGraphPaletteActions({
          captureProjectSelection: () => ({ isCurrent: () => true }),
          flowInstance: null,
          graph,
          layout: view,
          nodes: [{ id: "T-001", position: { x: 0, y: 0 } }] as AppFlowNode[],
          loadProject: vi.fn(),
          refreshProjectDerivedState: vi.fn(),
          selectedCanvasId: "default",
          selectedProject,
          selectedBlock: null,
          selectedTaskPanelId: null,
          setLayout,
          setError,
          selectTaskPanel: vi.fn(),
          settings: defaultDesktopSettings,
          t: createTranslator("en")
        }),
      { initialProps: { view: initial } }
    );
    const invoke = (kind: "save" | "reset", x: number) => {
      if (kind === "reset") return hook.result.current.resetLayout();
      const node = { id: "T-001", position: { x, y: 180 }, data: {} };
      return hook.result.current.handleNodeDragStop({} as React.MouseEvent, node, [node]);
    };
    const settleFirst = async () => {
      await act(async () => {
        released = true;
        releaseFirst.resolve();
        await firstWrite;
      });
      const saved = setLayout.mock.lastCall?.[0];
      if (saved) hook.rerender({ view: saved });
    };
    let firstWrite!: Promise<void>;
    let middleWrite: Promise<void> | undefined;
    let lastWrite!: Promise<void>;
    act(() => {
      if (first === "save") hook.result.current.handleNodeDragStart();
      firstWrite = invoke(first, 120);
    });
    await enteredFirst.promise;
    if (timing === "before-start") await settleFirst();
    if (last === "save") act(() => hook.result.current.handleNodeDragStart());
    if (timing === "during-drag" || timing === "rejected-during-drag") await settleFirst();
    act(() => {
      if (timing === "three-queued") {
        middleWrite = invoke("save", 600);
        hook.result.current.handleNodeDragStart();
      }
      lastWrite = invoke(last, 900);
    });
    if (!released) await settleFirst();
    await act(async () => {
      await Promise.all([middleWrite, lastWrite]);
    });
    expect(secondStartedEarly).toBe(false);
    expect(setError.mock.calls.filter(([message]) => message !== null)).toEqual(
      timing === "rejected-during-drag" ? [["First write rejected"]] : []
    );
    const reopened = await getDesktopLayout(await resolveTaskCanvasWorkspace(root, "default"));
    expect(reopened.nodes).toEqual(last === "reset" ? [] : [{ nodeId: "T-001", x: 900, y: 180 }]);
    expect(setLayout).toHaveBeenCalledTimes(
      timing === "before-start" || timing === "during-drag" ? 2 : 1
    );
    expect(setLayout).toHaveBeenLastCalledWith(reopened);
    if (first === "save" && last === "save") {
      const expectedBases =
        timing === "three-queued"
          ? [undefined, 120, 600]
          : [undefined, timing === "rejected-during-drag" ? undefined : 120];
      expect(
        vi.mocked(api.saveDesktopLayout).mock.calls.map(([, , intent]) => intent?.base.nodes[0]?.x)
      ).toEqual(expectedBases);
    }
  });

  it.each([
    ["peer", "unchanged"],
    ["pair", "unchanged"],
    ["reset", "unchanged"],
    ["first", "unchanged"],
    ["peer", "first-ack-before"],
    ["peer", "drop-row"],
    ["pair", "reverse-rows"],
    ["reset", "drop-row"]
  ] as const)("preserves complete ordered layout groups for %s with %s", async (edit, timing) => {
    const { root } = await createTestWorkspace(basicManifest({ includeSecondTask: true }));
    const selectedProject = await getProjectOverview(root);
    const owner = {
      projectRoot: selectedProject.rootPath,
      expectedIdentity: projectInstanceIdentity(selectedProject),
      checkSession: () => true
    };
    const workspace = await resolveTaskCanvasWorkspace(root, "default");
    const persist = (value: DesktopLayout, intent?: Parameters<typeof saveDesktopLayout>[2]) =>
      withDesktopWorkspaceWrite(owner, () => saveDesktopLayout(workspace, value, intent));
    const empty = await getDesktopLayout(workspace);
    const a = { nodeId: "T-001", x: 10, y: 20 };
    const b1 = { nodeId: "T-002", x: 20, y: 21 };
    const b2 = { nodeId: "T-002", x: 25, y: 28 };
    const initial = await persist({ ...empty, nodes: [b1, a, b2] });
    const enteredFirst = deferred<void>();
    const releaseFirst = deferred<void>();
    const api = createDesktopBridgeMock({
      saveDesktopLayout: vi.fn((_reference, value, intent) => persist(value, intent)),
      resetDesktopLayout: vi.fn((_reference, intent) =>
        withDesktopWorkspaceWrite(owner, () => resetDesktopLayout(workspace, intent))
      )
    });
    vi.mocked(api.saveDesktopLayout).mockImplementationOnce(async (_reference, value, intent) => {
      enteredFirst.resolve();
      await releaseFirst.promise;
      return persist(value, intent);
    });
    vi.stubGlobal("planweave", api);
    vi.resetModules();
    const { useGraphPaletteActions } = await import("../renderer/hooks/useGraphPaletteActions");
    const setLayout = vi.fn();
    const setError = vi.fn();
    const hook = renderHook(
      ({ view }) =>
        useGraphPaletteActions({
          captureProjectSelection: () => ({ isCurrent: () => true }),
          flowInstance: null,
          graph,
          layout: view,
          nodes: [],
          loadProject: vi.fn(),
          refreshProjectDerivedState: vi.fn(),
          selectedCanvasId: "default",
          selectedProject,
          selectedBlock: null,
          selectedTaskPanelId: null,
          setLayout,
          setError,
          selectTaskPanel: vi.fn(),
          settings: defaultDesktopSettings,
          t: createTranslator("en")
        }),
      { initialProps: { view: initial } }
    );
    const dragA = { id: a.nodeId, position: { x: 120, y: 180 }, data: {} };
    const drag = (dragged: (typeof dragA)[]) => {
      hook.result.current.handleNodeDragStart();
      return hook.result.current.handleNodeDragStop({} as React.MouseEvent, dragged[0], dragged);
    };
    let first!: Promise<void>;
    act(() => {
      first = drag([dragA]);
    });
    await enteredFirst.promise;
    const external = timing === "drop-row" || timing === "reverse-rows";
    const firstSaved = { nodeId: a.nodeId, ...dragA.position };
    const settleFirst = () =>
      act(async () => {
        releaseFirst.resolve();
        await first;
      });
    if (timing === "drop-row") await persist({ ...initial, nodes: [a, b2] });
    if (timing === "reverse-rows") await persist({ ...initial, nodes: [b2, a, b1] });
    if (timing === "first-ack-before") {
      await settleFirst();
      hook.rerender({ view: await getDesktopLayout(workspace) });
    }
    const lastA = { ...dragA, position: { x: 800, y: 180 } };
    const lastB = { id: b1.nodeId, position: { x: 900, y: 180 }, data: {} };
    let last!: Promise<void>;
    act(() => {
      if (edit === "reset") last = hook.result.current.resetLayout();
      else if (edit === "first") last = drag([lastA]);
      else last = drag(edit === "pair" ? [lastA, lastB] : [lastB]);
    });
    if (timing !== "first-ack-before") {
      expect(api.saveDesktopLayout).toHaveBeenCalledTimes(1);
      expect(api.resetDesktopLayout).not.toHaveBeenCalled();
      await settleFirst();
    }
    await act(async () => {
      await last;
    });
    expect(api.saveDesktopLayout).toHaveBeenCalledTimes(edit === "reset" ? 1 : 2);
    expect(api.resetDesktopLayout).toHaveBeenCalledTimes(edit === "reset" ? 1 : 0);
    const intent =
      edit === "reset"
        ? vi.mocked(api.resetDesktopLayout).mock.lastCall?.[1]
        : vi.mocked(api.saveDesktopLayout).mock.lastCall?.[2];
    expect(intent?.base.nodes).toEqual([
      b1,
      edit === "peer" && timing !== "first-ack-before" ? a : firstSaved,
      b2
    ]);
    const reopened = await getDesktopLayout(await resolveTaskCanvasWorkspace(root, "default"));
    if (external) {
      expect(setError.mock.calls.filter(([message]) => message !== null)).toEqual([
        ["The desktop layout changed during the command. Reload the canvas and retry."]
      ]);
      expect(setLayout).not.toHaveBeenCalled();
      expect(reopened.nodes).toEqual(
        timing === "drop-row" ? [firstSaved, b2] : [b2, firstSaved, b1]
      );
    } else {
      expect(setError.mock.calls.filter(([message]) => message !== null)).toEqual([]);
      expect(setLayout).toHaveBeenLastCalledWith(reopened);
      const savedA = { nodeId: a.nodeId, ...lastA.position };
      const savedB = { nodeId: b1.nodeId, ...lastB.position };
      if (edit === "reset") expect(reopened.nodes).toEqual([]);
      else if (edit === "first") expect(reopened.nodes).toEqual([b1, savedA, b2]);
      else expect(reopened.nodes).toEqual([savedB, edit === "pair" ? savedA : firstSaved]);
    }
  });

  it.each([
    false,
    true
  ])("keeps external positions out of an earlier ack that settles during drag = %s", async (settlesInDrag) => {
    const initial: DesktopLayout = {
      version: "desktop-layout/v1",
      projectId: project.projectId,
      updatedAt: "2026-12-14T00:00:00Z",
      nodes: [
        { nodeId: "T-001", x: 10, y: 11 },
        { nodeId: "T-002", x: 20, y: 21 }
      ]
    };
    const firstAck = deferred<DesktopLayout>();
    const saveDesktopLayout = vi
      .fn()
      .mockReturnValueOnce(firstAck.promise)
      .mockRejectedValueOnce(new Error("T-002 layout changed"));
    const api = createDesktopBridgeMock({ saveDesktopLayout });
    vi.stubGlobal("planweave", api);
    vi.resetModules();
    const { useGraphPaletteActions } = await import("../renderer/hooks/useGraphPaletteActions");
    const setError = vi.fn();
    const hook = renderHook(() =>
      useGraphPaletteActions({
        captureProjectSelection: () => ({ isCurrent: () => true }),
        flowInstance: null,
        graph,
        layout: initial,
        nodes: [],
        loadProject: vi.fn(),
        refreshProjectDerivedState: vi.fn(),
        selectedCanvasId: "default",
        selectedProject: project,
        selectedBlock: null,
        selectedTaskPanelId: null,
        setLayout: vi.fn(),
        setError,
        selectTaskPanel: vi.fn(),
        settings: defaultDesktopSettings,
        t: createTranslator("en")
      })
    );
    const firstNode = { id: "T-001", position: { x: 800, y: 11 }, data: {} };
    const lastNodes = [
      { ...firstNode, position: { x: 900, y: 11 } },
      { id: "T-002", position: { x: 901, y: 21 }, data: {} }
    ];
    const [leadNode] = lastNodes;
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = hook.result.current.handleNodeDragStop({} as React.MouseEvent, firstNode, [
        firstNode
      ]);
      hook.result.current.handleNodeDragStart();
    });
    const settleFirst = () =>
      act(async () => {
        firstAck.resolve({
          ...initial,
          nodes: [
            { nodeId: "T-001", x: 800, y: 11 },
            { nodeId: "T-002", x: 987, y: 21 }
          ]
        });
        await first;
      });
    if (settlesInDrag) await settleFirst();
    act(() => {
      second = hook.result.current.handleNodeDragStop({} as React.MouseEvent, leadNode, lastNodes);
    });
    expect(saveDesktopLayout).toHaveBeenCalledTimes(settlesInDrag ? 2 : 1);
    if (!settlesInDrag) await settleFirst();
    await act(async () => {
      await second;
    });
    expect(saveDesktopLayout).toHaveBeenCalledTimes(2);
    expect(saveDesktopLayout).toHaveBeenLastCalledWith(
      expect.objectContaining({ canvasId: "default" }),
      {
        ...initial,
        nodes: [
          { nodeId: "T-001", x: 900, y: 11 },
          { nodeId: "T-002", x: 901, y: 21 }
        ]
      },
      {
        base: {
          ...initial,
          nodes: [
            { nodeId: "T-001", x: 800, y: 11 },
            { nodeId: "T-002", x: 20, y: 21 }
          ]
        },
        nodeIds: ["T-001", "T-002"]
      }
    );
    expect(setError).toHaveBeenLastCalledWith("T-002 layout changed");
  });
});
