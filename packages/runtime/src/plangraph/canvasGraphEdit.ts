import { packageFilePath } from "./packageRepository.js";
import { isCanvasTaskPromptEdit, withTaskPromptText } from "./canvasTaskPromptEdit.js";
import {
  buildPlanPackageBlockFieldEditMutation,
  buildPlanPackageBlockTitleRestoreMutation,
  buildPlanPackageTaskFieldEditMutation,
  buildPlanPackageTaskFieldRestoreMutation
} from "../graph/fieldEditMutation.js";
import { manifestNodeSchema } from "../schema/manifest.js";
import {
  isCanvasDependencyReplayCommand,
  isCanvasDependencyReplayPair
} from "./canvasDependencyReplay.js";
import { dependencyCommandHandler } from "./commandHandlers/dependencyCommands.js";
import { isPlanGraphCommandDiagnostic, taskFromManifest } from "./commandHandlers/types.js";
import type { PlanPackageManifest } from "../types.js";
import type { AppliedPlanGraphCommand, PlanGraphCommand } from "./commands.js";
import { graphVersionFromPackageFingerprint, packageFingerprintFromContent } from "./hash.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";
import type {
  CanvasFieldEditCommand,
  CanvasGraphEditCommand,
  RecoverableCanvasEdit,
  RecordedCanvasGraphEdit
} from "./ports.js";

export function isCanvasFieldEditCommand(
  command: PlanGraphCommand
): command is CanvasFieldEditCommand {
  if (command.type !== "updateTaskFields" && command.type !== "updateBlockFields") return false;
  return (
    (typeof command.fields.title === "string" ||
      (command.type === "updateTaskFields" && Array.isArray(command.fields.acceptance))) &&
    Object.entries(command.fields).every(
      ([field, value]) =>
        value === undefined ||
        field === "title" ||
        field === "basePromptHash" ||
        (command.type === "updateTaskFields" && field === "acceptance")
    )
  );
}

export function isCanvasGraphEditCommand(
  command: PlanGraphCommand
): command is CanvasGraphEditCommand {
  return isCanvasDependencyReplayCommand(command) || isCanvasFieldEditCommand(command);
}

export function isRecoverableCanvasEdit(
  command: PlanGraphCommand
): command is RecoverableCanvasEdit {
  return isCanvasGraphEditCommand(command) || isCanvasTaskPromptEdit(command);
}

export function canvasFieldEditRef(command: CanvasFieldEditCommand): string {
  return command.type === "updateTaskFields" ? command.taskId : command.blockRef;
}

export function restoreCanvasFieldEdit(
  manifest: PlanPackageManifest,
  command: CanvasFieldEditCommand
) {
  return command.type === "updateTaskFields"
    ? buildPlanPackageTaskFieldRestoreMutation(manifest, command.taskId, command.fields)
    : buildPlanPackageBlockTitleRestoreMutation(manifest, command.blockRef, command.fields.title);
}

export function isCanvasGraphEditPair(
  command: CanvasGraphEditCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[]
): inverse is CanvasGraphEditCommand {
  if (!isCanvasFieldEditCommand(command)) return isCanvasDependencyReplayPair(command, inverse);
  if (
    Array.isArray(inverse) ||
    !isCanvasFieldEditCommand(inverse) ||
    command.type !== inverse.type ||
    canvasFieldEditRef(command) !== canvasFieldEditRef(inverse)
  )
    return false;
  const { title } = command.fields;
  const { title: inverseTitle } = inverse.fields;
  if ((title === undefined) !== (inverseTitle === undefined) || title === "" || inverseTitle === "")
    return false;
  if (command.type === "updateTaskFields" && inverse.type === "updateTaskFields") {
    const acceptance = command.fields.acceptance;
    const restoredAcceptance = inverse.fields.acceptance;
    return acceptance === undefined
      ? restoredAcceptance === undefined
      : manifestNodeSchema.shape.acceptance.safeParse(acceptance).success &&
          manifestNodeSchema.shape.acceptance.safeParse(restoredAcceptance).success;
  }
  return true;
}

export function verifiedCanvasEditInverse(
  command: RecoverableCanvasEdit,
  inverse: PlanGraphCommand | PlanGraphCommand[],
  target: Pick<LoadedPlanGraphPackage, "manifest" | "promptMarkdownByPath">,
  sourceVersion: string,
  promptPaths: string[] = []
): RecoverableCanvasEdit | undefined {
  if (isCanvasTaskPromptEdit(command)) {
    if (
      Array.isArray(inverse) ||
      !isCanvasTaskPromptEdit(inverse) ||
      inverse.taskId !== command.taskId ||
      !promptPaths.length ||
      !promptPaths.every(
        (path) => target.promptMarkdownByPath.get(path) === command.fields.promptMarkdown
      )
    )
      return;
    const restored = withTaskPromptText(
      target.promptMarkdownByPath,
      promptPaths,
      inverse.fields.promptMarkdown
    );
    return graphVersionFromPackageFingerprint(
      packageFingerprintFromContent(target.manifest, restored)
    ) === sourceVersion
      ? inverse
      : undefined;
  }
  const version = (manifest: PlanPackageManifest) =>
    graphVersionFromPackageFingerprint(
      packageFingerprintFromContent(manifest, target.promptMarkdownByPath)
    );
  if (isCanvasFieldEditCommand(command)) {
    const { manifest } = target;
    const taskId =
      command.type === "updateTaskFields" ? command.taskId : command.blockRef.split("#", 1)[0];
    const task = taskFromManifest(manifest, taskId);
    if (
      !isCanvasGraphEditPair(command, inverse) ||
      !isCanvasFieldEditCommand(inverse) ||
      command.fields.title?.trim() === "" ||
      !task ||
      (command.type === "updateBlockFields" &&
        !task.blocks.some((block) => `${task.id}#${block.id}` === command.blockRef)) ||
      (command.type === "updateTaskFields" &&
        command.fields.acceptance?.some((item) => !item.trim()))
    )
      return;
    const restored = restoreCanvasFieldEdit(manifest, inverse).nextManifest;
    if (version(restored) !== sourceVersion) return;
    const reapplied =
      command.type === "updateTaskFields"
        ? buildPlanPackageTaskFieldEditMutation(restored, {
            taskId: command.taskId,
            ...command.fields
          })
        : buildPlanPackageBlockFieldEditMutation(restored, {
            blockRef: command.blockRef,
            ...command.fields
          });
    return version(reapplied.nextManifest) === version(manifest) ? inverse : undefined;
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

export function appliedCanvasEdit(recorded: RecordedCanvasGraphEdit): AppliedPlanGraphCommand {
  const { workspace, command, inverse, packageFingerprint, affected } = recorded.canvas;
  return {
    ok: true,
    workspaceRef: workspace,
    graphVersion: recorded.graphVersion,
    packageFingerprint,
    command,
    inverse,
    affected,
    changedPaths: affected.packageFiles.map((path) => packageFilePath(workspace, path)),
    diagnostics: [],
    operationId: recorded.operationId
  };
}
