import { addAdjacency, findCycle, findStrongComponents } from "./graphAlgorithms.js";
import { projectTaskRefKey } from "./projectGraphKeys.js";

type Adjacency = Map<string, string[]>;

type MixedProjectCycle = {
  path: string[];
  ambiguousWaits: { from: string; to: string; via: "canvas" | "task" }[];
};

function pathWithinComponent(
  adjacency: Adjacency,
  components: Map<string, string>,
  from: string,
  to: string
): string[] {
  const component = components.get(from);
  const parents = new Map<string, string | null>([[from, null]]);
  const queue = [from];
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index];
    if (current === to) {
      const path = [];
      for (let node: string | null = to; node !== null; node = parents.get(node)!) {
        path.push(node);
      }
      return path.reverse();
    }
    for (const next of adjacency.get(current) ?? []) {
      if (components.get(next) === component && !parents.has(next)) {
        parents.set(next, current);
        queue.push(next);
      }
    }
  }
  throw new Error(`Missing dependency path in a strongly connected component: ${from} -> ${to}`);
}

function cycleThroughComponentIntersections(
  canvasWaits: Adjacency,
  canvasComponents: Map<string, string>,
  taskWaits: Adjacency,
  taskComponents: Map<string, string>,
  nodes: string[]
): string[] | null {
  const intersections: Adjacency = new Map();
  for (const node of nodes) {
    const canvasGroup = `group:canvas:${canvasComponents.get(node) ?? node}`;
    const taskGroup = `group:task:${taskComponents.get(node) ?? node}`;
    addAdjacency(intersections, node, canvasGroup);
    addAdjacency(intersections, canvasGroup, node);
    addAdjacency(intersections, node, taskGroup);
    addAdjacency(intersections, taskGroup, node);
  }
  const cycle = findCycle(intersections, "undirected");
  if (!cycle) {
    return null;
  }

  cycle.pop();
  if (cycle[0].startsWith("group:")) {
    cycle.push(cycle.shift()!);
  }
  const path: string[] = [];
  const indexes = new Map<string, number>();
  for (let index = 0; index < cycle.length; index += 2) {
    const from = cycle[index];
    const group = cycle[index + 1];
    const to = cycle[(index + 2) % cycle.length];
    const canvasGroup = group.startsWith("group:canvas:");
    const segment = pathWithinComponent(
      canvasGroup ? canvasWaits : taskWaits,
      canvasGroup ? canvasComponents : taskComponents,
      from,
      to
    );
    segment.pop();
    for (const node of segment) {
      const seenAt = indexes.get(node);
      if (seenAt !== undefined) {
        while (path.length > seenAt + 1) {
          indexes.delete(path.pop()!);
        }
      } else {
        indexes.set(node, path.length);
        path.push(node);
      }
    }
  }
  return path.concat(path[0]);
}

function findTwoKindCycle(canvasWaits: Adjacency, taskWaits: Adjacency): string[] | null {
  const nodes = [...new Set([...canvasWaits.keys(), ...taskWaits.keys()])].sort();
  const allWaits: Adjacency = new Map(
    nodes.map((node) => [node, (canvasWaits.get(node) ?? []).concat(taskWaits.get(node) ?? [])])
  );
  const allComponents = findStrongComponents(allWaits);
  const canvasComponents = findStrongComponents(canvasWaits);
  const taskComponents = findStrongComponents(taskWaits);
  for (const [waits, components] of [
    [canvasWaits, canvasComponents],
    [taskWaits, taskComponents]
  ] as const) {
    for (const [from, dependencies] of waits) {
      for (const to of dependencies) {
        if (
          allComponents.get(from) === allComponents.get(to) &&
          components.get(from) !== components.get(to)
        ) {
          return [from].concat(pathWithinComponent(allWaits, allComponents, to, from));
        }
      }
    }
  }
  return cycleThroughComponentIntersections(
    canvasWaits,
    canvasComponents,
    taskWaits,
    taskComponents,
    nodes
  );
}

