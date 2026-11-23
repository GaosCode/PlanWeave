import { capturePackageStorageIdentity } from "../package/packageStorageIdentity.js";
import type { PlanGraphCommand } from "./commands.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";
import type {
  CanvasDependencyReplayCommand,
  PlanGraphOperationLog,
  ProjectGraphHistoryEntry
} from "./ports.js";

export type CanvasHistoryReplay = {
  direction: "undo" | "redo";
  entry: ProjectGraphHistoryEntry;
  targetVersion: string;
  log: PlanGraphOperationLog;
  loaded: LoadedPlanGraphPackage;
};

export function isCanvasDependencyReplayCommand(
  command: PlanGraphCommand
): command is CanvasDependencyReplayCommand {
  return command.type === "addTaskDependency" || command.type === "removeTaskDependency";
}

export function isCanvasDependencyReplayPair(
  command: CanvasDependencyReplayCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[]
): inverse is CanvasDependencyReplayCommand {
  return (
    !Array.isArray(inverse) &&
    isCanvasDependencyReplayCommand(inverse) &&
    command.type !== inverse.type &&
    command.fromTaskId === inverse.fromTaskId &&
    command.toTaskId === inverse.toTaskId
  );
}

export async function stageCanvasDependencyReplay({
  direction,
  entry,
  targetVersion,
  log,
  loaded
}: CanvasHistoryReplay): Promise<boolean> {
  const { id, graphVersionBefore, graphVersionAfter, undoneAt, command } = entry;
  return log.stageProjectGraphCleanup({
    graphVersionAfter: targetVersion,
    replay: {
      operationId: id,
      cursorId: id,
      graphVersionBefore: loaded.graph.graphVersion,
      canvasWorkspace: await capturePackageStorageIdentity(loaded.workspace)
    },
    changes: [
      {
        id,
        graphVersionBefore,
        graphVersionAfter,
        undoneAt,
        replacement: { graphVersionBefore, graphVersionAfter, command, replayDirection: direction }
      }
    ]
  });
}
