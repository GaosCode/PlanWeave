import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { removeCrossTaskDependency } from "../desktop/projectGraphEditApi.js";
import { writeJsonFile } from "../json.js";
import { loadPackage } from "../package/loadPackage.js";
import {
  createSqlitePlanGraphStore,
  emptyAffectedRefs,
  executePlanGraphCommand,
  redoPlanGraphCommand,
  undoPlanGraphCommand
} from "../plangraph/index.js";
import { stableJson } from "../plangraph/hash.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import {
  canonicalProjectCanvasNode,
  loadProjectGraph,
  projectGraphPath,
  resolveProjectCanvasWorkspace,
  writeProjectGraph,
  type ProjectCrossTaskEdge,
  type ProjectGraphManifest
} from "../projectGraph/index.js";
import { claimBlock, claimNext } from "../taskManager/index.js";
import type { ProjectWorkspace } from "../types.js";
import { validatePackage } from "../validatePackage.js";
import { basicManifest, createTestWorkspace, writePromptFiles } from "./promptTestHelpers.js";

const originalTitle = "Implement test task";
const editedTitle = "Edited before upgrade";
const a = edge("default", "default");
const b = edge("other", "other");
const legal = edge("default", "other");

function edge(from: string, to: string): ProjectCrossTaskEdge {
  return {
    from: { canvasId: from, taskId: "T-001" },
    to: { canvasId: to, taskId: "T-002" },
    type: "depends_on"
  };
}

function version(manifest: ProjectGraphManifest): string {
  return `pgg-${createHash("sha256").update(stableJson(manifest)).digest("hex")}`;
}

async function project() {
  const manifest = basicManifest({ includeSecondTask: true });
  const { root } = await createTestWorkspace(manifest);
  const graph = await loadProjectGraph(root);
  await writeProjectGraph(graph.workspace, {
    ...graph.manifest,
    canvases: [
      ...graph.manifest.canvases,
      canonicalProjectCanvasNode({ id: "other", title: "Other canvas" })
    ]
  });
  const other = await resolveProjectCanvasWorkspace(root, "other");
  await writeJsonFile(other.manifestFile, manifest);
  await writePromptFiles(other.packageDir, manifest);
  const canvas = await resolveProjectCanvasWorkspace(root, "default");
  const result = await executePlanGraphCommand({
    projectRoot: canvas,
    command: { type: "updateTaskFields", taskId: "T-001", fields: { title: editedTitle } }
  });
  expect(result.ok).toBe(true);
  if (!result.ok || result.operationId === undefined) throw new Error("Missing title history.");
  return { root, titleId: result.operationId, other };
}

async function appendLegacyEdge(
  root: string,
  dependency: ProjectCrossTaskEdge,
  action: "add" | "remove" = "add"
): Promise<number> {
  const { workspace, manifest } = await loadProjectGraph(root);
  const { from, to } = dependency;
  const graphVersionBefore = version(manifest);
  const next = {
    ...manifest,
    crossTaskEdges:
      action === "add"
        ? [...manifest.crossTaskEdges, dependency]
        : manifest.crossTaskEdges.filter(
            (candidate) => stableJson(candidate) !== stableJson(dependency)
          )
  };
  await writeProjectGraph(workspace, next);
  const store = await createSqlitePlanGraphStore({ projectRoot: workspace });
  return store.log.append({
    workspaceRef: workspace,
    graphVersionBefore,
    graphVersionAfter: version(next),
    command: {
      type: action === "add" ? "addCrossTaskDependency" : "removeCrossTaskDependency",
      from,
      to,
      baseGraphVersion: graphVersionBefore
    },
    inverse: {
      type: action === "add" ? "removeCrossTaskDependency" : "addCrossTaskDependency",
      from,
      to
    },
    affected: {
      ...emptyAffectedRefs(),
      canvases: [...new Set([from.canvasId, to.canvasId])],
      tasks: [`${from.canvasId}:${from.taskId}`, `${to.canvasId}:${to.taskId}`],
      packageFiles: ["project-graph.json"]
    }
  });
}