export function findMixedProjectCycle(
  canvasDependencies: Adjacency,
  taskIdsByCanvas: Map<string, Set<string>>,
  localTaskDependencies: Adjacency,
  crossTaskDependencies: Adjacency
): MixedProjectCycle | null {
  if (crossTaskDependencies.size === 0) {
    return null;
  }

  const activeCanvases = new Map<string, string[]>();
  for (const canvasId of [...taskIdsByCanvas.keys()].sort()) {
    if (taskIdsByCanvas.get(canvasId)!.size > 0) {
      activeCanvases.set(canvasId, []);
    }
  }
  for (const [canvasId, dependencies] of activeCanvases) {
    for (const dependency of [...(canvasDependencies.get(canvasId) ?? [])].sort()) {
      if (activeCanvases.has(dependency)) {
        dependencies.push(dependency);
      }
    }
  }
  if (![...activeCanvases.values()].some((dependencies) => dependencies.length > 0)) {
    return null;
  }

  const canvasComponents = findStrongComponents(activeCanvases);
  const cyclicCanvases = new Set(
    [...activeCanvases]
      .filter(([canvas, dependencies]) =>
        dependencies.some(
          (dependency) => canvasComponents.get(dependency) === canvasComponents.get(canvas)
        )
      )
      .map(([canvas]) => canvas)
  );
  const canvasWaits: Adjacency = new Map();
  const taskWaits: Adjacency = new Map();
  const canvasIdByTask = new Map<string, string>();
  for (const canvasId of activeCanvases.keys()) {
    for (const taskId of [...taskIdsByCanvas.get(canvasId)!].sort()) {
      canvasIdByTask.set(projectTaskRefKey({ canvasId, taskId }), canvasId);
    }
  }

  for (const [canvasId, dependencies] of activeCanvases) {
    for (const dependency of dependencies) {
      addAdjacency(canvasWaits, `start:${canvasId}`, `complete:${dependency}`);
    }
  }
  for (const [task, canvas] of canvasIdByTask) {
    const start = `start:${canvas}`;
    const complete = `complete:${canvas}`;
    if (canvasWaits.has(start)) {
      addAdjacency(canvasWaits, task, start);
    }
    if (canvasWaits.has(complete)) {
      addAdjacency(canvasWaits, complete, task);
    }
    const local = cyclicCanvases.has(canvas) ? [] : (localTaskDependencies.get(task) ?? []);
    const cross = (crossTaskDependencies.get(task) ?? []).filter(
      (dependency) => canvasIdByTask.has(dependency) && canvasIdByTask.get(dependency) !== canvas
    );
    for (const dependency of [...local, ...cross].sort()) {
      addAdjacency(taskWaits, task, dependency);
    }
  }

  const cycle = findTwoKindCycle(canvasWaits, taskWaits);
  if (!cycle) {
    return null;
  }
  cycle.pop();
  const tasks = cycle.flatMap((task, index) => {
    const canvas = canvasIdByTask.get(task);
    const predecessor = cycle[(index + cycle.length - 1) % cycle.length];
    return canvas ? [{ task, canvas, viaCanvas: !canvasIdByTask.has(predecessor) }] : [];
  });
  let first = 0;
  for (let index = 1; index < tasks.length; index += 1) {
    if (tasks[index].task < tasks[first].task) {
      first = index;
    }
  }
  const ordered = tasks.slice(first).concat(tasks.slice(0, first + 1));
  const canvasWaitSets = new Map<string, Set<string>>();
  const ambiguousWaits: MixedProjectCycle["ambiguousWaits"] = [];
  for (let index = 1; index < ordered.length; index += 1) {
    const from = ordered[index - 1];
    const to = ordered[index];
    if (!canvasWaitSets.has(from.canvas)) {
      canvasWaitSets.set(from.canvas, new Set(activeCanvases.get(from.canvas)!));
    }
    const taskDependencies =
      from.canvas === to.canvas ? localTaskDependencies : crossTaskDependencies;
    if (
      canvasWaitSets.get(from.canvas)!.has(to.canvas) &&
      taskDependencies.get(from.task)?.includes(to.task)
    ) {
      ambiguousWaits.push({ from: from.task, to: to.task, via: to.viaCanvas ? "canvas" : "task" });
    }
  }
  return { path: ordered.map(({ task }) => task), ambiguousWaits };
}
