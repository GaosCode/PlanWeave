/* @vitest-environment jsdom */

import { act, cleanup, renderHook } from "@testing-library/react";
import { useCallback, useState } from "react";
import { applyNodeChanges } from "@xyflow/react";
import type { Node, NodePositionChange, OnNodesChange } from "@xyflow/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useLerpedNodeDrag } from "../renderer/hooks/useLerpedNodeDrag";
import { createDesktopBridgeMock } from "./desktopBridgeMock";
import { project, layout } from "./helpers/desktopProjectFixtures";
import { graph } from "./helpers/graphFixtures";
import { createTranslator } from "../renderer/i18n";
import { stubAnimationFrame, testInterruptedGraphDrag } from "./support/graphTouchDrag";
import type { AppFlowNode } from "../renderer/types";

type TestNode = Node<{ label: string }, "task">;

type MatchMediaStub = {
  mediaQueryList: MediaQueryList;
  setMatches: (matches: boolean) => void;
};

function createNode(id: string, x: number, y: number): TestNode {
  return {
    id,
    type: "task",
    position: { x, y },
    data: { label: id }
  };
}

function createDraggingNode(id: string, x: number, y: number): TestNode {
  return {
    ...createNode(id, x, y),
    dragging: true
  };
}

function dragPositionChange(id: string, x: number, y: number): NodePositionChange {
  return {
    id,
    type: "position",
    position: { x, y },
    dragging: true
  };
}

function stopDraggingChange(id: string, x: number, y: number): NodePositionChange {
  return {
    id,
    type: "position",
    position: { x, y },
    dragging: false
  };
}

function stubReducedMotion(matches: boolean): MatchMediaStub {
  let currentMatches = matches;
  const listeners = new Set<EventListener>();
  const mediaQueryList = {
    get matches() {
      return currentMatches;
    },
    media: "(prefers-reduced-motion: reduce)",
    onchange: null,
    addEventListener: vi.fn((_event: "change", listener: EventListener) => {
      listeners.add(listener);
    }),
    removeEventListener: vi.fn((_event: "change", listener: EventListener) => {
      listeners.delete(listener);
    }),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => true)
  } satisfies MediaQueryList;

  vi.stubGlobal(
    "matchMedia",
    vi.fn((): MediaQueryList => mediaQueryList)
  );

  return {
    mediaQueryList,
    setMatches(nextMatches: boolean) {
      currentMatches = nextMatches;
      const event = new Event("change");
      for (const listener of listeners) {
        listener(event);
      }
    }
  };
}

function useHarness(
  initialNodes: TestNode[],
  enabled: boolean,
  scopeKey = "canvas-a",
  scopeOwner?: object
) {
  const [nodes, setNodes] = useState(initialNodes);
  const onNodesChange = useCallback<OnNodesChange<TestNode>>((changes) => {
    setNodes((currentNodes) => applyNodeChanges(changes, currentNodes));
  }, []);
  const options = {
    nodes,
    setNodes,
    onNodesChange,
    enabled,
    scopeKey,
    scopeOwner,
    alpha: 0.5,
    epsilon: 0.01
  };
  const lerpedDrag = useLerpedNodeDrag(options);

  return {
    ...lerpedDrag,
    nodes,
    setNodes
  };
}

