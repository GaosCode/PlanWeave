import { isCanvasDependencyReplayPair } from "./canvasDependencyReplay.js";
import { dependencyCommandHandler } from "./commandHandlers/dependencyCommands.js";
import { isPlanGraphCommandDiagnostic } from "./commandHandlers/types.js";
import type {
  AddTaskDependencyCommand,
  PlanGraphCommand,
  RemoveTaskDependencyCommand
} from "./commands.js";
import { graphVersionFromPackageFingerprint, packageFingerprintFromContent } from "./hash.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";

export function verifiedCanvasDependencyInverse(
  command: RemoveTaskDependencyCommand,
  inverse: PlanGraphCommand | PlanGraphCommand[],
  target: Pick<LoadedPlanGraphPackage, "manifest" | "promptMarkdownByPath">,
  sourceVersion: string
): AddTaskDependencyCommand | undefined {
  if (
    !isCanvasDependencyReplayPair(command, inverse) ||
    inverse.type !== "addTaskDependency" ||
    inverse.insertIndex === undefined
  )
    return;
  const restored = dependencyCommandHandler.mutation(target, inverse);
  if (
    !isPlanGraphCommandDiagnostic(restored) &&
    graphVersionFromPackageFingerprint(
      packageFingerprintFromContent(restored.nextManifest, target.promptMarkdownByPath)
    ) === sourceVersion
  )
    return inverse;
}
