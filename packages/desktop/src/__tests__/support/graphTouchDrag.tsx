import { exercisePendingPress, pendingPressCases, sharedPressCommands } from "./graphHeldPress";
import { act, fireEvent, render } from "@testing-library/react";
import { StrictMode, useLayoutEffect } from "react";
import { expect, it, vi } from "vitest";
import { useLerpedNodeDrag } from "../../renderer/hooks/useLerpedNodeDrag";
import { createDesktopBridgeMock } from "../desktopBridgeMock";
import { project, layout } from "../helpers/desktopProjectFixtures";
import { graph } from "../helpers/graphFixtures";
import { createTranslator } from "../../renderer/i18n";
import type { AppFlowNode } from "../../renderer/types";
export function stubAnimationFrame() {
  let nextId = 1;
  const callbacks = new Map<number, FrameRequestCallback>();
  const requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
    const id = nextId;
    nextId += 1;
    callbacks.set(id, callback);
    return id;
  });
  const cancelAnimationFrame = vi.fn((id: number) => {
    callbacks.delete(id);
  });

  vi.stubGlobal("requestAnimationFrame", requestAnimationFrame);
  vi.stubGlobal("cancelAnimationFrame", cancelAnimationFrame);

  return {
    cancelAnimationFrame,
    get pendingFrameCount() {
      return callbacks.size;
    },
    requestAnimationFrame,
    runNextFrame(now = 16) {
      const next = callbacks.entries().next();
      if (next.done) {
        throw new Error("Expected a pending animation frame.");
      }
      const [id, callback] = next.value;
      callbacks.delete(id);
      callback(now);
    }
  };
}

