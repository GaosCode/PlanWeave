import { validatePlanweaveHome } from "../homeIsolation.js";
import { assertWorkspaceWriteAuthority } from "../fs/workspaceWriteAuthority.js";
import {
  projectDirectoryFields,
  sameProjectInstance,
  sameFileIdentity,
  type ProjectIdentity
} from "../projectInstance.js";
import { withPackageFileConsistency } from "../package/packageFileConsistency.js";
import { withCanvasStorageReplacement } from "../package/withCanvasStorageMutation.js";
import {
  assertNoImportTransactionRelocation,
  assertNoPendingImportTransactionWrite
} from "../package/importTransaction.js";
import { withImportTransactionMutationAdmission } from "../package/importTransactionLock.js";
import { assertNoExecutorResultsWriteLease } from "../package/executorResultsWriteLease.js";
import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { optionalReaddir, optionalStat } from "../fs/optionalFile.js";
import {
  captureProjectRootIdentity,
  assertProjectRootIdentity,
  type ProjectRootIdentity
} from "../fs/projectRootIdentity.js";
import { withProjectMutationLock } from "../fs/withProjectMutationLock.js";
import { initManagedWorkspace, initWorkspace } from "../initWorkspace.js";
import { readJsonFile, writeJsonFile } from "../json.js";
import { resolvePlanweaveHome } from "../paths.js";
import {
  assertCurrentProjectWorkspace,
  normalizeProjectMetadata,
  projectWorkspacePaths,
  registeredProjectPaths,
  readProject,
  directRegisteredWorkspaceId,
  resolveProjectWorkspace,
  resolveProjectWorkspaceInHome,
  withCurrentProjectWorkspace
} from "../project.js";
import { readProjectMetadataFile } from "../projectMetadata.js";
import {
  readResolvedProjectPrompt,
  readResolvedProjectPromptPolicy,
  projectPromptPolicyPath,
  writeResolvedProjectPromptPolicy
} from "../projectPromptPolicy.js";
import { projectPromptCommit } from "./projectPromptCommit.js";
import type {
  DesktopProjectPromptRequest,
  DesktopProjectPromptPolicyRequest
} from "./types/desktopProjectRenameInputSchema.js";
import { createManagedProjectId } from "../projectId.js";
import { createSqlitePlanGraphStore, defaultPlanGraphIndexPath } from "../plangraph/sqliteIndex.js";
import { assertProjectGraphReplayAcknowledged } from "../plangraph/sqlite/projectGraphHistoryAdmission.js";
import {
  detectDefaultCanvasWorkspaceMigration,
  loadProjectGraphForWorkspace,
  materializeProjectGraph,
  projectCanvasWorkspace,
  projectGraphPath,
  writeProjectGraph
} from "../projectGraph/index.js";
import { manifestSchema } from "../schema/manifest.js";
import type {
  PackageWorkspaceRef,
  PlanPackageManifest,
  ProjectMetadata,
  ProjectWorkspace
} from "../types.js";
import {
  desktopRegisteredProjectIdSchema,
  desktopProjectReferenceSchema
} from "./types/desktopBridgeInputSchemas.js";
import type {
  DesktopProjectReference,
  DesktopProjectRenameIdentity,
  DesktopProjectSummary
} from "./types.js";
import { getActiveTaskCanvasId, listTaskCanvases } from "./canvasApi.js";
import { prepareManagedProjectRelocation } from "./managedProjectRelocation.js";
import {
  readActiveTaskCanvasSelection,
  writeActiveTaskCanvasSelection
} from "./canvasSelectionStore.js";
import {
  reassignCanvasMapLayoutProjectId,
  withCanvasMapLayoutDiskLocks,
  withCanvasMapLayoutRelocationMutation
} from "./canvasMapLayout.js";
import { invalidateDesktopProjectProjection } from "./graph/projectProjectionModel.js";
import {
  updateSourceDefaultProjectReference,
  withSourceDefaultProjectMutation
} from "./sourceDefaultProject.js";

async function exists(path: string): Promise<boolean> {
  return (await optionalStat(path)) !== null;
}

