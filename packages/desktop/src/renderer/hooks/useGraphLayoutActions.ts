import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { useCallback, useLayoutEffect, useRef, useReducer } from "react";
import { applyNodeChanges } from "@xyflow/react";
import type { Node, NodePositionChange, OnNodesChange } from "@xyflow/react";
import type {
  DesktopGraphViewModel,
  DesktopLayout,
  DesktopProjectSummary
} from "@planweave-ai/runtime";
import type { CanvasLocator } from "../../shared/canvasLocator";
import { bridge, desktopCanvasReference } from "../bridge";
import type { createTranslator } from "../i18n";
import {
  type LayoutWriteReceipt,
  layoutAfterQueuedWrites,
  observeLayout,
  trackLayoutWrite
} from "./graphLayoutPublication";
import { useGraphDragPress } from "./useGraphDragPress";
import { defaultTaskNodePositions } from "../graph/defaultTaskLayout";
import type { AppFlowNode } from "../types";
import type { DesktopSelectionReceipt } from "./useDesktopProjectSnapshot";
import type { WorkspaceCanvasCommandsResult } from "./useWorkspaceCanvasCommands";
import {
  acceptDragPositions,
  dragInput,
  restoreDragPositions,
  watchRemainingTouch,
  watchDragInputs,
  type DragEventSource,
  type DragPreview
} from "./graphLayoutDrag";

type UseGraphLayoutActionsArgs = {
  captureProjectSelection: () => DesktopSelectionReceipt;
  canvasLocator: CanvasLocator | null;
  getLayoutNodes?: (dragStopNode?: Node) => AppFlowNode[];
  graph: DesktopGraphViewModel | null;
  layout: DesktopLayout | null;
  nodes: AppFlowNode[];
  onNodesChange?: OnNodesChange<AppFlowNode>;
  selectedCanvasId: string | null;
  selectedProject: DesktopProjectSummary | null;
  setError: (message: string | null) => void;
  setLayout: (layout: DesktopLayout | null) => void;
  workspaceCanvas: WorkspaceCanvasCommandsResult | null;
  t: ReturnType<typeof createTranslator>;
};

type LayoutDrag = DragPreview & {
  overlappingInput?: string;
  nodeId?: string;
  finishMouse?: (event: MouseEvent) => void;
  selection: DesktopSelectionReceipt;
  writes: LayoutWriteReceipt[];
  conflicts: ReturnType<typeof observeLayout>;
};

