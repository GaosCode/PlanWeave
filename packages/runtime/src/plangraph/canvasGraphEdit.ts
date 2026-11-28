import {
  buildPlanPackageTaskFieldEditMutation,
  buildPlanPackageTaskTitleRestoreMutation
} from "../graph/fieldEditMutation.js";
import {
  isCanvasDependencyReplayCommand,
  isCanvasDependencyReplayPair
} from "./canvasDependencyReplay.js";
import { dependencyCommandHandler } from "./commandHandlers/dependencyCommands.js";
import { isPlanGraphCommandDiagnostic, taskFromManifest } from "./commandHandlers/types.js";
import type { PlanPackageManifest } from "../types.js";
import type { PlanGraphCommand } from "./commands.js";
import { graphVersionFromPackageFingerprint, packageFingerprintFromContent } from "./hash.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";
import type { CanvasGraphEditCommand, CanvasTaskTitleEditCommand } from "./ports.js";

export function isCanvasTaskTitleEditCommand(
  command: PlanGraphCommand
): command is CanvasTaskTitleEditCommand {
  return (
    command.type === "updateTaskFields" &&
    typeof command.fields.title === "string" &&
    command.fields.promptMarkdown === undefined &&
    command.fields.executor === undefined &&
    command.fields.acceptance === undefined
  );
}

export function isCanvasGraphEditCommand(
  command: PlanGraphCommand
): command is CanvasGraphEditCommand {
  return isCanvasDependencyReplayCommand(command) || isCanvasTaskTitleEditCommand(command);
}

export function isCanvasGraphEditPair(
  command: CanvasGraphEditCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[]
): inverse is CanvasGraphEditCommand {
  if (command.type !== "updateTaskFields") return isCanvasDependencyReplayPair(command, inverse);
  return (
    !Array.isArray(inverse) &&
    isCanvasTaskTitleEditCommand(inverse) &&
    command.taskId === inverse.taskId &&
    command.fields.title.length > 0 &&
    inverse.fields.title.length > 0
  );
}

export function verifiedCanvasEditInverse(
  command: CanvasGraphEditCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[],
  target: Pick<LoadedPlanGraphPackage, "manifest" | "promptMarkdownByPath">,
  sourceVersion: string
): CanvasGraphEditCommand | undefined {
  const version = (manifest: PlanPackageManifest) =>
    graphVersionFromPackageFingerprint(
      packageFingerprintFromContent(manifest, target.promptMarkdownByPath)
    );
  if (command.type === "updateTaskFields") {
    if (
      !isCanvasGraphEditPair(command, inverse) ||
      inverse.type !== "updateTaskFields" ||
      !command.fields.title.trim() ||
      !taskFromManifest(target.manifest, command.taskId)
    )
      return;
    const restored = buildPlanPackageTaskTitleRestoreMutation(
      target.manifest,
      inverse.taskId,
      inverse.fields.title
    ).nextManifest;
    if (version(restored) !== sourceVersion) return;
    const reapplied = buildPlanPackageTaskFieldEditMutation(restored, {
      taskId: command.taskId,
      title: command.fields.title
    }).nextManifest;
    return version(reapplied) === version(target.manifest) ? inverse : undefined;
  }
  if (
    !isCanvasDependencyReplayPair(command, inverse) ||
    (inverse.type === "addTaskDependency" && inverse.insertIndex === undefined)
  )
    return;
  const restored = dependencyCommandHandler.mutation(target, inverse);
  if (isPlanGraphCommandDiagnostic(restored) || version(restored.nextManifest) !== sourceVersion)
    return;
  if (command.type !== "removeTaskDependency") {
    const reapplied = dependencyCommandHandler.mutation(
      { manifest: restored.nextManifest },
      command
    );
    if (
      isPlanGraphCommandDiagnostic(reapplied) ||
      version(reapplied.nextManifest) !== version(target.manifest)
    )
      return;
  }
  return inverse;
}
