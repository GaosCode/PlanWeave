import { manifestFromHistory } from "../../graph/manifestFileRepresentation.js";
import { historyDatabasePath } from "./legacyLayoutSearch.js";
import { legacyFieldEditSource, legacyPartialFieldTarget } from "../legacyFieldManifestVersion.js";
import { appendOperationOnCurrentBranch, promptHistoryToCoalesce } from "./promptHistoryAppend.js";
import {
  canvasFieldEdit,
  matchesPromptRetryBase,
  writtenPromptPaths
} from "../canvasPromptEdit.js";
import { commandForReplay, type PlanGraphCommand } from "../commands.js";
import { normalizeTaskFields, normalizeBlockFields } from "../../graph/fieldEditMutation.js";
import { loadProjectGraphForWorkspace } from "../../projectGraph/loadProjectGraph.js";
import type { ProjectGraphSource } from "../../projectGraph/types.js";
import type { ProjectWorkspace } from "../../types.js";
import {
  canvasFieldRestoration,
  isCanvasGraphEditCommand,
  verifiedCanvasEditInverse,
  restoreCanvasFieldEdit
} from "../canvasGraphEdit.js";
import { parsePlanGraphCommand, parsePlanGraphCommandArrayOrSingle } from "../commandSchema.js";
import { stableJson } from "../hash.js";
import type { LoadedPlanGraphPackage } from "../packageRepository.js";
import type {
  ProjectGraphEdit,
  ProjectGraphEditRecovery,
  ProjectGraphEditSettlement,
  RecordedCanvasGraphEdit
} from "../ports.js";
import {
  inverseForProjectGraphCommand,
  isProjectGraphCommand,
  projectGraphVersion
} from "../projectGraphTransition.js";
import { jsonString, nullableStringColumn, stringColumn } from "./columns.js";
import { canvasContentVersion, finishPartialFieldWrite } from "./canvasPartialFieldWrite.js";
import { loadCanvasHistoryTarget } from "./canvasHistoryTarget.js";
import type { SqliteDatabase } from "./connection.js";
import { writeChangedPromptIndex, writeGraphIndex } from "./graphRows.js";
import {
  discardReplayAcknowledgement,
  encodeOperationLogEntry,
  operationHistoryTransaction,
  pendingProjectGraphEdit,
  requireOperationHistoryChanges
} from "./operationHistoryWrite.js";
import {
  activeHistory,
  parseAffected,
  redoOrder,
  sameWorkspaceRef,
  undoOrder
} from "./operationLogRows.js";
import { clearProjectionVersions } from "./projectionRows.js";
import { parseReplayCanvasWorkspace } from "./workspaceRef.js";

export const pendingProjectGraphEditConflict =
  "Project graph or operation history diverged from an interrupted project graph edit, or that edit must be recovered first.";

type EditTarget = {
  workspace: ProjectWorkspace;
  source: ProjectGraphSource | "canvas_package";
  graphVersion: string;
  canvas?: LoadedPlanGraphPackage;
};

function identity(workspace: ProjectWorkspace): string {
  return jsonString([workspace.id, workspace.projectCreatedAt, workspace.projectFile]);
}

function cursorState(db: SqliteDatabase, root: string): string {
  const select = (order: string) =>
    db
      .prepare(`SELECT id, graph_version_before, graph_version_after,
      undone_at, workspace_ref_json, command_json, inverse_json, CAST(project_edge_restore_index AS TEXT) AS edge_index
      FROM operation_log WHERE ${activeHistory} AND ${order} LIMIT 1`)
      .get(root) ?? null;
  return jsonString([select(undoOrder), select(redoOrder)]);
}

function deleteIntent(db: SqliteDatabase, root: string): void {
  const deleted = db
    .prepare("DELETE FROM pending_project_graph_edit WHERE project_root = ?")
    .run(root);
  requireOperationHistoryChanges(deleted, 1, "clear the PlanGraph project edit intent");
}

function commandKey(command: ProjectGraphEdit["command"]): string {
  return stableJson(JSON.parse(jsonString(command)));
}

