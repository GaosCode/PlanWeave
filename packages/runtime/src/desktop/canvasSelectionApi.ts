import { runWithWorkspaceWriteAuthority } from "../fs/workspaceWriteAuthority.js";
import {
  sameProjectInstance,
  projectDirectoryFields,
  type ProjectIdentity
} from "../projectInstance.js";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { resolvePlanweaveHome } from "../paths.js";
import {
  assertCurrentProjectWorkspace,
  captureProjectWorkspaceAdmissionIdentity,
  registeredProjectPaths,
  resolveProjectWorkspaceInHome,
  type ProjectWorkspaceAdmissionIdentity
} from "../project.js";
import { assertProjectRootIdentity } from "../fs/projectRootIdentity.js";
import { withProjectMutationLock } from "../fs/withProjectMutationLock.js";
import { executePlanGraphCommand } from "../plangraph/index.js";
import { readActiveTaskCanvasSelectionForWorkspace } from "./canvasSelectionStore.js";
import { desktopLayoutCommandStore } from "./layoutStore.js";
import type { ProjectWorkspace } from "../types.js";
import { resolveSelectedCanvasWorkspaceForProject } from "./projectCanvasStore.js";

const selectionQueues = new Map<string, Promise<void>>();

function graphCommandError(result: Awaited<ReturnType<typeof executePlanGraphCommand>>): Error {
  return new Error(result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
}

export function selectTaskCanvas(
  projectRoot: string,
  canvasId: string,
  expected?: ProjectIdentity
): Promise<string> {
  const home = resolvePlanweaveHome();
  const root = resolve(projectRoot);
  let key: string;
  let canonicalRoot: string;
  let admittedIdentity: ProjectWorkspaceAdmissionIdentity;
  try {
    // Identity must be known before an asynchronous resolution can reorder intent admission.
    const canonicalHome = realpathSync.native(home);
    canonicalRoot = realpathSync.native(root);
    key = `${canonicalHome}\0${canonicalRoot}`;
    admittedIdentity = captureProjectWorkspaceAdmissionIdentity(canonicalRoot, canonicalHome);
  } catch (caught) {
    return Promise.reject(caught);
  }
  const previous = selectionQueues.get(key) ?? Promise.resolve();
  const operation = previous.then(async () => {
    const projectWorkspace = await resolveProjectWorkspaceInHome(root, home);
    const apply = () => selectTaskCanvasForWorkspace(projectWorkspace, canvasId, admittedIdentity);
    if (!expected) return apply();
    const admitted =
      expected.kind === "external" ? { ...expected, rootPath: canonicalRoot } : expected;
    if (
      expected.rootPath !== projectRoot ||
      !sameProjectInstance(admitted, {
        projectId: projectWorkspace.id,
        kind: projectWorkspace.kind,
        createdAt: admittedIdentity.projectCreatedAt,
        ...registeredProjectPaths(projectWorkspace),
        ...projectDirectoryFields(projectWorkspace.kind, admittedIdentity.rootIdentity)
      })
    )
      throw new Error("The project workspace changed. Refresh projects and try again.");
    return runWithWorkspaceWriteAuthority(
      {
        expected: admitted,
        checkSession: () => projectWorkspace.planweaveHome === home,
        confirm: () => assertCurrentProjectWorkspace(projectWorkspace)
      },
      apply
    );
  });
  const tail = operation.then(
    () => undefined,
    () => undefined
  );
  selectionQueues.set(key, tail);
  void tail.then(() => {
    if (selectionQueues.get(key) === tail) selectionQueues.delete(key);
  });
  return operation;
}

/** Execute selection inside an existing project lane without waiting on outer intent admission. */
export async function selectTaskCanvasForWorkspace(
  projectWorkspace: ProjectWorkspace,
  canvasId: string,
  admittedIdentity?: ProjectWorkspaceAdmissionIdentity
): Promise<string> {
  return withProjectMutationLock(
    dirname(projectWorkspace.projectFile),
    async () => {
      if (admittedIdentity !== undefined)
        await assertProjectRootIdentity(
          dirname(projectWorkspace.projectFile),
          admittedIdentity.rootIdentity
        );
      await assertCurrentProjectWorkspace(
        admittedIdentity === undefined
          ? projectWorkspace
          : { ...projectWorkspace, projectCreatedAt: admittedIdentity.projectCreatedAt }
      );
      const commandWorkspace = await resolveSelectedCanvasWorkspaceForProject(projectWorkspace);
      const result = await executePlanGraphCommand({
        projectRoot: commandWorkspace,
        indexPath: join(projectWorkspace.workspaceRoot, "cache", "plangraph.sqlite"),
        command: {
          type: "updateLayout",
          layoutScope: "canvas",
          layout: { activeCanvasId: canvasId }
        },
        dependencies: { layoutStore: desktopLayoutCommandStore }
      });
      if (!result.ok) throw graphCommandError(result);
      return (await readActiveTaskCanvasSelectionForWorkspace(projectWorkspace)).activeCanvasId;
    },
    { operation: `select-canvas:${canvasId}` }
  );
}
