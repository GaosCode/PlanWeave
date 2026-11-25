import { isCanvasDependencyReplayPair } from "./canvasDependencyReplay.js";
import { dependencyCommandHandler } from "./commandHandlers/dependencyCommands.js";
import { isPlanGraphCommandDiagnostic } from "./commandHandlers/types.js";
import type { PlanPackageManifest } from "../types.js";
import type { PlanGraphCommand } from "./commands.js";
import { graphVersionFromPackageFingerprint, packageFingerprintFromContent } from "./hash.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";
import type { CanvasDependencyEditCommand } from "./ports.js";

export function isCanvasDependencyEditCommand(
  command: PlanGraphCommand
): command is CanvasDependencyEditCommand {
  return command.type === "addTaskDependency" || command.type === "removeTaskDependency";
}

export function verifiedCanvasDependencyInverse(
  command: CanvasDependencyEditCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[],
  target: Pick<LoadedPlanGraphPackage, "manifest" | "promptMarkdownByPath">,
  sourceVersion: string
): CanvasDependencyEditCommand | undefined {
  if (
    !isCanvasDependencyReplayPair(command, inverse) ||
    !isCanvasDependencyEditCommand(inverse) ||
    (inverse.type === "addTaskDependency" && inverse.insertIndex === undefined)
  )
    return;
  const version = (manifest: PlanPackageManifest) =>
    graphVersionFromPackageFingerprint(
      packageFingerprintFromContent(manifest, target.promptMarkdownByPath)
    );
  const restored = dependencyCommandHandler.mutation(target, inverse);
  if (isPlanGraphCommandDiagnostic(restored) || version(restored.nextManifest) !== sourceVersion)
    return;
  if (command.type === "addTaskDependency") {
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
