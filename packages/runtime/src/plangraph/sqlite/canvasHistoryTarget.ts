import { assertCurrentCanvasWorkspace } from "../../package/assertCurrentCanvasWorkspace.js";
import { assertResultsStorageIdentity } from "../../package/packageStorageIdentity.js";
import { assertCurrentProjectWorkspace } from "../../project.js";
import type { ProjectWorkspace } from "../../types.js";
import { loadPlanGraphPackage } from "../packageRepository.js";
import { parseReplayCanvasWorkspace } from "./workspaceRef.js";

export async function loadCanvasHistoryTarget(encoded: string, project: ProjectWorkspace) {
  const canvas = parseReplayCanvasWorkspace(JSON.parse(encoded));
  if (
    canvas.rootPath !== project.rootPath ||
    canvas.id !== project.id ||
    canvas.projectFile !== project.projectFile ||
    canvas.projectCreatedAt !== project.projectCreatedAt
  )
    return;
  try {
    await assertCurrentProjectWorkspace(canvas);
    await assertCurrentCanvasWorkspace(canvas);
    await assertResultsStorageIdentity(canvas);
  } catch {
    return;
  }
  return loadPlanGraphPackage(canvas);
}
