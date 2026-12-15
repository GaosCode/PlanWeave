import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import {
  useStoreApi,
  type OnNodeDrag,
  type Edge,
  type ReactFlowInstance,
  type Viewport
} from "@xyflow/react";
import { dragInput, type GraphNodeDragStart } from "./graphLayoutDrag";
import type { AppFlowNode } from "../types";

type GraphFlow = ReactFlowInstance<AppFlowNode, Edge>;

const activeGraphStores = new WeakSet<ReturnType<typeof useStoreApi>["getState"]>();

type ViewportReader = RefObject<(() => Viewport) | null>;

export function GraphDragLifecycle({ readViewport }: { readViewport?: ViewportReader }) {
  const store = useStoreApi();
  useLayoutEffect(() => {
    activeGraphStores.add(store.getState);
    if (readViewport)
      readViewport.current = () => {
        const [x, y, zoom] = store.getState().transform;
        return { x, y, zoom };
      };
    return () => {
      if (readViewport) readViewport.current = null;
      activeGraphStores.delete(store.getState);
      queueMicrotask(() => {
        if (!activeGraphStores.has(store.getState)) store.setState({ autoPanOnNodeDrag: false });
      });
    };
  }, [store, readViewport]);
  return null;
}

export function useGraphViewportLifecycle({
  dragOwner,
  graphScopeId,
  preserveSourceViewport,
  onNodeDragStart,
  visibleNodeIds,
  selectedTaskPanelId,
  setFlowInstance,
  visibleNodeCount
}: {
  dragOwner?: object;
  graphScopeId: string | null;
  preserveSourceViewport: boolean;
  onNodeDragStart?: GraphNodeDragStart;
  visibleNodeIds: ReadonlySet<string>;
  selectedTaskPanelId: string | null;
  setFlowInstance: Dispatch<SetStateAction<GraphFlow | null>>;
  visibleNodeCount: number;
}) {
  const [localFlowInstance, setLocalFlowInstance] = useState<GraphFlow | null>(null);
  const ownedInstance = useRef<GraphFlow | null>(null);
  const readViewport = useRef<(() => Viewport) | null>(null);
  const mounted = useRef(false);
  const fittedGraphScopeId = useRef<string | null>(null);
  const hasGraph = graphScopeId !== null;
  const pressed = useRef(new Set<"mouse" | "touch">());
  const [surface, setSurface] = useState<{
    key: number;
    scope: string | null;
    viewport?: Viewport;
  }>({
    key: 0,
    scope: graphScopeId
  });
  const previousOwner = useRef(dragOwner);
  const touchSource = useRef<{ nodeId: string; input: string; cancel?: () => void } | null>(null);
  const deferred = useRef<(() => void) | null>(null);
  const handleNodeDragStart = useCallback<OnNodeDrag>(
    (event, node, items) => {
      const cancel = onNodeDragStart?.(event, node, items);
      const input = dragInput(event);
      if (input.startsWith("touch:") && node)
        touchSource.current = {
          nodeId: node.id,
          input,
          cancel
        };
    },
    [onNodeDragStart]
  );
  useLayoutEffect(() => {
    const mouseUp = () => {
      if (pressed.current.delete("mouse") && deferred.current) queueMicrotask(deferred.current);
    };
    const touchEnd = (event: TouchEvent) => {
      if (event.touches.length === 0) pressed.current.delete("touch");
      const source = touchSource.current;
      if (
        source &&
        !deferred.current &&
        !Array.from(event.touches).some((touch) => source.input === `touch:${touch.identifier}`)
      )
        touchSource.current = null;
    };
    window.addEventListener("mouseup", mouseUp, true);
    window.addEventListener("touchend", touchEnd, true);
    window.addEventListener("touchcancel", touchEnd, true);
    return () => {
      window.removeEventListener("mouseup", mouseUp, true);
      window.removeEventListener("touchend", touchEnd, true);
      window.removeEventListener("touchcancel", touchEnd, true);
    };
  }, []);
  useLayoutEffect(() => {
    if (previousOwner.current === dragOwner) return;
    previousOwner.current = dragOwner;
    touchSource.current = null;
    deferred.current = null;
    if (!pressed.current.size) return;
    pressed.current.clear();
    const viewport =
      graphScopeId && graphScopeId === fittedGraphScopeId.current
        ? ownedInstance.current?.getViewport()
        : undefined;
    setSurface((current) => ({ key: current.key + 1, scope: graphScopeId, viewport }));
  }, [dragOwner, graphScopeId]);

  useEffect(() => {
    const source = touchSource.current;
    if (!source || visibleNodeIds.has(source.nodeId) || deferred.current) return;
    const retire = () => {
      deferred.current = null;
      if (touchSource.current !== source || !mounted.current) return;
      touchSource.current = null;
      pressed.current.delete("touch");
      source.cancel?.();
      const viewport = readViewport.current?.() ?? ownedInstance.current?.getViewport();
      setSurface((current) => ({ key: current.key + 1, scope: graphScopeId, viewport }));
    };
    if (pressed.current.has("mouse")) deferred.current = retire;
    else retire();
  }, [visibleNodeIds, graphScopeId]);

  useLayoutEffect(() => {
    mounted.current = hasGraph;
    setLocalFlowInstance(null);
    if (!hasGraph) fittedGraphScopeId.current = null;
    return () => {
      mounted.current = false;
      const instance = ownedInstance.current;
      ownedInstance.current = null;
      setFlowInstance((current) => (current === instance ? null : current));
    };
  }, [hasGraph, setFlowInstance]);

  const handleFlowInit = useCallback(
    (instance: GraphFlow) => {
      if (!mounted.current) return;
      ownedInstance.current = instance;
      setFlowInstance(instance);
      setLocalFlowInstance(instance);
    },
    [setFlowInstance]
  );

  useEffect(() => {
    if (!graphScopeId || !localFlowInstance || visibleNodeCount === 0) return;
    if (fittedGraphScopeId.current === graphScopeId) return;
    fittedGraphScopeId.current = graphScopeId;
    if (preserveSourceViewport || selectedTaskPanelId) return;
    const frame = window.requestAnimationFrame(() => {
      void localFlowInstance.fitView({ maxZoom: 1 });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    graphScopeId,
    localFlowInstance,
    preserveSourceViewport,
    selectedTaskPanelId,
    visibleNodeCount
  ]);

  return {
    handleNodeDragStart: Object.assign(handleNodeDragStart, {
      capturePress: onNodeDragStart?.capturePress
    }),
    readViewport,
    handleFlowInit,
    localFlowInstance,
    surfaceKey: surface.key,
    defaultViewport: graphScopeId === surface.scope ? surface.viewport : undefined,
    onMouseDownCapture: () => pressed.current.add("mouse"),
    onTouchStartCapture: () => pressed.current.add("touch")
  };
}