async function projectSummary(
  project: ProjectMetadata,
  workspace: ProjectWorkspace,
  directoryIdentity: ProjectRootIdentity
): Promise<DesktopProjectSummary> {
  const [activeCanvasId, taskCanvases] = await Promise.all([
    getActiveTaskCanvasId(workspace),
    listTaskCanvases(workspace)
  ]);
  const kind = project.kind === "managed" ? "managed" : "external";
  const paths = registeredProjectPaths({
    id: desktopRegisteredProjectIdSchema.parse(project.id),
    planweaveHome: workspace.planweaveHome,
    kind,
    rootPath: project.rootPath
  });
  await assertProjectRootIdentity(paths.workspaceRoot, directoryIdentity);
  return {
    projectId: project.id,
    name: project.name,
    createdAt: project.createdAt,
    kind,
    ...paths,
    sourceRoot:
      kind === "managed" ? (project.sourceRoot ?? null) : (project.sourceRoot ?? project.rootPath),
    ...projectDirectoryFields(kind, directoryIdentity),
    activeCanvasId,
    taskCanvases
  };
}

async function ensureFormalProjectGraph(projectRoot: PackageWorkspaceRef): Promise<void> {
  const workspace =
    typeof projectRoot === "string" ? await resolveProjectWorkspace(projectRoot) : projectRoot;
  if (await exists(projectGraphPath(workspace))) {
    return;
  }
  const migrationPlan = await detectDefaultCanvasWorkspaceMigration(workspace);
  if (migrationPlan.action !== "none") {
    return;
  }
  const legacyActiveCanvasId = await readLegacyActiveCanvasId(workspace);
  await materializeProjectGraph(workspace);
  if (legacyActiveCanvasId) {
    await writeActiveTaskCanvasSelection(workspace, legacyActiveCanvasId);
  }
}

async function readLegacyActiveCanvasId(workspace: ProjectWorkspace): Promise<string | null> {
  const registryFile = join(workspace.workspaceRoot, "desktop", "canvases.json");
  if (!(await exists(registryFile))) {
    return null;
  }
  return (await readActiveTaskCanvasSelection(workspace)).activeCanvasId;
}