export function normalizedEditCommand(
  command: ProjectGraphEdit["command"]
): ProjectGraphEdit["command"] {
  if (command.type === "updateTaskFields")
    return { ...command, fields: { ...command.fields, ...normalizeTaskFields(command.fields) } };
  if (command.type === "updateBlockFields")
    return { ...command, fields: { ...command.fields, ...normalizeBlockFields(command.fields) } };
  return command;
}

function matchesEditRetry(
  command: ProjectGraphEdit["command"],
  retry: ProjectGraphEdit["command"],
  sourceVersion: string,
  targetVersion: string | undefined,
  inverse?: PlanGraphCommand | PlanGraphCommand[],
  partialVersion?: string
): boolean {
  const forward = canvasFieldEdit(normalizedEditCommand(command));
  if (forward?.fields.promptMarkdown !== undefined) {
    const requested = canvasFieldEdit(normalizedEditCommand(retry));
    const back = inverse && canvasFieldRestoration(inverse)?.edit;
    if (
      !requested ||
      !back ||
      back.fields.promptMarkdown === undefined ||
      !matchesPromptRetryBase(
        forward,
        requested,
        back.fields.promptMarkdown,
        forward.fields.promptMarkdown,
        sourceVersion,
        targetVersion,
        partialVersion
      )
    )
      return false;
    return commandKey(commandForReplay(forward)) === commandKey(commandForReplay(requested));
  }
  if (command.type !== retry.type) return false;
  if (!isCanvasGraphEditCommand(command)) return commandKey(command) === commandKey(retry);
  const { baseGraphVersion: originalBase, ...recorded } = normalizedEditCommand(command);
  const { baseGraphVersion: retryBase, ...requested } = normalizedEditCommand(retry);
  if (originalBase && originalBase !== sourceVersion) return false;
  return (
    (retryBase === undefined ||
      retryBase === originalBase ||
      retryBase === sourceVersion ||
      retryBase === targetVersion) &&
    commandKey(recorded) === commandKey(requested)
  );
}

async function loadEditTarget(
  workspace: ProjectWorkspace,
  pending: Record<string, unknown>
): Promise<EditTarget | undefined> {
  if (pending.source_before === "canvas_package") {
    const loaded = await loadCanvasHistoryTarget(
      stringColumn(pending, "workspace_ref_json"),
      workspace
    );
    if (loaded)
      return {
        workspace: loaded.workspace,
        source: "canvas_package",
        graphVersion: loaded.graph.graphVersion,
        canvas: loaded
      };
    return;
  }
  const loaded = await loadProjectGraphForWorkspace(workspace);
  return {
    workspace: loaded.workspace,
    source: loaded.source,
    graphVersion: projectGraphVersion(loaded.manifest)
  };
}

