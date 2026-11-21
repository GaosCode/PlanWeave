import type { ProjectCrossTaskEdge, ProjectGraphManifest } from "../projectGraph/index.js";
import type { ProjectWorkspace } from "../types.js";
import type { PlanGraphCommand, ProjectGraphCommand } from "./commands.js";
import { stableJson } from "./hash.js";
import type {
  PlanGraphOperationLog,
  ProjectGraphHistoryChange,
  ProjectGraphHistoryEntry
} from "./ports.js";
import {
  crossTaskEdge,
  crossTaskEdgeIdentity,
  inverseForProjectGraphCommand,
  isProjectGraphCommand,
  nextProjectGraphManifest,
  previousProjectGraphManifest,
  previousProjectGraphManifests,
  projectGraphVersion
} from "./projectGraphTransition.js";

type Direction = "undo" | "redo";
type ProjectHistoryStep = ProjectGraphHistoryEntry & {
  command: ProjectGraphCommand;
  inverse: ProjectGraphCommand;
};
type ProjectHistoryProof = { changes: ProjectGraphHistoryChange[]; verifiedIds: Set<number> };
const BASE_ORDERED_ANCHOR_PASSES = 256;

function projectHistoryStep(
  workspace: ProjectWorkspace,
  entry: ProjectGraphHistoryEntry
): ProjectHistoryStep | undefined {
  const { workspaceRef, command, inverse, graphVersionBefore } = entry;
  if (
    typeof workspaceRef === "string" ||
    workspaceRef.id !== workspace.id ||
    workspaceRef.rootPath !== workspace.rootPath ||
    workspaceRef.projectCreatedAt !== workspace.projectCreatedAt ||
    workspaceRef.projectFile !== workspace.projectFile ||
    !isProjectGraphCommand(command) ||
    (command.baseGraphVersion && command.baseGraphVersion !== graphVersionBefore) ||
    Array.isArray(inverse) ||
    !isProjectGraphCommand(inverse) ||
    stableJson(inverse) !== stableJson(inverseForProjectGraphCommand(command))
  ) {
    return;
  }
  return { ...entry, command, inverse };
}

function nextProvenHistoryManifest(
  direction: Direction,
  current: ProjectGraphManifest,
  step: ProjectHistoryStep
): ProjectGraphManifest | undefined {
  const { graphVersionBefore, graphVersionAfter, command, inverse } = step;
  const currentVersion = projectGraphVersion(current);
  if (direction === "redo") {
    if (currentVersion !== graphVersionBefore) return;
    const next = nextProjectGraphManifest(current, command);
    if (
      next.changed &&
      (step.edgeRestoreIndex === undefined || step.edgeRestoreIndex === next.edgeRestoreIndex) &&
      projectGraphVersion(next.manifest) === graphVersionAfter
    ) {
      return next.manifest;
    }
    return;
  }
  if (currentVersion !== graphVersionAfter) return;
  const previous = previousProjectGraphManifest(
    current,
    inverse,
    graphVersionBefore,
    step.edgeRestoreIndex
  );
  if (!previous) return;
  const verified = nextProjectGraphManifest(previous, command);
  if (verified.changed && projectGraphVersion(verified.manifest) === currentVersion) {
    return previous;
  }
}

function cleanupHistoryChange(
  entry: ProjectHistoryStep,
  before: string,
  after: string
): ProjectGraphHistoryChange | undefined {
  const { id, graphVersionBefore, graphVersionAfter, undoneAt, command } = entry;
  if (before === graphVersionBefore && after === graphVersionAfter) return;
  return {
    id,
    graphVersionBefore,
    graphVersionAfter,
    undoneAt,
    replacement:
      before === after
        ? null
        : {
            graphVersionBefore: before,
            graphVersionAfter: after,
            command: command.baseGraphVersion ? { ...command, baseGraphVersion: before } : command
          }
  };
}

export function sameCanvasHistoryEdge(command: PlanGraphCommand): string | undefined {
  if (
    (command.type === "addCrossTaskDependency" || command.type === "removeCrossTaskDependency") &&
    command.from.canvasId === command.to.canvasId
  ) {
    return crossTaskEdgeIdentity(crossTaskEdge(command.from, command.to));
  }
}

