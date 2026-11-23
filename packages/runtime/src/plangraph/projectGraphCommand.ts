import { dirname } from "node:path";
import {
  compileProjectGraph,
  loadProjectGraphForWorkspace,
  projectGraphPath,
  writeProjectGraph,
  type CompiledProjectGraph,
  type LoadedProjectGraph,
  type ProjectCrossTaskEdge,
  type ProjectGraphManifest
} from "../projectGraph/index.js";
import type { PackageWorkspaceRef, ProjectWorkspace } from "../types.js";
import { optionalStat } from "../fs/optionalFile.js";
import { withProjectMutationLock } from "../fs/withProjectMutationLock.js";
import { assertCurrentProjectWorkspace, requireInitializedProjectWorkspace } from "../project.js";
import type {
  AppliedPlanGraphCommand,
  PlanGraphAffectedRefs,
  PlanGraphCommand,
  PlanGraphCommandDiagnostic,
  PlanGraphCommandResult,
  ProjectGraphCommand
} from "./commands.js";
import { emptyAffectedRefs } from "./commands.js";
import {
  crossTaskEdge,
  crossTaskEdgeIdentity,
  inverseForProjectGraphCommand,
  nextProjectGraphManifest,
  previousProjectGraphManifest,
  projectGraphVersion
} from "./projectGraphTransition.js";
import { prepareProjectGraphHistoryCleanup } from "./projectGraphHistory.js";
import type {
  PlanGraphCommandDependencies,
  ProjectGraphHistoryChange,
  ProjectGraphHistoryEntry
} from "./ports.js";
import { defaultPlanGraphIndexPath } from "./sqlite/indexPath.js";

export type ProjectGraphHistoryReplay = {
  direction: "undo" | "redo";
  expectedVersion: string;
  targetVersion: string;
  entry: ProjectGraphHistoryEntry;
  cursorId: number;
  recoveryChanges?: ProjectGraphHistoryChange[];
};

type ExecuteProjectGraphCommandOptions = {
  projectRoot: PackageWorkspaceRef;
  command: ProjectGraphCommand;
  indexPath?: string;
  recordOperation?: boolean;
  historyReplay?: ProjectGraphHistoryReplay;
};

function diagnostic(code: string, message: string, path?: string): PlanGraphCommandDiagnostic {
  return { code, message, path };
}

function projectGraphFingerprint(graphVersion: string): string {
  return `project-${graphVersion}`;
}

export function pendingProjectGraphReplayConflict(
  command: PlanGraphCommand,
  graphVersion: string,
  operation: "replay" | "edit" | "canvas-replay" | "canvas-edit" = "replay"
): PlanGraphCommandResult {
  const canvas = operation.startsWith("canvas-");
  return fail({
    command,
    diagnostics: [
      diagnostic(
        "graph_version_conflict",
        canvas
          ? `Canvas package or operation history diverged from an interrupted canvas ${operation.slice("canvas-".length)}, or it must be recovered first.`
          : `Project graph or operation history diverged from an interrupted project graph ${operation}, or it must be recovered first.`,
        canvas ? "manifest.json" : "project-graph.json"
      )
    ],
    graphVersion,
    packageFingerprint: canvas
      ? graphVersion.slice("pgv-".length)
      : projectGraphFingerprint(graphVersion)
  });
}

function fail(options: {
  command: PlanGraphCommand;
  diagnostics: PlanGraphCommandDiagnostic[];
  graphVersion?: string;
  packageFingerprint?: string;
}): PlanGraphCommandResult {
  return {
    ok: false,
    command: options.command,
    graphVersion: options.graphVersion,
    packageFingerprint: options.packageFingerprint,
    affected: emptyAffectedRefs(),
    changedPaths: [],
    diagnostics: options.diagnostics
  };
}

