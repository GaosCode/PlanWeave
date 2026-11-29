import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { expect } from "vitest";
import { createTaskCanvas, duplicateTaskCanvas } from "../desktop/canvasApi.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  loadPlanGraphPackage,
  undoPlanGraphCommand,
  type PlanGraphCommand
} from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import {
  loadProjectGraph,
  projectGraphPath,
  resolveProjectCanvasWorkspace
} from "../projectGraph/index.js";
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

export async function canvasWithRedoBranch(history: "canvas only" | "mixed", withPeer = false) {
  const fixture = await canvasWithOrderedDependencies(history === "mixed", withPeer);
  const { root, canvas } = fixture;
  const sourceBytes = await readFile(canvas.manifestFile);
  const project = await loadProjectGraph(root);
  const graphPath = projectGraphPath(project.workspace);
  const projectBytes = await readFile(graphPath);
  const removed = await executePlanGraphCommand({ projectRoot: canvas, command: removeFirst });
  if (!removed.ok || removed.operationId === undefined)
    throw new Error("Expected old deletion history");
  const restored = await undoPlanGraphCommand({ projectRoot: canvas });
  if (!restored.ok) throw new Error("Expected old branch to be undone");
  expect(await readFile(canvas.manifestFile)).toEqual(sourceBytes);
  return {
    ...fixture,
    sourceBytes,
    graphPath,
    projectBytes,
    sourceVersion: restored.graphVersion,
    oldId: removed.operationId
  };
}

const runInFreshProcess = promisify(execFile);

export async function rejectAppend(canvas: ProjectWorkspace, command: PlanGraphCommand) {
  const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
  const db = await openDatabase(indexPath);
  try {
    db.exec(`CREATE TRIGGER canvas_edit_append_failure BEFORE INSERT ON operation_log
      BEGIN SELECT RAISE(ABORT, 'interrupted canvas edit append'); END`);
    try {
      await expect(executePlanGraphCommand({ projectRoot: canvas, command })).rejects.toThrow(
        "interrupted canvas edit append"
      );
    } finally {
      db.exec("DROP TRIGGER canvas_edit_append_failure");
    }
  } finally {
    db.close();
  }
}

export async function runCanvasInFreshProcess(
  root: string,
  action: "edit",
  command: PlanGraphCommand
): Promise<unknown>;
export async function runCanvasInFreshProcess(
  root: string,
  action: "undo" | "redo"
): Promise<unknown>;
export async function runCanvasInFreshProcess(
  root: string,
  action: "edit" | "undo" | "redo",
  command?: PlanGraphCommand
): Promise<unknown> {
  const script = `
    const { executePlanGraphCommand, undoPlanGraphCommand, redoPlanGraphCommand } = await import(${JSON.stringify(new URL("../plangraph/index.ts", import.meta.url).href)});
    const { resolveProjectCanvasWorkspace } = await import(${JSON.stringify(new URL("../projectGraph/index.ts", import.meta.url).href)});
    const [root, action, command] = process.argv.slice(1);
    const projectRoot = await resolveProjectCanvasWorkspace(root, "default");
    const result = action === "edit"
      ? await executePlanGraphCommand({ projectRoot, command: JSON.parse(command) })
      : await (action === "undo" ? undoPlanGraphCommand : redoPlanGraphCommand)({ projectRoot });
    process.stdout.write(JSON.stringify(result));
  `;
  const { stdout } = await runInFreshProcess(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      script,
      root,
      action,
      JSON.stringify(command ?? null)
    ],
    { timeout: 10_000 }
  );
  return JSON.parse(stdout);
}
