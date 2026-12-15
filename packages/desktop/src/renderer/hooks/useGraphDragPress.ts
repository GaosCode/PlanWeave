import type { DesktopLayout } from "@planweave-ai/runtime";
import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import { observeLayout, type LayoutWriteReceipt } from "./graphLayoutPublication";
import type { AppFlowNode } from "../types";
import type { DesktopSelectionReceipt } from "./useDesktopProjectSnapshot";

function projectedPositions(ids: string[], nodes: AppFlowNode[]) {
  const positions = new Map<string, number[]>();
  for (const id of ids) positions.set(id, []);
  for (const { id, position } of nodes) positions.get(id)?.push(position.x, position.y);
  return positions;
}

function unchanged(before: Map<string, number[]>, after: Map<string, number[]>) {
  for (const [id, coords] of before) {
    const next = after.get(id);
    if (next?.length !== coords.length || coords.some((value, i) => value !== next[i]))
      return false;
  }
  return true;
}

export function useGraphDragPress(
  captureSelection: () => DesktopSelectionReceipt,
  nodes: AppFlowNode[],
  layout: DesktopLayout | null,
  owner: RefObject<{ generation: number }>
) {
  const pending = useRef(
    new Set<{
      targets: string[];
      projected: Map<string, number[]>;
      conflicts: ReturnType<typeof observeLayout>;
      stopAutoPan?: () => void;
    }>()
  );
  useLayoutEffect(() => {
    for (const press of pending.current) {
      if (
        (!press.stopAutoPan &&
          !unchanged(press.projected, projectedPositions(press.targets, nodes))) ||
        press.conflicts(layout, press.targets).length
      ) {
        pending.current.delete(press);
        press.stopAutoPan?.();
      }
    }
  });
  return useCallback(
    (
      targets: string[],
      writes: LayoutWriteReceipt[],
      activate: (conflicts: ReturnType<typeof observeLayout>) => void
    ) => {
      const selection = captureSelection();
      const press = {
        targets,
        projected: projectedPositions(targets, nodes),
        conflicts: observeLayout(layout, writes),
        stopAutoPan: undefined as (() => void) | undefined
      };
      pending.current.add(press);
      const generation = owner.current.generation;
      return {
        activate: (stopAutoPan: () => void) => {
          press.stopAutoPan = stopAutoPan;
          activate(press.conflicts);
        },
        isCurrent: () =>
          pending.current.has(press) &&
          owner.current.generation === generation &&
          selection.isCurrent(),
        release: () => pending.current.delete(press)
      };
    },
    [captureSelection, layout, nodes, owner]
  );
}