function isDescendant(root: string, target: string): boolean {
  const relativePath = relative(root, target);
  return Boolean(relativePath) && !relativePath.startsWith("..") && !isAbsolute(relativePath);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function assertDirectProjectWorkspace(
  projectsRoot: string,
  workspaceRoot: string,
  projectId: string,
  action: "changed" | "removed"
): void {
  const relativeWorkspace = relative(projectsRoot, workspaceRoot);
  if (
    !relativeWorkspace ||
    relativeWorkspace !== projectId ||
    relativeWorkspace.startsWith("..") ||
    isAbsolute(relativeWorkspace)
  ) {
    throw new Error(`Project '${projectId}' cannot be ${action} in the PlanWeave registry.`);
  }
}

function projectWorkspacePathsForRename(
  project: ProjectMetadata,
  id: string,
  workspaceRoot: string,
  planweaveHome: string
): ProjectWorkspace {
  return projectWorkspacePaths({
    id,
    projectCreatedAt: project.createdAt,
    kind: "managed",
    rootPath: workspaceRoot,
    sourceRoot: project.sourceRoot ?? null,
    planweaveHome,
    workspaceRoot
  });
}

async function readRegisteredProject(
  projectId: string,
  planweaveHome: string = resolvePlanweaveHome()
): Promise<{
  project: ProjectMetadata;
  workspaceRoot: string;
  projectFile: string;
  rootIdentity: ProjectRootIdentity;
  workspace: ProjectWorkspace;
} | null> {
  const registeredProjectId = desktopRegisteredProjectIdSchema.parse(projectId);
  const projectsRoot = resolve(planweaveHome, "projects");
  const workspaceRoot = resolve(projectsRoot, registeredProjectId);
  const workspaceProjectId = await directRegisteredWorkspaceId(planweaveHome, workspaceRoot);
  if (workspaceProjectId !== registeredProjectId) {
    throw new Error(`Registered project '${projectId}' must be a direct project registry entry.`);
  }
  const projectFile = join(workspaceRoot, "project.json");
  const rootIdentity = await captureProjectRootIdentity(workspaceRoot);
  if (!(await optionalStat(projectFile))) {
    return null;
  }
  const project = normalizeProjectMetadata(await readProjectMetadataFile(projectFile), {
    planweaveHome,
    workspaceRoot
  });
  if (project.id !== workspaceProjectId) {
    throw new Error(
      `Registered project metadata id '${project.id}' does not match registry directory '${workspaceProjectId}'.`
    );
  }
  return {
    project,
    workspaceRoot,
    projectFile,
    rootIdentity,
    workspace: projectWorkspacePaths({
      id: project.id,
      projectCreatedAt: project.createdAt,
      kind: project.kind === "managed" ? "managed" : "external",
      rootPath: project.rootPath,
      sourceRoot: project.sourceRoot ?? null,
      planweaveHome,
      workspaceRoot
    })
  };
}

async function withRegisteredProjectMetadataMutation<T>(
  entry: NonNullable<Awaited<ReturnType<typeof readRegisteredProject>>>,
  apply: (current: NonNullable<Awaited<ReturnType<typeof readRegisteredProject>>>) => Promise<T>,
  expectedIdentity?: DesktopProjectRenameIdentity,
  operation: "rename" | "prompt" | "policy" = "rename"
): Promise<T> {
  return withProjectMutationLock(entry.workspaceRoot, async () => {
    const current = await readRegisteredProject(entry.project.id, entry.workspace.planweaveHome);
    assertExpectedProjectIdentity(current, entry.project.id, expectedIdentity, operation);
    await assertProjectRootIdentity(entry.workspaceRoot, entry.rootIdentity);
    if (entry.project.kind === "managed") await assertCurrentProjectWorkspace(entry.workspace);
    if (!current) throw new Error(`Project '${entry.project.id}' does not exist.`);
    if (
      current.project.createdAt !== entry.project.createdAt ||
      current.project.kind !== entry.project.kind ||
      current.project.rootPath !== entry.project.rootPath
    ) {
      throw new Error(`PlanWeave project workspace identity changed at '${entry.workspaceRoot}'.`);
    }
    return apply(current);
  });
}

function registeredIdentity(entry: NonNullable<Awaited<ReturnType<typeof readRegisteredProject>>>) {
  return {
    projectId: entry.project.id,
    createdAt: entry.project.createdAt,
    kind: entry.workspace.kind,
    rootPath: entry.project.rootPath,
    workspaceRoot: entry.workspaceRoot,
    ...projectDirectoryFields(entry.workspace.kind, entry.rootIdentity)
  };
}

function assertExpectedProjectIdentity(
  entry: Awaited<ReturnType<typeof readRegisteredProject>>,
  projectId: string,
  expected: DesktopProjectRenameIdentity | undefined,
  operation: "rename" | "prompt" | "policy" = "rename"
): void {
  if (!expected) return;
  if (
    !entry?.rootIdentity ||
    (operation !== "rename" && entry.workspace.planweaveHome !== resolvePlanweaveHome()) ||
    !sameProjectInstance({ ...expected, projectId }, registeredIdentity(entry))
  ) {
    if (operation !== "rename") throw promptConflict(projectId, operation);
    throw new Error(
      `Project '${projectId}' was moved, removed, or replaced. Refresh the project list and start the rename again.`
    );
  }
}

export async function withDesktopProjectRead<T>(
  projectRoot: string,
  expected: ProjectIdentity | undefined,
  read: (workspace: ProjectWorkspace, check: () => Promise<void>) => Promise<T>
): Promise<T> {
  const home = resolvePlanweaveHome();
  const projectId =
    expected?.projectId ?? (await resolveProjectWorkspaceInHome(projectRoot, home)).id;
  const conflict = () =>
    Object.assign(
      new Error(
        `Project '${projectId}' was moved, removed, or replaced. Reopen the project to read its current workspace.`
      ),
      { code: "project_read_owner_changed", kind: "conflict" }
    );
  const entry = await readRegisteredProject(projectId, home);
  if (
    !entry?.rootIdentity ||
    (expected &&
      (expected.rootPath !== projectRoot ||
        !sameProjectInstance(expected, registeredIdentity(entry))))
  )
    throw conflict();
  const owner = registeredIdentity(entry);
  const check = async () => {
    const current = await captureProjectRootIdentity(entry.workspaceRoot);
    if (home !== resolvePlanweaveHome() || !sameFileIdentity(entry.rootIdentity, current))
      throw conflict();
  };
  await check();
  const result = await read(entry.workspace, check).then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  );
  await check();
  const latest = await readRegisteredProject(projectId, home);
  if (!latest || !sameProjectInstance(owner, registeredIdentity(latest))) throw conflict();
  await check();
  if ("error" in result) throw result.error;
  return result.value;
}

export async function readDesktopPromptFile(workspace: ProjectWorkspace, onMissing?: () => void) {
  try {
    return await readResolvedProjectPrompt(workspace);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      onMissing?.();
      throw Object.assign(error, { kind: "project_prompt_missing" });
    }
    throw error;
  }
}

