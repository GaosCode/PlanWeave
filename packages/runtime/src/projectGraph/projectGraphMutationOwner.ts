import { withProjectMutationLock } from "../fs/withProjectMutationLock.js";
import { assertPackageStorageIdentity } from "../package/packageStorageIdentity.js";
import { locateProjectWorkspace, resolveCurrentProjectWorkspace } from "../project.js";
import type { ProjectWorkspace } from "../types.js";

export type ProjectGraphMutationLock = <T>(
  workspaceRoot: string,
  operation: string,
  apply: () => Promise<T>
) => Promise<T>;

export async function withProjectGraphMutationOwner<T>(
  captured: ProjectWorkspace,
  operation: string,
  apply: (project: ProjectWorkspace) => Promise<T>,
  options: { withLock?: ProjectGraphMutationLock; validateDefaultCanvas?: boolean } = {}
): Promise<T> {
  const owner = await locateProjectWorkspace(captured.rootPath, captured.planweaveHome);
  const {
    withLock = (root, name, run) => withProjectMutationLock(root, run, { operation: name })
  } = options;
  return withLock(owner.workspaceRoot, operation, async () => {
    const project = await resolveCurrentProjectWorkspace(captured);
    if (project.workspaceRoot !== owner.workspaceRoot) {
      throw new Error(`PlanWeave project workspace identity changed at '${captured.rootPath}'.`);
    }
    if (
      captured.workspaceRoot !== project.workspaceRoot ||
      captured.packageDir !== project.packageDir ||
      captured.manifestFile !== project.manifestFile ||
      captured.stateFile !== project.stateFile ||
      captured.resultsDir !== project.resultsDir
    ) {
      const { assertCurrentCanvasWorkspaceIdentity } = await import(
        "../package/assertCurrentCanvasWorkspace.js"
      );
      await assertCurrentCanvasWorkspaceIdentity(captured);
    } else if (options.validateDefaultCanvas && captured.packageStorageIdentity !== null) {
      await assertPackageStorageIdentity(captured);
    }
    return apply(project);
  });
}
