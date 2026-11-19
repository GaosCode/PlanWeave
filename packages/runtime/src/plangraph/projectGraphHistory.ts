import type { ProjectCrossTaskEdge, ProjectGraphManifest } from "../projectGraph/index.js";
import type { ProjectWorkspace } from "../types.js";
import type { ProjectGraphCommand } from "./commands.js";
import { stableJson } from "./hash.js";
import type {
  PlanGraphOperationLog,
  ProjectGraphHistoryChange,
  ProjectGraphHistoryEntry
} from "./ports.js";
import {
  crossTaskEdgeIdentity,
  inverseForProjectGraphCommand,
  isProjectGraphCommand,
  nextProjectGraphManifest,
  previousProjectGraphManifest,
  projectGraphVersion
} from "./projectGraphTransition.js";

function nextProvenHistoryManifest(
  direction: "undo" | "redo",
  current: ProjectGraphManifest,
  entry: ProjectGraphHistoryEntry,
  command: ProjectGraphCommand
): ProjectGraphManifest | undefined {
  const { graphVersionBefore, graphVersionAfter, inverse } = entry;
  if (
    (command.baseGraphVersion && command.baseGraphVersion !== graphVersionBefore) ||
    Array.isArray(inverse) ||
    !isProjectGraphCommand(inverse) ||
    stableJson(inverse) !== stableJson(inverseForProjectGraphCommand(command))
  ) {
    return;
  }

  const currentVersion = projectGraphVersion(current);
  if (direction === "redo") {
    if (currentVersion !== graphVersionBefore) return;
    const next = nextProjectGraphManifest(current, command);
    if (next.changed && projectGraphVersion(next.manifest) === graphVersionAfter) {
      return next.manifest;
    }
    return;
  }
  if (currentVersion !== graphVersionAfter) return;
  const previous = previousProjectGraphManifest(current, inverse, graphVersionBefore);
  if (!previous) return;
  const verified = nextProjectGraphManifest(previous, command);
  if (verified.changed && projectGraphVersion(verified.manifest) === currentVersion) {
    return previous;
  }
}

function cleanupHistoryChange(
  entry: ProjectGraphHistoryEntry,
  command: ProjectGraphCommand,
  before: string,
  after: string
): ProjectGraphHistoryChange | undefined {
  const { id, graphVersionBefore, graphVersionAfter, undoneAt } = entry;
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

export async function prepareProjectGraphHistoryCleanup(
  log: PlanGraphOperationLog,
  workspace: ProjectWorkspace,
  manifest: ProjectGraphManifest,
  cleanupCommand: ProjectGraphCommand,
  removedEdge: ProjectCrossTaskEdge
): Promise<ProjectGraphHistoryChange[]> {
  const removedIdentity = crossTaskEdgeIdentity(removedEdge);
  const changes: ProjectGraphHistoryChange[] = [];
  for (const direction of ["undo", "redo"] as const) {
    let current = manifest;
    for await (const entry of log.projectEntries(direction)) {
      if (
        !isProjectGraphCommand(entry.command) ||
        typeof entry.workspaceRef === "string" ||
        entry.workspaceRef.id !== workspace.id ||
        entry.workspaceRef.rootPath !== workspace.rootPath ||
        entry.workspaceRef.projectCreatedAt !== workspace.projectCreatedAt ||
        entry.workspaceRef.projectFile !== workspace.projectFile
      ) {
        break;
      }
      const next = nextProvenHistoryManifest(direction, current, entry, entry.command);
      if (!next) break;
      const currentVersion = projectGraphVersion(
        nextProjectGraphManifest(current, cleanupCommand).manifest
      );
      const nextVersion = projectGraphVersion(
        nextProjectGraphManifest(next, cleanupCommand).manifest
      );
      const before = direction === "undo" ? nextVersion : currentVersion;
      const after = direction === "undo" ? currentVersion : nextVersion;
      if (
        before === after &&
        ((entry.command.type !== "addCrossTaskDependency" &&
          entry.command.type !== "removeCrossTaskDependency") ||
          removedIdentity !==
            crossTaskEdgeIdentity({
              ...removedEdge,
              from: entry.command.from,
              to: entry.command.to
            }))
      ) {
        break;
      }
      const change = cleanupHistoryChange(entry, entry.command, before, after);
      if (change) changes.push(change);
      current = next;
    }
  }
  return changes;
}
