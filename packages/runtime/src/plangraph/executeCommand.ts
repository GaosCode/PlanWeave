import type { DesktopLayoutIntent } from "../desktop/types/desktopLayoutSchema.js";
import { prepareLayoutCommand } from "./layoutPublication.js";
import type { ProjectIdentity } from "../projectInstance.js";
import { canvasFieldEdit, canvasEditTargetPrompts } from "./canvasPromptEdit.js";
import { withLegacyLayoutWork } from "./sqlite/legacyLayoutSearch.js";
import { legacyCommittedFieldSource } from "./legacyFieldManifestVersion.js";
import { packageFilePath } from "./packageRepository.js";
import type { CanvasCursor } from "./sqlite/canvasPublication.js";
import { captureRemovedPromptLinks, preparePromptLinkMutation } from "./promptLinkHistory.js";
import { assertCurrentCanvasWorkspace } from "../package/assertCurrentCanvasWorkspace.js";
import { withPackageFileConsistency } from "../package/packageFileConsistency.js";
import { resolvePackageWorkspace } from "../package/loadPackage.js";
import type { PlanPackageGraphMutation } from "../graph/mutation.js";
import { preparePromptReferenceSideEffects } from "../graph/promptRemoval.js";
import { assertCurrentProjectWorkspace } from "../project.js";
import { optionalStat } from "../fs/optionalFile.js";
import { withProjectMutationLock } from "../fs/withProjectMutationLock.js";
import { dirname } from "node:path";
import { ZodError } from "zod";
import { defaultPlanGraphCommandDependencies } from "./adapters.js";
import {
  appliedCanvasEdit,
  canvasFieldRestoration,
  isCanvasGraphEditCommand,
  isCanvasGraphEditPair,
  restoreCanvasFieldEdit,
  stageCanvasGraphEdit
} from "./canvasGraphEdit.js";
import {
  matchesCanvasReplayTarget,
  recoverLegacyCanvasReconnectOrder,
  stageCanvasReplay,
  type CanvasReplayRecovery,
  type CanvasHistoryReplay
} from "./canvasDependencyReplay.js";
import {
  parsePlanGraphCommand,
  PlanGraphOperationLogParseError,
  planGraphCommandIssueSummary
} from "./commandSchema.js";
import { handlerForCommand, type PlanGraphCommandHandler } from "./commandHandlers/index.js";
import { dependencyCommandHandler } from "./commandHandlers/dependencyCommands.js";
import {
  diagnostic,
  isPlanGraphCommandDiagnostic,
  taskFromManifest
} from "./commandHandlers/types.js";
import {
  reviewPipelinePromptSideEffects,
  reviewPipelineSnapshotCommand,
  prepareReviewPipelineInverse,
  prepareReviewPipelineMutation
} from "./reviewPipelinePromptWrites.js";
import { defaultPlanGraphIndexPath } from "./sqlite/indexPath.js";
import {
  appliedProjectGraphCommand,
  executeProjectGraphCommand,
  pendingProjectGraphReplayConflict,
  type ProjectGraphHistoryReplay
} from "./projectGraphCommand.js";
import {
  prepareProjectGraphHistoryRecovery,
  sameCanvasHistoryEdge
} from "./projectGraphHistory.js";
import { isProjectGraphCommand, projectGraphVersion } from "./projectGraphTransition.js";
import { loadProjectGraphForWorkspace } from "../projectGraph/index.js";
import type { PackageWorkspaceRef, PlanPackageManifest, ProjectWorkspace } from "../types.js";
import type {
  AppliedPlanGraphCommand,
  PlanGraphAffectedRefs,
  PlanGraphCommand,
  PlanGraphCommandDiagnostic,
  PlanGraphCommandResult
} from "./commands.js";
import { commandForReplay, emptyAffectedRefs } from "./commands.js";
import type { LoadedPlanGraphPackage } from "./packageRepository.js";
import type {
  PlanGraphCommandDependencies,
  PlanGraphOperationLog,
  PlanGraphOperationLogEntry,
  ProjectGraphHistorySettlement
} from "./ports.js";

export type ExecutePlanGraphCommandOptions = {
  projectRoot: PackageWorkspaceRef;
  command: PlanGraphCommand;
  baseTaskTitle?: string;
  layoutIntent?: DesktopLayoutIntent;
  indexPath?: string;
  recordOperation?: boolean;
  dependencies?: Partial<PlanGraphCommandDependencies>;
};

export type PlanGraphHistoryOptions = {
  expectedIdentity?: ProjectIdentity;
  projectRoot: PackageWorkspaceRef;
  indexPath?: string;
  dependencies?: Partial<PlanGraphCommandDependencies>;
};

type ResolvedPlanGraphCommandDependencies = PlanGraphCommandDependencies;

function invalidCanvasHistoryPayload(error: unknown): PlanGraphCommandDiagnostic {
  if (!(error instanceof ZodError)) throw error;
  return diagnostic(
    "command_validation_failed",
    planGraphCommandIssueSummary(error),
    "operation_log"
  );
}

function canvasReplayTargetMismatch(): PlanGraphCommandDiagnostic {
  return diagnostic(
    "graph_version_conflict",
    "Canvas replay would not produce the recorded target version.",
    "manifest.json"
  );
}