export function readDesktopProjectPrompt(projectRoot: string, expected: ProjectIdentity) {
  return withDesktopProjectRead(projectRoot, expected, (workspace) =>
    readDesktopPromptFile(workspace)
  );
}

export function readDesktopProjectPromptPolicy(projectRoot: string, expected: ProjectIdentity) {
  return withDesktopProjectRead(projectRoot, expected, readResolvedProjectPromptPolicy);
}

export function readDesktopActiveTaskCanvasId(projectRoot: string, expected: ProjectIdentity) {
  return withDesktopProjectRead(projectRoot, expected, (workspace) =>
    getActiveTaskCanvasId(workspace, "open")
  );
}

function promptConflict(projectId: string, operation: "prompt" | "policy"): Error {
  const reason =
    operation === "policy"
      ? "The prompt policy was not saved. Reopen the project to change its settings."
      : "The prompt was not saved. Copy your draft before reopening the project.";
  return Object.assign(
    new Error(
      `Project '${projectId}' was moved, removed, or replaced. Its workspace identity changed. ${reason}`
    ),
    {
      code: "project_prompt_owner_changed",
      kind: "conflict"
    }
  );
}

async function withDesktopProjectPromptOwner<T>(
  operation: "prompt" | "policy",
  expectedIdentity: DesktopProjectPromptRequest["expectedIdentity"],
  apply: (workspace: ProjectWorkspace, commit: ReturnType<typeof projectPromptCommit>) => Promise<T>
): Promise<T> {
  const { projectId } = expectedIdentity;
  const entry = await readRegisteredProject(projectId);
  if (!entry) throw promptConflict(projectId, operation);
  return withRegisteredProjectMetadataMutation(
    entry,
    async (current) => {
      const commit = projectPromptCommit(
        operation === "prompt"
          ? current.workspace.projectPromptFile
          : projectPromptPolicyPath(current.workspace),
        current.rootIdentity,
        promptConflict(projectId, operation),
        async () => {
          const latest = await readRegisteredProject(projectId, current.workspace.planweaveHome);
          assertExpectedProjectIdentity(latest, projectId, expectedIdentity, operation);
        }
      );
      return apply(current.workspace, commit);
    },
    expectedIdentity,
    operation
  );
}

export async function updateDesktopProjectPrompt({
  expectedIdentity,
  markdown
}: DesktopProjectPromptRequest): Promise<string> {
  return withDesktopProjectPromptOwner("prompt", expectedIdentity, async (workspace, commit) => {
    await commit(workspace.projectPromptFile, markdown);
    return markdown;
  });
}

export async function updateDesktopProjectPromptPolicy({
  expectedIdentity,
  patch
}: DesktopProjectPromptPolicyRequest) {
  return withDesktopProjectPromptOwner("policy", expectedIdentity, (workspace, commit) =>
    writeResolvedProjectPromptPolicy(workspace, patch, commit)
  );
}

async function readProjectById(
  projectId: string,
  planweaveHome: string
): Promise<DesktopProjectSummary | null> {
  const entry = await readRegisteredProject(projectId, planweaveHome);
  if (!entry) {
    return null;
  }
  const root = await optionalStat(entry.project.rootPath);
  if (!root) return null;
  return projectSummary(entry.project, entry.workspace, entry.rootIdentity);
}

export async function resolveDesktopProjectReference(
  reference: DesktopProjectReference
): Promise<{ projectId: string; projectRoot: string }> {
  const entry = await readRegisteredProject(reference.projectId);
  if (!entry || !(await optionalStat(entry.project.rootPath))) {
    throw new Error(`Registered project '${reference.projectId}' is unavailable.`);
  }
  return {
    projectId: entry.project.id,
    projectRoot: entry.project.rootPath
  };
}

export async function listProjects(
  planweaveHome: string = resolvePlanweaveHome()
): Promise<DesktopProjectSummary[]> {
  validatePlanweaveHome(planweaveHome);
  const projectsRoot = join(planweaveHome, "projects");
  const entries = await optionalReaddir(projectsRoot, { withFileTypes: true });
  if (!entries) {
    return [];
  }
  const projects = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => readProjectById(entry.name, planweaveHome))
  );
  return projects
    .filter((project): project is DesktopProjectSummary => project !== null)
    .sort((left, right) => {
      return left.name.localeCompare(right.name) || left.projectId.localeCompare(right.projectId);
    });
}

