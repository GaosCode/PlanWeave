import { assertWorkspaceWriteAuthority } from "../fs/workspaceWriteAuthority.js";
import { publishWorkspaceChanges } from "../fs/workspacePublication.js";
import { lstatSync } from "node:fs";
import { promptEntryPath } from "./promptIdentity.js";
import { preparePromptLinkRestores } from "./promptLinkRestorePlan.js";
import { validatePromptLinkRestore } from "./promptLink.js";
import { withImportTransactionReadAdmission } from "../package/importTransactionLock.js";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import type { ZodError } from "zod";
import { affectedTaskIdsForManifestChange } from "./affectedTasks.js";
import { compileTaskGraph } from "./compileTaskGraph.js";
import { manifestFromHistory } from "./manifestFileRepresentation.js";
import { writeJsonFile, writeTextFileAtomically } from "../json.js";
import { withCurrentProjectWorkspace } from "../project.js";
import { assertCurrentCanvasWorkspace } from "../package/assertCurrentCanvasWorkspace.js";
import { withCanvasStorageMutation } from "../package/withCanvasStorageMutation.js";
import { loadPackage } from "../package/loadPackage.js";
import { withPackageFileConsistency } from "../package/packageFileConsistency.js";
import {
  assertNoPendingImportTransactionWrite,
  assertNoPendingImportTransactionRemoval
} from "../package/importTransaction.js";
import {
  createPackagePathTargetResolver,
  resolvePackagePath
} from "../package/resolvePackagePath.js";
import { stableJson } from "../plangraph/hash.js";
import type { CanvasOperationHistoryWrite } from "../plangraph/ports.js";
import { assertCanvasReplayWriteAllowed } from "../plangraph/sqlite/projectGraphHistoryAdmission.js";
import { preparePromptReferenceSideEffects } from "./promptRemoval.js";
import { manifestNodeSchema, manifestSchema } from "../schema/manifest.js";
import {
  buildPlanPackageGraphMutation,
  type PlanPackageGraphMutation,
  type PlanPackageGraphMutationSideEffect
} from "./mutation.js";
import type {
  CompiledTaskGraph,
  GraphEditResult,
  ManifestEdge,
  ManifestNode,
  PackageWorkspaceRef,
  PlanPackageManifest,
  ValidationIssue
} from "../types.js";

export type PackageFileChange =
  | {
      kind: "manifest";
      before: PlanPackageManifest;
      after: PlanPackageManifest;
      graph?: CompiledTaskGraph;
    }
  | { kind: "prompt"; manifest: PlanPackageManifest; ref: string; graph?: CompiledTaskGraph };

export type PackageChangeImpact = GraphEditResult & {
  fullRefresh: boolean;
};

function issue(code: string, message: string, path?: string): ValidationIssue {
  return { code, message, path };
}

function manifestSchemaDiagnostics(error: ZodError, prefix: PropertyKey[] = []): ValidationIssue[] {
  return error.issues.map((item) =>
    issue(
      "manifest_schema_invalid",
      item.message,
      [...prefix, ...item.path].join(".") || "manifest.json"
    )
  );
}

function rejectInvalidNodeEdit(node: ManifestNode, index: number): GraphEditResult | null {
  const parsed = manifestNodeSchema.safeParse(node);
  return parsed.success
    ? null
    : {
        ok: false,
        affectedTasks: [],
        diagnostics: manifestSchemaDiagnostics(parsed.error, ["nodes", index])
      };
}

type PreparedManifestWrite = {
  manifest: PlanPackageManifest;
  graph: CompiledTaskGraph;
};

function prepareManifestForWrite(
  manifest: PlanPackageManifest
): { ok: true; value: PreparedManifestWrite } | { ok: false; diagnostics: ValidationIssue[] } {
  const parsed = manifestSchema.safeParse(manifest);
  if (!parsed.success) {
    return {
      ok: false,
      diagnostics: manifestSchemaDiagnostics(parsed.error)
    };
  }
  const graph = compileTaskGraph(parsed.data);
  if (graph.diagnostics.errors.length > 0) {
    return { ok: false, diagnostics: graph.diagnostics.errors };
  }
  return { ok: true, value: { manifest: parsed.data, graph } };
}