export function useGraphLayoutActions({
  captureProjectSelection,
  canvasLocator,
  getLayoutNodes,
  graph,
  layout,
  nodes,
  onNodesChange,
  selectedCanvasId,
  selectedProject,
  setError,
  setLayout,
  workspaceCanvas,
  t
}: UseGraphLayoutActionsArgs) {
  const scopeKey = JSON.stringify([
    selectedProject && projectInstanceIdentity(selectedProject),
    selectedCanvasId,
    canvasLocator
  ]);
  const sessionAuthority = workspaceCanvas?.sessionAuthority;
  const owner = useRef({ generation: 0, operation: 0, scopeKey, sessionAuthority });
  const queues = useRef(
    new Map<
      string,
      {
        generation: number;
        writes: LayoutWriteReceipt[];
        pending: Promise<void>;
        selection: DesktopSelectionReceipt;
      }
    >()
  );
  const captureSource = useGraphDragPress(captureProjectSelection, nodes, layout, owner);
  const dragStart = useRef<LayoutDrag | null>(null);
  const [, recheckDrags] = useReducer((epoch: number) => epoch + 1, 0);
  const waiting = useRef(new Set<(latest: DesktopLayout | null) => void>());
  const publishedLayout = useRef(layout);
  useLayoutEffect(() => {
    publishedLayout.current = layout;
    for (const observe of waiting.current) observe(layout);
  }, [layout]);
  const capturePress = useCallback(
    (targets: string[], event?: DragEventSource) => {
      const drag = dragStart.current;
      if (event && drag && targets.some((id) => drag.nodeId === id || drag.origins?.has(id)))
        drag.overlappingInput = dragInput(event);
      const queue = queues.current.get(scopeKey);
      const writes =
        queue?.generation === owner.current.generation && queue.selection.isCurrent()
          ? queue.writes
          : undefined;
      return captureSource(targets, writes ?? [], (conflicts) => {
        const active = dragStart.current;
        if (!active || !event || !writes || active.input !== dragInput(event) || active === drag)
          return;
        active.conflicts = conflicts;
        active.layout = layout;
        active.writes = writes;
      });
    },
    [captureSource, layout, scopeKey]
  );
  const interruptedNodes = useRef(new Set<string>());
  const interruptedTouches = useRef(new Set<string>());
  const retiredInputs = useRef(new Set<string>());
  const pendingPositions = useRef<NodePositionChange[] | null>(null);
  const activeHandlers = useRef<{
    start: () => void;
    interrupt: (contacts: string[], sameMouseSurface: boolean) => boolean;
    stop: (event: DragEventSource, node: Node, draggedNodes: Node[]) => Promise<void>;
  } | null>(null);
  useLayoutEffect(() => {
    owner.current = {
      ...owner.current,
      generation: owner.current.generation + 1,
      scopeKey,
      sessionAuthority
    };
    return () => {
      owner.current.generation += 1;
      interruptedNodes.current.clear();
      dragStart.current?.detach?.();
      if (dragStart.current) retiredInputs.current.add(dragStart.current.input);
      dragStart.current = null;
      pendingPositions.current = null;
    };
  }, [scopeKey, sessionAuthority]);

  const persistLayout = useCallback(
    (
      write: (
        isSelectionCurrent: () => boolean,
        isCurrent: () => boolean,
        writes: LayoutWriteReceipt[]
      ) => Promise<DesktopLayout | null>,
      {
        discard,
        retainedWrites,
        target
      }: {
        discard?: () => void;
        retainedWrites?: LayoutWriteReceipt[];
        target?: {
          base: DesktopLayout;
          nodeIds?: string[];
          conflicts?: ReturnType<typeof observeLayout>;
          restore?: (layout: DesktopLayout | null) => void;
        };
      } = {}
    ) => {
      const generation = owner.current.generation;
      const operation = ++owner.current.operation;
      const selection = captureProjectSelection();
      const isSelectionCurrent = () =>
        owner.current.generation === generation &&
        owner.current.scopeKey === scopeKey &&
        owner.current.sessionAuthority === sessionAuthority &&
        selection.isCurrent();
      const isCurrent = () => isSelectionCurrent() && owner.current.operation === operation;
      const previous = queues.current.get(scopeKey);
      const drag = dragStart.current;
      const writes =
        previous?.generation === generation && previous.selection.isCurrent()
          ? previous.writes
          : (retainedWrites ?? (drag?.selection.isCurrent() ? drag.writes : []));
      const conflicts = target && (target.conflicts ?? observeLayout(target.base, writes));
      let invalid = false;
      const check = (next: DesktopLayout | null) => {
        if (conflicts?.(next, target?.nodeIds).length) invalid = true;
      };
      if (previous && target) waiting.current.add(check);
      const execute = async () => {
        waiting.current.delete(check);
        if (!isSelectionCurrent()) {
          discard?.();
          return;
        }
        const publication = target && captureProjectSelection().layoutPublication;
        try {
          const before = publishedLayout.current;
          if (previous && target) {
            check(before);
            if (invalid)
              throw Error(
                "The desktop layout changed during the command. Reload the canvas and retry."
              );
          }
          const saved = await write(isSelectionCurrent, isCurrent, writes);
          if (saved && isSelectionCurrent()) {
            if (publication) {
              await publication(saved, isCurrent, setError);
            } else if (
              isCurrent() &&
              (workspaceCanvas?.enabled || publishedLayout.current === before)
            ) {
              setLayout(saved);
              setError(null);
            }
          }
        } catch (caught) {
          if (isSelectionCurrent() && target) recheckDrags();
          if (isCurrent()) {
            const message = caught instanceof Error ? caught.message : String(caught);
            setError(message);
            if (publication && writes.some((entry) => entry.state === "confirmed")) {
              await publication(null, isCurrent, (error) => setError([message, error].join("\n")));
            } else target?.restore?.(publishedLayout.current);
          }
        } finally {
          discard?.();
        }
      };
      const pending = previous ? previous.pending.then(execute) : execute();
      queues.current.set(scopeKey, { generation, writes, pending, selection });
      void pending.then(() => {
        if (queues.current.get(scopeKey)?.pending === pending) queues.current.delete(scopeKey);
      });
      return pending;
    },
    [
      captureProjectSelection,
      scopeKey,
      sessionAuthority,
      setError,
      setLayout,
      workspaceCanvas?.enabled
    ]
  );

  useLayoutEffect(
    () =>
      watchDragInputs(
        interruptedTouches.current,
        (input) => {
          retiredInputs.current.delete(input);
          const start = dragStart.current;
          if (input === "mouse" && start?.input.startsWith("touch:")) start.mouseHeld = true;
        },
        (event) => dragStart.current?.finishMouse?.(event),
        (contacts, sameMouseSurface) =>
          activeHandlers.current?.interrupt(contacts, sameMouseSurface) ?? false
      ),
    []
  );

  const handleNodeDragStart = useCallback(
    (event?: DragEventSource, node?: Node, draggedNodes?: Node[]) => {
      if (activeHandlers.current?.start !== handleNodeDragStart) return;
      const input = dragInput(event);
      if (interruptedTouches.current.has(input)) return;
      if (event?.type === "mousemove" && retiredInputs.current.has(input)) return;
      const previous = dragStart.current;
      if (node) {
        interruptedNodes.current.delete(node.id);
        for (const item of draggedNodes ?? []) interruptedNodes.current.delete(item.id);
      } else interruptedNodes.current.clear();
      if (
        (previous?.detach || previous?.finishMouse) &&
        previous.input === input &&
        previous.selection.isCurrent() &&
        previous.nodeId === node?.id
      ) {
        previous.detach?.();
        previous.finishMouse = undefined;
        previous.detach = undefined;
        previous.offset = undefined;
        return;
      }
      let initial = nodes;
      if (previous) {
        previous.detach?.();
        retiredInputs.current.add(previous.input);
        if (previous.selection.isCurrent() && previous.positions.size) {
          const restore = restoreDragPositions(
            previous,
            layout,
            graph,
            nodes,
            new Set(previous.positions.keys())
          );
          onNodesChange?.(restore);
          initial = applyNodeChanges(restore, nodes);
        }
      }
      if (input !== "anonymous") retiredInputs.current.delete(input);
      pendingPositions.current = null;
      const queue = queues.current.get(scopeKey);
      const writes =
        queue?.generation === owner.current.generation && queue.selection.isCurrent()
          ? queue.writes
          : [];
      dragStart.current = {
        input,
        nodeId: node?.id,
        nodes: initial,
        origins: node
          ? new Map((draggedNodes ?? [node]).map((item) => [item.id, item.position]))
          : undefined,
        positions: new Map(),
        selection: captureProjectSelection(),
        layout,
        writes,
        conflicts: observeLayout(layout, writes)
      };
      if (input.startsWith("touch:")) {
        const started = dragStart.current;
        return () => {
          if (dragStart.current === started) activeHandlers.current?.interrupt([input], false);
        };
      }
    },
    [captureProjectSelection, graph, layout, nodes, onNodesChange, scopeKey]
  );

  const handleNodesChange = useCallback<OnNodesChange<AppFlowNode>>(
    (changes) => {
      const start = dragStart.current;
      if (
        interruptedTouches.current.size === 0 &&
        retiredInputs.current.size === 0 &&
        (!start || (start.input === "anonymous" && start.selection.isCurrent()))
      ) {
        onNodesChange?.(changes);
        return;
      }
      const direct = changes.filter(
        (change) => change.type !== "position" || change.dragging === undefined
      );
      if (direct.length) onNodesChange?.(direct);
      const positions = changes.filter(
        (change): change is NodePositionChange =>
          change.type === "position" && change.dragging !== undefined
      );
      if (!positions.length) return;
      pendingPositions.current = positions;
      if (positions.every((change) => change.dragging)) return;
      const selection = captureProjectSelection();
      const generation = owner.current.generation;
      queueMicrotask(() => {
        if (
          pendingPositions.current === positions &&
          owner.current.generation === generation &&
          selection.isCurrent()
        ) {
          pendingPositions.current = null;
          onNodesChange?.(positions.filter((change) => !change.dragging));
        }
      });
    },
    [captureProjectSelection, onNodesChange]
  );

  const handleNodeDrag = useCallback(
    (event: DragEventSource) => {
      const positions = pendingPositions.current;
      pendingPositions.current = null;
      const start = dragStart.current;
      const input = dragInput(event);
      if (
        !positions ||
        !start?.selection.isCurrent() ||
        retiredInputs.current.has(input) ||
        interruptedTouches.current.has(input)
      )
        return;
      const previous = start.input;
      const accepted = acceptDragPositions(start, input, positions);
      if (previous !== start.input) retiredInputs.current.add(previous);
      if (accepted?.length) onNodesChange?.(accepted);
    },
    [onNodesChange]
  );

  const handleNodeDragStop = useCallback(
    async (event: DragEventSource, node: Node, draggedNodes: Node[]) => {
      const input = dragInput(event);
      const finalChanges = pendingPositions.current;
      pendingPositions.current = null;
      const start = dragStart.current;
      if (interruptedTouches.current.has(input)) {
        if (node && activeHandlers.current?.stop === handleNodeDragStop) {
          interruptedNodes.current.delete(node.id);
          if (start?.input === "mouse" && start.nodeId === node.id && start.selection.isCurrent()) {
            start.finishMouse = (end) => void activeHandlers.current?.stop(end, node, draggedNodes);
          }
        }
        return;
      }
      if (input === "mouse" && node && interruptedNodes.current.has(node.id)) {
        if (activeHandlers.current?.stop === handleNodeDragStop)
          interruptedNodes.current.delete(node.id);
        return;
      }
      const retired = retiredInputs.current.delete(input);
      if (
        input === "mouse" &&
        start?.input.startsWith("touch:") &&
        node &&
        (start.positions.has(node.id) || start.origins?.has(node.id) || start.mouseHeld) &&
        (!retired || start.offset) &&
        start.selection.isCurrent() &&
        activeHandlers.current?.stop === handleNodeDragStop
      ) {
        start.mouseHeld = false;
        start.detach ??= watchRemainingTouch(start.input, (end) => {
          if (dragStart.current === start)
            void activeHandlers.current?.stop(end, node, draggedNodes);
        });
        return;
      }
      if (retired) return;
      const interrupted =
        start?.input === "mouse" &&
        input.startsWith("touch:") &&
        node &&
        (start.positions.has(node.id) || start.origins?.has(node.id));
      if (start && start.input !== input && !interrupted) return;
      if (start && !start.selection.isCurrent()) {
        start.detach?.();
        dragStart.current = null;
        return;
      }
      if (activeHandlers.current?.stop !== handleNodeDragStop) return;
      start?.detach?.();
      dragStart.current = null;
      if (!node || draggedNodes.length === 0) return;
      if (interrupted || start?.mouseHeld) retiredInputs.current.add("mouse");
      if (start && !start.positions.size && (start.mouseHeld || start.detach || start.finishMouse))
        return;
      if (event.type === "touchcancel" || interrupted) {
        if (!start) return;
        const ids = new Set([...start.positions.keys(), ...draggedNodes.map((item) => item.id)]);
        onNodesChange?.(restoreDragPositions(start, layout, graph, nodes, ids));
        return;
      }
      if (
        start?.finishMouse ||
        (start?.input.startsWith("touch:") && start.positions.has(node.id))
      ) {
        const positions = start.positions;
        draggedNodes = draggedNodes.flatMap((item) => {
          const position = positions.get(item.id);
          return position ? [{ ...item, position }] : [];
        });
        const position = positions.get(node.id);
        if (!position) return;
        node = { ...node, position };
        onNodesChange?.(
          draggedNodes.map(({ id, position }) => ({
            id,
            position,
            type: "position",
            dragging: false
          }))
        );
      } else if (finalChanges) onNodesChange?.(finalChanges);
      const currentNodes = getLayoutNodes?.(node) ?? nodes;
      const baseLayout = start ? start.layout : layout;
      if (workspaceCanvas?.enabled) {
        const updatedAt = new Date().toISOString();
        const positions = graph ? defaultTaskNodePositions(graph, nodes) : new Map();
        const intent = workspaceCanvas.stageLayout({
          nodes: draggedNodes.map(({ id, position }) => ({ nodeId: id, ...position })),
          defaults: [...positions].map(([nodeId, position]) => ({ nodeId, ...position })),
          updatedAt
        });
        return persistLayout(
          async (_isSelectionCurrent, isCurrent) => {
            const result = await intent.submit(isCurrent);
            if (result.status === "retired") return null;
            if (!result.ok) throw new Error(result.error ?? t("canvasCommandNotConnected"));
            return result.confirmedProjection.content.layout;
          },
          { discard: intent.discard }
        );
      }
      if (!bridge || !selectedProject) return;
      const positions = getLayoutNodes
        ? new Map(currentNodes.map((item) => [item.id, item.position]))
        : null;
      const layoutNodes = draggedNodes.map((item) => ({
        nodeId: item.id,
        ...(positions?.get(item.id) ?? item.position)
      }));
      if (!baseLayout) {
        setError("Reload the canvas before changing its layout.");
        return;
      }
      const api = bridge;
      const canvas = desktopCanvasReference(selectedProject, selectedCanvasId);
      const nodeIds = layoutNodes.map(({ nodeId }) => nodeId);
      return persistLayout(
        async (_isSelectionCurrent, _isCurrent, writes) => {
          const base = layoutAfterQueuedWrites(baseLayout, writes, nodeIds);
          const target = { ...base, nodes: layoutNodes };
          return trackLayoutWrite(writes, { base, saved: target, nodeIds }, () =>
            api.saveDesktopLayout(canvas, target, { base, nodeIds })
          );
        },
        {
          retainedWrites: start?.writes,
          target: {
            base: baseLayout,
            nodeIds,
            conflicts: start?.conflicts,
            restore(current) {
              if (!start) return;
              const active = dragStart.current;
              const ids = new Set(
                nodeIds.filter((id) => !active?.positions.has(id) && !active?.origins?.has(id))
              );
              onNodesChange?.(restoreDragPositions(start, current, graph, nodes, ids));
            }
          }
        }
      );
    },
    [
      getLayoutNodes,
      graph,
      layout,
      nodes,
      persistLayout,
      onNodesChange,
      selectedCanvasId,
      selectedProject,
      setError,
      workspaceCanvas,
      t
    ]
  );

  useLayoutEffect(() => {
    const drag = dragStart.current;
    if (drag && (drag.origins || drag.positions.size)) {
      const targets = new Set([...drag.positions.keys(), ...(drag.origins?.keys() ?? [])]);
      const conflicts = drag.conflicts(layout, [...targets]);
      if (conflicts.length && !drag.origins && conflicts.length < targets.size) {
        for (const id of conflicts) drag.positions.delete(id);
        if (drag.selection.isCurrent())
          onNodesChange?.(restoreDragPositions(drag, layout, graph, nodes, new Set(conflicts)));
      } else if (conflicts.length) {
        drag.detach?.();
        dragStart.current = null;
        pendingPositions.current = null;
        interruptedNodes.current = targets;
        retiredInputs.current.add(drag.input);
        if (drag.overlappingInput) retiredInputs.current.add(drag.overlappingInput);
        if (drag.selection.isCurrent())
          onNodesChange?.(restoreDragPositions(drag, layout, graph, nodes, targets));
      }
    }
    activeHandlers.current = {
      start: handleNodeDragStart,
      stop: handleNodeDragStop,
      interrupt(contacts, sameMouseSurface) {
        const start = dragStart.current;
        if (
          !start ||
          !(contacts.includes(start.input) || (start.input === "mouse" && sameMouseSurface))
        ) {
          return contacts.some((input) => retiredInputs.current.has(input));
        }
        start.detach?.();
        if (start.mouseHeld || start.input === "mouse") retiredInputs.current.add("mouse");
        const ids = new Set([...start.positions.keys(), ...(start.origins?.keys() ?? [])]);
        if (start.nodeId) ids.add(start.nodeId);
        interruptedNodes.current = ids;
        dragStart.current = null;
        pendingPositions.current = null;
        if (start.selection.isCurrent()) {
          onNodesChange?.(restoreDragPositions(start, layout, graph, nodes, ids));
        }
        return true;
      }
    };
    return () => {
      activeHandlers.current = null;
    };
  });

  const resetLayout = useCallback(async () => {
    if (workspaceCanvas?.enabled) {
      if (!graph || graph.tasks.length === 0) return;
      const positions = defaultTaskNodePositions(graph, getLayoutNodes?.() ?? nodes);
      const layoutNodes = graph.tasks.map((task) => ({
        nodeId: task.taskId,
        ...positions.get(task.taskId)!
      }));
      const updatedAt = new Date().toISOString();
      const intent = workspaceCanvas.stageLayout({
        nodes: layoutNodes,
        defaults: layoutNodes,
        updatedAt
      });
      return persistLayout(
        async (_isSelectionCurrent, isCurrent) => {
          const result = await intent.submit(isCurrent);
          if (result.status === "retired") return null;
          if (!result.ok) throw new Error(result.error ?? t("canvasCommandNotConnected"));
          return result.confirmedProjection.content.layout;
        },
        { discard: intent.discard }
      );
    }
    if (!bridge || !selectedProject) return;
    if (!layout) {
      setError("Reload the canvas before changing its layout.");
      return;
    }
    const api = bridge;
    const canvas = desktopCanvasReference(selectedProject, selectedCanvasId);
    return persistLayout(
      async (_isSelectionCurrent, _isCurrent, writes) => {
        const base = layoutAfterQueuedWrites(layout, writes);
        return trackLayoutWrite(writes, { base, saved: { ...base, nodes: [] } }, () =>
          api.resetDesktopLayout(canvas, { base, full: true })
        );
      },
      { target: { base: layout } }
    );
  }, [
    graph,
    getLayoutNodes,
    layout,
    nodes,
    persistLayout,
    selectedCanvasId,
    selectedProject,
    setError,
    workspaceCanvas,
    t
  ]);

  return {
    handleNodeDragStart: Object.assign(handleNodeDragStart, { capturePress }),
    handleNodeDrag,
    handleNodeDragStop,
    handleNodesChange,
    resetLayout
  };
}