export async function removeProject(projectId: string): Promise<void> {
  const planweaveHome = resolvePlanweaveHome();
  const projectsRoot = resolve(planweaveHome, "projects");
  const workspaceRoot = resolve(projectsRoot, projectId);
  assertDirectProjectWorkspace(projectsRoot, workspaceRoot, projectId, "removed");
  const capturedRoot = await captureProjectRootIdentity(workspaceRoot);
  const entry = await readRegisteredProject(projectId, planweaveHome);
  await withProjectMutationLock(workspaceRoot, async () => {
    await assertProjectRootIdentity(workspaceRoot, capturedRoot);
    const current = await readRegisteredProject(projectId, planweaveHome);
    if (
      current?.project.createdAt !== entry?.project.createdAt ||
      current?.project.rootPath !== entry?.project.rootPath
    ) {
      throw new Error(`PlanWeave project workspace identity changed at '${workspaceRoot}'.`);
    }
    assertWorkspaceWriteAuthority();
    await rm(workspaceRoot, { recursive: true, force: true });
    if (entry) invalidateDesktopProjectProjection(entry.project.rootPath);
  });
}

async function rewriteJsonProjectId(path: string, projectId: string): Promise<void> {
  if (!(await optionalStat(path))) {
    return;
  }
  const raw = await readJsonFile<unknown>(path);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return;
  }
  await writeJsonFile(path, {
    ...raw,
    projectId
  });
}

async function rewritePackageManifestTitle(path: string, title: string): Promise<void> {
  await withPackageFileConsistency([dirname(path)], async () => {
    if (!(await optionalStat(path))) {
      return;
    }
    const manifest = manifestSchema.parse(await readJsonFile<unknown>(path)) as PlanPackageManifest;
    await writeJsonFile(path, {
      ...manifest,
      project: {
        ...manifest.project,
        title
      }
    });
  });
}

async function rewriteSingleCanvasProjectTitle(
  workspace: ProjectWorkspace,
  title: string
): Promise<void> {
  const loaded = await loadProjectGraphForWorkspace(workspace);
  if (loaded.manifest.canvases.length !== 1) {
    return;
  }
  const canvas = loaded.manifest.canvases[0];
  if (!canvas) {
    return;
  }
  await writeProjectGraph(workspace, {
    ...loaded.manifest,
    canvases: [{ ...canvas, title }]
  });
  await rewritePackageManifestTitle(projectCanvasWorkspace(workspace, canvas).manifestFile, title);
}

type SingleCanvasTitleSnapshot = {
  manifestFile: string;
  manifestBytes: Buffer | null;
} | null;

async function readSingleCanvasTitleSnapshot(
  workspace: ProjectWorkspace
): Promise<SingleCanvasTitleSnapshot> {
  const loaded = await loadProjectGraphForWorkspace(workspace);
  if (loaded.manifest.canvases.length !== 1) {
    return null;
  }
  const canvas = loaded.manifest.canvases[0];
  if (!canvas) {
    return null;
  }
  const manifestFile = projectCanvasWorkspace(workspace, canvas).manifestFile;
  return {
    manifestFile,
    manifestBytes: (await optionalStat(manifestFile)) ? await readFile(manifestFile) : null
  };
}

async function restoreSingleCanvasTitleSnapshot(
  snapshot: SingleCanvasTitleSnapshot
): Promise<void> {
  if (!snapshot) {
    return;
  }
  if (snapshot.manifestBytes !== null && (await optionalStat(snapshot.manifestFile))) {
    await writeFile(snapshot.manifestFile, snapshot.manifestBytes);
  }
}

async function rewriteManagedProjectIdentityFiles(
  workspace: ProjectWorkspace,
  project: ProjectMetadata
): Promise<void> {
  await writeJsonFile(workspace.projectFile, project);
  await withPackageFileConsistency(
    [workspace.packageDir, join(workspace.workspaceRoot, "desktop", "layout.json")],
    async () => {
      await rewriteJsonProjectId(
        join(workspace.workspaceRoot, "desktop", "layout.json"),
        project.id
      );
    }
  );
  // canvas-map-layout is schema-owned; caller holds the layout mutation boundary.
  await reassignCanvasMapLayoutProjectId(workspace, project.id);
}

async function rewriteManagedProjectFiles(
  workspace: ProjectWorkspace,
  project: ProjectMetadata
): Promise<void> {
  await rewriteManagedProjectIdentityFiles(workspace, project);
  await rewriteSingleCanvasProjectTitle(workspace, project.name);
}

