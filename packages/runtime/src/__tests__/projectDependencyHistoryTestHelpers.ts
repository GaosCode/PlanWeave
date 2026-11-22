import { readFile } from "node:fs/promises";
import { expect } from "vitest";
import { writeJsonFile } from "../json.js";
import { createSqlitePlanGraphStore, executePlanGraphCommand } from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import {
  canonicalProjectCanvasNode,
  loadProjectGraph,
  projectGraphPath,
  resolveProjectCanvasWorkspace,
  writeProjectGraph,
  type ProjectCrossTaskEdge
} from "../projectGraph/index.js";
import type { ProjectWorkspace } from "../types.js";
import { basicManifest, createTestWorkspace, writePromptFiles } from "./promptTestHelpers.js";

export async function projectWithFourCrossTaskEdges(recordOperation: boolean) {
  const manifest = basicManifest({ includeSecondTask: true });
  const { root, init } = await createTestWorkspace(manifest);
  const project = await loadProjectGraph(root);
  await writeProjectGraph(init.workspace, {
    ...project.manifest,
    canvases: [
      ...project.manifest.canvases,
      canonicalProjectCanvasNode({ id: "other", title: "Other canvas" })
    ]
  });
  const other = await resolveProjectCanvasWorkspace(root, "other");
  await writeJsonFile(other.manifestFile, manifest);
  await writePromptFiles(other.packageDir, manifest);

  const taskIds = ["T-001", "T-002"];
  const original: ProjectCrossTaskEdge[] = taskIds.flatMap((from) =>
    taskIds.map((to) => ({
      from: { canvasId: "default", taskId: from },
      to: { canvasId: "other", taskId: to },
      type: "depends_on"
    }))
  );
  const canvas = await resolveProjectCanvasWorkspace(root, "default");
  let lastAdditionId: number | undefined;
  for (const { from, to } of original) {
    const added = await executePlanGraphCommand({
      projectRoot: canvas,
      command: { type: "addCrossTaskDependency", from, to },
      recordOperation
    });
    if (!added.ok) throw new Error("Expected a valid cross-task dependency");
    if (recordOperation) expect(added.operationId).toEqual(expect.any(Number));
    lastAdditionId = added.operationId;
  }
  return { root, canvas, original, lastAdditionId, graphPath: projectGraphPath(project.workspace) };
}

export async function inspectProjectDependencyHistory(
  workspace: ProjectWorkspace,
  operationId: number
) {
  const { log, indexPath } = await createSqlitePlanGraphStore({ projectRoot: workspace });
  const project = await loadProjectGraph(workspace.rootPath);
  const db = await openDatabase(indexPath);
  try {
    return {
      edges: project.manifest.crossTaskEdges,
      bytes: await readFile(projectGraphPath(project.workspace)),
      undo: await log.latestUndoable(),
      redo: await log.latestRedoable(),
      row: db.prepare("SELECT * FROM operation_log WHERE id = ?").get(operationId)
    };
  } finally {
    db.close();
  }
}