function projectedVersion(manifest: ProjectGraphManifest, removed: ReadonlySet<string>): string {
  return projectGraphVersion({
    ...manifest,
    crossTaskEdges: manifest.crossTaskEdges.filter(
      (edge) => !removed.has(crossTaskEdgeIdentity(edge))
    )
  });
}

async function proveProjectHistory(
  log: PlanGraphOperationLog,
  workspace: ProjectWorkspace,
  initial: ProjectGraphManifest,
  direction: Direction,
  removedIdentities: ReadonlySet<string>
): Promise<ProjectHistoryProof> {
  const removed = new Set(removedIdentities);
  const present = new Set(initial.crossTaskEdges.map(crossTaskEdgeIdentity));
  const changes: ProjectGraphHistoryChange[] = [];
  const verifiedIds = new Set<number>();
  let current = initial;
  for await (const entry of log.projectEntries(direction)) {
    const step = projectHistoryStep(workspace, entry);
    if (!step) break;
    const next = nextProvenHistoryManifest(direction, current, step);
    if (!next) break;
    const legacyEdge = sameCanvasHistoryEdge(step.command);
    if (direction === "redo" && legacyEdge && !present.has(legacyEdge)) {
      removed.add(legacyEdge);
    }
    const currentVersion = projectedVersion(current, removed);
    const nextVersion = projectedVersion(next, removed);
    if (currentVersion === nextVersion && (!legacyEdge || !removed.has(legacyEdge))) break;
    verifiedIds.add(step.id);
    const change =
      direction === "redo"
        ? cleanupHistoryChange(step, currentVersion, nextVersion)
        : cleanupHistoryChange(step, nextVersion, currentVersion);
    if (change) changes.push(change);
    current = next;
  }
  return { changes, verifiedIds };
}

export async function prepareProjectGraphHistoryCleanup(
  log: PlanGraphOperationLog,
  workspace: ProjectWorkspace,
  manifest: ProjectGraphManifest,
  removedEdge: ProjectCrossTaskEdge
): Promise<ProjectGraphHistoryChange[]> {
  const removed = new Set([crossTaskEdgeIdentity(removedEdge)]);
  const undo = await proveProjectHistory(log, workspace, manifest, "undo", removed);
  const redo = await proveProjectHistory(log, workspace, manifest, "redo", removed);
  return [...undo.changes, ...redo.changes];
}

function* projectedPreviousManifests(
  current: ProjectGraphManifest,
  step: ProjectHistoryStep
): Generator<ProjectGraphManifest> {
  const { command, inverse } = step;
  if (sameCanvasHistoryEdge(command)) {
    yield current;
    return;
  }
  if (command.type === "addCanvasDependency") {
    const last = current.edges.at(-1);
    if (last?.from !== command.fromCanvasId || last.to !== command.toCanvasId) return;
  }
  if (command.type === "addCrossTaskDependency") {
    const last = current.crossTaskEdges.at(-1);
    const added = crossTaskEdgeIdentity(crossTaskEdge(command.from, command.to));
    if (!last || crossTaskEdgeIdentity(last) !== added) return;
  }
  yield* previousProjectGraphManifests(current, inverse);
}

function findOrderedHistoricalAnchor(
  manifest: ProjectGraphManifest,
  steps: ProjectHistoryStep[],
  firstLegacyIndex: number,
  maxPositions: number
): { anchor: ProjectGraphManifest; stepCount: number } | undefined {
  const pending = [projectedPreviousManifests(manifest, steps[0])];
  let probes = steps.length * Math.max(BASE_ORDERED_ANCHOR_PASSES, 2 * maxPositions);
  while (pending.length > 0 && probes > 0) {
    probes -= 1;
    const index = pending.length - 1;
    const candidate = pending[index].next();
    if (candidate.done) {
      pending.pop();
      continue;
    }
    const anchor = candidate.value;
    if (
      index >= firstLegacyIndex &&
      projectGraphVersion(anchor) === steps[index].graphVersionBefore
    ) {
      return { anchor, stepCount: index + 1 };
    }
    const older = steps[index + 1];
    if (older) pending.push(projectedPreviousManifests(anchor, older));
  }
}

