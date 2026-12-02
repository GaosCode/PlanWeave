import { packageFilePath } from "./packageRepository.js";
import { canvasFieldEdit, canvasFieldEditRef, withPromptText } from "./canvasPromptEdit.js";
import {
  buildPlanPackageBlockFieldEditMutation,
  buildPlanPackageBlockFieldRestoreMutation,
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
  CanvasGraphEditInverse,
  RecordedCanvasGraphEdit
} from "./ports.js";

export function isCanvasGraphEditCommand(
  command: PlanGraphCommand
): command is CanvasGraphEditCommand {
  return isCanvasDependencyReplayCommand(command) || canvasFieldEdit(command) !== undefined;
}

export function applyCanvasFieldEdit(manifest: PlanPackageManifest, edit: CanvasFieldEditCommand) {
  return edit.type === "updateTaskFields"
    ? buildPlanPackageTaskFieldEditMutation(manifest, { taskId: edit.taskId, ...edit.fields })
    : buildPlanPackageBlockFieldEditMutation(manifest, { blockRef: edit.blockRef, ...edit.fields });
}

export function canvasFieldRestoration(inverse: PlanGraphCommand | PlanGraphCommand[]) {
  const primary = Array.isArray(inverse) ? inverse[0] : inverse;
  const edit = primary && canvasFieldEdit(primary);
  if (!edit) return;
  const overrides = new Map<string, string>();
  if (Array.isArray(inverse)) {
    if (
      inverse.length < 2 ||
      edit.type !== "updateTaskFields" ||
      edit.fields.executor === undefined
    )
      return;
    for (const block of inverse.slice(1)) {
      if (block.type !== "updateBlockFields") return;
      const [taskId, blockId, extra] = block.blockRef.split("#");
      if (
        taskId !== edit.taskId ||
        !blockId ||
        extra !== undefined ||
        typeof block.fields.executor !== "string" ||
        Object.keys(block.fields).some((key) => key !== "executor") ||
        overrides.has(blockId)
      )
        return;
      overrides.set(blockId, block.fields.executor);
    }
  }
  return { edit, overrides };
}

export function restoreCanvasFieldEdit(
  manifest: PlanPackageManifest,
  command: CanvasFieldEditCommand,
  overrides?: ReadonlyMap<string, string>
) {
  return command.type === "updateTaskFields"
    ? buildPlanPackageTaskFieldRestoreMutation(manifest, command.taskId, command.fields, overrides)
    : buildPlanPackageBlockFieldRestoreMutation(manifest, command.blockRef, command.fields);
}

export function isCanvasGraphEditPair(
  command: CanvasGraphEditCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[]
): inverse is CanvasGraphEditInverse {
  if (isCanvasDependencyReplayCommand(command))
    return isCanvasDependencyReplayPair(command, inverse);
  const forward = canvasFieldEdit(command);
  const back = canvasFieldRestoration(inverse)?.edit;
  if (
    !forward ||
    !back ||
    forward.type !== back.type ||
    (forward.fields.executor === undefined) !== (back.fields.executor === undefined) ||
    canvasFieldEditRef(forward) !== canvasFieldEditRef(back) ||
    (forward.fields.promptMarkdown === undefined) !== (back.fields.promptMarkdown === undefined)
  )
    return false;
  const { title } = forward.fields;
  const { title: inverseTitle } = back.fields;
  if ((title === undefined) !== (inverseTitle === undefined) || title === "" || inverseTitle === "")
    return false;
  if (forward.type === "updateTaskFields" && back.type === "updateTaskFields") {
    const acceptance = forward.fields.acceptance;
    const restoredAcceptance = back.fields.acceptance;
    return acceptance === undefined
      ? restoredAcceptance === undefined
      : manifestNodeSchema.shape.acceptance.safeParse(acceptance).success &&
          manifestNodeSchema.shape.acceptance.safeParse(restoredAcceptance).success;
  }
  return true;
}

export function verifiedCanvasEditInverse(
  command: CanvasGraphEditCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[],
  target: Pick<LoadedPlanGraphPackage, "manifest" | "promptMarkdownByPath">,
  sourceVersion: string,
  promptPaths: string[] = []
): CanvasGraphEditInverse | undefined {
  const version = (
    manifest: PlanPackageManifest,
    prompts: ReadonlyMap<string, string> = target.promptMarkdownByPath
  ) => graphVersionFromPackageFingerprint(packageFingerprintFromContent(manifest, prompts));
  if (!isCanvasDependencyReplayCommand(command)) {
    if (!isCanvasGraphEditPair(command, inverse)) return;
    const forward = canvasFieldEdit(command);
    const restoration = canvasFieldRestoration(inverse);
    if (!forward || !restoration) return;
    const { edit: back, overrides } = restoration;
    const markdown = forward.fields.promptMarkdown;
    const priorMarkdown = back.fields.promptMarkdown;
    if (
      markdown !== undefined &&
      (!promptPaths.length ||
        !promptPaths.every((path) => target.promptMarkdownByPath.get(path) === markdown))
    )
      return;
    const originalPrompts =
      priorMarkdown === undefined
        ? target.promptMarkdownByPath
        : withPromptText(target.promptMarkdownByPath, promptPaths, priorMarkdown);
    const { manifest } = target;
    const taskId =
      forward.type === "updateTaskFields" ? forward.taskId : forward.blockRef.split("#", 1)[0];
    const task = taskFromManifest(manifest, taskId);
    if (
      forward.fields.title?.trim() === "" ||
      !task ||
      (forward.type === "updateBlockFields" &&
        !task.blocks.some((block) => `${task.id}#${block.id}` === forward.blockRef)) ||
      (forward.type === "updateTaskFields" &&
        forward.fields.acceptance?.some((item) => !item.trim()))
    )
      return;
    if (
      overrides.size &&
      task.blocks.filter((block) => overrides.has(block.id)).length !== overrides.size
    )
      return;
    const restored = restoreCanvasFieldEdit(manifest, back, overrides).nextManifest;
    if (version(restored, originalPrompts) !== sourceVersion) return;
    const reapplied = applyCanvasFieldEdit(restored, forward);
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