async function renameManagedProject(
  entry: NonNullable<Awaited<ReturnType<typeof readRegisteredProject>>>,
  name: string,
  expectedIdentity?: DesktopProjectRenameIdentity
): Promise<DesktopProjectSummary> {
  let previousProject = entry.project;
  const previousProjectId = previousProject.id;
  const nextProjectId = createManagedProjectId(name);
  const projectsRoot = resolve(entry.workspace.planweaveHome, "projects");
  const previousWorkspaceRoot = resolve(entry.workspaceRoot);
  const nextWorkspaceRoot = resolve(projectsRoot, nextProjectId);
  assertDirectProjectWorkspace(projectsRoot, previousWorkspaceRoot, previousProjectId, "changed");
  assertDirectProjectWorkspace(projectsRoot, nextWorkspaceRoot, nextProjectId, "changed");

  const nextProject: ProjectMetadata = {
    ...previousProject,
    id: nextProjectId,
    name,
    kind: "managed",
    rootPath: nextWorkspaceRoot,
    sourceRoot: previousProject.sourceRoot ?? null
  };
  const nextWorkspace = projectWorkspacePathsForRename(
    nextProject,
    nextProjectId,
    nextWorkspaceRoot,
    entry.workspace.planweaveHome
  );

  if (nextProjectId !== previousProjectId && (await optionalStat(nextWorkspaceRoot))) {
    throw new Error(`PlanWeave project '${name}' already exists.`);
  }

  const previousWorkspace = projectWorkspacePathsForRename(
    previousProject,
    previousProjectId,
    previousWorkspaceRoot,
    entry.workspace.planweaveHome
  );
  await withProjectMutationLock(
    [previousWorkspaceRoot, nextWorkspaceRoot],
    () =>
      withCanvasMapLayoutDiskLocks(
        [previousWorkspace, nextWorkspace],
        "rename-project-canvas-map-layout",
        async () => {
          const current = await readRegisteredProject(
            previousProjectId,
            entry.workspace.planweaveHome
          );
          assertExpectedProjectIdentity(current, previousProjectId, expectedIdentity);
          await assertProjectRootIdentity(previousWorkspaceRoot, entry.rootIdentity);
          await assertCurrentProjectWorkspace(previousWorkspace);
          if (!current) throw new Error(`Project '${previousProjectId}' does not exist.`);
          previousProject = current.project;
          nextProject.sourceRoot = previousProject.sourceRoot ?? null;
          previousWorkspace.sourceRoot = nextProject.sourceRoot;
          nextWorkspace.sourceRoot = nextProject.sourceRoot;
          await assertProjectGraphReplayAcknowledged(previousWorkspace);
          const indexPath = defaultPlanGraphIndexPath(previousWorkspace);
          if ((await optionalStat(indexPath))?.isFile()) {
            const { log } = await createSqlitePlanGraphStore({
              projectRoot: previousWorkspace,
              indexPath
            });
            await log.settleProjectGraphCleanup({ mode: "legacy-only" });
          }
          const graph = await loadProjectGraphForWorkspace(previousWorkspace);
          const relocation = await prepareManagedProjectRelocation(
            previousWorkspace,
            nextWorkspace,
            graph
          );
          const storageWorkspaces = [
            previousWorkspace,
            nextWorkspace,
            ...relocation.storageWorkspaces
          ];
          const roots = [
            previousWorkspaceRoot,
            nextWorkspaceRoot,
            ...relocation.metadataPaths,
            ...storageWorkspaces.flatMap((workspace) => [
              workspace.packageDir,
              workspace.stateFile,
              workspace.resultsDir,
              join(workspace.workspaceRoot, "desktop", "layout.json")
            ])
          ];
          const workspaceRoots = storageWorkspaces.map((workspace) => workspace.workspaceRoot);
          await withPackageFileConsistency(roots, () =>
            withImportTransactionMutationAdmission(workspaceRoots, roots, async () => {
              await assertNoImportTransactionRelocation(workspaceRoots);
              // Every canvas must pass before the first directory or metadata mutation.
              for (const workspace of storageWorkspaces) {
                await withCanvasStorageReplacement(workspace, () =>
                  assertNoPendingImportTransactionWrite({
                    workspaceRoot: dirname(workspace.projectFile),
                    target: join(workspace.workspaceRoot, "desktop", "layout.json")
                  })
                );
              }
              for (const workspace of [previousWorkspace, nextWorkspace]) {
                for (const target of [
                  projectGraphPath(workspace),
                  join(workspace.workspaceRoot, "desktop", "canvases.json")
                ]) {
                  await assertNoPendingImportTransactionWrite({
                    workspaceRoot: workspace.workspaceRoot,
                    target
                  });
                }
              }
              await assertNoExecutorResultsWriteLease(previousWorkspaceRoot);
              if (nextProjectId === previousProjectId) {
                await rewriteManagedProjectFiles(nextWorkspace, nextProject);
                return;
              }
              if (await optionalStat(nextWorkspaceRoot)) {
                throw new Error(`PlanWeave project '${name}' already exists.`);
              }
              const previousTitleSnapshot = await readSingleCanvasTitleSnapshot(previousWorkspace);
              await withSourceDefaultProjectMutation(entry.workspace.planweaveHome, async () => {
                let moved = false;
                try {
                  await rename(previousWorkspaceRoot, nextWorkspaceRoot);
                  moved = true;
                  await relocation.persist();
                  await rewriteManagedProjectFiles(nextWorkspace, nextProject);
                  await updateSourceDefaultProjectReference(
                    previousProjectId,
                    { projectId: nextProjectId, projectRoot: nextWorkspaceRoot },
                    entry.workspace.planweaveHome
                  );
                } catch (error) {
                  if (moved) {
                    try {
                      await writeJsonFile(join(nextWorkspaceRoot, "project.json"), {
                        ...previousProject,
                        id: previousProjectId,
                        kind: "managed",
                        rootPath: previousWorkspaceRoot,
                        sourceRoot: previousProject.sourceRoot ?? null
                      });
                      await rename(nextWorkspaceRoot, previousWorkspaceRoot);
                      await rewriteManagedProjectIdentityFiles(previousWorkspace, {
                        ...previousProject,
                        id: previousProjectId,
                        kind: "managed",
                        rootPath: previousWorkspaceRoot,
                        sourceRoot: previousProject.sourceRoot ?? null
                      });
                      await restoreSingleCanvasTitleSnapshot(previousTitleSnapshot);
                      await relocation.restore();
                    } catch (rollbackError) {
                      throw new Error(
                        `Project rename failed: ${errorMessage(error)}; rollback failed: ${errorMessage(rollbackError)}`
                      );
                    }
                  }
                  throw error;
                }
              });
            })
          );
        }
      ),
    { operation: "rename-project" }
  );

  return projectSummary(nextProject, nextWorkspace, entry.rootIdentity);
}