function result(
  manifest: PlanPackageManifest,
  affectedTasks: string[],
  diagnostics: ValidationIssue[] = [],
  graph: CompiledTaskGraph = compileTaskGraph(manifest)
): GraphEditResult {
  const allDiagnostics = [...diagnostics, ...graph.diagnostics.errors];
  return {
    ok: allDiagnostics.length === 0,
    affectedTasks: [...new Set(affectedTasks)],
    diagnostics: allDiagnostics,
    graph
  };
}

type SideEffectBackup =
  | { kind: "absent"; targetPath: string }
  | { kind: "file"; targetPath: string; content: Buffer }
  | { kind: "symlink"; targetPath: string; link: string }
  | { kind: "directory"; targetPath: string; backupPath: string };

async function sideEffectTargetPath(
  packageDir: string,
  sideEffect: PlanPackageGraphMutationSideEffect
): Promise<string> {
  return resolvePackagePath(
    packageDir,
    sideEffect.packagePath,
    sideEffect.kind !== "removePrompt" ? { forWrite: true } : undefined
  );
}

async function backupSideEffectTarget(
  targetPath: string,
  temporaryRoot: string,
  preserveSymlink: boolean
): Promise<SideEffectBackup> {
  try {
    const stats = await lstat(targetPath);
    if (stats.isSymbolicLink() && preserveSymlink) {
      return { kind: "symlink", targetPath, link: await readlink(targetPath) };
    }
    if (stats.isDirectory()) {
      const backupPath = await mkdtemp(`${temporaryRoot}/side-effect-dir-`);
      await rm(backupPath, { recursive: true, force: true });
      await cp(targetPath, backupPath, { recursive: true });
      return { kind: "directory", targetPath, backupPath };
    }
    return { kind: "file", targetPath, content: await readFile(targetPath) };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
      return { kind: "absent", targetPath };
    }
    throw error;
  }
}

async function restoreSideEffectBackup(backup: SideEffectBackup): Promise<void> {
  assertWorkspaceWriteAuthority();
  if (backup.kind === "absent") {
    await rm(backup.targetPath, { recursive: true, force: true });
    return;
  }
  await mkdir(dirname(backup.targetPath), { recursive: true });
  if (backup.kind === "symlink") {
    await rm(backup.targetPath, { force: true });
    await symlink(backup.link, backup.targetPath);
    return;
  }
  if (backup.kind === "directory") {
    await rm(backup.targetPath, { recursive: true, force: true });
    await cp(backup.backupPath, backup.targetPath, { recursive: true });
    return;
  }
  await writeFile(backup.targetPath, backup.content);
}