async function withCommandProjectLock(
  projectRoot: PackageWorkspaceRef,
  apply: (workspace: ProjectWorkspace) => Promise<PlanGraphCommandResult>,
  expectedIdentity?: ProjectIdentity
): Promise<PlanGraphCommandResult> {
  const workspace = await resolvePackageWorkspace(projectRoot);
  return withLegacyLayoutWork((validate) =>
    withProjectMutationLock(dirname(workspace.projectFile), async () => {
      const rejected = await validate?.();
      if (rejected) return rejected;
      await assertCurrentProjectWorkspace(workspace, expectedIdentity);
      return apply(workspace);
    })
  );
}

async function assertCanvasCommandWorkspace(projectRoot: PackageWorkspaceRef): Promise<void> {
  const workspace = await resolvePackageWorkspace(projectRoot);
  await withPackageFileConsistency(
    [workspace.packageDir, workspace.stateFile, workspace.resultsDir],
    () => assertCurrentCanvasWorkspace(workspace)
  );
}

function historyCommandInvalid(error: PlanGraphOperationLogParseError): PlanGraphCommandResult {
  return fail({
    command: { type: "updateLayout", layoutScope: "desktop", layout: null },
    diagnostics: [
      diagnostic(
        "history_command_invalid",
        `Invalid operation_log ${error.fieldName} for operation ${error.operationId}: ${error.issueSummary}.`,
        `operation_log.${error.operationId}.${error.fieldName}`
      )
    ]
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

function commandPromptHash(
  loaded: LoadedPlanGraphPackage,
  command: PlanGraphCommand
): string | undefined {
  if (
    command.type === "updateTaskPrompt" ||
    (command.type === "updateTaskFields" && command.fields.promptMarkdown !== undefined)
  ) {
    return loaded.graph.tasks.get(command.taskId)?.promptRef.contentHash;
  }
  if (
    command.type === "updateBlockPrompt" ||
    (command.type === "updateBlockFields" && command.fields.promptMarkdown !== undefined)
  ) {
    return loaded.graph.blocks.get(command.blockRef)?.promptRef.contentHash;
  }
  return undefined;
}

function commandBasePromptHash(command: PlanGraphCommand): string | undefined {
  if (command.type === "updateTaskPrompt" || command.type === "updateBlockPrompt") {
    return command.basePromptHash;
  }
  if (command.type === "updateTaskFields" || command.type === "updateBlockFields") {
    return command.fields.basePromptHash;
  }
  return undefined;
}

function commandPromptTarget(command: PlanGraphCommand): string | null {
  if (
    command.type === "updateTaskPrompt" ||
    (command.type === "updateTaskFields" && command.fields.promptMarkdown !== undefined)
  ) {
    return command.taskId;
  }
  if (
    command.type === "updateBlockPrompt" ||
    (command.type === "updateBlockFields" && command.fields.promptMarkdown !== undefined)
  ) {
    return command.blockRef;
  }
  return null;
}

function validateBaseVersion(
  loaded: LoadedPlanGraphPackage,
  command: PlanGraphCommand
): PlanGraphCommandDiagnostic | null {
  const promptTarget = commandPromptTarget(command);
  const basePromptHash = commandBasePromptHash(command);
  if (
    promptTarget &&
    basePromptHash !== undefined &&
    basePromptHash !== commandPromptHash(loaded, command)
  ) {
    return diagnostic(
      "graph_version_conflict",
      "Prompt content no longer matches the supplied base prompt hash.",
      promptTarget
    );
  }
  if (
    command.baseGraphVersion === undefined ||
    command.baseGraphVersion === loaded.graph.graphVersion
  ) {
    return null;
  }
  const writesOtherFields =
    (command.type === "updateTaskFields" || command.type === "updateBlockFields") &&
    Object.entries(command.fields).some(
      ([key, value]) => value !== undefined && key !== "promptMarkdown" && key !== "basePromptHash"
    );
  if (promptTarget && !writesOtherFields) {
    if (basePromptHash !== undefined) return null;
    return diagnostic(
      "graph_version_conflict",
      "Prompt changed after the command base graph version; refusing to overwrite newer prompt content.",
      promptTarget
    );
  }
  return diagnostic(
    "graph_version_conflict",
    "Plan graph changed after the command base graph version; re-read the graph before applying this structural command."
  );
}

function affectedRefs(
  command: PlanGraphCommand,
  mutation: PlanPackageGraphMutation,
  loaded: LoadedPlanGraphPackage,
  handler: PlanGraphCommandHandler
): PlanGraphAffectedRefs {
  const touched = handler.touchedRefs(command, loaded);
  const prompts = mutation.sideEffects.map((sideEffect) => sideEffect.packagePath);
  const manifestFiles = mutationChangesManifest(loaded, mutation) ? ["manifest.json"] : [];
  return {
    canvases: [],
    tasks: [...new Set([...mutation.affectedTasks, ...touched.tasks])],
    blocks: [...new Set(touched.blocks)],
    prompts: [...new Set(prompts)],
    packageFiles: [...new Set([...manifestFiles, ...prompts])]
  };
}

function changedPaths(
  repository: PlanGraphCommandDependencies["repository"],
  loaded: LoadedPlanGraphPackage,
  affected: PlanGraphAffectedRefs
): string[] {
  return affected.packageFiles.map((path) => repository.packageFilePath(loaded, path));
}

function mutationChangesManifest(
  loaded: LoadedPlanGraphPackage,
  mutation: PlanPackageGraphMutation
): boolean {
  return JSON.stringify(mutation.nextManifest) !== JSON.stringify(loaded.manifest);
}

function isNoopMutation(
  loaded: LoadedPlanGraphPackage,
  mutation: PlanPackageGraphMutation
): boolean {
  return mutation.sideEffects.length === 0 && !mutationChangesManifest(loaded, mutation);
}

async function indexAppliedMutation(
  store: Awaited<ReturnType<PlanGraphCommandDependencies["createIndexStore"]>>,
  affected: PlanGraphAffectedRefs
) {
  if (affected.packageFiles.includes("manifest.json")) {
    return store.rebuild();
  }
  return store.indexChangedPaths(affected.packageFiles);
}

function isDiagnostic(
  value:
    | PlanPackageGraphMutation
    | PlanGraphCommand
    | PlanGraphCommand[]
    | PlanGraphCommandDiagnostic
): value is PlanGraphCommandDiagnostic {
  return isPlanGraphCommandDiagnostic(value);
}

async function existingHistoryStoreForWrite(
  options: ExecutePlanGraphCommandOptions,
  workspace: ProjectWorkspace,
  dependencies: ResolvedPlanGraphCommandDependencies
) {
  const indexPath =
    options.indexPath ??
    defaultPlanGraphIndexPath({
      workspaceRoot: dirname(workspace.projectFile)
    });
  if (!(await optionalStat(indexPath))?.isFile()) return;
  return dependencies.createIndexStore({
    projectRoot: options.projectRoot,
    indexPath: options.indexPath
  });
}

async function executeLayoutCommand(
  options: ExecutePlanGraphCommandOptions,
  dependencies: ResolvedPlanGraphCommandDependencies,
  cursor?: CanvasCursor
): Promise<PlanGraphCommandResult> {
  const request = options.command;
  if (request.type !== "updateLayout") {
    throw new Error("executeLayoutCommand requires an updateLayout command.");
  }
  const recordOperation = options.recordOperation ?? true;
  const loaded = await dependencies.repository.load(options.projectRoot);

  const failure = (code: string, error: unknown) =>
    fail({
      command: request,
      diagnostics: [
        diagnostic(
          code,
          error instanceof Error ? error.message : String(error),
          request.layoutScope
        )
      ],
      graphVersion: loaded.graph.graphVersion,
      packageFingerprint: loaded.graph.packageFingerprint
    });
  let prepared: Awaited<ReturnType<typeof prepareLayoutCommand>>;
  try {
    prepared = await prepareLayoutCommand(
      loaded,
      request,
      options,
      dependencies.layoutStore,
      cursor
    );
  } catch (caught) {
    return failure("layout_read_failed", caught);
  }
  const { command, publication, inverse, unchanged } = prepared;
  if (unchanged && !publication?.cleanup && !(publication && cursor)) {
    return {
      ok: true,
      workspaceRef: loaded.workspace,
      graphVersion: loaded.graph.graphVersion,
      packageFingerprint: loaded.graph.packageFingerprint,
      command,
      inverse,
      affected: emptyAffectedRefs(),
      changedPaths: [],
      publishedLayout: publication?.current(),
      diagnostics: []
    };
  }
  const existingStore = await existingHistoryStoreForWrite(options, loaded.workspace, dependencies);
  const edit = await existingStore?.log.settleProjectGraphEdit();
  if (edit?.kind === "conflict" && (!edit.canvas || recordOperation))
    return pendingProjectGraphReplayConflict(
      command,
      edit.graphVersion,
      edit.canvas ? "canvas-edit" : "edit"
    );
  const settled = await existingStore?.log.settleProjectGraphCleanup();
  if (settled?.kind === "conflict")
    return pendingProjectGraphReplayConflict(
      command,
      settled.graphVersion,
      settled.canvas ? "canvas-replay" : "replay"
    );
  const affected: PlanGraphAffectedRefs = {
    ...emptyAffectedRefs(),
    packageFiles:
      command.layoutScope === "desktop" ? ["desktop/layout.json"] : ["desktop/canvases.json"]
  };
  const result: AppliedPlanGraphCommand = {
    ok: true,
    workspaceRef: loaded.workspace,
    graphVersion: loaded.graph.graphVersion,
    packageFingerprint: loaded.graph.packageFingerprint,
    command,
    inverse,
    affected,
    changedPaths: affected.packageFiles,
    diagnostics: []
  };
  try {
    if (publication) return await publication.commit(result, unchanged);
    await dependencies.layoutStore.write(options.projectRoot, command.layoutScope, command.layout);
  } catch (caught) {
    return failure("layout_write_failed", caught);
  }
  const store =
    existingStore ??
    (await dependencies.createIndexStore({
      projectRoot: options.projectRoot,
      indexPath: options.indexPath
    }));
  if (recordOperation) {
    result.operationId = await store.log.append({
      workspaceRef: loaded.workspace,
      graphVersionBefore: loaded.graph.graphVersion,
      graphVersionAfter: loaded.graph.graphVersion,
      command,
      inverse,
      affected
    });
  }
  return result;
}

export async function executePlanGraphCommand(
  options: ExecutePlanGraphCommandOptions
): Promise<PlanGraphCommandResult> {
  return withCommandProjectLock(options.projectRoot, (workspace) =>
    executePlanGraphCommandLocked({ ...options, projectRoot: workspace })
  );
}

async function executePlanGraphCommandLocked(
  options: ExecutePlanGraphCommandOptions,
  historyReplay?: CanvasHistoryReplay | "legacy-replay",
  replayCursor?: CanvasCursor
): Promise<PlanGraphCommandResult> {
  const dependencies = {
    ...defaultPlanGraphCommandDependencies,
    ...options.dependencies
  };
  if (isProjectGraphCommand(options.command)) {
    return executeProjectGraphCommand(
      {
        projectRoot: options.projectRoot,
        command: options.command,
        indexPath: options.indexPath,
        recordOperation: options.recordOperation
      },
      dependencies
    );
  }
  await assertCanvasCommandWorkspace(options.projectRoot);
  if (options.command.type === "updateLayout") {
    return executeLayoutCommand(options, dependencies, replayCursor);
  }
  const recordOperation = options.recordOperation ?? true;
  const canvasReplay = typeof historyReplay === "object" ? historyReplay : undefined;
  const replaySettlement = canvasReplay?.settlement;
  const loaded = canvasReplay?.loaded ?? (await dependencies.repository.load(options.projectRoot));
  const editRecovery =
    !historyReplay && recordOperation && isCanvasGraphEditCommand(options.command)
      ? { command: options.command, canvasWorkspace: loaded.workspace }
      : undefined;
  if (editRecovery) {
    try {
      const command = parsePlanGraphCommand(editRecovery.command);
      if (!isCanvasGraphEditCommand(command))
        throw new Error("Canvas edit changed command type during validation.");
      editRecovery.command = command;
      options = { ...options, command };
    } catch (error) {
      let rejected = invalidCanvasHistoryPayload(error);
      if (
        editRecovery.command.type === "addTaskDependency" &&
        error instanceof ZodError &&
        error.issues.every(({ path }) => path.length === 1 && path[0] === "insertIndex")
      ) {
        const issue =
          validateBaseVersion(loaded, editRecovery.command) ??
          dependencyCommandHandler.mutation(loaded, editRecovery.command);
        if (isDiagnostic(issue)) rejected = issue;
      }
      return fail({
        command: options.command,
        diagnostics: [rejected],
        graphVersion: loaded.graph.graphVersion,
        packageFingerprint: loaded.graph.packageFingerprint
      });
    }
  }
  const titleCommand =
    options.baseTaskTitle !== undefined && options.command.type === "updateTaskFields"
      ? options.command
      : undefined;
  const currentTitle =
    titleCommand && taskFromManifest(loaded.manifest, titleCommand.taskId)?.title;
  const staleTitle = currentTitle !== undefined && currentTitle !== options.baseTaskTitle;
  const rejectStaleTitle = () =>
    fail({
      command: options.command,
      diagnostics: [
        diagnostic(
          "graph_version_conflict",
          "The task title changed since editing began.",
          titleCommand?.taskId
        )
      ],
      graphVersion: loaded.graph.graphVersion,
      packageFingerprint: loaded.graph.packageFingerprint
    });
  if (staleTitle && (!editRecovery || titleCommand?.fields.title !== currentTitle))
    return rejectStaleTitle();
  const priorEditStore =
    editRecovery && (await existingHistoryStoreForWrite(options, loaded.workspace, dependencies));
  if (editRecovery && priorEditStore) {
    const pending = await priorEditStore.log.settleProjectGraphEdit({
      ...editRecovery,
      retrySourceTaskTitle: staleTitle ? options.baseTaskTitle : undefined
    });
    if (pending?.kind === "conflict")
      return pendingProjectGraphReplayConflict(
        options.command,
        pending.graphVersion,
        pending.canvas ? "canvas-edit" : "edit"
      );
    if (pending?.kind === "recorded" && pending.canvas) return appliedCanvasEdit(pending);
  }
  if (staleTitle) return rejectStaleTitle();
  const handler = handlerForCommand(options.command);
  if (!handler) {
    return fail({
      command: options.command,
      diagnostics: [
        diagnostic(
          "command_not_handled",
          `PlanGraph command '${options.command.type}' is not handled.`
        )
      ],
      graphVersion: loaded.graph.graphVersion,
      packageFingerprint: loaded.graph.packageFingerprint
    });
  }
  let inverse = handler.inverse(loaded, options.command);
  if (isDiagnostic(inverse)) {
    return fail({
      command: options.command,
      diagnostics: [inverse],
      graphVersion: loaded.graph.graphVersion,
      packageFingerprint: loaded.graph.packageFingerprint
    });
  }
  const baseVersionDiagnostic = validateBaseVersion(loaded, options.command);
  if (baseVersionDiagnostic) {
    return fail({
      command: options.command,
      diagnostics: [baseVersionDiagnostic],
      graphVersion: loaded.graph.graphVersion,
      packageFingerprint: loaded.graph.packageFingerprint
    });
  }
  const fields = canvasFieldEdit(options.command);
  let mutation: ReturnType<PlanGraphCommandHandler["mutation"]>;
  try {
    mutation =
      canvasReplay?.direction === "undo" && fields
        ? restoreCanvasFieldEdit(loaded.manifest, fields, canvasReplay.blockExecutorRestores)
        : handler.mutation(loaded, options.command);
    if (!isDiagnostic(mutation) && options.command.type === "updateReviewPipeline") {
      mutation = await prepareReviewPipelineMutation(
        options.command,
        mutation,
        loaded.workspace.packageDir
      );
    }
    if (!isDiagnostic(mutation)) {
      mutation = await preparePromptLinkMutation(
        options.command,
        loaded.workspace.packageDir,
        mutation
      );
      inverse = await captureRemovedPromptLinks(
        inverse,
        loaded.workspace.packageDir,
        await preparePromptReferenceSideEffects(loaded.workspace.packageDir, mutation)
      );
    }
    if (
      !isDiagnostic(mutation) &&
      !Array.isArray(inverse) &&
      inverse.type === "updateReviewPipeline"
    ) {
      inverse = await prepareReviewPipelineInverse(
        inverse,
        loaded.workspace.packageDir,
        await preparePromptReferenceSideEffects(loaded.workspace.packageDir, mutation)
      );
    }
  } catch (caught) {
    return fail({
      command: options.command,
      diagnostics: [
        diagnostic(
          "command_validation_failed",
          caught instanceof Error ? caught.message : String(caught)
        )
      ],
      graphVersion: loaded.graph.graphVersion,
      packageFingerprint: loaded.graph.packageFingerprint
    });
  }
  if (isDiagnostic(mutation)) {
    return fail({
      command: options.command,
      diagnostics: [mutation],
      graphVersion: loaded.graph.graphVersion,
      packageFingerprint: loaded.graph.packageFingerprint
    });
  }
  if (
    isNoopMutation(loaded, mutation) ||
    (fields?.fields.promptMarkdown !== undefined &&
      !Array.isArray(inverse) &&
      !mutationChangesManifest(loaded, mutation) &&
      fields.fields.promptMarkdown === canvasFieldEdit(inverse)?.fields.promptMarkdown)
  ) {
    if (canvasReplay && loaded.graph.graphVersion !== canvasReplay.targetVersion) {
      return fail({
        command: options.command,
        diagnostics: [canvasReplayTargetMismatch()],
        graphVersion: loaded.graph.graphVersion,
        packageFingerprint: loaded.graph.packageFingerprint
      });
    }
    if (canvasReplay && replaySettlement?.recovery) {
      if (!(await stageCanvasReplay(canvasReplay, replaySettlement))) {
        return pendingProjectGraphReplayConflict(
          options.command,
          loaded.graph.graphVersion,
          "canvas-replay"
        );
      }
      return settleCanvasReplay(options.command, canvasReplay, replaySettlement);
    }
    return {
      ok: true,
      workspaceRef: loaded.workspace,
      graphVersion: loaded.graph.graphVersion,
      packageFingerprint: loaded.graph.packageFingerprint,
      command: options.command,
      inverse,
      affected: emptyAffectedRefs(),
      changedPaths: [],
      diagnostics: []
    };
  }
  if (canvasReplay && options.command.type === "reconnectTaskDependency")
    mutation = recoverLegacyCanvasReconnectOrder(canvasReplay, options.command, mutation);

  const existingStore = replaySettlement
    ? undefined
    : editRecovery
      ? priorEditStore
      : await existingHistoryStoreForWrite(options, loaded.workspace, dependencies);
  const edit = editRecovery ? undefined : await existingStore?.log.settleProjectGraphEdit();
  if (edit?.kind === "conflict")
    return pendingProjectGraphReplayConflict(
      options.command,
      edit.graphVersion,
      edit.canvas ? "canvas-edit" : "edit"
    );
  const settled = await existingStore?.log.settleProjectGraphCleanup();
  if (settled?.kind === "conflict")
    return pendingProjectGraphReplayConflict(
      options.command,
      settled.graphVersion,
      settled.canvas ? "canvas-replay" : "replay"
    );
  const affected = affectedRefs(options.command, mutation, loaded, handler);
  const editLog =
    editRecovery &&
    (
      existingStore ??
      (await dependencies.createIndexStore({
        projectRoot: options.projectRoot,
        indexPath: options.indexPath
      }))
    ).log;
  const stage = canvasReplay
    ? async (manifest: PlanPackageManifest) => {
        const { promptMarkdownByPath } = await canvasEditTargetPrompts(loaded, options.command);
        if (!matchesCanvasReplayTarget(canvasReplay, manifest, promptMarkdownByPath))
          return canvasReplayTargetMismatch();
        return replaySettlement ? stageCanvasReplay(canvasReplay, replaySettlement) : true;
      }
    : editRecovery && editLog
      ? async (manifest: PlanPackageManifest, sourceText?: string) => {
          try {
            return await stageCanvasGraphEdit(
              loaded,
              editRecovery.command,
              inverse,
              affected,
              manifest,
              sourceText,
              editLog
            );
          } catch (error) {
            return invalidCanvasHistoryPayload(error);
          }
        }
      : undefined;
  const commitDiagnostics = await dependencies.repository.commit({
    projectRoot: options.projectRoot,
    mutation,
    fieldHistory:
      fields && (editRecovery || canvasReplay)
        ? {
            restoreManifestText:
              canvasReplay?.direction === "undo"
                ? replaySettlement?.entry.sourceManifestText
                : undefined
          }
        : undefined,
    history: {
      indexPath: options.indexPath,
      changesHistory: recordOperation || historyReplay !== undefined
    },
    beforeWrite:
      stage &&
      (async (manifest, sourceText) => {
        const staged = await stage(manifest, sourceText);
        if (typeof staged !== "boolean") return staged;
        if (!staged) {
          return diagnostic(
            "graph_version_conflict",
            "The canvas change no longer matches the operation history.",
            "manifest.json"
          );
        }
      })
  });
  if (commitDiagnostics.length > 0) {
    return fail({
      command: options.command,
      diagnostics: commitDiagnostics,
      graphVersion: loaded.graph.graphVersion,
      packageFingerprint: loaded.graph.packageFingerprint
    });
  }

  if (canvasReplay && replaySettlement) {
    return settleCanvasReplay(options.command, canvasReplay, replaySettlement);
  }
  if (editRecovery && editLog) {
    const recorded = await editLog.settleProjectGraphEdit(editRecovery);
    if (recorded?.kind === "recorded" && recorded.canvas) return appliedCanvasEdit(recorded);
    return pendingProjectGraphReplayConflict(
      options.command,
      recorded?.graphVersion ?? loaded.graph.graphVersion,
      "canvas-edit"
    );
  }

  const store =
    existingStore ??
    (await dependencies.createIndexStore({
      projectRoot: options.projectRoot,
      indexPath: options.indexPath
    }));
  const graph = await indexAppliedMutation(store, affected);
  const result: AppliedPlanGraphCommand = {
    ok: true,
    workspaceRef: loaded.workspace,
    graphVersion: graph.graphVersion,
    packageFingerprint: graph.packageFingerprint,
    command: options.command,
    inverse,
    affected,
    changedPaths: changedPaths(dependencies.repository, loaded, affected),
    diagnostics: []
  };
  if (recordOperation) {
    result.operationId = await store.log.append({
      workspaceRef: loaded.workspace,
      graphVersionBefore: loaded.graph.graphVersion,
      graphVersionAfter: graph.graphVersion,
      command: options.command,
      inverse,
      affected
    });
  }
  return result;
}

async function settleCanvasReplay(
  command: PlanGraphCommand,
  replay: CanvasHistoryReplay,
  settlement: NonNullable<CanvasHistoryReplay["settlement"]>
): Promise<PlanGraphCommandResult> {
  const receipt = await settlement.log.settleProjectGraphCleanup({
    mode: "acknowledge",
    direction: replay.direction
  });
  if (
    receipt?.kind !== "replayed" ||
    !receipt.canvas ||
    receipt.operationId !== settlement.entry.id
  ) {
    return pendingProjectGraphReplayConflict(
      command,
      receipt?.graphVersion ?? replay.loaded.graph.graphVersion,
      "canvas-replay"
    );
  }
  return appliedHistoryReplay(receipt);
}

function usesCanvasReplayDuringProjectHistoryCleanup(command: PlanGraphCommand): boolean {
  return command.type === "reconnectTaskDependency" || canvasFieldEdit(command) !== undefined;
}

async function applyHistoryCommand(
  options: PlanGraphHistoryOptions,
  command: PlanGraphCommand | PlanGraphCommand[],
  expectedGraphVersion: string,
  workspaceRef: PackageWorkspaceRef,
  inverseOf: PlanGraphCommand | undefined,
  projectReplay: Omit<ProjectGraphHistoryReplay, "expectedVersion" | "recoveryChanges"> & {
    recovery?: CanvasReplayRecovery;
    legacySource?: string;
  },
  log: PlanGraphOperationLog
): Promise<PlanGraphCommandResult> {
  const dependencies = {
    ...defaultPlanGraphCommandDependencies,
    ...options.dependencies
  };
  if (!Array.isArray(command) && isProjectGraphCommand(command)) {
    return executeProjectGraphCommand(
      {
        projectRoot: workspaceRef,
        command,
        indexPath: options.indexPath,
        recordOperation: false,
        historyReplay: {
          expectedVersion: expectedGraphVersion,
          ...projectReplay,
          recoveryChanges: projectReplay.recovery?.changes
        }
      },
      dependencies
    );
  }
  await assertCanvasCommandWorkspace(options.projectRoot);
  await assertCanvasCommandWorkspace(workspaceRef);
  const loaded = await dependencies.repository.load(workspaceRef);
  if (loaded.graph.graphVersion !== expectedGraphVersion) {
    return fail({
      command: Array.isArray(command)
        ? (command[0] ?? { type: "updateLayout", layoutScope: "desktop", layout: null })
        : command,
      diagnostics: [
        diagnostic(
          "graph_version_conflict",
          "Plan graph changed after this history entry was recorded; refusing to apply stale undo/redo."
        )
      ],
      graphVersion: loaded.graph.graphVersion,
      packageFingerprint: loaded.graph.packageFingerprint
    });
  }
  if (
    isCanvasGraphEditCommand(projectReplay.entry.command) &&
    (!projectReplay.recovery ||
      usesCanvasReplayDuringProjectHistoryCleanup(projectReplay.entry.command))
  ) {
    const restoration = Array.isArray(command) ? canvasFieldRestoration(command) : undefined;
    const primary = Array.isArray(command) ? restoration?.edit : command;
    if (
      !isCanvasGraphEditPair(projectReplay.entry.command, projectReplay.entry.inverse) ||
      !primary ||
      !isCanvasGraphEditCommand(primary)
    ) {
      return fail({
        command: projectReplay.entry.command,
        graphVersion: loaded.graph.graphVersion,
        packageFingerprint: loaded.graph.packageFingerprint,
        diagnostics: [
          diagnostic(
            "history_command_invalid",
            "Canvas history has an incompatible inverse command.",
            "operation_log"
          )
        ]
      });
    }
    return executePlanGraphCommandLocked(
      {
        ...options,
        projectRoot: loaded.workspace,
        command: await commandForHistoryReplay(primary, loaded.workspace.packageDir, inverseOf),
        recordOperation: false,
        dependencies
      },
      {
        direction: projectReplay.direction,
        blockExecutorRestores: restoration?.overrides,
        legacySource: projectReplay.legacySource,
        targetVersion: projectReplay.targetVersion,
        loaded,
        settlement: {
          entry: projectReplay.entry,
          log,
          recovery: projectReplay.recovery
        }
      }
    );
  }
  const commands = Array.isArray(command) ? command : [command];
  let latest: PlanGraphCommandResult | null = null;
  for (const item of commands) {
    latest = await executePlanGraphCommandLocked(
      {
        ...options,
        projectRoot: loaded.workspace,
        command: await commandForHistoryReplay(item, loaded.workspace.packageDir, inverseOf),
        recordOperation: false,
        dependencies
      },
      "legacy-replay",
      commands.length === 1 && !projectReplay.recovery ? projectReplay : undefined
    );
    if (!latest.ok) {
      return latest;
    }
  }
  if (!latest) {
    return fail({
      command: { type: "updateLayout", layoutScope: "desktop", layout: null },
      diagnostics: [diagnostic("history_empty", "No command to apply.")]
    });
  }
  return latest;
}

async function commandForHistoryReplay(
  command: PlanGraphCommand,
  packageDir: string,
  inverseOf?: PlanGraphCommand
): Promise<PlanGraphCommand> {
  const replayCommand = commandForReplay(command);
  return replayCommand.type === "updateReviewPipeline" &&
    inverseOf?.type === "updateReviewPipeline" &&
    replayCommand.taskId === inverseOf.taskId
    ? reviewPipelineSnapshotCommand(
        replayCommand,
        packageDir,
        reviewPipelinePromptSideEffects(inverseOf).filter(
          (effect) => effect.kind === "writePrompt" && !effect.preserveReferenced
        )
      )
    : replayCommand;
}

export async function undoPlanGraphCommand(
  options: PlanGraphHistoryOptions
): Promise<PlanGraphCommandResult> {
  return withCommandProjectLock(
    options.projectRoot,
    (workspace) => replayPlanGraphHistory({ ...options, projectRoot: workspace }, "undo"),
    options.expectedIdentity
  );
}

export async function redoPlanGraphCommand(
  options: PlanGraphHistoryOptions
): Promise<PlanGraphCommandResult> {
  return withCommandProjectLock(
    options.projectRoot,
    (workspace) => replayPlanGraphHistory({ ...options, projectRoot: workspace }, "redo"),
    options.expectedIdentity
  );
}

function emptyHistory(direction: "undo" | "redo"): PlanGraphCommandResult {
  return fail({
    command: { type: "updateLayout", layoutScope: "desktop", layout: null },
    diagnostics: [diagnostic("history_empty", `No command to ${direction}.`)]
  });
}

function appliedHistoryReplay(
  replay: Extract<ProjectGraphHistorySettlement, { kind: "replayed" }>
): AppliedPlanGraphCommand {
  if (!replay.canvas) {
    return {
      ...appliedProjectGraphCommand(replay.workspace, replay.command, replay.graphVersion),
      operationId: replay.operationId
    };
  }
  return {
    ok: true,
    workspaceRef: replay.workspace,
    graphVersion: replay.graphVersion,
    packageFingerprint: replay.canvas.packageFingerprint,
    command: replay.command,
    inverse: replay.canvas.inverse,
    affected: replay.canvas.contentChanged ? replay.canvas.affected : emptyAffectedRefs(),
    changedPaths: replay.canvas.contentChanged
      ? replay.canvas.affected.packageFiles.map((path) => packageFilePath(replay.workspace, path))
      : [],
    diagnostics: [],
    operationId: replay.operationId
  };
}

async function replayPlanGraphHistory(
  options: PlanGraphHistoryOptions & { projectRoot: ProjectWorkspace },
  direction: "undo" | "redo"
): Promise<PlanGraphCommandResult> {
  const dependencies = {
    ...defaultPlanGraphCommandDependencies,
    ...options.dependencies
  };
  const { log, indexPath } = await dependencies.createIndexStore(options);
  const undo = direction === "undo";
  const latest = (excludedIds?: readonly number[]) =>
    undo ? log.latestUndoable(excludedIds) : log.latestRedoable(excludedIds);
  const mark = (id: number) => (undo ? log.markUndone(id) : log.markRedone(id));
  const replay = async (entry: PlanGraphOperationLogEntry, recovery?: CanvasReplayRecovery) => {
    const apply = (legacySource?: string) =>
      applyHistoryCommand(
        options,
        undo ? entry.inverse : entry.command,
        undo ? entry.graphVersionAfter : (legacySource ?? entry.graphVersionBefore),
        entry.workspaceRef,
        undo ? entry.command : undefined,
        {
          direction,
          targetVersion: undo
            ? (legacySource ?? entry.graphVersionBefore)
            : entry.graphVersionAfter,
          legacySource,
          entry,
          cursorId: recovery?.cursorId ?? entry.id,
          recovery
        },
        log
      );

    const result = await apply();
    if (
      !result.ok &&
      !recovery?.canvasStaged &&
      canvasFieldEdit(entry.command) &&
      entry.sourceManifestText === undefined &&
      result.diagnostics.some((issue) => issue.code === "graph_version_conflict")
    ) {
      const canvas = await dependencies.repository.load(entry.workspaceRef);
      const source = await legacyCommittedFieldSource(canvas, entry, direction, indexPath);
      if (source) return apply(source);
    }
    return result;
  };

  try {
    const edit = await log.settleProjectGraphEdit({ history: true });
    if (edit?.kind === "conflict")
      return pendingProjectGraphReplayConflict(
        emptyHistory(direction).command,
        edit.graphVersion,
        edit.canvas ? "canvas-edit" : "edit"
      );
    const settled = await log.settleProjectGraphCleanup({ mode: "acknowledge", direction });
    if (settled?.kind === "conflict") {
      return pendingProjectGraphReplayConflict(
        emptyHistory(direction).command,
        settled.graphVersion,
        settled.canvas ? "canvas-replay" : "replay"
      );
    }
    if (settled?.kind === "replayed" && settled.direction === direction) {
      return appliedHistoryReplay(settled);
    }
    const entry = await latest();
    if (!entry) return emptyHistory(direction);
    const result = await replay(entry);
    if (result.ok) {
      if (result.operationId !== entry.id) await mark(entry.id);
      return result;
    }
    if (
      !isProjectGraphCommand(entry.command) ||
      !result.graphVersion ||
      (entry.edgeRestoreIndex !== undefined &&
        result.graphVersion === (undo ? entry.graphVersionAfter : entry.graphVersionBefore)) ||
      !result.diagnostics.every(
        (issue) =>
          issue.code === "graph_version_conflict" ||
          (issue.code === "project_cross_task_edge_same_canvas" &&
            sameCanvasHistoryEdge(entry.command))
      )
    ) {
      return result;
    }

    const loaded = await loadProjectGraphForWorkspace(options.projectRoot);
    if (
      loaded.source !== "project_graph" ||
      projectGraphVersion(loaded.manifest) !== result.graphVersion
    ) {
      return result;
    }
    const proof = await prepareProjectGraphHistoryRecovery(
      log,
      loaded.workspace,
      loaded.manifest,
      entry,
      direction
    );
    if (!proof) return result;
    const { changes, verifiedIds } = proof;

    const retired = changes
      .filter((change) => change.replacement === null)
      .map((change) => change.id);
    const next = retired.includes(entry.id) ? await latest(retired) : entry;
    if (next && isProjectGraphCommand(next.command) && !verifiedIds.has(next.id)) return result;
    const replacement = changes.find((change) => change.id === next?.id)?.replacement;
    const selected =
      next && replacement ? { ...next, ...replacement, edgeRestoreIndex: undefined } : next;
    const settledChanges =
      next && selected
        ? [
            ...changes.filter((change) => change.id !== next.id),
            {
              id: next.id,
              graphVersionBefore: next.graphVersionBefore,
              graphVersionAfter: next.graphVersionAfter,
              undoneAt: next.undoneAt,
              replacement: {
                graphVersionBefore: selected.graphVersionBefore,
                graphVersionAfter: selected.graphVersionAfter,
                command: selected.command,
                replayDirection: direction
              }
            }
          ]
        : changes;
    const recovery = {
      changes: settledChanges,
      projectVersion: result.graphVersion,
      cursorId: entry.id,
      canvasStaged: false
    };
    const recovered = selected ? await replay(selected, recovery) : emptyHistory(direction);
    if (selected && !recovered.ok)
      return recovery.canvasStaged || selected.command.type === "reconnectTaskDependency"
        ? recovered
        : result;
    if (
      !selected ||
      (!isProjectGraphCommand(selected.command) &&
        !usesCanvasReplayDuringProjectHistoryCleanup(selected.command))
    ) {
      const staged = await log.stageProjectGraphCleanup({
        graphVersionAfter: result.graphVersion,
        changes: settledChanges
      });
      if (!staged) return pendingProjectGraphReplayConflict(entry.command, result.graphVersion);
      await log.settleProjectGraphCleanup();
    }
    return recovered;
  } catch (error) {
    if (error instanceof PlanGraphOperationLogParseError) {
      return historyCommandInvalid(error);
    }
    throw error;
  }
}