async function addLegalEdge(
  root: string,
  dependency: ProjectCrossTaskEdge = legal
): Promise<number> {
  const baseGraphVersion = version((await loadProjectGraph(root)).manifest);
  const result = await executePlanGraphCommand({
    projectRoot: root,
    command: {
      type: "addCrossTaskDependency",
      from: dependency.from,
      to: dependency.to,
      baseGraphVersion
    }
  });
  expect(result.ok).toBe(true);
  if (!result.ok || result.operationId === undefined) throw new Error("Missing legal history.");
  return result.operationId;
}

async function cleanup(root: string, dependency: ProjectCrossTaskEdge) {
  await expect(
    removeCrossTaskDependency(root, dependency.from, dependency.to)
  ).resolves.toMatchObject({
    ok: true,
    diagnostics: []
  });
}

async function captureExecution(canvas: ProjectWorkspace) {
  const state = await readFile(canvas.stateFile, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  const results = await readdir(canvas.resultsDir, { recursive: true, withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  );
  return {
    state,
    stateMtime: state === null ? null : (await stat(canvas.stateFile)).mtimeMs,
    results: await Promise.all(
      results.map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        return [
          path,
          entry.isFile() ? await readFile(path, "utf8") : null,
          (await stat(path)).mtimeMs
        ];
      })
    )
  };
}

async function assertClaimRefused(
  root: string,
  other: ProjectWorkspace,
  remaining: ProjectCrossTaskEdge,
  legalFirst: boolean
) {
  const canvas = await resolveProjectCanvasWorkspace(root, "default");
  const { workspace } = await loadProjectGraph(root);
  const before = await Promise.all([captureExecution(canvas), captureExecution(other)]);
  const graphBefore = await readFile(projectGraphPath(workspace), "utf8");
  const blocked = {
    kind: "blocked",
    reason: expect.stringContaining(
      `project_cross_task_edge_same_canvas [crossTaskEdges.${legalFirst ? 1 : 0}]`
    )
  };
  await expect(claimNext({ projectRoot: canvas, dryRun: true })).resolves.toMatchObject(blocked);
  await expect(claimNext({ projectRoot: canvas })).resolves.toMatchObject(blocked);
  await expect(
    claimBlock({
      projectRoot: canvas,
      ref: "T-001#B-001",
      dispatch: true
    })
  ).resolves.toMatchObject(blocked);
  expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual(
    legalFirst ? [legal, remaining] : [remaining, legal]
  );
  expect(await readFile(projectGraphPath(workspace), "utf8")).toBe(graphBefore);
  expect(await Promise.all([captureExecution(canvas), captureExecution(other)])).toEqual(before);
}

async function assertHistory(root: string, titleId: number, legalId: number) {
  const canvas = await resolveProjectCanvasWorkspace(root, "default");
  const options = { projectRoot: canvas };
  const { log } = await createSqlitePlanGraphStore(options);
  const readTitle = async () => (await loadPackage(canvas)).manifest.nodes[0].title;
  const readEdges = async () => (await loadProjectGraph(root)).manifest.crossTaskEdges;
  expect(await readTitle()).toBe(editedTitle);
  expect(await readEdges()).toEqual([legal]);
  for (const step of [
    {
      apply: undoPlanGraphCommand,
      type: "removeCrossTaskDependency",
      title: editedTitle,
      edges: [],
      undo: titleId,
      redo: legalId
    },
    {
      apply: undoPlanGraphCommand,
      type: "updateTaskFields",
      title: originalTitle,
      edges: [],
      undo: undefined,
      redo: titleId
    },
    {
      apply: redoPlanGraphCommand,
      type: "updateTaskFields",
      title: editedTitle,
      edges: [],
      undo: titleId,
      redo: legalId
    },
    {
      apply: redoPlanGraphCommand,
      type: "addCrossTaskDependency",
      title: editedTitle,
      edges: [legal],
      undo: legalId,
      redo: undefined
    }
  ]) {
    expect(await step.apply(options)).toMatchObject({ ok: true, command: { type: step.type } });
    expect(await readTitle()).toBe(step.title);
    expect(await readEdges()).toEqual(step.edges);
    expect((await log.latestUndoable())?.id).toBe(step.undo);
    expect((await log.latestRedoable())?.id).toBe(step.redo);
  }
}

