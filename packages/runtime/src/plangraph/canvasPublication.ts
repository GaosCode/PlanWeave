import { taskLayoutSource } from "./layoutPublication.js";
import { manifestAfterSerialization } from "../graph/manifestFileRepresentation.js";
import { assertPublicationContent, CanvasPublicationConflict } from "./canvasPublicationContent.js";
import { appliedProjectGraphCommand } from "./projectGraphCommand.js";
import {
  emptyAffectedRefs,
  type AppliedPlanGraphCommand,
  type PlanGraphCommand,
  type PlanGraphAffectedRefs,
  type PlanGraphCommandResult
} from "./commands.js";
import type { PlanGraphCommandDependencies, ProjectGraphHistorySettlement } from "./ports.js";
import {
  packageFilePath,
  loadPlanGraphPackageFromSnapshot,
  readPackagePromptMarkdown,
  type LoadedPlanGraphPackage
} from "./packageRepository.js";
import { capturePackageStorageIdentity } from "../package/packageStorageIdentity.js";
import type { PlanPackageGraphMutation } from "../graph/mutation.js";
import { compileTaskGraph } from "../graph/compileTaskGraph.js";
import { promptReferenceKey } from "../package/promptInventory.js";
import { toPackagePosixPath } from "../package/packagePosixPath.js";
import { isCanvasGraphEditCommand, verifiedCanvasEditInverse } from "./canvasGraphEdit.js";
import { canvasEditTargetPrompts, canvasFieldEdit } from "./canvasPromptEdit.js";
import { diagnostic } from "./commandHandlers/types.js";
import { prepareCanvasHistory, type CanvasCursor } from "./sqlite/canvasPublication.js";

export function appliedHistoryReplay(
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

export async function commitCanvasPublication(options: {
  loaded: LoadedPlanGraphPackage;
  command: PlanGraphCommand;
  mutation: PlanPackageGraphMutation;
  inverse: PlanGraphCommand | PlanGraphCommand[];
  affected: PlanGraphAffectedRefs;
  dependencies: PlanGraphCommandDependencies;
  cursor?: CanvasCursor;
  indexPath?: string;
}): Promise<PlanGraphCommandResult> {
  try {
    return await publishCanvas(options);
  } catch (error) {
    if (!(error instanceof CanvasPublicationConflict)) throw error;
    return {
      ok: false,
      affected: emptyAffectedRefs(),
      changedPaths: [],
      command: options.command,
      graphVersion: options.loaded.graph.graphVersion,
      packageFingerprint: options.loaded.graph.packageFingerprint,
      diagnostics: [diagnostic("graph_version_conflict", error.message, error.path)]
    };
  }
}

async function publishCanvas(
  options: Parameters<typeof commitCanvasPublication>[0]
): Promise<PlanGraphCommandResult> {
  const { loaded, mutation, affected, dependencies, cursor, indexPath } = options;
  const { workspace } = loaded;
  let { command, inverse } = options;
  const layout = await dependencies.layoutStore.taskLayout?.(
    workspace,
    command,
    loaded.manifest,
    taskLayoutSource(command, cursor),
    cursor?.entry.layoutChange
      ? { change: cursor.entry.layoutChange, direction: cursor.direction }
      : undefined
  );
  if (
    command.type === "removeTask" &&
    layout &&
    !Array.isArray(inverse) &&
    inverse.type === "restoreTask"
  ) {
    const layoutNode = layout.previousNode;
    command = { ...command, layoutNode };
    inverse = { ...inverse, snapshot: { ...inverse.snapshot, layoutNode } };
  }
  const fields = canvasFieldEdit(command);
  let result: AppliedPlanGraphCommand | undefined;
  let commit: ((publish: () => void) => void) | undefined;
  const diagnostics = await dependencies.repository.commit({
    projectRoot: workspace,
    mutation,
    fieldHistory: fields
      ? {
          restoreManifestText:
            cursor?.direction === "undo" ? cursor.entry.sourceManifestText : undefined
        }
      : undefined,
    history: {
      indexPath,
      changesHistory: true,
      layout: layout?.write,
      transaction: (publish) => {
        if (!commit) throw new Error("Canvas publication was not prepared.");
        return commit(publish);
      }
    },
    beforeWrite: async (prepared, sourceManifestText, effects) => {
      const manifest = manifestAfterSerialization(prepared);
      const { promptPaths, promptMarkdownByPath } = await canvasEditTargetPrompts(loaded, command);
      const key = (path: string) => toPackagePosixPath(promptReferenceKey(path));
      const prompts = new Map([...promptMarkdownByPath].map(([path, value]) => [key(path), value]));
      const failures = new Map(
        [...loaded.promptReadFailuresByPath].map(([path, value]) => [key(path), value])
      );
      for (const effect of effects) {
        const path = key(effect.packagePath);
        if (effect.kind === "writePrompt") prompts.set(path, effect.markdown);
        else if (effect.kind === "restorePromptLink")
          prompts.set(
            path,
            prompts.get(key(effect.targetPackagePath)) ??
              (await readPackagePromptMarkdown(workspace, effect.targetPackagePath))
          );
        failures.delete(path);
      }
      const publishedGraph = compileTaskGraph(manifest);
      const target = await loadPlanGraphPackageFromSnapshot({
        workspace,
        manifest,
        compiledGraph: publishedGraph,
        promptMarkdownByPath: prompts,
        promptDiagnosticsByPath: failures
      });
      const { graphVersion, packageFingerprint } = target.graph;
      if (
        isCanvasGraphEditCommand(command) &&
        cursor &&
        graphVersion !==
          (cursor.direction === "undo"
            ? cursor.entry.graphVersionBefore
            : cursor.entry.graphVersionAfter)
      )
        return diagnostic(
          "graph_version_conflict",
          "Canvas replay would not produce the recorded target version.",
          "manifest.json"
        );
      if (
        !cursor &&
        isCanvasGraphEditCommand(command) &&
        !verifiedCanvasEditInverse(
          command,
          inverse,
          target,
          loaded.graph.graphVersion,
          promptPaths,
          sourceManifestText
        )
      )
        return diagnostic(
          "history_inverse_mismatch",
          "The recorded edit and its inverse would not reproduce the original and changed canvas versions.",
          "manifest.json"
        );
      const workspaceRef = await capturePackageStorageIdentity(workspace);
      const entry = {
        workspaceRef,
        graphVersionBefore: loaded.graph.graphVersion,
        graphVersionAfter: graphVersion,
        command,
        inverse,
        affected,
        layoutChange: layout?.change,
        sourceManifestText
      };
      const changedPaths = affected.packageFiles.map((path) => packageFilePath(workspace, path));
      const transaction = await prepareCanvasHistory(target, entry, cursor, promptPaths, indexPath);
      commit = (publish) => {
        const operationId = transaction(() => {
          layout?.verify?.();
          assertPublicationContent(loaded, effects);
          publish();
          assertPublicationContent(target, []);
        });
        result = {
          ok: true,
          operationId,
          workspaceRef: workspace,
          graphVersion,
          packageFingerprint,
          publishedGraph,
          command,
          inverse,
          affected,
          changedPaths,
          diagnostics: []
        };
      };
    }
  });
  if (diagnostics.length)
    return {
      ok: false,
      affected: emptyAffectedRefs(),
      changedPaths: [],
      command,
      graphVersion: loaded.graph.graphVersion,
      packageFingerprint: loaded.graph.packageFingerprint,
      diagnostics
    };
  if (!result) throw new Error("Canvas history was not committed.");
  return result;
}
