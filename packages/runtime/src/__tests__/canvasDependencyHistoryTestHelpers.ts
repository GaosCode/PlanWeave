import { readFile } from "node:fs/promises";
import { expect } from "vitest";
import { createTaskCanvas, duplicateTaskCanvas } from "../desktop/canvasApi.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  loadPlanGraphPackage
} from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import { resolveProjectCanvasWorkspace } from "../projectGraph/index.js";
import type { ProjectWorkspace } from "../types.js";
import { basicManifest, createTestWorkspace } from "./promptTestHelpers.js";

export const removeFirst = {
  type: "removeTaskDependency",
  fromTaskId: "T-001",
  toTaskId: "T-002"
} as const;

export const originalEdges = [
  { from: "T-001", to: "T-002", type: "depends_on" },
  { from: "T-001", to: "T-003", type: "depends_on" }
];

export async function canvasWithOrderedDependencies(mixed: boolean, withPeer = false) {
  const manifest = basicManifest({ includeSecondTask: true });
  manifest.nodes.push({
    ...manifest.nodes[1],
    id: "T-003",
    title: "Third task",
    prompt: "nodes/T-003/prompt.md",
    blocks: manifest.nodes[1].blocks.map((block) => ({
      ...block,
      prompt: block.prompt.replace("T-002", "T-003")
    }))
  });
  const { root } = await createTestWorkspace(manifest);
  const canvas = await resolveProjectCanvasWorkspace(root, "default");
  const peer = withPeer
    ? await duplicateTaskCanvas(root, "default", { name: "Independent canvas" })
    : undefined;
  let crossId: number | undefined;
  if (mixed) {
    const other = await createTaskCanvas(root, { name: "Downstream" });
    const cross = await executePlanGraphCommand({
      projectRoot: canvas,
      command: { type: "addCanvasDependency", fromCanvasId: "default", toCanvasId: other.canvasId }
    });
    if (!cross.ok || cross.operationId === undefined) throw new Error("Expected project history");
    crossId = cross.operationId;
  }
  for (const toTaskId of ["T-002", "T-003"]) {
    await expect(
      executePlanGraphCommand({
        projectRoot: canvas,
        recordOperation: false,
        command: { type: "addTaskDependency", fromTaskId: "T-001", toTaskId }
      })
    ).resolves.toMatchObject({ ok: true });
  }
  return { root, canvas, crossId, peer };
}

export async function inspectCanvasHistory(canvas: ProjectWorkspace, id: number) {
  const { log, indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
  const db = await openDatabase(indexPath);
  try {
    return {
      bytes: await readFile(canvas.manifestFile),
      edges: (await loadPlanGraphPackage(canvas)).manifest.edges,
      undo: (await log.latestUndoable())?.id,
      redo: (await log.latestRedoable())?.id,
      row: db.prepare("SELECT * FROM operation_log WHERE id = ?").get(id)
    };
  } finally {
    db.close();
  }
}
