import { z } from "zod";
import { lstatSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { sameFileIdentity } from "../projectInstance.js";
import {
  desktopLayoutFileSchema,
  desktopLayoutNodeSchema,
  type DesktopLayout,
  type DesktopLayoutIntent,
  type DesktopLayoutNode
} from "./types/desktopLayoutSchema.js";
import { CanvasPublicationConflict } from "../plangraph/canvasPublicationContent.js";

function conflict(): never {
  throw new CanvasPublicationConflict(
    "desktop/layout.json",
    "The desktop layout changed during the command. Reload the canvas and retry."
  );
}

export const layoutChangeSchema = z
  .object({
    before: z.array(desktopLayoutNodeSchema).nullable(),
    after: z.array(desktopLayoutNodeSchema)
  })
  .strict();
export type LayoutChange = z.infer<typeof layoutChangeSchema>;

function layoutPositions(nodes: DesktopLayoutNode[]) {
  const positions = new Map<string, DesktopLayoutNode[]>();
  for (const node of nodes) {
    const group = positions.get(node.nodeId);
    if (group) group.push(node);
    else positions.set(node.nodeId, [node]);
  }
  return positions;
}

function samePositions(a: DesktopLayoutNode[] = [], b: DesktopLayoutNode[] = []) {
  return (
    a.length === b.length &&
    a.every((node, i) => node.nodeId === b[i].nodeId && node.x === b[i].x && node.y === b[i].y)
  );
}

export function changedPositions(
  source: DesktopLayoutNode[] | null,
  target: DesktopLayoutNode[]
): LayoutChange | undefined {
  const before = layoutPositions(source ?? []);
  const after = layoutPositions(target);
  const ids = new Set([...before.keys(), ...after.keys()]);
  for (const id of ids) if (samePositions(before.get(id), after.get(id))) ids.delete(id);
  if (!ids.size) return;
  const changed = (node: DesktopLayoutNode) => ids.has(node.nodeId);
  return { before: source?.filter(changed) ?? null, after: target.filter(changed) };
}

function mergePositions(
  current: DesktopLayout,
  source: DesktopLayout,
  target: DesktopLayout,
  selection?: string[],
  dependency = false
) {
  const before = layoutPositions(source.nodes);
  const after = layoutPositions(target.nodes);
  const nodes = layoutPositions(current.nodes);
  const changed = new Set<string>();
  for (const id of new Set(selection ?? [...before.keys(), ...after.keys()])) {
    const from = before.get(id);
    const to = after.get(id);
    if (!selection && dependency && (!to || (!from && nodes.has(id)))) continue;
    const same = samePositions(from, to);
    if (!selection && same) continue;
    if (!samePositions(nodes.get(id), from)) conflict();
    if (same) continue;
    changed.add(id);
  }
  if (!changed.size) return current;
  const result: DesktopLayoutNode[] = [];
  for (const node of current.nodes) {
    if (!changed.has(node.nodeId)) result.push(node);
    else if (nodes.delete(node.nodeId)) {
      for (const entry of after.get(node.nodeId) ?? []) result.push(entry);
    }
  }
  for (const node of target.nodes)
    if (changed.has(node.nodeId) && !before.has(node.nodeId)) result.push(node);
  return { ...target, nodes: result };
}

export function resolveLayoutIntent(
  current: DesktopLayout,
  requested: DesktopLayout,
  intent: DesktopLayoutIntent,
  validIds: ReadonlySet<string>,
  dependency = false
): DesktopLayout {
  if (intent.base.projectId !== current.projectId || requested.projectId !== current.projectId)
    conflict();
  if (
    intent.nodeIds?.some((id) => !validIds.has(id)) ||
    requested.nodes.some((node) => !validIds.has(node.nodeId))
  )
    conflict();
  if (intent.full) {
    if (changedPositions(intent.base.nodes, current.nodes)) conflict();
    return requested;
  }
  return mergePositions(current, intent.base, requested, intent.nodeIds, dependency);
}

export function mergeLayoutReplay(
  current: DesktopLayout,
  source: DesktopLayout,
  target: DesktopLayout
): DesktopLayout {
  const merged = mergePositions(current, source, target);
  return { ...target, nodes: merged.nodes };
}

export function assertLayoutPosition(
  current: DesktopLayout,
  id: string,
  expected: DesktopLayoutNode | null
) {
  if (!samePositions(layoutPositions(current.nodes).get(id), expected ? [expected] : []))
    conflict();
}

export async function captureLayoutFile(path: string) {
  const directory = () => lstatSync(dirname(path), { throwIfNoEntry: false });
  const file = () => lstatSync(path, { throwIfNoEntry: false });
  const parent = directory();
  const entry = file();
  if ((parent && !parent.isDirectory()) || (entry && !entry.isFile())) conflict();
  const bytes = entry && (await readFile(path));
  const input: unknown = bytes && JSON.parse(bytes.toString("utf8"));
  const readChange = () => {
    if (!sameFileIdentity(parent, directory()) || !sameFileIdentity(entry, file())) conflict();
    if (!bytes) return;
    const current = readFileSync(path);
    if (!current.equals(bytes)) return current;
  };
  return {
    exists: !!entry,
    input,
    assertCurrent() {
      if (readChange()) conflict();
    },
    reconcile(nodeId: string, apply: (layout: DesktopLayout) => DesktopLayout) {
      const changed = readChange();
      if (!changed) return;
      if (!bytes) conflict();
      const previous = desktopLayoutFileSchema.parse(input);
      const latest = desktopLayoutFileSchema.parse(JSON.parse(changed.toString("utf8")));
      if (previous.projectId !== latest.projectId) conflict();
      if (
        !samePositions(
          layoutPositions(latest.nodes).get(nodeId),
          layoutPositions(previous.nodes).get(nodeId)
        )
      )
        conflict();
      return apply(latest);
    }
  };
}
