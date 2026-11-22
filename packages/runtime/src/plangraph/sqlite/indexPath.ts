import { join } from "node:path";
import type { ProjectWorkspace } from "../../types.js";

export function defaultPlanGraphIndexPath(
  workspace: Pick<ProjectWorkspace, "workspaceRoot">
): string {
  return join(workspace.workspaceRoot, "cache", "plangraph.sqlite");
}
