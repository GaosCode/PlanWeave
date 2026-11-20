import {
  projectCanvasEdgeKey,
  projectCrossTaskEdgeKey,
  type ProjectCanvasEdge,
  type ProjectCrossTaskEdge,
  type ProjectGraphManifest,
  type ProjectTaskRef
} from "../projectGraph/index.js";
import type { PlanGraphCommand, ProjectGraphCommand } from "./commands.js";
import { sha256Hex, stableJson } from "./hash.js";

export function projectGraphVersion(manifest: ProjectGraphManifest): string {
  return `pgg-${sha256Hex(stableJson(manifest))}`;
}

function canvasEdge(fromCanvasId: string, toCanvasId: string): ProjectCanvasEdge {
  return { from: fromCanvasId, to: toCanvasId, type: "depends_on" };
}

export function crossTaskEdge(from: ProjectTaskRef, to: ProjectTaskRef): ProjectCrossTaskEdge {
  return { from, to, type: "depends_on" };
}

export function crossTaskEdgeIdentity(edge: ProjectCrossTaskEdge): string {
  return JSON.stringify([
    edge.from.canvasId,
    edge.from.taskId,
    edge.to.canvasId,
    edge.to.taskId,
    edge.type
  ]);
}

export function isProjectGraphCommand(command: PlanGraphCommand): command is ProjectGraphCommand {
  return (
    command.type === "addCanvasDependency" ||
    command.type === "removeCanvasDependency" ||
    command.type === "addCrossTaskDependency" ||
    command.type === "removeCrossTaskDependency"
  );
}

export function inverseForProjectGraphCommand(command: ProjectGraphCommand): ProjectGraphCommand {
  if (command.type === "addCanvasDependency") {
    return {
      type: "removeCanvasDependency",
      fromCanvasId: command.fromCanvasId,
      toCanvasId: command.toCanvasId
    };
  }
  if (command.type === "removeCanvasDependency") {
    return {
      type: "addCanvasDependency",
      fromCanvasId: command.fromCanvasId,
      toCanvasId: command.toCanvasId
    };
  }
  if (command.type === "addCrossTaskDependency") {
    return { type: "removeCrossTaskDependency", from: command.from, to: command.to };
  }
  return { type: "addCrossTaskDependency", from: command.from, to: command.to };
}

export function nextProjectGraphManifest(
  manifest: ProjectGraphManifest,
  command: ProjectGraphCommand
): { manifest: ProjectGraphManifest; changed: boolean } {
  if (command.type === "addCanvasDependency") {
    const edge = canvasEdge(command.fromCanvasId, command.toCanvasId);
    const key = projectCanvasEdgeKey(edge);
    if (manifest.edges.some((candidate) => projectCanvasEdgeKey(candidate) === key)) {
      return { manifest, changed: false };
    }
    return { manifest: { ...manifest, edges: [...manifest.edges, edge] }, changed: true };
  }
  if (command.type === "removeCanvasDependency") {
    const edge = canvasEdge(command.fromCanvasId, command.toCanvasId);
    const key = projectCanvasEdgeKey(edge);
    const edges = manifest.edges.filter((candidate) => projectCanvasEdgeKey(candidate) !== key);
    return { manifest: { ...manifest, edges }, changed: edges.length !== manifest.edges.length };
  }
  if (command.type === "addCrossTaskDependency") {
    const edge = crossTaskEdge(command.from, command.to);
    const key = projectCrossTaskEdgeKey(edge);
    if (manifest.crossTaskEdges.some((candidate) => projectCrossTaskEdgeKey(candidate) === key)) {
      return { manifest, changed: false };
    }
    return {
      manifest: { ...manifest, crossTaskEdges: [...manifest.crossTaskEdges, edge] },
      changed: true
    };
  }
  const edge = crossTaskEdge(command.from, command.to);
  const key = crossTaskEdgeIdentity(edge);
  const crossTaskEdges = manifest.crossTaskEdges.filter(
    (candidate) => crossTaskEdgeIdentity(candidate) !== key
  );
  return {
    manifest: { ...manifest, crossTaskEdges },
    changed: crossTaskEdges.length !== manifest.crossTaskEdges.length
  };
}

function* earlierEdgePositions<Edge>(edges: Edge[]): Generator<Edge[]> {
  const edge = edges.at(-1);
  if (!edge) return;
  for (let index = edges.length - 2; index >= 0; index -= 1) {
    yield [...edges.slice(0, index), edge, ...edges.slice(index, -1)];
  }
}

export function* previousProjectGraphManifests(
  current: ProjectGraphManifest,
  inverse: ProjectGraphCommand
): Generator<ProjectGraphManifest> {
  const previous = nextProjectGraphManifest(current, inverse);
  if (!previous.changed) return;
  yield previous.manifest;
  if (inverse.type === "addCanvasDependency") {
    for (const edges of earlierEdgePositions(previous.manifest.edges)) {
      yield { ...current, edges };
    }
  }
  if (inverse.type === "addCrossTaskDependency") {
    for (const crossTaskEdges of earlierEdgePositions(previous.manifest.crossTaskEdges)) {
      yield { ...current, crossTaskEdges };
    }
  }
}

export function previousProjectGraphManifest(
  current: ProjectGraphManifest,
  inverse: ProjectGraphCommand,
  expectedVersion: string
): ProjectGraphManifest | undefined {
  for (const manifest of previousProjectGraphManifests(current, inverse)) {
    if (projectGraphVersion(manifest) === expectedVersion) return manifest;
  }
}