export async function renameProject(
  projectId: string,
  name: string,
  expectedIdentity?: DesktopProjectRenameIdentity
): Promise<DesktopProjectSummary> {
  const planweaveHome = resolvePlanweaveHome();
  const nextName = name.trim();
  if (!nextName) {
    throw new Error("Project name is required.");
  }
  return withCanvasMapLayoutRelocationMutation(
    async () => {
      const entry = await readRegisteredProject(projectId, planweaveHome);
      assertExpectedProjectIdentity(entry, projectId, expectedIdentity);
      if (!entry) {
        throw new Error(`Project '${projectId}' does not exist.`);
      }
      return { ...entry.workspace, entry };
    },
    async ({ entry }) => {
      if (entry.project.kind === "managed") {
        return renameManagedProject(entry, nextName, expectedIdentity);
      }
      return withRegisteredProjectMetadataMutation(
        entry,
        async (current) => {
          const nextProject: ProjectMetadata = { ...current.project, name: nextName };
          await writeJsonFile(current.projectFile, nextProject);
          return projectSummary(nextProject, current.workspace, current.rootIdentity);
        },
        expectedIdentity
      );
    }
  );
}

export async function initOrOpenProject(rootPath: string): Promise<DesktopProjectSummary> {
  const planweaveHome = resolvePlanweaveHome();
  const workspace = await resolveProjectWorkspaceInHome(rootPath, planweaveHome);
  const identity = await captureProjectRootIdentity(workspace.workspaceRoot);
  const existing = await readProject(workspace);
  if (existing) return readProjectOverview(workspace, identity);
  const init = await initWorkspace({ projectRoot: rootPath, planweaveHome, projectGraph: true });
  return getProjectOverview(init.workspace);
}

export async function initManagedProject(name: string): Promise<DesktopProjectSummary> {
  const init = await initManagedWorkspace({ name, projectGraph: true });
  return getProjectOverview(init.workspace);
}