export function stageProjectGraphEdit(
  db: SqliteDatabase,
  workspace: ProjectWorkspace,
  edit: ProjectGraphEdit
): boolean {
  const root = workspace.rootPath;
  const command = normalizedEditCommand(edit.command);
  const entry = encodeOperationLogEntry({ ...edit, command });
  if (edit.sourceBefore === "canvas_package") {
    parsePlanGraphCommand(JSON.parse(entry.commandJson));
    parsePlanGraphCommandArrayOrSingle(JSON.parse(entry.inverseJson));
    parseReplayCanvasWorkspace(JSON.parse(entry.workspaceRefJson));
    parseAffected(entry.affectedJson);
  }
  return operationHistoryTransaction(db, () => {
    if (
      pendingProjectGraphEdit(db, root) ||
      db
        .prepare(
          "SELECT 1 FROM pending_project_graph_history_cleanup WHERE project_root = ? LIMIT 1"
        )
        .get(root)
    )
      return false;
    const inserted = db
      .prepare(`INSERT INTO pending_project_graph_edit
      (project_root, project_identity, source_before, cursor_state, command_key, workspace_ref_json,
       graph_version_before, graph_version_after, command_json, inverse_json, affected_json, project_edge_restore_index, source_manifest_text)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        root,
        identity(workspace),
        edit.sourceBefore,
        cursorState(db, root),
        commandKey(command),
        entry.workspaceRefJson,
        entry.graphVersionBefore,
        entry.graphVersionAfter,
        entry.commandJson,
        entry.inverseJson,
        entry.affectedJson,
        entry.edgeRestoreIndex,
        entry.sourceManifestText
      );
    requireOperationHistoryChanges(inserted, 1, "stage the PlanGraph project edit");
    return true;
  });
}

export async function settleProjectGraphEdit(
  db: SqliteDatabase,
  workspace: ProjectWorkspace,
  recovery?: ProjectGraphEditRecovery
): Promise<ProjectGraphEditSettlement | undefined> {
  const root = workspace.rootPath;
  const initial = pendingProjectGraphEdit(db, root);
  if (!initial) return;
  const observe = recovery && "observeCanvas" in recovery;
  const retrySourceTaskTitle =
    recovery && "retrySourceTaskTitle" in recovery ? recovery.retrySourceTaskTitle : undefined;
  const isCanvas = initial.source_before === "canvas_package";
  if (observe && !isCanvas) return;
  const target = await loadEditTarget(workspace, initial);
  const graphVersion = target?.graphVersion ?? stringColumn(initial, "graph_version_before");
  const conflict = {
    kind: "conflict",
    graphVersion,
    canvas: isCanvas ? true : undefined
  } as const;
  if (!target) return conflict;
  let legacySource: string | undefined;
  if (
    target.canvas &&
    recovery &&
    "command" in recovery &&
    (!("canvasWorkspace" in recovery) ||
      !sameWorkspaceRef(target.workspace, recovery.canvasWorkspace) ||
      target.workspace.resultsStorageIdentity !== recovery.canvasWorkspace.resultsStorageIdentity)
  )
    return conflict;
  if (
    target.canvas &&
    recovery &&
    !observe &&
    initial.graph_version_before !== graphVersion &&
    initial.graph_version_after !== graphVersion
  ) {
    const command = parsePlanGraphCommand(JSON.parse(stringColumn(initial, "command_json")));
    const inverse = parsePlanGraphCommandArrayOrSingle(
      JSON.parse(stringColumn(initial, "inverse_json"))
    );
    const source = stringColumn(initial, "graph_version_before"),
      destination = stringColumn(initial, "graph_version_after");
    const prior = canvasFieldRestoration(inverse)?.edit;
    if (
      !isCanvasGraphEditCommand(command) ||
      initial.command_key !== commandKey(command) ||
      initial.project_edge_restore_index !== null ||
      initial.project_identity !== identity(target.workspace) ||
      (retrySourceTaskTitle !== undefined &&
        (prior?.type !== "updateTaskFields" || prior.fields.title !== retrySourceTaskTitle))
    )
      return conflict;
    const retry = "command" in recovery ? recovery.command : undefined;
    const atCurrent = retry?.baseGraphVersion === graphVersion;
    if (
      retry &&
      !matchesEditRetry(
        command,
        atCurrent ? { ...retry, baseGraphVersion: destination } : retry,
        source,
        destination,
        inverse,
        graphVersion
      )
    )
      return conflict;
    const partial =
      initial.source_manifest_text === null
        ? await legacyPartialFieldTarget(target.canvas, command, inverse, source, destination)
        : undefined;
    if (!partial && initial.source_manifest_text === null)
      legacySource = await legacyFieldEditSource(
        target.canvas,
        command,
        inverse,
        source,
        destination,
        historyDatabasePath(db)
      );
    if (!legacySource) {
      if (retry && !matchesEditRetry(command, retry, source, destination, inverse, graphVersion))
        return conflict;
      if (partial && partial.graphVersion !== destination) {
        const migrated = operationHistoryTransaction(db, () => {
          if (
            stableJson(pendingProjectGraphEdit(db, root)) !== stableJson(initial) ||
            initial.cursor_state !== cursorState(db, root)
          )
            return false;
          return (
            db
              .prepare(
                "UPDATE pending_project_graph_edit SET graph_version_after=?,source_manifest_text=? WHERE project_root=?"
              )
              .run(partial.graphVersion, partial.text, root).changes === 1
          );
        });
        return migrated ? settleProjectGraphEdit(db, workspace, recovery) : conflict;
      }
      const completed = await finishPartialFieldWrite(
        db,
        target.workspace,
        {
          binding: stringColumn(initial, "workspace_ref_json"),
          command,
          inverse,
          sourceManifestText: nullableStringColumn(initial, "source_manifest_text") ?? undefined,
          direction: "edit",
          source,
          target: destination
        },
        () =>
          stableJson(pendingProjectGraphEdit(db, root)) === stableJson(initial) &&
          initial.cursor_state === cursorState(db, root)
      );
      return completed ? settleProjectGraphEdit(db, workspace, recovery) : conflict;
    }
  }
  const settling =
    !observe &&
    recovery &&
    (initial.graph_version_after === graphVersion || legacySource !== undefined) &&
    initial.graph_version_before !== graphVersion;
  const command =
    settling && parsePlanGraphCommand(JSON.parse(stringColumn(initial, "command_json")));
  const edit = command && canvasFieldEdit(command);
  const prompt = edit && edit.fields.promptMarkdown !== undefined ? edit : undefined;
  const promptPaths =
    prompt && target.canvas ? await writtenPromptPaths(target.canvas, prompt) : [];
  let sourceManifestText = nullableStringColumn(initial, "source_manifest_text") ?? undefined;
  if (
    prompt &&
    target.canvas &&
    sourceManifestText === undefined &&
    graphVersion === initial.graph_version_after &&
    target.canvas.manifest.nodes.some((task) =>
      task.blocks.some(
        (block) =>
          block.type === "implementation" &&
          Object.hasOwn(block, "parallel") &&
          block.parallel === undefined
      )
    )
  ) {
    const inverse = parsePlanGraphCommandArrayOrSingle(
      JSON.parse(stringColumn(initial, "inverse_json"))
    );
    const retained = await legacyPartialFieldTarget(
      target.canvas,
      prompt,
      inverse,
      stringColumn(initial, "graph_version_before"),
      graphVersion
    );
    sourceManifestText = retained?.text;
  }
  const latest = prompt
    ? await promptHistoryToCoalesce(
        db,
        target.workspace,
        prompt,
        target.workspace,
        stringColumn(initial, "graph_version_before")
      )
    : undefined;
  return operationHistoryTransaction(db, () => {
    const pending = pendingProjectGraphEdit(db, root);
    if (!pending) return;
    if (
      pending.source_before !== initial.source_before ||
      pending.command_json !== initial.command_json ||
      pending.source_manifest_text !== initial.source_manifest_text ||
      pending.cursor_state !== initial.cursor_state ||
      pending.graph_version_before !== initial.graph_version_before ||
      pending.graph_version_after !== initial.graph_version_after ||
      pending.workspace_ref_json !== initial.workspace_ref_json ||
      pending.project_identity !== identity(target.workspace) ||
      pending.cursor_state !== cursorState(db, root)
    )
      return conflict;
    const atSource =
      pending.source_before === target.source && pending.graph_version_before === graphVersion;
    const atTarget =
      (target.source === "project_graph" || isCanvas) &&
      (pending.graph_version_after === graphVersion || legacySource !== undefined);
    if (observe) return atSource || atTarget ? { kind: "observed", graphVersion } : conflict;
    if (atSource) {
      if (retrySourceTaskTitle !== undefined) return conflict;
      if (isCanvas && recovery && "command" in recovery) {
        const original = parsePlanGraphCommand(JSON.parse(stringColumn(pending, "command_json")));
        if (isCanvasGraphEditCommand(original) && canvasFieldEdit(original)) {
          const inverse = parsePlanGraphCommandArrayOrSingle(
            JSON.parse(stringColumn(pending, "inverse_json"))
          );
          if (
            pending.command_key !== commandKey(original) ||
            !matchesEditRetry(original, recovery.command, graphVersion, undefined, inverse)
          )
            return conflict;
        }
      }
      deleteIntent(db, root);
      return;
    }
    if (!atTarget || !recovery || !command) return conflict;

    const commandJson = stringColumn(pending, "command_json");
    const inverseJson = stringColumn(pending, "inverse_json");
    const inverseCommand = target.canvas
      ? parsePlanGraphCommandArrayOrSingle(JSON.parse(inverseJson))
      : undefined;
    const affectedJson = stringColumn(pending, "affected_json");
    const sourceVersion = legacySource ?? stringColumn(pending, "graph_version_before");
    const edgeRestoreIndex = pending.project_edge_restore_index;
    if (!isProjectGraphCommand(command) && !isCanvasGraphEditCommand(command)) return conflict;
    const restoration = inverseCommand && canvasFieldRestoration(inverseCommand);
    let partialVersion: string | undefined;
    if (
      prompt &&
      restoration &&
      target.canvas &&
      "command" in recovery &&
      recovery.command.baseGraphVersion &&
      ![sourceVersion, graphVersion].includes(recovery.command.baseGraphVersion)
    ) {
      const restored = restoreCanvasFieldEdit(
        target.canvas.manifest,
        restoration.edit,
        restoration.overrides
      ).nextManifest;
      const source = manifestFromHistory(restored, sourceManifestText);
      if (source) partialVersion = canvasContentVersion(source, target.canvas.promptMarkdownByPath);
    }
    if (
      pending.command_key !== commandKey(command) ||
      ("command" in recovery &&
        !legacySource &&
        !matchesEditRetry(
          command,
          recovery.command,
          sourceVersion,
          graphVersion,
          inverseCommand,
          partialVersion
        ))
    )
      return conflict;
    let canvasReceipt: RecordedCanvasGraphEdit["canvas"] | undefined;
    if (target.canvas) {
      if (!isCanvasGraphEditCommand(command) || !inverseCommand || edgeRestoreIndex !== null)
        return conflict;
      const inverse = verifiedCanvasEditInverse(
        command,
        inverseCommand,
        target.canvas,
        sourceVersion,
        promptPaths,
        sourceManifestText
      );
      if (!inverse) return conflict;
      if (
        retrySourceTaskTitle !== undefined &&
        (restoration?.edit.type !== "updateTaskFields" ||
          restoration.edit.fields.title !== retrySourceTaskTitle)
      )
        return conflict;
      canvasReceipt = {
        workspace: target.workspace,
        command,
        inverse,
        packageFingerprint: target.canvas.graph.packageFingerprint,
        affected: parseAffected(affectedJson)
      };
    } else if (
      !isProjectGraphCommand(command) ||
      stableJson(JSON.parse(inverseJson)) !== stableJson(inverseForProjectGraphCommand(command)) ||
      (edgeRestoreIndex !== null &&
        (typeof edgeRestoreIndex !== "number" ||
          !Number.isSafeInteger(edgeRestoreIndex) ||
          edgeRestoreIndex < 0))
    )
      return conflict;
    const operationId = appendOperationOnCurrentBranch(
      db,
      root,
      {
        workspaceRefJson: stringColumn(pending, "workspace_ref_json"),
        graphVersionBefore: sourceVersion,
        graphVersionAfter: graphVersion,
        commandJson,
        inverseJson,
        affectedJson,
        sourceManifestText: sourceManifestText ?? null,
        edgeRestoreIndex
      },
      latest
    );
    discardReplayAcknowledgement(db, root);
    if (target.canvas && canvasReceipt) {
      writeCanvasEditIndex(
        db,
        target.canvas,
        sourceVersion,
        promptPaths,
        canvasReceipt.affected.packageFiles
      );
    }
    clearProjectionVersions(db, target.workspace.workspaceRoot);
    deleteIntent(db, root);
    const recorded = { kind: "recorded", graphVersion, operationId } as const;
    return canvasReceipt ? { ...recorded, canvas: canvasReceipt } : recorded;
  });
}

export function writeCanvasEditIndex(
  db: SqliteDatabase,
  target: LoadedPlanGraphPackage,
  sourceVersion: string,
  promptPaths: string[],
  packageFiles: string[]
) {
  const key = target.workspace.workspaceRoot;
  if (
    promptPaths.length &&
    !packageFiles.includes("manifest.json") &&
    db.prepare("SELECT graph_version FROM graph_meta WHERE project_root = ?").get(key)
      ?.graph_version === sourceVersion
  ) {
    writeChangedPromptIndex(db, key, target.graph, promptPaths);
  } else {
    writeGraphIndex(db, key, target.graph);
  }
}
