import type { DesktopLayout, DesktopLayoutNode } from "@planweave-ai/runtime";

export type LayoutWriteReceipt = {
  base: DesktopLayout;
  saved: DesktopLayout;
  state?: "pending" | "confirmed" | "rejected";
  nodeIds?: string[];
};

function groupLayoutNodes(nodes: DesktopLayoutNode[]) {
  const groups = new Map<string, DesktopLayoutNode[]>();
  for (const node of nodes) {
    const group = groups.get(node.nodeId);
    if (group) group.push(node);
    else groups.set(node.nodeId, [node]);
  }
  return groups;
}

function matchesPositionGroup(left: DesktopLayoutNode[] = [], right: DesktopLayoutNode[] = []) {
  return (
    left.length === right.length &&
    left.every(({ x, y }, index) => x === right[index].x && y === right[index].y)
  );
}

export function layoutAfterQueuedWrites(
  base: DesktopLayout,
  writes: LayoutWriteReceipt[],
  nodeIds?: string[],
  includePending = false
): DesktopLayout {
  if (writes.length === 0) return base;
  const targets = nodeIds && new Set(nodeIds);
  const groups = groupLayoutNodes(base.nodes);
  const updated = new Set<string>();
  for (const write of writes) {
    if (write.state === "rejected" || (write.state === "pending" && !includePending)) continue;
    const before = groupLayoutNodes(write.base.nodes);
    const after = groupLayoutNodes(write.saved.nodes);
    const ids = write.nodeIds ?? new Set([...before.keys(), ...after.keys()]);
    for (const id of ids) {
      if (targets && !targets.has(id)) continue;
      const previous = before.get(id);
      const saved = after.get(id);
      if (matchesPositionGroup(previous, saved) || !matchesPositionGroup(groups.get(id), previous))
        continue;
      updated.add(id);
      if (saved) groups.set(id, saved);
      else groups.delete(id);
    }
  }
  if (updated.size === 0) return base;
  const nodes = base.nodes.flatMap((node) => {
    if (!updated.has(node.nodeId)) return [node];
    const positions = groups.get(node.nodeId) ?? [];
    groups.delete(node.nodeId);
    return positions;
  });
  const added = [...updated].flatMap((id) => groups.get(id) ?? []);
  return { ...base, nodes: nodes.concat(added) };
}

export function observeLayout(base: DesktopLayout | null, writes: LayoutWriteReceipt[]) {
  let observed = base;
  let pending: LayoutWriteReceipt | undefined;
  return (next: DesktopLayout | null, targets?: string[]) => {
    const rejected = pending?.state === "rejected";
    if (next === observed && !rejected) return [];
    const before = groupLayoutNodes((rejected ? base : observed)?.nodes ?? []);
    const after = groupLayoutNodes(next?.nodes ?? []);
    const ids = targets ?? [...new Set([...before.keys(), ...after.keys()])];
    if (!!observed !== !!next) return ids;
    const changed = ids.filter((id) => !matchesPositionGroup(before.get(id), after.get(id)));
    if (!base || !writes.length || !changed.length) return changed;
    const allowed = groupLayoutNodes(layoutAfterQueuedWrites(base, writes, ids, true).nodes);
    const conflicts = changed.filter((id) => !matchesPositionGroup(allowed.get(id), after.get(id)));
    if (!conflicts.length) {
      observed = next;
      const latest = writes.at(-1);
      pending = latest?.state === "pending" ? latest : undefined;
    }
    return conflicts;
  };
}

export async function trackLayoutWrite(
  writes: LayoutWriteReceipt[],
  receipt: LayoutWriteReceipt,
  save: () => Promise<DesktopLayout & { layoutBase?: DesktopLayout }>
) {
  receipt.state = "pending";
  writes.push(receipt);
  try {
    const result = await save();
    receipt.saved = result.layoutBase ?? result;
    receipt.state = "confirmed";
    return receipt.saved;
  } finally {
    if (receipt.state === "pending") receipt.state = "rejected";
  }
}