export async function linkProjectSourceRoot(
  projectId: string,
  sourceRoot: string
): Promise<DesktopProjectSummary> {
  const planweaveHome = resolvePlanweaveHome();
  const entry = await readRegisteredProject(projectId, planweaveHome);
  if (!entry) {
    throw new Error(`Project '${projectId}' does not exist.`);
  }
  if (entry.project.kind !== "managed") {
    throw new Error("Only managed PlanWeave projects can bind a source root.");
  }
  return withRegisteredProjectMetadataMutation(entry, async (current) => {
    const resolvedSourceRoot = await realpath(sourceRoot);
    const sourceRootStat = await stat(resolvedSourceRoot);
    if (!sourceRootStat.isDirectory()) {
      throw new Error("Source root must be a directory.");
    }
    const canonicalHome = await realpath(current.workspace.planweaveHome);
    const workspaceRoot = await realpath(current.workspaceRoot);
    if (resolvedSourceRoot === workspaceRoot || isDescendant(workspaceRoot, resolvedSourceRoot)) {
      throw new Error("Source root must be outside the PlanWeave project workspace.");
    }
    if (resolvedSourceRoot === canonicalHome || isDescendant(canonicalHome, resolvedSourceRoot)) {
      throw new Error("Source root must be outside the PlanWeave home directory.");
    }
    const nextProject: ProjectMetadata = {
      ...current.project,
      kind: "managed",
      rootPath: current.workspaceRoot,
      sourceRoot: resolvedSourceRoot
    };
    await writeJsonFile(current.projectFile, nextProject);
    return projectSummary(nextProject, current.workspace, current.rootIdentity);
  });
}

export async function unlinkProjectSourceRoot(projectId: string): Promise<DesktopProjectSummary> {
  const planweaveHome = resolvePlanweaveHome();
  const entry = await readRegisteredProject(projectId, planweaveHome);
  if (!entry) {
    throw new Error(`Project '${projectId}' does not exist.`);
  }
  if (entry.project.kind !== "managed") {
    throw new Error("Only managed PlanWeave projects can unlink a source root.");
  }
  return withRegisteredProjectMetadataMutation(entry, async (current) => {
    const nextProject: ProjectMetadata = {
      ...current.project,
      kind: "managed",
      rootPath: current.workspaceRoot,
      sourceRoot: null
    };
    await writeJsonFile(current.projectFile, nextProject);
    return projectSummary(nextProject, current.workspace, current.rootIdentity);
  });
}

export async function openProject(input: {
  projectId?: string;
  rootPath?: string;
}): Promise<DesktopProjectSummary> {
  if (input.projectId) {
    const entry = await readRegisteredProject(input.projectId);
    if (!entry) {
      throw new Error(`Project '${input.projectId}' does not exist.`);
    }
    if (!(await exists(entry.project.rootPath))) {
      throw new Error(`Project '${input.projectId}' does not exist.`);
    }
    await ensureFormalProjectGraph(entry.workspace);
    return projectSummary(entry.project, entry.workspace, entry.rootIdentity);
  }
  if (input.rootPath) {
    return initOrOpenProject(input.rootPath);
  }
  throw new Error("openProject requires projectId or rootPath.");
}

export async function getProjectOverview(
  projectRoot: PackageWorkspaceRef | DesktopProjectReference
): Promise<DesktopProjectSummary> {
  if (typeof projectRoot !== "string" && "projectId" in projectRoot) {
    const { projectId } = desktopProjectReferenceSchema.parse(projectRoot);
    const home = resolvePlanweaveHome();
    const project = await readProjectById(projectId, home);
    if (!project || home !== resolvePlanweaveHome())
      throw new Error(
        `Registered project '${projectId}' is unavailable. Refresh projects and try again.`
      );
    return project;
  }
  const workspace =
    typeof projectRoot === "string" ? await resolveProjectWorkspace(projectRoot) : projectRoot;
  return readProjectOverview(workspace, await captureProjectRootIdentity(workspace.workspaceRoot));
}

async function readProjectOverview(
  workspace: ProjectWorkspace,
  directoryIdentity: ProjectRootIdentity
) {
  const project = await readProject(workspace);
  if (!project)
    throw new Error(`PlanWeave project '${workspace.rootPath}' has not been initialized.`);
  return withCurrentProjectWorkspace(workspace, async () => {
    await assertProjectRootIdentity(workspace.workspaceRoot, directoryIdentity);
    await ensureFormalProjectGraph(workspace);
    return projectSummary(project, workspace, directoryIdentity);
  });
}