describe("project graph history after removing legacy same-canvas edges", () => {
  it.each([
    ["legal-on-top", [a, b]],
    ["legal-on-top", [b, a]],
    ["legacy-on-top", [a, b]],
    ["legacy-on-top", [b, a]],
    ["no-legacy-edges", []]
  ] as const)("keeps original undo and redo order for %s, cleanup %j", async (ordering, cleanupOrder) => {
    const { root, titleId, other } = await project();
    const legalFirst = ordering !== "legal-on-top";
    const legalIdFirst = legalFirst ? await addLegalEdge(root) : null;
    const oldIdA = cleanupOrder.length ? await appendLegacyEdge(root, a) : null;
    const oldIdB = cleanupOrder.length ? await appendLegacyEdge(root, b) : null;
    const legalId = legalIdFirst ?? (await appendLegacyEdge(root, legal));
    const { log } = await createSqlitePlanGraphStore({ projectRoot: root });
    expect((await log.latestUndoable())?.id).toBe(ordering === "legacy-on-top" ? oldIdB : legalId);
    if (cleanupOrder.length === 2) {
      expect(oldIdA).toBeLessThan(oldIdB);
      expect((await validatePackage({ projectRoot: root })).ok).toBe(false);
      const [first, second] = cleanupOrder;
      await cleanup(root, first);
      await assertClaimRefused(root, other, second, legalFirst);
      await cleanup(root, second);
    }
    expect((await validatePackage({ projectRoot: root })).ok).toBe(true);
    await assertHistory(root, titleId, legalId);
  });

  it.each([
    "before-cleanup",
    "after-cleanup",
    "before-redo",
    "without-legacy"
  ] as const)("keeps external project changes as version conflicts (%s)", async (when) => {
    const { root } = await project();
    const legalId = await addLegalEdge(root);
    const legacyId = when === "without-legacy" ? null : await appendLegacyEdge(root, a);
    const canvas = await resolveProjectCanvasWorkspace(root, "default");
    const options = { projectRoot: canvas };
    const { log } = await createSqlitePlanGraphStore(options);
    if (legacyId !== null && when !== "before-cleanup") await cleanup(root, a);
    if (when === "before-redo") expect((await undoPlanGraphCommand(options)).ok).toBe(true);

    const { workspace, manifest } = await loadProjectGraph(root);
    await writeProjectGraph(workspace, {
      ...manifest,
      canvases: manifest.canvases.map((item) =>
        item.id === "other" ? { ...item, title: "External project title" } : item
      )
    });
    if (when === "before-cleanup") await cleanup(root, a);
    const graphBefore = await readFile(projectGraphPath(workspace), "utf8");
    const cursors = [await log.latestUndoable(), await log.latestRedoable()];
    const stateBefore = await captureExecution(canvas);
    expect(cursors[when === "before-redo" ? 1 : 0]?.id).toBe(
      when === "before-cleanup" ? legacyId : legalId
    );
    const apply = when === "before-redo" ? redoPlanGraphCommand : undoPlanGraphCommand;
    await expect(apply(options)).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
    });
    expect(await readFile(projectGraphPath(workspace), "utf8")).toBe(graphBefore);
    expect([await log.latestUndoable(), await log.latestRedoable()]).toEqual(cursors);
    expect(await captureExecution(canvas)).toEqual(stateBefore);
  });

  it("keeps pending valid redo entries while retiring pending redo of the deleted legacy edge", async () => {
    const { root } = await project();
    const second: ProjectCrossTaskEdge = { ...legal, from: { ...legal.from, taskId: "T-002" } };
    await addLegalEdge(root, second);
    const legalId = await addLegalEdge(root);
    const oldAdd = await appendLegacyEdge(root, a);
    const oldRemove = await appendLegacyEdge(root, a, "remove");
    const legalRemoval = await removeCrossTaskDependency(root, legal.from, legal.to);
    expect(legalRemoval.ok).toBe(true);
    const { log } = await createSqlitePlanGraphStore({ projectRoot: root });
    const legalRemovalId = (await log.latestUndoable())?.id;
    expect(legalRemovalId).toBeGreaterThan(oldRemove);
    if (legalRemovalId === undefined) throw new Error("Missing legal removal history.");
    const { workspace, manifest } = await loadProjectGraph(root);
    await log.markUndone(legalRemovalId);
    await log.markUndone(oldRemove);
    await writeProjectGraph(workspace, { ...manifest, crossTaskEdges: [second, legal, a] });
    expect((await log.latestUndoable())?.id).toBe(oldAdd);
    expect((await log.latestRedoable())?.id).toBe(oldRemove);

    await cleanup(root, a);
    expect((await log.latestUndoable())?.id).toBe(legalId);
    expect((await log.latestRedoable())?.id).toBe(legalRemovalId);
    const options = { projectRoot: await resolveProjectCanvasWorkspace(root, "default") };
    await expect(redoPlanGraphCommand(options)).resolves.toMatchObject({
      ok: true,
      command: { type: "removeCrossTaskDependency", from: legal.from, to: legal.to }
    });
    expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual([second]);
    expect(await log.latestRedoable()).toBeNull();
  });

  it("restores the verified original order when undoing removal of a valid edge", async () => {
    const { root, titleId } = await project();
    const second: ProjectCrossTaskEdge = { ...legal, from: { ...legal.from, taskId: "T-002" } };
    const firstLegalId = await addLegalEdge(root);
    const secondLegalId = await addLegalEdge(root, second);
    expect((await removeCrossTaskDependency(root, legal.from, legal.to)).ok).toBe(true);
    await appendLegacyEdge(root, a);
    await cleanup(root, a);
    const options = { projectRoot: await resolveProjectCanvasWorkspace(root, "default") };
    const { log } = await createSqlitePlanGraphStore(options);
    for (const [nextId, expectedEdges] of [
      [secondLegalId, [legal, second]],
      [firstLegalId, [legal]],
      [titleId, []]
    ] as const) {
      await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({ ok: true });
      expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual(expectedEdges);
      expect((await log.latestUndoable())?.id).toBe(nextId);
    }
  });

  it.each([
    "undo",
    "project-edit",
    "canvas-edit",
    "external-edit",
    "clear"
  ] as const)("recovers an interrupted SQLite settlement on %s", async (nextAction) => {
    const { root } = await project();
    const legalId = await addLegalEdge(root);
    const legacyId = await appendLegacyEdge(root, a);
    const { log, indexPath } = await createSqlitePlanGraphStore({ projectRoot: root });
    const db = await openDatabase(indexPath);
    try {
      db.exec(`CREATE TRIGGER abort_retirement BEFORE INSERT ON retired_project_graph_history
          BEGIN SELECT RAISE(ABORT, 'interrupted retirement'); END`);
      await expect(removeCrossTaskDependency(root, a.from, a.to)).rejects.toThrow(
        "interrupted retirement"
      );
      expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual([legal]);
      expect((await log.latestUndoable())?.id).toBe(legacyId);
      db.exec("DROP TRIGGER abort_retirement");
    } finally {
      db.close();
    }

    const options = { projectRoot: await resolveProjectCanvasWorkspace(root, "default") };
    const { log: reopened } = await createSqlitePlanGraphStore(options);
    if (nextAction === "clear") {
      await reopened.clear();
      await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: "history_empty" })]
      });
      return;
    }
    if (nextAction === "project-edit") {
      await addLegalEdge(root, { ...legal, from: { ...legal.from, taskId: "T-002" } });
      expect((await undoPlanGraphCommand(options)).ok).toBe(true);
    }
    if (nextAction === "canvas-edit") {
      const modified = await executePlanGraphCommand({
        ...options,
        command: {
          type: "updateTaskFields",
          taskId: "T-001",
          fields: { title: "Edited after failure" }
        }
      });
      expect(modified.ok).toBe(true);
      expect((await undoPlanGraphCommand(options)).ok).toBe(true);
    }
    if (nextAction === "external-edit") {
      const { workspace, manifest } = await loadProjectGraph(root);
      await writeProjectGraph(workspace, {
        ...manifest,
        canvases: manifest.canvases.map((item) => ({ ...item, title: "External change" }))
      });
      await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
      });
      expect((await reopened.latestUndoable())?.id).toBe(legacyId);
      return;
    }
    await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
      ok: true,
      command: { type: "removeCrossTaskDependency", from: legal.from, to: legal.to }
    });
    expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual([]);
    expect((await reopened.latestRedoable())?.id).toBe(legalId);
  });
});