async function applyMutationSideEffectsWithRollback(
  packageDir: string,
  sideEffects: PlanPackageGraphMutationSideEffect[],
  writeManifestAfterSideEffects: () => Promise<void>
): Promise<void> {
  if (sideEffects.length === 0) {
    await writeManifestAfterSideEffects();
    return;
  }
  sideEffects = await preparePromptLinkRestores(packageDir, sideEffects);
  const temporaryRoot = await mkdtemp(`${tmpdir()}/planweave-graph-mutation-`);
  const targetPaths = new Map<string, boolean>();
  for (const sideEffect of sideEffects) {
    const targetPath = await sideEffectTargetPath(packageDir, sideEffect);
    targetPaths.set(
      targetPath,
      (targetPaths.get(targetPath) ?? false) || sideEffect.kind === "writePrompt"
    );
  }
  const backups = await Promise.all(
    [...targetPaths.entries()].map(([targetPath, writesPrompt]) =>
      backupSideEffectTarget(targetPath, temporaryRoot, !writesPrompt)
    )
  );

  try {
    for (const sideEffect of sideEffects) {
      const targetPath = await sideEffectTargetPath(packageDir, sideEffect);
      if (sideEffect.kind === "writePrompt") {
        await mkdir(dirname(targetPath), { recursive: true });
        assertWorkspaceWriteAuthority();
        await writeFile(targetPath, sideEffect.markdown, "utf8");
      } else if (sideEffect.kind === "restorePromptLink") {
        const link = await validatePromptLinkRestore(packageDir, sideEffect);
        if (!link.exists) {
          await mkdir(dirname(targetPath), { recursive: true });
          assertWorkspaceWriteAuthority();
          await symlink(sideEffect.linkTarget, targetPath);
        }
      } else {
        assertWorkspaceWriteAuthority();
        await rm(targetPath, { force: true });
      }
    }
    await writeManifestAfterSideEffects();
  } catch (error) {
    await Promise.all(backups.map((backup) => restoreSideEffectBackup(backup)));
    throw error;
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

/** Compare the original mutation base with the protected package authority. */
export function checkPlanPackageGraphMutationVersion(
  currentManifest: PlanPackageManifest,
  mutation: PlanPackageGraphMutation
): GraphEditResult | null {
  if (stableJson(currentManifest) === stableJson(manifestSchema.parse(mutation.baseManifest))) {
    return null;
  }
  return result(
    currentManifest,
    [],
    [
      issue(
        "manifest_version_conflict",
        "Plan package manifest changed after this mutation was prepared; reload and retry the edit.",
        "manifest.json"
      )
    ]
  );
}

export async function commitPlanPackageGraphMutation(options: {
  projectRoot: PackageWorkspaceRef;
  mutation: PlanPackageGraphMutation;
  fieldHistory?: { restoreManifestText?: string };
  beforeWrite?: (
    manifest: PlanPackageManifest,
    sourceText: string | undefined,
    effects: PlanPackageGraphMutation["sideEffects"]
  ) => Promise<ValidationIssue | undefined>;
  history?: CanvasOperationHistoryWrite;
}): Promise<GraphEditResult> {
  const { workspace } = await loadPackage(options.projectRoot);
  return withCurrentProjectWorkspace(workspace, () =>
    withCanvasStorageMutation(
      workspace,
      async () => {
        await assertCurrentCanvasWorkspace(workspace);
        if (
          options.mutation.sideEffects.length > 0 ||
          stableJson(options.mutation.baseManifest) !== stableJson(options.mutation.nextManifest)
        ) {
          await assertCanvasReplayWriteAllowed(workspace, options.history);
        }
        return commitStagedPlanPackageGraphMutation({ ...options, projectRoot: workspace });
      },
      { layoutPath: options.history?.layout?.path }
    )
  );
}

/** Internal package writer for caller-owned staging; canonical admission belongs to the publisher. */
export async function commitStagedPlanPackageGraphMutation(options: {
  history?: CanvasOperationHistoryWrite;
  projectRoot: PackageWorkspaceRef;
  mutation: PlanPackageGraphMutation;
  fieldHistory?: { restoreManifestText?: string };
  beforeWrite?: (
    manifest: PlanPackageManifest,
    sourceText: string | undefined,
    effects: PlanPackageGraphMutation["sideEffects"]
  ) => Promise<ValidationIssue | undefined>;
}): Promise<GraphEditResult> {
  const prepared = prepareManifestForWrite(options.mutation.nextManifest);
  if (!prepared.ok) {
    return {
      ok: false,
      affectedTasks: [...new Set(options.mutation.affectedTasks)],
      diagnostics: prepared.diagnostics
    };
  }
  const { workspace } = await loadPackage(options.projectRoot);
  const layout = options.history?.layout;
  const targets = layout ? [workspace.packageDir, layout.path] : [workspace.packageDir];
  return withPackageFileConsistency(targets, async () => {
    return withImportTransactionReadAdmission(
      [dirname(workspace.projectFile)],
      targets,
      async () => {
        await assertNoPendingImportTransactionWrite({
          workspaceRoot: dirname(workspace.projectFile),
          target: workspace.packageDir
        });
        if (layout)
          await assertNoPendingImportTransactionWrite({
            workspaceRoot: dirname(workspace.projectFile),
            target: layout.path
          });
        const current = await loadPackage(workspace, {
          captureManifestRepresentation: options.fieldHistory !== undefined
        });
        const conflict = checkPlanPackageGraphMutationVersion(current.manifest, options.mutation);
        if (conflict) return conflict;
        const sideEffects = await preparePromptReferenceSideEffects(
          workspace.packageDir,
          options.mutation
        );
        const preserveSource =
          current.noncanonicalManifestText !== undefined &&
          stableJson(current.manifest) === stableJson(prepared.value.manifest);
        const restore =
          options.fieldHistory?.restoreManifestText ??
          (preserveSource ? current.noncanonicalManifestText : undefined);
        const target = options.fieldHistory
          ? manifestFromHistory(prepared.value.manifest, restore)
          : prepared.value.manifest;
        if (!target)
          return result(
            current.manifest,
            [],
            [
              issue(
                "graph_version_conflict",
                "The original manifest does not match the restored fields.",
                "manifest.json"
              )
            ]
          );
        const writeManifest = (
          { writeJson, writeText } = {
            writeJson: writeJsonFile,
            writeText: writeTextFileAtomically
          }
        ) =>
          restore === undefined
            ? writeJson(workspace.manifestFile, target)
            : writeText(workspace.manifestFile, restore);
        const authorize = (effects: PlanPackageGraphMutation["sideEffects"]) =>
          options.beforeWrite?.(target, current.noncanonicalManifestText, effects);
        if (assertWorkspaceWriteAuthority()) {
          let rejected: ValidationIssue | undefined;
          const effects = await preparePromptLinkRestores(workspace.packageDir, sideEffects);
          await publishWorkspaceChanges(
            dirname(workspace.projectFile),
            async (writers) => {
              const resolveTarget = createPackagePathTargetResolver(
                workspace.packageDir,
                await realpath(workspace.packageDir)
              );
              for (const effect of effects) {
                if (effect.kind === "writePrompt") {
                  await writers.writeText(await resolveTarget(effect.packagePath), effect.markdown);
                } else {
                  const entry = await promptEntryPath(workspace.packageDir, effect.packagePath);
                  if (effect.kind === "removePrompt") writers.removeFile(entry);
                  else if (!lstatSync(entry, { throwIfNoEntry: false }))
                    writers.restoreLink(entry, effect.linkTarget);
                }
              }
              if (layout) {
                const preparedLayout = await layout.prepare(target);
                if (preparedLayout)
                  await writers.writeCheckedJson(
                    layout.path,
                    preparedLayout.value,
                    preparedLayout.reconcile
                  );
                else {
                  await assertNoPendingImportTransactionRemoval({
                    workspaceRoot: dirname(workspace.projectFile),
                    target: layout.path
                  });
                  writers.removeFile(layout.path);
                }
              }
              await writeManifest(writers);
            },
            async () => {
              rejected = await authorize(effects);
              return rejected === undefined;
            },
            options.history?.transaction
          );
          if (rejected) return result(current.manifest, [], [rejected]);
        } else {
          const rejected = await authorize(sideEffects);
          if (rejected) return result(current.manifest, [], [rejected]);
          await applyMutationSideEffectsWithRollback(
            workspace.packageDir,
            sideEffects,
            writeManifest
          );
        }
        return result(
          prepared.value.manifest,
          options.mutation.affectedTasks,
          [],
          prepared.value.graph
        );
      }
    );
  });
}

export async function addNode(options: {
  projectRoot: PackageWorkspaceRef;
  node: ManifestNode;
  promptMarkdown?: string;
}): Promise<GraphEditResult> {
  const { workspace, manifest } = await loadPackage(options.projectRoot);
  if (manifest.nodes.some((node) => node.id === options.node.id)) {
    return result(
      manifest,
      [],
      [issue("node_id_duplicate", `Node '${options.node.id}' already exists.`, "nodes")]
    );
  }
  const invalid = rejectInvalidNodeEdit(options.node, manifest.nodes.length);
  if (invalid) return invalid;
  return commitPlanPackageGraphMutation({
    projectRoot: workspace,
    mutation: buildPlanPackageGraphMutation(manifest, {
      kind: "addNode",
      node: options.node,
      promptMarkdown: options.promptMarkdown
    })
  });
}

export async function updateNode(options: {
  projectRoot: PackageWorkspaceRef;
  node: ManifestNode;
}): Promise<GraphEditResult> {
  const { workspace, manifest } = await loadPackage(options.projectRoot);
  const index = manifest.nodes.findIndex((node) => node.id === options.node.id);
  if (index === -1) {
    return result(
      manifest,
      [],
      [issue("node_missing", `Node '${options.node.id}' does not exist.`, "nodes")]
    );
  }
  const invalid = rejectInvalidNodeEdit(options.node, index);
  if (invalid) return invalid;
  return commitPlanPackageGraphMutation({
    projectRoot: workspace,
    mutation: buildPlanPackageGraphMutation(manifest, { kind: "updateNode", node: options.node })
  });
}

export async function removeNode(options: {
  projectRoot: PackageWorkspaceRef;
  nodeId: string;
  removePrompt?: boolean;
}): Promise<GraphEditResult> {
  const { workspace, manifest } = await loadPackage(options.projectRoot);
  const node = manifest.nodes.find((item) => item.id === options.nodeId);
  if (!node) {
    return result(
      manifest,
      [],
      [issue("node_missing", `Node '${options.nodeId}' does not exist.`, "nodes")]
    );
  }
  const mutation = buildPlanPackageGraphMutation(manifest, {
    kind: "removeNode",
    nodeId: options.nodeId,
    removePrompt: options.removePrompt
  });
  return commitPlanPackageGraphMutation({ projectRoot: workspace, mutation });
}

export async function addEdge(options: {
  projectRoot: PackageWorkspaceRef;
  edge: ManifestEdge;
}): Promise<GraphEditResult> {
  const { workspace, manifest } = await loadPackage(options.projectRoot);
  if (
    manifest.edges.some(
      (edge) =>
        edge.from === options.edge.from &&
        edge.to === options.edge.to &&
        edge.type === options.edge.type
    )
  ) {
    return result(manifest, [], [issue("edge_duplicate", "Edge already exists.", "edges")]);
  }
  return commitPlanPackageGraphMutation({
    projectRoot: workspace,
    mutation: buildPlanPackageGraphMutation(manifest, { kind: "addEdge", edge: options.edge })
  });
}

export async function removeEdge(options: {
  projectRoot: PackageWorkspaceRef;
  edge: ManifestEdge;
}): Promise<GraphEditResult> {
  const { workspace, manifest } = await loadPackage(options.projectRoot);
  return commitPlanPackageGraphMutation({
    projectRoot: workspace,
    mutation: buildPlanPackageGraphMutation(manifest, { kind: "removeEdge", edge: options.edge })
  });
}

export async function updatePromptSurface(options: {
  projectRoot: PackageWorkspaceRef;
  taskId: string;
  taskBody: string;
}): Promise<GraphEditResult> {
  const { workspace, manifest } = await loadPackage(options.projectRoot);
  const task = manifest.nodes.find((node) => node.type === "task" && node.id === options.taskId);
  if (!task || task.type !== "task") {
    return result(
      manifest,
      [],
      [issue("task_missing", `Task '${options.taskId}' does not exist.`, options.taskId)]
    );
  }
  return commitPlanPackageGraphMutation({
    projectRoot: workspace,
    mutation: buildPlanPackageGraphMutation(manifest, {
      kind: "writeTaskPrompt",
      taskId: task.id,
      markdown: options.taskBody
    })
  });
}

export function affectedTasksForPackageFileChange(change: PackageFileChange): PackageChangeImpact {
  if (change.kind === "manifest") {
    const beforeGraph = compileTaskGraph(change.before);
    const afterGraph = change.graph ?? compileTaskGraph(change.after);
    const affectedTasks = affectedTaskIdsForManifestChange(
      change.before,
      change.after,
      beforeGraph,
      afterGraph
    );
    return {
      ok: afterGraph.diagnostics.errors.length === 0,
      affectedTasks,
      diagnostics: afterGraph.diagnostics.errors,
      fullRefresh: affectedTasks.length === 0,
      graph: afterGraph
    };
  }
  const graph = change.graph ?? compileTaskGraph(change.manifest);
  const taskId = graph.blockTaskByRef.get(change.ref) ?? change.ref;
  return {
    ok: graph.diagnostics.errors.length === 0,
    affectedTasks: [taskId],
    diagnostics: graph.diagnostics.errors,
    fullRefresh: false,
    graph
  };
}