export function testInterruptedGraphDrag(enabled: boolean) {
  it.each([
    ...pendingPressCases,
    "edge-held",
    "edge-inflight",
    "filter-single",
    "filter-pinch",
    "held-filter-member",
    "held-filter-source",
    "retire-switch",
    "retire-unmount",
    "retire-pinch-switch",
    "retire-pinch-unmount",
    "held-remove-primary",
    "held-group-member",
    "held-refresh",
    "held-continue",
    "held-tap",
    "held-move",
    "held-cancel",
    "held-reverse",
    "held-split",
    "held-second",
    "held-repeat",
    "held-other",
    "mouse-first",
    "same-end",
    "same-cancel",
    "other-first",
    "other-second"
  ])(`cleans up interrupted React Flow drags with motion=${enabled} and %s`, async (order) => {
    const shared = order.includes("-shared-") ? sharedPressCommands() : null;
    const save = vi.fn(async (_ref, value) => value);
    vi.stubGlobal("planweave", createDesktopBridgeMock({ saveDesktopLayout: save }));
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 800, 600)
    );
    vi.resetModules();
    const { ReactFlow, useNodesState, useStoreApi } = await import("@xyflow/react");
    const { useGraphLayoutActions } = await import("../../renderer/hooks/useGraphLayoutActions");
    const { GraphDragLifecycle, useGraphViewportLifecycle } = await import(
      "../../renderer/hooks/useGraphViewportLifecycle"
    );
    const { registerDragSurface } = await import("../../renderer/hooks/graphLayoutDrag");
    const nodeTypes = {
      default: () => (
        <div ref={registerDragSurface}>
          <div data-testid="press" />
          <div data-testid="touch" />
        </div>
      )
    };
    const frames = stubAnimationFrame();
    const initial = [
      { nodeId: "A", x: 1, y: 30 },
      { nodeId: "B", x: 415, y: 30 }
    ];
    let current: AppFlowNode[] = [];
    let store!: ReturnType<typeof useStoreApi>;
    function StoreProbe() {
      store = useStoreApi();
      return null;
    }
    const removePrimary = order === "held-remove-primary";
    const filteredMember = order === "held-filter-member";
    const groupMember = order === "held-group-member" || filteredMember;
    const setFlowInstance = vi.fn();
    const shifted = order.startsWith("press-second-") || order.startsWith("press-active-");
    const group = order === "press-group" || (shifted && order.endsWith("-member"));
    const peer = order === "press-peer" || group;
    const nextX = order.includes("-ack-") ? 31 : shifted ? 335 : -50;
    const updatedLayout = removePrimary
      ? [{ ...initial[1], x: 470 }]
      : peer
        ? [initial[0], { ...initial[1], x: 520 }]
        : order === "press-stable"
          ? initial
          : [{ ...initial[0], x: nextX }, initial[1]];
    function Canvas({ updated = false, hide = "" }: { updated?: boolean; hide?: string }) {
      const [nodes, setNodes, onNodesChange] = useNodesState(
        initial.map(({ nodeId, x, y }) => ({
          id: nodeId,
          selected: removePrimary || groupMember || group,
          position: { x, y },
          data: { label: nodeId },
          width: 60,
          height: 50,
          measured: { width: 60, height: 50 }
        })) as AppFlowNode[]
      );
      useLayoutEffect(() => {
        if (order === "press-layout-only") return;
        if (updated || order.startsWith("press-"))
          setNodes((items) =>
            items.flatMap((item) => {
              const saved = (updated ? updatedLayout : initial).find(
                (entry) => entry.nodeId === item.id
              );
              return saved ? [{ ...item, position: { x: saved.x, y: saved.y } }] : [];
            })
          );
      }, [updated, setNodes]);
      current = nodes;
      const drag = useLerpedNodeDrag({
        nodes,
        setNodes,
        onNodesChange,
        enabled,
        scopeKey: "default"
      });
      const actions = useGraphLayoutActions({
        captureProjectSelection: () => ({ isCurrent: () => true }),
        canvasLocator: null,
        selectedCanvasId: "default",
        selectedProject: project,
        graph,
        layout: { ...layout, nodes: updated ? updatedLayout : initial },
        nodes,
        onNodesChange: drag.onNodesChange,
        getLayoutNodes: drag.commitDragTargets,
        workspaceCanvas: shared?.commands ?? null,
        setError: vi.fn(),
        setLayout: vi.fn(),
        t: createTranslator("en")
      });
      const visible = nodes.filter((node) => node.id !== hide);
      const viewport = useGraphViewportLifecycle({
        graphScopeId: "default",
        preserveSourceViewport: true,
        selectedTaskPanelId: null,
        visibleNodeCount: visible.length,
        visibleNodeIds: new Set(visible.map((node) => node.id)),
        setFlowInstance,
        onNodeDragStart: actions.handleNodeDragStart
      });
      return (
        <ReactFlow
          key={viewport.surfaceKey}
          defaultViewport={
            viewport.surfaceKey === 0 && order.startsWith("filter-")
              ? { x: 36, y: 18, zoom: 1.25 }
              : viewport.defaultViewport
          }
          onInit={viewport.handleFlowInit}
          onMouseDownCapture={viewport.onMouseDownCapture}
          onTouchStartCapture={viewport.onTouchStartCapture}
          width={800}
          height={600}
          nodes={visible}
          edges={[]}
          nodeTypes={nodeTypes}
          onNodesChange={actions.handleNodesChange}
          onNodeDrag={actions.handleNodeDrag}
          onNodeDragStart={viewport.handleNodeDragStart}
          onNodeDragStop={actions.handleNodeDragStop}
        >
          <GraphDragLifecycle readViewport={viewport.readViewport} />
          <StoreProbe />
        </ReactFlow>
      );
    }
    const retiring = order.startsWith("retire-");
    const ui = render(
      retiring ? (
        <StrictMode>
          <Canvas key="original" />
        </StrictMode>
      ) : (
        <Canvas />
      )
    );
    await act(async () => {});
    const a = ui.container.querySelector('[data-id="A"]')!;
    const b = ui.container.querySelector('[data-id="B"]')!;
    const point = (identifier: number, clientX: number, target: Element = a) => ({
      identifier,
      clientX,
      clientY: 100,
      target
    });
    type Point = ReturnType<typeof point>;
    const emit = (type: string, changedTouches: Point[], touches: Point[]) => {
      const target = changedTouches[0].target;
      const event = Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
        changedTouches,
        touches,
        targetTouches: touches.filter((p) => p.target === target),
        view: window
      });
      fireEvent(target, event);
    };
    const mouse = (target: Element | Window, type: string, clientX: number) => {
      const event = new MouseEvent(type, {
        clientX,
        clientY: 100,
        bubbles: true,
        cancelable: true
      });
      Object.defineProperty(event, "view", { value: window });
      fireEvent(target, event);
    };
    const move = (x: number) => emit("touchmove", [point(0, x)], [point(0, x)]);
    const advanceFrames = async () => {
      await act(async () => {});
      for (let i = 0; i < 25 && frames.pendingFrameCount; i++)
        await act(async () => frames.runNextFrame());
    };
    const settle = async () => {
      await advanceFrames();
      expect(frames.pendingFrameCount).toBe(0);
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      if (order.startsWith("press-")) {
        const pan = vi.spyOn(store.getState(), "panBy");
        await exercisePendingPress(
          order,
          a,
          mouse,
          (type, x) => {
            const finger = point(5, x);
            emit(type, [finger], type === "touchend" ? [] : [finger]);
          },
          (updated, hidden) => ui.rerender(<Canvas updated={updated} hide={hidden ? "A" : ""} />),
          advanceFrames,
          settle,
          () => current,
          () => save.mock.calls.length + (shared?.stageLayout.mock.calls.length ?? 0),
          () => pan.mock.calls.length,
          () => ui.container.querySelector('[data-id="A"]')!
        );
        return;
      }
      const mouseFirst = order === "mouse-first";
      const source = mouseFirst ? a.querySelector('[data-testid="touch"]')! : a;
      const edge = order.startsWith("edge-");
      const first = point(0, edge ? 794 : 215, source);
      const second =
        order.startsWith("other") || order === "held-second"
          ? point(1, 440, b)
          : point(1, 190, source);
      if (mouseFirst) {
        mouse(a.querySelector('[data-testid="press"]')!, "mousedown", 125);
        mouse(window, "mousemove", 135);
        mouse(window, "mousemove", 215);
        emit("touchstart", [first], [first]);
      } else {
        emit("touchstart", [point(0, 125)], [point(0, 125)]);
        move(135);
        move(first.clientX);
      }
      expect(current[0].dragging).toBe(true);
      const pan = vi.spyOn(store.getState(), "panBy");
      let finishPan: ((moved: boolean) => void) | undefined;
      if (edge) {
        if (order === "edge-inflight")
          pan.mockImplementationOnce(
            () =>
              new Promise<boolean>((resolve) => {
                finishPan = resolve;
              })
          );
        for (let i = 0; i < 5 && !pan.mock.calls.length; i++)
          await act(async () => frames.runNextFrame());
        expect(pan).toHaveBeenCalled();
        pan.mockClear();
      }
      if ((!retiring && order !== "filter-single") || order.includes("pinch")) {
        emit("touchstart", [second], [first, second]);
        emit("touchmove", [point(0, 225, source)], [point(0, 225, source), second]);
      }
      if (edge) {
        const transform = store.getState().transform;
        await act(async () => finishPan?.(true));
        await settle();
        expect(pan).not.toHaveBeenCalled();
        expect(store.getState().transform).toEqual(transform);
        expect(current[0].position.x).toBe(1);
        expect(current[0].dragging).toBeFalsy();
        mouse(b, "mousedown", 425);
        mouse(window, "mousemove", 435);
        mouse(window, "mousemove", 795);
        ui.rerender(<Canvas hide="A" />);
        emit("touchcancel", [first, second], []);
        for (let i = 0; i < 5 && !pan.mock.calls.length; i++)
          await act(async () => frames.runNextFrame());
        expect(pan).toHaveBeenCalled();
        expect(pan.mock.calls.every(([delta]) => delta.x < 0)).toBe(true);
        mouse(window, "mouseup", 795);
        await settle();
        expect(save).toHaveBeenCalledTimes(1);
        expect(save.mock.calls[0][1].nodes).toEqual([
          { nodeId: "B", x: current[1].position.x, y: 30 }
        ]);
        return;
      }
      if (order.startsWith("filter-")) {
        const old = store;
        expect(old.getState().transform).toEqual([36, 18, 1.25]);
        if (order.includes("pinch")) await settle();
        else expect(frames.pendingFrameCount).toBeGreaterThan(0);
        ui.rerender(<Canvas hide="A" />);
        emit("touchend", order === "filter-single" ? [first] : [first, second], []);
        await settle();
        expect(old.getState().autoPanOnNodeDrag).toBe(false);
        expect(store.getState().autoPanOnNodeDrag).toBe(true);
        expect(store.getState().transform).toEqual([36, 18, 1.25]);
        expect(current[0].position.x).toBe(1);
        expect(current[0].dragging).toBeFalsy();
        expect(save).not.toHaveBeenCalled();
        return;
      }
      if (retiring) {
        const old = store;
        expect(old.getState().autoPanOnNodeDrag).toBe(true);
        if (order.includes("pinch")) await settle();
        else expect(frames.pendingFrameCount).toBeGreaterThan(0);
        if (order.endsWith("switch")) {
          ui.rerender(
            <StrictMode>
              <Canvas key="replacement" />
            </StrictMode>
          );
        } else {
          ui.unmount();
        }
        emit("touchend", order.includes("pinch") ? [first, second] : [first], []);
        await settle();
        expect(save).not.toHaveBeenCalled();
        expect(old.getState().autoPanOnNodeDrag).toBe(false);
        if (order.endsWith("switch")) {
          expect(store.getState).not.toBe(old.getState);
          expect(store.getState().autoPanOnNodeDrag).toBe(true);
          const fresh = ui.container.querySelector('[data-id="A"]')!;
          const pan = vi.spyOn(store.getState(), "panBy");
          for (const x of [125, 135, 795]) {
            const finger = point(0, x, fresh);
            emit(x === 125 ? "touchstart" : "touchmove", [finger], [finger]);
          }
          for (let i = 0; i < 5 && !pan.mock.calls.length; i++)
            await act(async () => frames.runNextFrame());
          expect(pan).toHaveBeenCalled();
          emit("touchcancel", [point(0, 795, fresh)], []);
          await settle();
          expect(save).not.toHaveBeenCalled();
        }
        return;
      }
      if (order.startsWith("held-")) {
        const refresh = order === "held-refresh";
        if (refresh) ui.rerender(<Canvas updated />);
        const continuing = order === "held-continue";
        const split = order === "held-split" || continuing;
        const secondary = order === "held-second";
        const filterSource = order === "held-filter-source";
        const other = order === "held-other" || groupMember || filterSource;
        const repeated = order === "held-repeat";
        const independent = split || secondary || other || repeated;
        const press = (secondary || other ? b : a).querySelector('[data-testid="press"]')!;
        if (split) {
          emit("touchend", [first], [second]);
          vi.advanceTimersByTime(600);
        }
        if (repeated) {
          mouse(press, "mousedown", 125);
          mouse(window, "mouseup", 125);
          expect(save).not.toHaveBeenCalled();
        }
        mouse(press, "mousedown", 125);
        if (removePrimary) {
          ui.rerender(<Canvas updated />);
          expect(current.map((item) => item.position.x)).toEqual([470]);
          mouse(window, "mouseup", 125);
          emit("touchend", [first, second], []);
          await settle();
          expect(save).not.toHaveBeenCalled();
          expect(current.map((item) => item.position.x)).toEqual([470]);
          return;
        }
        if (order !== "held-tap" && !refresh) {
          mouse(window, "mousemove", 135);
          mouse(window, "mousemove", 175);
        }
        if (filteredMember) {
          ui.rerender(<Canvas hide="B" />);
          mouse(window, "mouseup", 175);
          emit("touchend", [first, second], []);
          await settle();
          expect(current[0].position.x).toBe(41);
          expect(current.some((item) => item.dragging)).toBe(false);
          expect(save).toHaveBeenCalledTimes(1);
          expect(save.mock.calls[0][1].nodes).toEqual([{ nodeId: "A", x: 41, y: 30 }]);
          return;
        }
        if (filterSource) {
          const old = store;
          ui.rerender(<Canvas hide="A" />);
          expect(store.getState).toBe(old.getState);
          mouse(window, "mouseup", 175);
          emit("touchend", [first, second], []);
          await settle();
          expect(current[1].position.x).toBe(455);
          expect(current[1].dragging).toBeFalsy();
          expect(old.getState().autoPanOnNodeDrag).toBe(false);
          expect(store.getState().autoPanOnNodeDrag).toBe(true);
          expect(save).toHaveBeenCalledTimes(1);
          expect(save.mock.calls[0][1].nodes).toEqual([{ nodeId: "B", x: 455, y: 30 }]);
          return;
        }
        const mouseFirstUp = !independent && order !== "held-reverse";
        if (mouseFirstUp) mouse(window, "mouseup", 175);
        if (!split) emit("touchend", [first], [second]);
        emit(order === "held-cancel" || secondary ? "touchcancel" : "touchend", [second], []);
        expect(save).not.toHaveBeenCalled();
        if (continuing) {
          await settle();
          expect(current[0].position.x).toBe(41);
          mouse(window, "mousemove", 185);
          mouse(window, "mousemove", 205);
        }
        if (!mouseFirstUp) mouse(window, "mouseup", continuing ? 205 : 175);
        await settle();
        if (refresh) {
          expect(current[0].position.x).toBe(-50);
          expect(current[0].dragging).toBeFalsy();
          expect(save).not.toHaveBeenCalled();
          return;
        }
        if (groupMember) {
          expect(current.map((item) => item.position.x)).toEqual([41, 455]);
          expect(save).toHaveBeenCalledTimes(1);
          expect(save.mock.calls[0][1].nodes).toEqual([
            { nodeId: "A", x: 41, y: 30 },
            { nodeId: "B", x: 455, y: 30 }
          ]);
          return;
        }
        if (independent) {
          expect(current.some((item) => item.dragging)).toBe(false);
          const x = secondary || other ? 455 : continuing ? 61 : 41;
          expect(current.map((item) => item.position.x)).toEqual(
            secondary || other ? [1, x] : [x, 415]
          );
          expect(save).toHaveBeenCalledTimes(1);
          expect(save.mock.calls[0][1].nodes).toEqual([
            { nodeId: secondary || other ? "B" : "A", x, y: 30 }
          ]);
          return;
        }
      } else if (mouseFirst) {
        emit("touchend", [first, second], []);
        mouse(window, "mousemove", 255);
        mouse(window, "mouseup", 255);
      } else if (order.startsWith("same")) {
        emit(order === "same-end" ? "touchend" : "touchcancel", [first, second], []);
      } else {
        const [up, held] = order === "other-first" ? [first, second] : [second, first];
        emit("touchend", [up], [held]);
        const later = { ...held, clientX: held.clientX + 30 };
        emit("touchmove", [later], [later]);
        emit("touchend", [later], []);
      }
      await settle();
      expect(a.classList.contains("dragging")).toBe(false);
      expect(current.some((node) => node.dragging)).toBe(false);
      expect(current.map((node) => node.position.x)).toEqual([1, 415]);
      emit("touchstart", [point(0, 125)], [point(0, 125)]);
      emit("touchend", [point(0, 125)], []);
      expect(save).not.toHaveBeenCalled();
      if (order.startsWith("same")) {
        emit("touchstart", [point(0, 125)], [point(0, 125)]);
        move(135);
        move(175);
        emit("touchend", [point(0, 175)], []);
      } else {
        vi.advanceTimersByTime(600);
        mouse(a, "mousedown", 125);
        mouse(window, "mousemove", 135);
        mouse(window, "mousemove", 175);
        mouse(window, "mouseup", 175);
      }
      await settle();
      expect(current.map((node) => node.position.x)).toEqual([41, 415]);
      expect(save).toHaveBeenCalledTimes(1);
      expect(save.mock.calls[0][1].nodes).toEqual([{ nodeId: "A", x: 41, y: 30 }]);
    } finally {
      vi.useRealTimers();
    }
  });
}