function commandAffectedRefs(command: ProjectGraphCommand): PlanGraphAffectedRefs {
  if (command.type === "addCanvasDependency" || command.type === "removeCanvasDependency") {
    return {
      ...emptyAffectedRefs(),
      canvases: [...new Set([command.fromCanvasId, command.toCanvasId])],
      packageFiles: ["project-graph.json"]
    };
  }
  return {
    ...emptyAffectedRefs(),
    canvases: [...new Set([command.from.canvasId, command.to.canvasId])],
    tasks: [
      `${command.from.canvasId}:${command.from.taskId}`,
      `${command.to.canvasId}:${command.to.taskId}`
    ],
    packageFiles: ["project-graph.json"]
  };
}

export function appliedProjectGraphCommand(
  workspace: ProjectWorkspace,
  command: ProjectGraphCommand,
  graphVersion: string
): AppliedPlanGraphCommand {
  return {
    ok: true,
    workspaceRef: workspace,
    graphVersion,
    packageFingerprint: projectGraphFingerprint(graphVersion),
    command,
    inverse: inverseForProjectGraphCommand(command),
    affected: commandAffectedRefs(command),
    changedPaths: [projectGraphPath(workspace)],
    diagnostics: []
  };
}

function diagnosticCrossTaskEdgeIdentity(
  error: PlanGraphCommandDiagnostic,
  manifest: ProjectGraphManifest
): string | undefined {
  const match = /^crossTaskEdges\.(\d+)$/.exec(error.path ?? "");
  const edge = match && manifest.crossTaskEdges[Number(match[1])];
  return edge ? crossTaskEdgeIdentity(edge) : undefined;
}

function diagnosticIdentity(error: PlanGraphCommandDiagnostic, edgeIdentity?: string): string {
  return JSON.stringify([
    error.code,
    error.message,
    edgeIdentity === undefined ? error.path : ["crossTaskEdges", edgeIdentity]
  ]);
}

async function canRemoveLegacyCrossTaskDependency(
  target: ProjectCrossTaskEdge,
  loaded: LoadedProjectGraph,
  candidate: CompiledProjectGraph
): Promise<boolean> {
  const targetIdentity = crossTaskEdgeIdentity(target);
  const current = await compileProjectGraph(loaded);
  const remainingErrors = new Map<string, number>();
  let removedTargetError = false;
  for (const error of current.diagnostics.errors) {
    const edgeIdentity = diagnosticCrossTaskEdgeIdentity(error, current.manifest);
    if (error.code === "project_cross_task_edge_same_canvas" && edgeIdentity === targetIdentity) {
      removedTargetError = true;
      continue;
    }
    const identity = diagnosticIdentity(error, edgeIdentity);
    remainingErrors.set(identity, (remainingErrors.get(identity) ?? 0) + 1);
  }

  return (
    removedTargetError &&
    candidate.diagnostics.errors.every((error) => {
      const identity = diagnosticIdentity(
        error,
        diagnosticCrossTaskEdgeIdentity(error, candidate.manifest)
      );
      const remaining = remainingErrors.get(identity) ?? 0;
      if (remaining === 0) return false;
      remainingErrors.set(identity, remaining - 1);
      return true;
    })
  );
}

function validateBaseVersion(
  currentVersion: string,
  command: ProjectGraphCommand
): PlanGraphCommandDiagnostic | null {
  if (!command.baseGraphVersion || command.baseGraphVersion === currentVersion) {
    return null;
  }
  return diagnostic(
    "graph_version_conflict",
    "Project graph changed after the command base graph version; re-read the graph before applying this structural command.",
    "project-graph.json"
  );
}

export async function executeProjectGraphCommand(
  options: ExecuteProjectGraphCommandOptions,
  dependencies: PlanGraphCommandDependencies
): Promise<PlanGraphCommandResult> {
  const workspace =
    typeof options.projectRoot === "string"
      ? await requireInitializedProjectWorkspace(options.projectRoot)
      : options.projectRoot;
  return withProjectMutationLock(dirname(workspace.projectFile), async () => {
    await assertCurrentProjectWorkspace(workspace);
    return executeProjectGraphCommandLocked({ ...options, projectRoot: workspace }, dependencies);
  });
}

