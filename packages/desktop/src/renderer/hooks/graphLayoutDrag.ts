import type { DesktopGraphViewModel, DesktopLayout } from "@planweave-ai/runtime";
import type { NodePositionChange, XYPosition, OnNodeDrag } from "@xyflow/react";
import { defaultTaskNodePositions } from "../graph/defaultTaskLayout";
import type { AppFlowNode } from "../types";

export type GraphNodeDragStart = ((...args: Parameters<OnNodeDrag>) => undefined | (() => void)) & {
  capturePress?: (
    targets: string[],
    event?: DragEventSource
  ) => {
    activate: (stopAutoPan: () => void) => void;
    isCurrent: () => boolean;
    release: () => void;
  };
};

export type DragEventSource = {
  type?: string;
  changedTouches?: ArrayLike<{ identifier: number }>;
};

export function dragInput(event?: DragEventSource) {
  if (!event?.type) return "anonymous";
  if (event.type.startsWith("touch")) return `touch:${event.changedTouches?.[0]?.identifier}`;
  return "mouse";
}

export type DragPreview = {
  input: string;
  nodes: AppFlowNode[];
  layout: DesktopLayout | null;
  origins?: Map<string, XYPosition>;
  positions: Map<string, XYPosition>;
  offset?: XYPosition;
  mouseHeld?: boolean;
  detach?: () => void;
};

export function acceptDragPositions(
  start: DragPreview,
  input: string,
  changes: NodePositionChange[]
) {
  if (input !== start.input) {
    if (input === "mouse" && start.input.startsWith("touch:")) {
      start.mouseHeld = true;
      return;
    }
    if (start.input !== "mouse" || !input.startsWith("touch:")) return;
    const baseline = start.positions.size ? start.positions : start.origins;
    const anchor = changes.find((change) => change.position && baseline?.has(change.id));
    if (!anchor?.position || !baseline) return;
    const previous = baseline.get(anchor.id)!;
    start.offset = { x: previous.x - anchor.position.x, y: previous.y - anchor.position.y };
    start.input = input;
  }
  const offset = start.offset;
  const targets = start.positions.size ? start.positions : start.origins;
  const accepted = offset
    ? changes.flatMap((change) => {
        if (!change.position || !targets?.has(change.id)) return [];
        return [
          {
            ...change,
            position: {
              x: change.position.x + offset.x,
              y: change.position.y + offset.y
            }
          }
        ];
      })
    : changes;
  for (const change of accepted) {
    if (change.position) start.positions.set(change.id, change.position);
  }
  return accepted;
}

export function restoreDragPositions(
  start: DragPreview,
  layout: DesktopLayout | null,
  graph: DesktopGraphViewModel | null,
  nodes: AppFlowNode[],
  ids: Set<string>
) {
  const before = new Map(start.layout?.nodes.map((item) => [item.nodeId, item]));
  const current = new Map(layout?.nodes.map((item) => [item.nodeId, item]));
  let defaults: ReturnType<typeof defaultTaskNodePositions> | undefined;
  const changes: NodePositionChange[] = [];
  for (const item of start.nodes) {
    const { id } = item;
    if (!ids.has(id)) continue;
    const old = before.get(id);
    const saved = current.get(id);
    let position = item.position;
    if (saved && (old?.x !== saved.x || old.y !== saved.y)) {
      position = { x: saved.x, y: saved.y };
    } else if (old && layout && !saved && graph) {
      defaults ??= defaultTaskNodePositions(graph, nodes);
      position = defaults.get(id) ?? position;
    }
    changes.push({ id, type: "position", position, dragging: false });
  }
  return changes;
}

export function watchRemainingTouch(input: string, finish: (event: TouchEvent) => void) {
  const listener = (event: TouchEvent) => {
    if (dragInput(event) === input) finish(event);
  };
  window.addEventListener("touchend", listener, true);
  window.addEventListener("touchcancel", listener, true);
  return () => {
    window.removeEventListener("touchend", listener, true);
    window.removeEventListener("touchcancel", listener, true);
  };
}

const dragSurfaces = new WeakSet<EventTarget>();

export function registerDragSurface(surface: HTMLElement | null) {
  if (surface) dragSurfaces.add(surface);
}

export function watchDragInputs(
  interrupted: Set<string>,
  pressed: (input: string) => void,
  releaseMouse: (event: MouseEvent) => void,
  interrupt: (contacts: string[], sameMouseSurface: boolean) => boolean
) {
  let mouseSurface: EventTarget | null = null;
  const press = (event: MouseEvent) => {
    if (event.button !== 0) return;
    pressed("mouse");
    mouseSurface = event.composedPath().find((target) => dragSurfaces.has(target)) ?? event.target;
  };
  const release = (event: MouseEvent) => {
    if (event.button !== 0) return;
    releaseMouse(event);
    mouseSurface = null;
  };
  const capture = (event: TouchEvent) => {
    if (event.type === "touchstart") {
      if (event.touches.length === event.changedTouches.length) interrupted.clear();
      for (const touch of event.changedTouches) pressed(`touch:${touch.identifier}`);
    }
    if (event.touches.length > 1) {
      const touches = Array.from(event.touches);
      const contacts = touches.map((touch) => `touch:${touch.identifier}`);
      const sameMouseSurface =
        mouseSurface !== null &&
        touches.some(
          ({ target }) =>
            target === mouseSurface ||
            (mouseSurface instanceof HTMLElement &&
              target instanceof Element &&
              mouseSurface.contains(target))
        );
      if (
        contacts.some((input) => interrupted.has(input)) ||
        interrupt(contacts, sameMouseSurface)
      ) {
        interrupted.clear();
        for (const input of contacts) interrupted.add(input);
      }
    }
    if (event.type === "touchmove" && interrupted.has(dragInput(event))) event.stopPropagation();
  };
  window.addEventListener("mousedown", press, true);
  window.addEventListener("mouseup", release, true);
  window.addEventListener("touchstart", capture, true);
  window.addEventListener("touchmove", capture, true);
  return () => {
    window.removeEventListener("mousedown", press, true);
    window.removeEventListener("mouseup", release, true);
    window.removeEventListener("touchstart", capture, true);
    window.removeEventListener("touchmove", capture, true);
  };
}