beforeEach(() => {
  stubReducedMotion(false);
  stubAnimationFrame();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("useLerpedNodeDrag", () => {
  for (const enabled of [false, true]) {
    testInterruptedGraphDrag(enabled);
    it.each([
      "interrupted-late-move",
      "touch-threshold-touch-up",
      "touch-threshold-mouse-up",
      "touch-threshold-cancel",
      "touch-threshold-continue",
      "touch-mouse-up",
      "touch-touch-up",
      "touch-tap-mouse-up",
      "touch-tap-touch-up",
      "touch-cancel",
      "touch-refresh-cancel",
      "touch-continue",
      "touch-other",
      "touch-other-cancel",
      "mouse-threshold",
      "mouse-threshold-cancel",
      "tap-end",
      "tap-cancel",
      "steady-same",
      "steady-same-reverse",
      "steady-same-cancel",
      "steady-same-late-cancel",
      "steady-other",
      "steady-other-reverse",
      "steady-other-cancel",
      "old-first",
      "fresh-first",
      "same-node",
      "cancel",
      "cancel-refresh",
      "cancel-reset",
      "anonymous"
    ])(`isolates overlapping inputs with motion=${enabled} and %s`, async (order) => {
      const api = createDesktopBridgeMock({
        saveDesktopLayout: vi.fn(async (_ref, value) => value)
      });
      vi.stubGlobal("planweave", api);
      vi.resetModules();
      const { useGraphLayoutActions } = await import("../renderer/hooks/useGraphLayoutActions");
      const { useNodesState } = await import("@xyflow/react");
      const frames = stubAnimationFrame();
      const node = (id: string, x: number) => ({ id, position: { x, y: 2 }, data: {} });
      const pair = (x: number) => [node("A", x), node("B", 415)] as AppFlowNode[];
      let owner = {};
      const { result, rerender } = renderHook(
        ({ x }) => {
          const [nodes, setNodes, onNodesChange] = useNodesState<AppFlowNode>(pair(x));
          const lerp = useLerpedNodeDrag({
            nodes,
            setNodes,
            onNodesChange,
            scopeKey: "default",
            scopeOwner: owner,
            enabled
          });
          const actions = useGraphLayoutActions({
            captureProjectSelection: () => {
              const selection = owner;
              return { isCurrent: () => owner === selection };
            },
            selectedCanvasId: "default",
            selectedProject: project,
            canvasLocator: null,
            graph: {
              ...graph,
              tasks: graph.tasks.map((task, i) => ({ ...task, taskId: i === 0 ? "A" : "B" }))
            },
            nodes,
            layout: {
              ...layout,
              nodes: pair(x)
                .filter((n) => !(order === "cancel-reset" && x === 814 && n.id === "A"))
                .map((n) => ({ nodeId: n.id, ...n.position }))
            },
            getLayoutNodes: lerp.commitDragTargets,
            onNodesChange: lerp.onNodesChange,
            workspaceCanvas: null,
            setLayout: vi.fn(),
            setError: vi.fn(),
            t: createTranslator("en")
          });
          return { ...actions, nodes, setNodes };
        },
        { initialProps: { x: 1 } }
      );
      const event = (type: string) =>
        order === "anonymous"
          ? {}
          : {
              type,
              changedTouches: type.startsWith("touch") ? [{ identifier: 0 }] : undefined
            };
      const start = (type: string) => act(() => result.current.handleNodeDragStart(event(type)));
      const move = (type: string, id: string, x: number) =>
        act(() => {
          result.current.handleNodesChange([dragPositionChange(id, x, 2)]);
          if (order !== "anonymous") result.current.handleNodeDrag?.(event(type));
        });
      const stop = (type: string, id: string, x: number) =>
        act(async () => {
          result.current.handleNodesChange([stopDraggingChange(id, x, 2)]);
          const end = node(id, x);
          await result.current.handleNodeDragStop(event(type), end, [end]);
        });
      const settle = () => {
        for (let i = 0; i < 16 && frames.pendingFrameCount; i++) act(() => frames.runNextFrame());
        expect(frames.pendingFrameCount).toBe(0);
      };
      if (order === "interrupted-late-move") {
        start("touchmove");
        move("touchmove", "A", 81);
        settle();
        act(() => {
          const second = { identifier: 1 };
          window.dispatchEvent(
            Object.assign(new Event("touchstart"), {
              changedTouches: [second],
              touches: [{ identifier: 0 }, second]
            })
          );
          window.dispatchEvent(new MouseEvent("mousedown", { buttons: 1 }));
        });
        start("mousemove");
        move("mousemove", "A", 42);
        move("touchmove", "A", 155);
        move("touchmove", "A", 174);
        settle();
        expect(result.current.nodes[0].position.x).toBe(42);
        await stop("mouseup", "A", 42);
        await stop("touchend", "A", 174);
        settle();
        expect(result.current.nodes[0].position.x).toBe(42);
        expect(result.current.nodes[0].dragging).toBeFalsy();
        expect(api.saveDesktopLayout).toHaveBeenCalledTimes(1);
        expect(vi.mocked(api.saveDesktopLayout).mock.calls[0][1].nodes).toEqual([
          { nodeId: "A", x: 42, y: 2 }
        ]);
        return;
      }
      if (order.startsWith("touch-")) {
        start("touchmove");
        const threshold = order.startsWith("touch-threshold");
        const held = threshold ? 1 : 81;
        const continued = order.endsWith("continue");
        if (!threshold) move("touchmove", "A", held);
        settle();
        window.dispatchEvent(new MouseEvent("mousedown", { buttons: 1 }));
        const other = order.startsWith("touch-other");
        const cancel = order.endsWith("cancel");
        const touchFirst = order.endsWith("touch-up") || order === "touch-other-cancel";
        const mouseId = other ? "B" : "A";
        if (other) start("mousemove");
        if (!order.includes("tap")) move("mousemove", mouseId, 31);
        settle();
        expect(result.current.nodes.map((n) => n.position.x)).toEqual(
          other ? [1, 31] : [held, 415]
        );
        const end = cancel ? "touchcancel" : "touchend";
        if (touchFirst) {
          await stop(end, "A", 31);
          if (!other) {
            start("mousemove");
            move("mousemove", "A", 91);
          }
        }
        await stop("mouseup", mouseId, 31);
        if (!touchFirst) {
          if (other) await stop(end, "A", 81);
          else {
            expect(api.saveDesktopLayout).not.toHaveBeenCalled();
            if (continued) {
              start("touchmove");
              move("touchmove", "A", 102);
              await stop(end, "A", 102);
            } else {
              if (order === "touch-refresh-cancel") {
                rerender({ x: 814 });
                act(() => result.current.setNodes(pair(814)));
              }
              await act(async () => {
                window.dispatchEvent(
                  Object.assign(new Event(end), { changedTouches: [{ identifier: 0 }] })
                );
              });
            }
          }
        }
        settle();
        const x = continued ? 102 : order === "touch-refresh-cancel" ? 814 : cancel ? 1 : held;
        expect(result.current.nodes.map((n) => n.position.x)).toEqual(other ? [1, 31] : [x, 415]);
        expect(result.current.nodes.some((n) => n.dragging)).toBe(false);
        const count = (cancel && !other) || (threshold && !continued) ? 0 : 1;
        expect(api.saveDesktopLayout).toHaveBeenCalledTimes(count);
        if (count)
          expect(vi.mocked(api.saveDesktopLayout).mock.calls[0][1].nodes).toEqual([
            { nodeId: mouseId, x: other ? 31 : x, y: 2 }
          ]);
        window.dispatchEvent(new MouseEvent("mousedown", { buttons: 1 }));
        start("mousemove");
        move("mousemove", "A", 222);
        await stop("mouseup", "A", 222);
        expect(api.saveDesktopLayout).toHaveBeenCalledTimes(count + 1);
        expect(result.current.nodes[0].position.x).toBe(222);
        return;
      }
      if (order.startsWith("mouse-threshold")) {
        act(() => result.current.handleNodeDragStart(event("mousemove"), node("A", 1)));
        move("touchmove", "A", 11);
        move("touchmove", "A", 31);
        settle();
        expect(result.current.nodes[0].position.x).toBe(21);
        await stop("mouseup", "A", 31);
        expect(api.saveDesktopLayout).not.toHaveBeenCalled();
        const cancel = order.endsWith("cancel");
        await act(async () => {
          window.dispatchEvent(
            Object.assign(new Event(cancel ? "touchcancel" : "touchend"), {
              changedTouches: [{ identifier: 0 }]
            })
          );
        });
        expect(result.current.nodes[0].position.x).toBe(cancel ? 1 : 21);
        expect(api.saveDesktopLayout).toHaveBeenCalledTimes(cancel ? 0 : 1);
        expect(result.current.nodes[0].dragging).toBe(false);
        return;
      }
      start("mousemove");
      move("mousemove", "A", 81);
      if (order.startsWith("tap-")) {
        const held = node("A", 81);
        await act(async () => {
          const end = event(order === "tap-end" ? "touchend" : "touchcancel");
          await result.current.handleNodeDragStop(end, held, [held]);
        });
        expect(result.current.nodes[0].position.x).toBe(1);
        expect(result.current.nodes[0].dragging).toBe(false);
        expect(api.saveDesktopLayout).not.toHaveBeenCalled();
        expect(frames.pendingFrameCount).toBe(0);
        return;
      }
      if (order.startsWith("steady-")) {
        const same = order.startsWith("steady-same");
        const cancel = order.endsWith("cancel");
        const mouseFirst = !order.endsWith("reverse") && (!cancel || order.endsWith("late-cancel"));
        const id = same ? "A" : "B";
        settle();
        if (!same) start("touchmove");
        move("touchmove", id, 376);
        move("touchmove", id, 336);
        settle();
        const preview = same ? [41, 415] : [1, 336];
        expect(result.current.nodes.map((n) => n.position.x)).toEqual(preview);
        if (mouseFirst) {
          await stop("mouseup", "A", same ? 336 : 81);
          expect(result.current.nodes.map((n) => n.position.x)).toEqual(preview);
          expect(api.saveDesktopLayout).not.toHaveBeenCalled();
        }
        const end = cancel ? "touchcancel" : "touchend";
        if (same && mouseFirst) {
          await act(async () => {
            window.dispatchEvent(
              Object.assign(new Event(end), { changedTouches: [{ identifier: 0 }] })
            );
          });
        } else {
          await stop(end, id, 336);
          if (!same && !mouseFirst) await stop("mouseup", "A", 81);
        }
        if (same && !mouseFirst) {
          act(() =>
            result.current.handleNodeDragStart(new MouseEvent("mousemove", { buttons: 1 }))
          );
          move("mousemove", "A", 490);
          await stop("mouseup", "A", 490);
        }
        settle();
        expect(result.current.nodes.map((n) => n.position.x)).toEqual(cancel ? [1, 415] : preview);
        expect(result.current.nodes.some((n) => n.dragging)).toBe(false);
        expect(api.saveDesktopLayout).toHaveBeenCalledTimes(cancel ? 0 : 1);
        if (!cancel)
          expect(vi.mocked(api.saveDesktopLayout).mock.calls[0][1].nodes).toEqual([
            { nodeId: id, x: same ? 41 : 336, y: 2 }
          ]);
        window.dispatchEvent(new MouseEvent("mousedown", { buttons: 1 }));
        start("mousemove");
        move("mousemove", "A", 220);
        await stop("mouseup", "A", 220);
        expect(result.current.nodes[0].position.x).toBe(220);
        expect(api.saveDesktopLayout).toHaveBeenCalledTimes(cancel ? 1 : 2);
        return;
      }
      owner = {};
      rerender({ x: -120 });
      act(() => result.current.setNodes(pair(-120)));
      const target = order === "same-node" ? "A" : "B";
      start("touchmove");
      const freshFirst = order === "fresh-first";
      if (order !== "anonymous") move("touchmove", target, 360);
      if (freshFirst) await stop("touchend", target, 360);
      const before = result.current.nodes;
      const pending = frames.pendingFrameCount;
      move("mousemove", "A", 120);
      await stop("mouseup", "A", 120);
      expect(result.current.nodes).toEqual(before);
      expect(frames.pendingFrameCount).toBe(pending);
      expect(api.saveDesktopLayout).toHaveBeenCalledTimes(freshFirst ? 1 : 0);
      if (order === "cancel-refresh" || order === "cancel-reset") {
        rerender({ x: 814 });
        const updated = pair(814);
        if (order === "cancel-reset") updated[0].position = { x: 80, y: 80 };
        act(() => result.current.setNodes(updated));
        move("touchmove", "A", 302);
        move("touchmove", "B", 360);
        await act(async () => {
          const end = node("B", 360);
          await result.current.handleNodeDragStop(event("touchcancel"), end, [node("A", 302), end]);
        });
        expect(result.current.nodes.map((n) => n.position)).toEqual(updated.map((n) => n.position));
        expect(api.saveDesktopLayout).not.toHaveBeenCalled();
        expect(frames.pendingFrameCount).toBe(0);
        return;
      }
      if (order === "cancel") {
        await stop("touchcancel", target, 360);
        expect(api.saveDesktopLayout).not.toHaveBeenCalled();
        expect(frames.pendingFrameCount).toBe(0);
        expect(result.current.nodes.map((n) => n.position.x)).toEqual([-120, 415]);
        start("touchmove");
      }
      if (!freshFirst) {
        move("touchmove", target, 360);
        await stop("touchend", target, 360);
      }
      expect(api.saveDesktopLayout).toHaveBeenCalledTimes(1);
      expect(vi.mocked(api.saveDesktopLayout).mock.calls[0][1].nodes).toEqual([
        { nodeId: target, x: 360, y: 2 }
      ]);
      expect(result.current.nodes.map((n) => n.position.x)).toEqual(
        target === "A" ? [360, 415] : [-120, 360]
      );
    });
  }

  it("applies position changes directly when disabled", () => {
    const { result } = renderHook(() => useHarness([createNode("T-001", 0, 0)], false));

    act(() => {
      result.current.onNodesChange([dragPositionChange("T-001", 100, 80)]);
    });

    expect(result.current.nodes[0].position).toEqual({ x: 100, y: 80 });
    expect(result.current.isAnimating).toBe(false);
  });

  it("applies position changes directly when system reduced motion is enabled", () => {
    stubReducedMotion(true);
    const { result } = renderHook(() => useHarness([createNode("T-001", 0, 0)], true));

    act(() => {
      result.current.onNodesChange([dragPositionChange("T-001", 100, 80)]);
    });

    expect(result.current.nodes[0].position).toEqual({ x: 100, y: 80 });
    expect(result.current.isAnimating).toBe(false);
  });

  it("records dragging targets without snapping immediately", () => {
    const { result } = renderHook(() => useHarness([createNode("T-001", 0, 0)], true));

    act(() => {
      result.current.onNodesChange([dragPositionChange("T-001", 100, 80)]);
    });

    expect(result.current.nodes[0].position).toEqual({ x: 0, y: 0 });
    expect(result.current.nodes[0].dragging).toBe(true);
    expect(result.current.isAnimating).toBe(true);
  });

  it("moves rendered positions toward active targets on animation frames", () => {
    const animationFrame = stubAnimationFrame();
    const { result } = renderHook(() => useHarness([createNode("T-001", 0, 0)], true));

    act(() => {
      result.current.onNodesChange([dragPositionChange("T-001", 100, 80)]);
    });

    act(() => {
      animationFrame.runNextFrame();
    });

    expect(result.current.nodes[0].position).toEqual({ x: 50, y: 40 });

    act(() => {
      animationFrame.runNextFrame(32);
    });

    expect(result.current.nodes[0].position).toEqual({ x: 75, y: 60 });
  });

  it("settles all selected nodes on exact targets and leaves unselected nodes in place", () => {
    const animationFrame = stubAnimationFrame();
    const unselected = createNode("T-003", 24, 50);
    const { result } = renderHook(() =>
      useHarness([createNode("T-001", 0, 0), createNode("T-002", 40, 60), unselected], true)
    );

    act(() => {
      result.current.onNodesChange([
        dragPositionChange("T-001", 100, 80),
        dragPositionChange("T-002", 140, 140)
      ]);
    });

    for (let frame = 0; frame < 15; frame += 1) {
      act(() => {
        animationFrame.runNextFrame(16 * (frame + 1));
      });
    }

    expect(result.current.nodes[0].position).toEqual({ x: 100, y: 80 });
    expect(result.current.nodes[1].position).toEqual({ x: 140, y: 140 });
    expect(result.current.nodes[2]).toBe(unselected);
    expect(result.current.isAnimating).toBe(false);
    expect(animationFrame.pendingFrameCount).toBe(0);
  });

  it("drops deleted targets and interpolates surviving targets from externally updated positions", () => {
    const animationFrame = stubAnimationFrame();
    const { result } = renderHook(() =>
      useHarness([createNode("T-001", 0, 0), createNode("T-002", 40, 60)], true)
    );

    act(() => {
      result.current.onNodesChange([
        dragPositionChange("T-001", 100, 80),
        dragPositionChange("T-002", 140, 140)
      ]);
    });
    act(() => {
      animationFrame.runNextFrame();
    });
    expect(animationFrame.pendingFrameCount).toBe(1);

    act(() => {
      result.current.setNodes([createNode("T-002", 120, 130)]);
      animationFrame.runNextFrame(32);
    });

    expect(result.current.nodes).toEqual([createNode("T-002", 130, 135)]);
    for (let frame = 3; frame <= 13; frame += 1) {
      act(() => {
        animationFrame.runNextFrame(16 * frame);
      });
    }
    expect(result.current.nodes).toEqual([createNode("T-002", 140, 140)]);
    expect(result.current.isAnimating).toBe(false);
    expect(animationFrame.pendingFrameCount).toBe(0);
  });

  it("keeps converging when a queued position update moves a nearly settled node away", () => {
    const animationFrame = stubAnimationFrame();
    const { result } = renderHook(() => useHarness([createNode("T-001", 99.995, 0)], true), {
      reactStrictMode: true
    });

    act(() => {
      result.current.onNodesChange([dragPositionChange("T-001", 100, 0)]);
    });
    act(() => {
      result.current.setNodes([createNode("T-001", 0, 0)]);
      animationFrame.runNextFrame();
    });

    expect(result.current.nodes[0].position).toEqual({ x: 50, y: 0 });
    expect(result.current.isAnimating).toBe(true);
    expect(animationFrame.pendingFrameCount).toBe(1);

    for (let frame = 0; frame < 15 && animationFrame.pendingFrameCount > 0; frame += 1) {
      act(() => animationFrame.runNextFrame(16 * (frame + 2)));
    }

    expect(result.current.nodes[0].position).toEqual({ x: 100, y: 0 });
    expect(result.current.isAnimating).toBe(false);
    expect(animationFrame.pendingFrameCount).toBe(0);
  });

  it.each([
    "canvas",
    "selection"
  ])("retires queued frames and callbacks when a different %s reuses the node ID", (change) => {
    const animationFrame = stubAnimationFrame();
    const owner = {};
    const { result, rerender } = renderHook(
      ({ scopeKey, scopeOwner }) =>
        useHarness([createNode("T-001", 0, 0)], true, scopeKey, scopeOwner),
      { initialProps: { scopeKey: "canvas-a", scopeOwner: owner } }
    );
    const oldDrag = result.current;

    act(() => {
      oldDrag.onNodesChange([dragPositionChange("T-001", 100, 80)]);
    });
    expect(animationFrame.pendingFrameCount).toBe(1);

    const replacement = createNode("T-001", 500, 600);
    act(() => {
      result.current.setNodes([replacement]);
      rerender(
        change === "canvas"
          ? { scopeKey: "canvas-b", scopeOwner: owner }
          : { scopeKey: "canvas-a", scopeOwner: {} }
      );
    });

    expect(animationFrame.pendingFrameCount).toBe(0);
    expect(result.current.isAnimating).toBe(false);

    act(() => {
      oldDrag.onNodesChange([dragPositionChange("T-001", 200, 180)]);
      oldDrag.commitDragTargets({ id: "T-001", position: { x: 200, y: 180 } });
    });
    expect(result.current.nodes).toEqual([replacement]);
    expect(animationFrame.pendingFrameCount).toBe(0);
  });

  it.each([
    "app",
    "system"
  ])("cancels an active frame when %s reduced motion turns on", (source) => {
    const media = stubReducedMotion(false);
    const animationFrame = stubAnimationFrame();
    const { result, rerender } = renderHook(
      ({ enabled }) => useHarness([createNode("T-001", 0, 0)], enabled),
      { initialProps: { enabled: true } }
    );

    act(() => {
      result.current.onNodesChange([dragPositionChange("T-001", 100, 80)]);
    });
    expect(animationFrame.pendingFrameCount).toBe(1);

    if (source === "app") {
      rerender({ enabled: false });
    } else {
      act(() => media.setMatches(true));
    }

    expect(animationFrame.pendingFrameCount).toBe(0);
    expect(result.current.isAnimating).toBe(false);
    act(() => {
      result.current.onNodesChange([dragPositionChange("T-001", 200, 180)]);
    });
    expect(result.current.nodes[0].position).toEqual({ x: 200, y: 180 });
    expect(animationFrame.pendingFrameCount).toBe(0);
  });

  it("commits exact active targets and clears animation state", () => {
    const animationFrame = stubAnimationFrame();
    const { result } = renderHook(() => useHarness([createNode("T-001", 0, 0)], true));

    act(() => {
      result.current.onNodesChange([dragPositionChange("T-001", 100, 80)]);
    });
    act(() => {
      animationFrame.runNextFrame();
    });

    let committedNodes: TestNode[] = [];
    act(() => {
      committedNodes = result.current.commitDragTargets();
    });

    expect(committedNodes[0].position).toEqual({ x: 100, y: 80 });
    expect(result.current.nodes[0].position).toEqual({ x: 100, y: 80 });
    expect(result.current.isAnimating).toBe(false);
    expect(animationFrame.cancelAnimationFrame).toHaveBeenCalled();
    expect(animationFrame.pendingFrameCount).toBe(0);
  });

  it("preserves stop-change metadata when committing active targets in the same tick", () => {
    const { result } = renderHook(() => useHarness([createNode("T-001", 0, 0)], true));

    act(() => {
      result.current.onNodesChange([dragPositionChange("T-001", 100, 80)]);
    });
    expect(result.current.nodes[0].dragging).toBe(true);

    let committedNodes: TestNode[] = [];
    act(() => {
      result.current.onNodesChange([stopDraggingChange("T-001", 100, 80)]);
      committedNodes = result.current.commitDragTargets();
    });

    expect(committedNodes[0]).toMatchObject({
      dragging: false,
      position: { x: 100, y: 80 }
    });
    expect(result.current.nodes[0]).toMatchObject({
      dragging: false,
      position: { x: 100, y: 80 }
    });
  });

  it("uses a drag stop fallback when there are no active targets", () => {
    const { result } = renderHook(() => useHarness([createNode("T-001", 0, 0)], true));

    let committedNodes: TestNode[] = [];
    act(() => {
      committedNodes = result.current.commitDragTargets({
        id: "T-001",
        position: { x: 100, y: 80 }
      });
    });

    expect(committedNodes[0].position).toEqual({ x: 100, y: 80 });
    expect(result.current.nodes[0].position).toEqual({ x: 100, y: 80 });
    expect(result.current.isAnimating).toBe(false);
  });

  it("preserves stop-change metadata when committing a fallback node in the same tick", () => {
    const { result } = renderHook(() => useHarness([createDraggingNode("T-001", 50, 40)], true));

    let committedNodes: TestNode[] = [];
    act(() => {
      result.current.onNodesChange([stopDraggingChange("T-001", 50, 40)]);
      committedNodes = result.current.commitDragTargets({
        id: "T-001",
        position: { x: 100, y: 80 }
      });
    });

    expect(committedNodes[0]).toMatchObject({
      dragging: false,
      position: { x: 100, y: 80 }
    });
    expect(result.current.nodes[0]).toMatchObject({
      dragging: false,
      position: { x: 100, y: 80 }
    });
  });

  it("keeps non-dragging position changes on the standard ReactFlow path", () => {
    const { result } = renderHook(() => useHarness([createNode("T-001", 0, 0)], true));

    act(() => {
      result.current.onNodesChange([stopDraggingChange("T-001", 100, 80)]);
    });

    expect(result.current.nodes[0].position).toEqual({ x: 100, y: 80 });
    expect(result.current.nodes[0].dragging).toBe(false);
    expect(result.current.isAnimating).toBe(false);
  });

  it("cancels pending animation work on unmount", () => {
    const animationFrame = stubAnimationFrame();
    const { result, unmount } = renderHook(() => useHarness([createNode("T-001", 0, 0)], true));

    act(() => {
      result.current.onNodesChange([dragPositionChange("T-001", 100, 80)]);
    });

    expect(animationFrame.pendingFrameCount).toBe(1);

    unmount();

    expect(animationFrame.cancelAnimationFrame).toHaveBeenCalled();
    expect(animationFrame.pendingFrameCount).toBe(0);
  });
});