function historicalAnchor(anchor: ProjectGraphManifest, steps: ProjectHistoryStep[]) {
  const removed = new Set(
    steps.map((step) => sameCanvasHistoryEdge(step.command)).filter((edge) => edge !== undefined)
  );
  return { anchor, steps: steps.reverse(), removed };
}

async function findHistoricalAnchor(
  log: PlanGraphOperationLog,
  workspace: ProjectWorkspace,
  manifest: ProjectGraphManifest
): Promise<
  { anchor: ProjectGraphManifest; steps: ProjectHistoryStep[]; removed: Set<string> } | undefined
> {
  const steps: ProjectHistoryStep[] = [];
  let firstLegacyIndex: number | undefined;
  let maxPositions = 1;
  let anchor = manifest;
  for await (const entry of log.projectEntries("undo")) {
    const step = projectHistoryStep(workspace, entry);
    const newer = steps.at(-1);
    if (!step || (newer && step.graphVersionAfter !== newer.graphVersionBefore)) break;
    if (sameCanvasHistoryEdge(step.command)) {
      firstLegacyIndex ??= steps.length;
    } else {
      const previous = nextProjectGraphManifest(anchor, step.inverse);
      if (!previous.changed) break;
      anchor = previous.manifest;
      if (step.inverse.type === "addCanvasDependency") {
        maxPositions = Math.max(maxPositions, anchor.edges.length);
      } else if (step.inverse.type === "addCrossTaskDependency") {
        maxPositions = Math.max(maxPositions, anchor.crossTaskEdges.length);
      }
    }
    steps.push(step);
    if (firstLegacyIndex !== undefined && projectGraphVersion(anchor) === step.graphVersionBefore) {
      return historicalAnchor(anchor, steps);
    }
  }
  if (maxPositions === 1 || firstLegacyIndex === undefined) return;
  const ordered = findOrderedHistoricalAnchor(manifest, steps, firstLegacyIndex, maxPositions);
  if (ordered) return historicalAnchor(ordered.anchor, steps.slice(0, ordered.stepCount));
}

export async function prepareProjectGraphHistoryRecovery(
  log: PlanGraphOperationLog,
  workspace: ProjectWorkspace,
  manifest: ProjectGraphManifest,
  entry: ProjectGraphHistoryEntry,
  direction: Direction
): Promise<ProjectHistoryProof | undefined> {
  if (
    manifest.crossTaskEdges.some((edge) => edge.from.canvasId === edge.to.canvasId) ||
    !projectHistoryStep(workspace, entry)
  ) {
    return;
  }
  const currentVersion = projectGraphVersion(manifest);
  if (
    direction === "redo" &&
    sameCanvasHistoryEdge(entry.command) &&
    entry.graphVersionBefore === currentVersion
  ) {
    const redo = await proveProjectHistory(log, workspace, manifest, "redo", new Set());
    if (redo.changes.some((change) => change.id === entry.id && change.replacement === null)) {
      return redo;
    }
    return;
  }

  const proof = await findHistoricalAnchor(log, workspace, manifest);
  if (!proof) return;
  const { anchor, steps, removed } = proof;
  let current = anchor;
  let before = projectGraphVersion(anchor);
  const changes: ProjectGraphHistoryChange[] = [];
  for (const step of steps) {
    const next = nextProvenHistoryManifest("redo", current, step);
    if (!next) return;
    const after = projectedVersion(next, removed);
    const change = cleanupHistoryChange(step, before, after);
    if (change) changes.push(change);
    current = next;
    before = after;
  }
  if (before !== currentVersion) return;
  const redo = await proveProjectHistory(log, workspace, current, "redo", removed);
  changes.push(...redo.changes);
  const selectedChange = changes.find((change) => change.id === entry.id);
  if (!selectedChange) return;
  if (direction === "redo") return { changes, verifiedIds: redo.verifiedIds };

  const verifiedIds = new Set(steps.map((step) => step.id));
  if (selectedChange.replacement === null) {
    for await (const candidate of log.projectEntries("undo")) {
      if (verifiedIds.has(candidate.id)) continue;
      const adjacent = projectHistoryStep(workspace, candidate);
      if (adjacent && nextProvenHistoryManifest("undo", anchor, adjacent)) {
        verifiedIds.add(adjacent.id);
      }
      break;
    }
  }
  return { changes, verifiedIds };
}
