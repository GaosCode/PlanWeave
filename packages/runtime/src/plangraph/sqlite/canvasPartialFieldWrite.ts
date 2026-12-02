import { renameSync } from "node:fs";
import { dirname } from "node:path";
import { manifestFromHistory } from "../../graph/manifestFileRepresentation.js";
import { writeJsonFile, writeTextFileAtomically } from "../../json.js";
import { withProjectMutationLock } from "../../fs/withProjectMutationLock.js";
import { withCanvasStorageMutation } from "../../package/withCanvasStorageMutation.js";
import { loadProjectGraphForWorkspace } from "../../projectGraph/index.js";
import { projectGraphVersion } from "../projectGraphTransition.js";
import { manifestSchema } from "../../schema/manifest.js";
import type { PlanPackageManifest, ProjectWorkspace } from "../../types.js";
import {
  applyCanvasFieldEdit,
  canvasFieldRestoration,
  isCanvasGraphEditCommand,
  isCanvasGraphEditPair,
  restoreCanvasFieldEdit,
  verifiedCanvasEditInverse
} from "../canvasGraphEdit.js";
import { canvasFieldEdit, withPromptText, writtenPromptPaths } from "../canvasPromptEdit.js";
import type { PlanGraphCommand } from "../commands.js";
import { graphVersionFromPackageFingerprint, packageFingerprintFromContent } from "../hash.js";
import { loadCanvasHistoryTarget } from "./canvasHistoryTarget.js";
import type { SqliteDatabase } from "./connection.js";
import { operationHistoryTransaction } from "./operationHistoryWrite.js";

export function canvasContentVersion(
  manifest: PlanPackageManifest,
  prompts: ReadonlyMap<string, string>
) {
  return graphVersionFromPackageFingerprint(packageFingerprintFromContent(manifest, prompts));
}

type InterruptedFieldWrite = {
  binding: string;
  command: PlanGraphCommand;
  inverse: PlanGraphCommand | PlanGraphCommand[];
  direction: "edit" | "undo" | "redo";
  source: string;
  target: string;
  projectVersion?: string;
  sourceManifestText?: string;
};

class HistoryChanged extends Error {}

export async function finishPartialFieldWrite(
  db: SqliteDatabase,
  workspace: ProjectWorkspace,
  write: InterruptedFieldWrite,
  historyMatches: () => boolean
) {
  if (
    !isCanvasGraphEditCommand(write.command) ||
    !isCanvasGraphEditPair(write.command, write.inverse)
  )
    return false;
  const { command, inverse } = write;
  const forward = canvasFieldEdit(command);
  const restoration = canvasFieldRestoration(inverse);
  const back = restoration?.edit;
  const undo = write.direction === "undo";
  const from = undo ? forward : back;
  const to = undo ? back : forward;
  if (
    !from ||
    !to ||
    from.fields.promptMarkdown === undefined ||
    to.fields.promptMarkdown === undefined ||
    from.fields.promptMarkdown === to.fields.promptMarkdown ||
    !historyMatches()
  )
    return false;
  const prior = from.fields.promptMarkdown,
    written = to.fields.promptMarkdown;
  return withProjectMutationLock(dirname(workspace.projectFile), () =>
    withCanvasStorageMutation(workspace, async () => {
      const current = await loadCanvasHistoryTarget(write.binding, workspace);
      if (
        !current ||
        current.graph.graphVersion === write.source ||
        current.graph.graphVersion === write.target
      )
        return false;
      if (write.projectVersion !== undefined) {
        const project = await loadProjectGraphForWorkspace(current.workspace);
        if (
          project.source !== "project_graph" ||
          projectGraphVersion(project.manifest) !== write.projectVersion
        )
          return false;
      }
      const paths = await writtenPromptPaths(current, to);
      if (
        !paths.length ||
        !paths.every((path) => current.promptMarkdownByPath.get(path) === written)
      )
        return false;
      const before = withPromptText(current.promptMarkdownByPath, paths, prior);
      if (canvasContentVersion(current.manifest, before) !== write.source) return false;
      const mutation = undo
        ? restoreCanvasFieldEdit(current.manifest, to, restoration?.overrides)
        : applyCanvasFieldEdit(current.manifest, to);
      const restoreText = undo ? write.sourceManifestText : undefined;
      const manifest = manifestFromHistory(
        manifestSchema.parse(mutation.nextManifest),
        restoreText
      );
      if (
        !manifest ||
        canvasContentVersion(manifest, current.promptMarkdownByPath) !== write.target ||
        !verifiedCanvasEditInverse(
          command,
          inverse,
          undo
            ? { manifest: current.manifest, promptMarkdownByPath: before }
            : { manifest, promptMarkdownByPath: current.promptMarkdownByPath },
          undo ? write.target : write.source,
          paths,
          write.sourceManifestText
        )
      )
        return false;
      try {
        const rename = async (temporary: string, destination: string) =>
          operationHistoryTransaction(db, () => {
            if (!historyMatches()) throw new HistoryChanged();
            renameSync(temporary, destination);
          });
        if (restoreText !== undefined)
          await writeTextFileAtomically(current.workspace.manifestFile, restoreText, { rename });
        else await writeJsonFile(current.workspace.manifestFile, manifest, { rename });
      } catch (error) {
        if (error instanceof HistoryChanged) return false;
        throw error;
      }
      return true;
    })
  );
}
