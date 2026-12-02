import {
  buildPlanPackageManifestChangeMutation,
  type PlanPackageGraphMutation
} from "../graph/mutation.js";
import { capturePackageStorageIdentity } from "../package/packageStorageIdentity.js";
import { loadProjectGraphForWorkspace } from "../projectGraph/index.js";
import type { PlanPackageManifest } from "../types.js";
import type { PlanGraphCommand, ReconnectTaskDependencyCommand } from "./commands.js";
import { graphVersionFromPackageFingerprint, packageFingerprintFromContent } from "./hash.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";
import type {
  CanvasDependencyReplayCommand,
  PlanGraphOperationLog,
  ProjectGraphHistoryChange,
  ProjectGraphHistoryEntry
} from "./ports.js";
import { projectGraphVersion } from "./projectGraphTransition.js";

export type CanvasReplayRecovery = {
  cursorId: number;
  projectVersion: string;
  changes: ProjectGraphHistoryChange[];
  canvasStaged: boolean;
};

type CanvasReplaySettlement = {
  entry: ProjectGraphHistoryEntry;
  log: PlanGraphOperationLog;
  recovery?: CanvasReplayRecovery;
};

export type CanvasHistoryReplay = {
  direction: "undo" | "redo";
  targetVersion: string;
  loaded: LoadedPlanGraphPackage;
  settlement?: CanvasReplaySettlement;
  legacySource?: string;
  blockExecutorRestores?: ReadonlyMap<string, string>;
};

export function isCanvasDependencyReplayCommand(
  command: PlanGraphCommand
): command is CanvasDependencyReplayCommand {
  return (
    command.type === "addTaskDependency" ||
    command.type === "removeTaskDependency" ||
    command.type === "reconnectTaskDependency"
  );
}

export function isCanvasDependencyReplayPair(
  command: CanvasDependencyReplayCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[]
): inverse is CanvasDependencyReplayCommand {
  if (Array.isArray(inverse) || !isCanvasDependencyReplayCommand(inverse)) return false;
  if (command.type === "reconnectTaskDependency") {
    return (
      inverse.type === "reconnectTaskDependency" &&
      inverse.fromTaskId === (command.newFromTaskId ?? command.fromTaskId) &&
      inverse.oldToTaskId === command.newToTaskId &&
      (inverse.newFromTaskId ?? inverse.fromTaskId) === command.fromTaskId &&
      inverse.newToTaskId === command.oldToTaskId
    );
  }
  return (
    inverse.type !== "reconnectTaskDependency" &&
    command.type !== inverse.type &&
    command.fromTaskId === inverse.fromTaskId &&
    command.toTaskId === inverse.toTaskId
  );
}

export function matchesCanvasReplayTarget(
  replay: CanvasHistoryReplay,
  manifest: PlanPackageManifest,
  prompts: ReadonlyMap<string, string> = replay.loaded.promptMarkdownByPath
): boolean {
  return (
    graphVersionFromPackageFingerprint(packageFingerprintFromContent(manifest, prompts)) ===
    replay.targetVersion
  );
}

export function recoverLegacyCanvasReconnectOrder(
  replay: CanvasHistoryReplay,
  command: ReconnectTaskDependencyCommand,
  mutation: PlanPackageGraphMutation
): PlanPackageGraphMutation {
  if (matchesCanvasReplayTarget(replay, mutation.nextManifest)) return mutation;

  const { edges } = mutation.nextManifest;
  const replacementIndex = edges.findIndex(
    (edge) =>
      edge.type === "depends_on" &&
      edge.from === (command.newFromTaskId ?? command.fromTaskId) &&
      edge.to === command.newToTaskId
  );
  const tailIndex = edges.length - 1;
  if (replacementIndex === -1 || (replay.direction === "undo" && replacementIndex !== tailIndex))
    return mutation;

  const replacement = edges[replacementIndex];
  const otherEdges = edges.filter((_edge, index) => index !== replacementIndex);
  const firstIndex = replay.direction === "undo" ? 0 : tailIndex;
  const lastIndex = replay.direction === "undo" ? tailIndex - 1 : tailIndex;
  for (let index = firstIndex; index <= lastIndex; index++) {
    if (index === replacementIndex) continue;
    const candidate = {
      ...mutation.nextManifest,
      edges: [...otherEdges.slice(0, index), replacement, ...otherEdges.slice(index)]
    };
    if (matchesCanvasReplayTarget(replay, candidate))
      return buildPlanPackageManifestChangeMutation(mutation.baseManifest, candidate);
  }
  return mutation;
}

export async function stageCanvasReplay(
  { direction, targetVersion, loaded, legacySource }: CanvasHistoryReplay,
  { entry, log, recovery }: CanvasReplaySettlement
): Promise<boolean> {
  const canvasWorkspace = await capturePackageStorageIdentity(loaded.workspace);
  if (recovery) {
    const project = await loadProjectGraphForWorkspace(canvasWorkspace);
    if (
      project.source !== "project_graph" ||
      projectGraphVersion(project.manifest) !== recovery.projectVersion
    )
      return false;
  }
  const { id, graphVersionBefore, graphVersionAfter, undoneAt, command } = entry;
  const staged = await log.stageProjectGraphCleanup({
    graphVersionAfter: targetVersion,
    replay: {
      operationId: id,
      cursorId: recovery?.cursorId ?? id,
      graphVersionBefore: loaded.graph.graphVersion,
      canvasWorkspace,
      projectGraphVersion: recovery?.projectVersion
    },
    changes: [
      ...(recovery?.changes.filter((change) => change.id !== id) ?? []),
      {
        id,
        graphVersionBefore,
        graphVersionAfter,
        undoneAt,
        replacement: {
          graphVersionBefore: legacySource ?? graphVersionBefore,
          graphVersionAfter,
          command,
          replayDirection: direction
        }
      }
    ]
  });
  if (staged && recovery) recovery.canvasStaged = true;
  return staged;
}