async function executeProjectGraphCommandLocked(
  options: Omit<ExecuteProjectGraphCommandOptions, "projectRoot"> & {
    projectRoot: ProjectWorkspace;
  },
  dependencies: PlanGraphCommandDependencies
): Promise<PlanGraphCommandResult> {
  const recordOperation = options.recordOperation ?? true;
  const loaded = await loadProjectGraphForWorkspace(options.projectRoot);
  const projectRoot = loaded.workspace;
  const { command, historyReplay } = options;
  const beforeVersion = projectGraphVersion(loaded.manifest);
  const beforeFingerprint = projectGraphFingerprint(beforeVersion);
  const indexPath = options.indexPath ?? defaultPlanGraphIndexPath(projectRoot);
  const existingStore =
    !historyReplay && (await optionalStat(indexPath))?.isFile()
      ? await dependencies.createIndexStore({ projectRoot, indexPath: options.indexPath })
      : undefined;
  const edit = await existingStore?.log.settleProjectGraphEdit(
    recordOperation ? { command } : undefined
  );
  if (edit?.kind === "conflict")
    return pendingProjectGraphReplayConflict(
      command,
      edit.graphVersion,
      edit.canvas ? "canvas-edit" : "edit"
    );
  if (edit?.kind === "recorded") {
    return {
      ...appliedProjectGraphCommand(projectRoot, command, edit.graphVersion),
      operationId: edit.operationId
    };
  }
  const failStaleHistory = () =>
    fail({
      command,
      diagnostics: [
        diagnostic(
          "graph_version_conflict",
          "Project graph does not match the recorded history version; refusing to apply stale undo/redo.",
          "project-graph.json"
        )
      ],
      graphVersion: beforeVersion,
      packageFingerprint: beforeFingerprint
    });
  if (historyReplay && historyReplay.expectedVersion !== beforeVersion) return failStaleHistory();
  const baseVersionDiagnostic = validateBaseVersion(beforeVersion, command);
  if (baseVersionDiagnostic) {
    return fail({
      command: options.command,
      diagnostics: [baseVersionDiagnostic],
      graphVersion: beforeVersion,
      packageFingerprint: beforeFingerprint
    });
  }

  const removedSameCanvasEdge =
    command.type === "removeCrossTaskDependency" && command.from.canvasId === command.to.canvasId
      ? crossTaskEdge(command.from, command.to)
      : undefined;
  const next = nextProjectGraphManifest(loaded.manifest, command);
  const recoveryChanges = historyReplay?.recoveryChanges;
  const edgeRestoreIndex = historyReplay?.entry.edgeRestoreIndex;
  if (
    historyReplay?.direction === "redo" &&
    edgeRestoreIndex !== undefined &&
    edgeRestoreIndex !== next.edgeRestoreIndex
  ) {
    return failStaleHistory();
  }
  const manifest =
    next.changed && historyReplay?.direction === "undo"
      ? previousProjectGraphManifest(
          loaded.manifest,
          command,
          historyReplay.targetVersion,
          edgeRestoreIndex
        )
      : next.manifest;
  if (!manifest) return failStaleHistory();
  const afterVersion = next.changed ? projectGraphVersion(manifest) : beforeVersion;
  if (historyReplay && afterVersion !== historyReplay.targetVersion) return failStaleHistory();

  if (!next.changed) {
    if (
      recoveryChanges ||
      edgeRestoreIndex !== undefined ||
      (historyReplay && removedSameCanvasEdge)
    ) {
      return failStaleHistory();
    }
    if (removedSameCanvasEdge) {
      const store =
        existingStore ??
        (await dependencies.createIndexStore({
          projectRoot,
          indexPath: options.indexPath
        }));
      await store.log.settleProjectGraphCleanup({ mode: "legacy-only" });
    }
    return {
      ok: true,
      workspaceRef: projectRoot,
      graphVersion: beforeVersion,
      packageFingerprint: beforeFingerprint,
      command: options.command,
      inverse: inverseForProjectGraphCommand(command),
      affected: emptyAffectedRefs(),
      changedPaths: [],
      diagnostics: []
    };
  }

  const compiled = await compileProjectGraph({
    workspace: loaded.workspace,
    manifest,
    source: "project_graph",
    diagnostics: []
  });
  if (
    compiled.diagnostics.errors.length > 0 &&
    (!removedSameCanvasEdge ||
      !(await canRemoveLegacyCrossTaskDependency(removedSameCanvasEdge, loaded, compiled)))
  ) {
    return fail({
      command: options.command,
      diagnostics: compiled.diagnostics.errors,
      graphVersion: beforeVersion,
      packageFingerprint: beforeFingerprint
    });
  }

  const store =
    existingStore ??
    (await dependencies.createIndexStore({ projectRoot, indexPath: options.indexPath }));
  if (historyReplay) {
    const { entry, direction, cursorId } = historyReplay;
    const staged = await store.log.stageProjectGraphCleanup({
      graphVersionAfter: afterVersion,
      replay: { graphVersionBefore: beforeVersion, cursorId, operationId: entry.id },
      changes: recoveryChanges ?? [
        {
          id: entry.id,
          graphVersionBefore: entry.graphVersionBefore,
          graphVersionAfter: entry.graphVersionAfter,
          undoneAt: entry.undoneAt,
          replacement: {
            graphVersionBefore: entry.graphVersionBefore,
            graphVersionAfter: entry.graphVersionAfter,
            command: entry.command,
            replayDirection: direction
          }
        }
      ]
    });
    if (!staged) return pendingProjectGraphReplayConflict(command, beforeVersion);
  } else {
    const settled = await store.log.settleProjectGraphCleanup();
    if (settled?.kind === "conflict")
      return pendingProjectGraphReplayConflict(
        command,
        settled.graphVersion,
        settled.canvas ? "canvas-replay" : "replay"
      );
  }
  if (!historyReplay && removedSameCanvasEdge) {
    const changes = await prepareProjectGraphHistoryCleanup(
      store.log,
      projectRoot,
      loaded.manifest,
      removedSameCanvasEdge
    );
    if (changes.length > 0) {
      const staged = await store.log.stageProjectGraphCleanup({
        graphVersionAfter: afterVersion,
        changes
      });
      if (!staged) return pendingProjectGraphReplayConflict(command, beforeVersion);
    }
  }
  const result = appliedProjectGraphCommand(projectRoot, command, afterVersion);
  const newEdit = recordOperation && !historyReplay && !removedSameCanvasEdge;
  if (newEdit) {
    const staged = await store.log.stageProjectGraphEdit({
      sourceBefore: loaded.source,
      workspaceRef: projectRoot,
      graphVersionBefore: beforeVersion,
      graphVersionAfter: afterVersion,
      command,
      inverse: result.inverse,
      affected: result.affected,
      edgeRestoreIndex: next.edgeRestoreIndex
    });
    if (!staged) return pendingProjectGraphReplayConflict(command, beforeVersion, "edit");
  }
  await writeProjectGraph(loaded.workspace, manifest);
  if (historyReplay) {
    const settled = await store.log.settleProjectGraphCleanup({
      mode: "acknowledge",
      direction: historyReplay.direction
    });
    if (settled?.kind !== "replayed" || settled.operationId !== historyReplay.entry.id) {
      return pendingProjectGraphReplayConflict(command, settled?.graphVersion ?? afterVersion);
    }
    result.operationId = settled.operationId;
    return result;
  }
  if (newEdit) {
    const recorded = await store.log.settleProjectGraphEdit({ command });
    if (recorded?.kind !== "recorded") {
      return pendingProjectGraphReplayConflict(
        command,
        recorded?.graphVersion ?? afterVersion,
        "edit"
      );
    }
    result.operationId = recorded.operationId;
    return result;
  }
  if (removedSameCanvasEdge) await store.log.settleProjectGraphCleanup();
  await store.clearProjectionVersions();
  return result;
}
