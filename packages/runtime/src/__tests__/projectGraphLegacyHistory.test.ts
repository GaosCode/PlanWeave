import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDesktopPackageFileSnapshot,
  refreshPackageFileChanges
} from "../desktop/fileSyncApi.js";
import {
  redoDesktopPlanGraphCommand,
  undoDesktopPlanGraphCommand
} from "../desktop/graph/editModelCommand.js";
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

async function createProject() {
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
  return { root, other, canvas: await resolveProjectCanvasWorkspace(root, "default") };
}

async function editTitle(canvas: ProjectWorkspace): Promise<number> {
  const result = await executePlanGraphCommand({
    projectRoot: canvas,
    command: { type: "updateTaskFields", taskId: "T-001", fields: { title: editedTitle } }
  });
  expect(result.ok).toBe(true);
  if (!result.ok || result.operationId === undefined) throw new Error("Missing title history.");
  return result.operationId;
}

async function project() {
  const setup = await createProject();
  return { ...setup, titleId: await editTitle(setup.canvas) };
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
    const { log } = await createSqlitePlanGraphStore(options);
    expect(await readTitle()).toBe(step.title);
    expect(await readEdges()).toEqual(step.edges);
    expect((await log.latestUndoable())?.id).toBe(step.undo);
    expect((await log.latestRedoable())?.id).toBe(step.redo);
  }
}

async function pendingRedo(withActiveLegacyEdge: boolean, titleFirst: boolean) {
  const { root, canvas } = await createProject();
  const { log } = await createSqlitePlanGraphStore({ projectRoot: canvas });
  if (withActiveLegacyEdge) await appendLegacyEdge(root, a);
  const firstTitleId = titleFirst ? await editTitle(canvas) : undefined;
  const oldId = await appendLegacyEdge(root, b);
  const titleId = firstTitleId ?? (await editTitle(canvas));
  const legalId = await appendLegacyEdge(root, legal);
  const { workspace, manifest } = await loadProjectGraph(root);
  await writeProjectGraph(workspace, {
    ...manifest,
    crossTaskEdges: withActiveLegacyEdge ? [a] : []
  });
  for (const id of [legalId, Math.max(oldId, titleId), Math.min(oldId, titleId)]) {
    await log.markUndone(id);
  }
  const snapshot = await loadPackage(canvas);
  await writeJsonFile(canvas.manifestFile, {
    ...snapshot.manifest,
    nodes: snapshot.manifest.nodes.map((node) =>
      node.id === "T-001" ? { ...node, title: originalTitle } : node
    )
  });
  return { root, canvas, titleId, legalId, oldId };
}

async function previouslyCleaned(
  order: "legal-top" | "legacy-top",
  cleanupOrder: ProjectCrossTaskEdge[]
) {
  const { root, titleId, canvas } = await project();
  const firstLegalId = order === "legacy-top" ? await addLegalEdge(root) : undefined;
  const oldA = await appendLegacyEdge(root, a);
  const oldB = await appendLegacyEdge(root, b);
  const legalId = firstLegalId ?? (await appendLegacyEdge(root, legal));
  await cleanWithoutHistory(root, cleanupOrder);
  return { root, canvas, titleId, legalId, oldA, oldB };
}

async function cleanWithoutHistory(root: string, cleanupOrder: ProjectCrossTaskEdge[]) {
  for (const removed of cleanupOrder) {
    const { workspace, manifest } = await loadProjectGraph(root);
    await writeProjectGraph(workspace, {
      ...manifest,
      crossTaskEdges: manifest.crossTaskEdges.filter(
        (candidate) => stableJson(candidate) !== stableJson(removed)
      )
    });
  }
}

async function previouslyCleanedRemoval(
  initialEdges: ProjectCrossTaskEdge[],
  removed: ProjectCrossTaskEdge
) {
  const { root, canvas } = await createProject();
  const { workspace, manifest } = await loadProjectGraph(root);
  await writeProjectGraph(workspace, { ...manifest, crossTaskEdges: initialEdges });
  const titleId = await editTitle(canvas);
  const oldA = await appendLegacyEdge(root, a);
  const oldB = await appendLegacyEdge(root, b);
  const removalId = await appendLegacyEdge(root, removed, "remove");
  await cleanWithoutHistory(root, [a, b]);
  return { root, canvas, titleId, removalId, oldA, oldB };
}

async function historyRows(canvas: ProjectWorkspace) {
  const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
  const db = await openDatabase(indexPath);
  try {
    return db
      .prepare(
        `SELECT l.*, r.operation_id IS NOT NULL AS retired FROM operation_log AS l
       LEFT JOIN retired_project_graph_history AS r ON r.operation_id = l.id ORDER BY l.id`
      )
      .all();
  } finally {
    db.close();
  }
}

describe("project dependency history upgrades", () => {
  it("clears a recorded removal position when proven legacy cleanup changes its index", async () => {
    const { root, canvas } = await createProject();
    const additional = { ...legal, from: { ...legal.from, taskId: "T-002" } };
    await addLegalEdge(root);
    const legacyId = await appendLegacyEdge(root, a);
    await appendLegacyEdge(root, additional);
    expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual([legal, a, additional]);
    const removalId = await appendLegacyEdge(root, additional, "remove");
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    try {
      db.prepare("UPDATE operation_log SET project_edge_restore_index = 2 WHERE id = ?").run(
        removalId
      );
    } finally {
      db.close();
    }
    await cleanWithoutHistory(root, [a]);

    await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
      ok: true,
      command: { type: "addCrossTaskDependency", from: additional.from, to: additional.to }
    });
    expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual([legal, additional]);
    const reopened = { projectRoot: await resolveProjectCanvasWorkspace(root, "default") };
    const rows = await historyRows(reopened.projectRoot);
    expect(rows.find((row) => row.id === legacyId)).toMatchObject({ retired: 1 });
    expect(rows.find((row) => row.id === removalId)).toMatchObject({
      project_edge_restore_index: null,
      undone_at: expect.any(String)
    });
    const { log } = await createSqlitePlanGraphStore(reopened);
    expect((await log.latestRedoable())?.id).toBe(removalId);
    await expect(redoPlanGraphCommand(reopened)).resolves.toMatchObject({ ok: true });
    expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual([legal]);
  });

  it.each([
    [true, true],
    [false, false]
  ] as const)("keeps legal redo order after an old pending add (active legacy edge %s, title first %s)", async (withActiveLegacyEdge, titleFirst) => {
    const { root, canvas, titleId, legalId, oldId } = await pendingRedo(
      withActiveLegacyEdge,
      titleFirst
    );
    const options = { projectRoot: canvas };
    const before = await historyRows(canvas);
    const { log } = await createSqlitePlanGraphStore(options);
    expect((await log.latestRedoable())?.id).toBe(titleFirst ? titleId : oldId);
    if (withActiveLegacyEdge) await cleanup(root, a);
    const graphPath = projectGraphPath((await loadProjectGraph(root)).workspace);
    const graphBefore = await readFile(graphPath, "utf8");
    const graphMtime = (await stat(graphPath)).mtimeMs;
    await expect(redoPlanGraphCommand(options)).resolves.toMatchObject({
      ok: true,
      command: { type: "updateTaskFields" }
    });
    expect(await readFile(graphPath, "utf8")).toBe(graphBefore);
    expect((await stat(graphPath)).mtimeMs).toBe(graphMtime);
    const { log: reopened } = await createSqlitePlanGraphStore(options);
    expect((await reopened.latestUndoable())?.id).toBe(titleId);
    expect((await reopened.latestRedoable())?.id).toBe(legalId);
    await expect(redoPlanGraphCommand(options)).resolves.toMatchObject({
      ok: true,
      command: { type: "addCrossTaskDependency", from: legal.from, to: legal.to }
    });
    await assertHistory(root, titleId, legalId);
    const after = await historyRows(canvas);
    expect(after.find((row) => row.id === oldId)).toMatchObject({ retired: 1 });
    expect(after.find((row) => row.id === legalId)?.inverse_json).toBe(
      before.find((row) => row.id === legalId)?.inverse_json
    );
  });

  it.each([
    ["legal-top", [a, b]],
    ["legal-top", [b, a]],
    ["legacy-top", [a, b]],
    ["legacy-top", [b, a]]
  ] satisfies [
    "legal-top" | "legacy-top",
    ProjectCrossTaskEdge[]
  ][])("recovers history already cleaned by the previous release (%s, %j)", async (order, cleanupOrder) => {
    const { root, canvas, titleId, legalId, oldA, oldB } = await previouslyCleaned(
      order,
      cleanupOrder
    );
    const before = await historyRows(canvas);
    expect(before.find((row) => row.id === oldA)).toMatchObject({ retired: 0 });
    expect(before.find((row) => row.id === oldB)).toMatchObject({ retired: 0 });
    await assertHistory(root, titleId, legalId);
    const after = await historyRows(canvas);
    expect(after.find((row) => row.id === oldA)).toMatchObject({ retired: 1 });
    expect(after.find((row) => row.id === oldB)).toMatchObject({ retired: 1 });
    expect(after.find((row) => row.id === legalId)?.inverse_json).toBe(
      before.find((row) => row.id === legalId)?.inverse_json
    );
  });

  it.each([
    0, 1
  ] as const)("restores the original position of legal edge %s across Desktop file refresh", async (index) => {
    const edges = [legal, edge("other", "default")] as const;
    const remaining = [edges[1 - index]];
    const { root, canvas, titleId, removalId, oldA, oldB } = await previouslyCleanedRemoval(
      [...edges],
      edges[index]
    );
    expect((await validatePackage({ projectRoot: root })).ok).toBe(true);
    const options = { projectRoot: canvas };
    const assertState = async (
      title: string,
      expectedEdges: readonly ProjectCrossTaskEdge[],
      cursors: (number | undefined)[]
    ) => {
      const { log } = await createSqlitePlanGraphStore(options);
      expect((await loadPackage(canvas)).manifest.nodes[0].title).toBe(title);
      expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual(expectedEdges);
      expect(
        [await log.latestUndoable(), await log.latestRedoable()].map((row) => row?.id)
      ).toEqual(cursors);
    };
    await assertState(editedTitle, remaining, [removalId, undefined]);
    const steps = [
      [undoDesktopPlanGraphCommand, false, editedTitle, edges, titleId, removalId],
      [undoDesktopPlanGraphCommand, true, originalTitle, edges, undefined, titleId],
      [redoDesktopPlanGraphCommand, true, editedTitle, edges, titleId, removalId],
      [redoDesktopPlanGraphCommand, false, editedTitle, remaining, removalId, undefined]
    ] as const;
    for (const [apply, editsCanvas, title, expectedEdges, undo, redo] of steps) {
      await createDesktopPackageFileSnapshot(canvas);
      await expect(apply(canvas)).resolves.toMatchObject({
        ok: true,
        committed: { graphVersion: expect.any(String) },
        diagnostics: []
      });
      await assertState(title, expectedEdges, [undo, redo]);
      if (editsCanvas) {
        const historyBefore = await historyRows(canvas);
        await expect(
          refreshPackageFileChanges(canvas, { changedPaths: ["manifest.json"] })
        ).resolves.toMatchObject({ ok: true, primed: false, fullRefresh: true });
        expect(await historyRows(canvas)).toEqual(historyBefore);
        await assertState(title, expectedEdges, [undo, redo]);
      }
    }
    const rows = await historyRows(canvas);
    expect(rows.filter((row) => row.retired === 1).map((row) => row.id)).toEqual([oldA, oldB]);
  });

  it("keeps external reordering of legal edges as a version conflict after prior cleanup", async () => {
    const second = edge("other", "default");
    const third = { ...legal, to: { ...legal.to, taskId: "T-001" } };
    const { root, canvas, removalId } = await previouslyCleanedRemoval(
      [legal, second, third],
      legal
    );
    const { workspace, manifest } = await loadProjectGraph(root);
    await writeProjectGraph(workspace, { ...manifest, crossTaskEdges: [third, second] });
    expect((await validatePackage({ projectRoot: root })).ok).toBe(true);
    const options = { projectRoot: canvas };
    const graphPath = projectGraphPath(workspace);
    const graphBefore = await readFile(graphPath, "utf8");
    const rowsBefore = await historyRows(canvas);
    const { log } = await createSqlitePlanGraphStore(options);
    const cursors = [await log.latestUndoable(), await log.latestRedoable()];
    expect(cursors.map((row) => row?.id)).toEqual([removalId, undefined]);
    await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
    });
    expect(await readFile(graphPath, "utf8")).toBe(graphBefore);
    expect(await historyRows(canvas)).toEqual(rowsBefore);
    expect([await log.latestUndoable(), await log.latestRedoable()]).toEqual(cursors);
  });

  it.each([
    "external project title",
    "external legal edge",
    "missing history",
    "incorrect historical version"
  ] as const)("preserves graph and both history cursors on unproved prior cleanup (%s)", async (corruption) => {
    const { root, canvas, legalId, oldB } = await previouslyCleaned("legal-top", [b, a]);
    const { workspace, manifest } = await loadProjectGraph(root);
    const options = { projectRoot: canvas };
    const { log, indexPath } = await createSqlitePlanGraphStore(options);
    if (corruption === "external project title") {
      await writeProjectGraph(workspace, {
        ...manifest,
        canvases: manifest.canvases.map((node) => ({ ...node, title: "External canvas title" }))
      });
    }
    if (corruption === "external legal edge") {
      await writeProjectGraph(workspace, {
        ...manifest,
        crossTaskEdges: [
          ...manifest.crossTaskEdges,
          { ...legal, from: { ...legal.from, taskId: "T-002" } }
        ]
      });
    }
    const db = await openDatabase(indexPath);
    try {
      if (corruption === "missing history")
        db.prepare("DELETE FROM operation_log WHERE id = ?").run(oldB);
      if (corruption === "incorrect historical version") {
        db.prepare("UPDATE operation_log SET graph_version_after = ? WHERE id = ?").run(
          version(manifest),
          oldB
        );
      }
    } finally {
      db.close();
    }
    const historyBefore = await historyRows(canvas);
    const graphBefore = await readFile(projectGraphPath(workspace), "utf8");
    const stateBefore = await captureExecution(canvas);
    expect((await log.latestUndoable())?.id).toBe(legalId);
    await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
    });
    expect(await historyRows(canvas)).toEqual(historyBefore);
    expect(await readFile(projectGraphPath(workspace), "utf8")).toBe(graphBefore);
    expect(await captureExecution(canvas)).toEqual(stateBefore);
  });

  it.each([
    "wrong inverse identity",
    "changed successor canvas"
  ] as const)("preserves the unplayed old redo operation on %s", async (corruption) => {
    const { root, canvas, oldId } = await pendingRedo(false, false);
    const options = { projectRoot: canvas };
    const { log, indexPath } = await createSqlitePlanGraphStore(options);
    if (corruption === "wrong inverse identity") {
      const db = await openDatabase(indexPath);
      try {
        db.prepare("UPDATE operation_log SET inverse_json = ? WHERE id = ?").run(
          JSON.stringify({ type: "removeCrossTaskDependency", from: a.from, to: a.to }),
          oldId
        );
      } finally {
        db.close();
      }
    } else {
      const snapshot = await loadPackage(canvas);
      await writeJsonFile(canvas.manifestFile, {
        ...snapshot.manifest,
        nodes: snapshot.manifest.nodes.map((node) => ({ ...node, title: "External task title" }))
      });
    }
    expect((await log.latestRedoable())?.id).toBe(oldId);
    const graphPath = projectGraphPath((await loadProjectGraph(root)).workspace);
    const graphBefore = await readFile(graphPath, "utf8");
    const historyBefore = await historyRows(canvas);
    const canvasBefore = await readFile(canvas.manifestFile, "utf8");
    const other = await resolveProjectCanvasWorkspace(root, "other");
    const otherBefore = await readFile(other.manifestFile);
    const cursors = [await log.latestUndoable(), await log.latestRedoable()];
    await expect(redoPlanGraphCommand(options)).resolves.toMatchObject({
      ok: false,
      command: { type: "addCrossTaskDependency", from: b.from, to: b.to },
      graphVersion: version((await loadProjectGraph(root)).manifest),
      changedPaths: [],
      diagnostics: [expect.objectContaining({ code: "project_cross_task_edge_same_canvas" })]
    });
    expect(await readFile(other.manifestFile)).toEqual(otherBefore);
    expect([await log.latestUndoable(), await log.latestRedoable()]).toEqual(cursors);
    expect(await historyRows(canvas)).toEqual(historyBefore);
    expect(await readFile(graphPath, "utf8")).toBe(graphBefore);
    expect(await readFile(canvas.manifestFile, "utf8")).toBe(canvasBefore);
  });

  it.each([
    "matching inverse",
    "unrelated inverse"
  ] as const)("requires proof for a project redo with unchanged versions after retiring old add and remove (%s)", async (inverse) => {
    const { root, canvas, titleId } = await project();
    const oldAdd = await appendLegacyEdge(root, b);
    const oldRemove = await appendLegacyEdge(root, b, "remove");
    const legalId = await addLegalEdge(root);
    const options = { projectRoot: canvas };
    const { log, indexPath } = await createSqlitePlanGraphStore(options);
    const { workspace, manifest } = await loadProjectGraph(root);
    await writeProjectGraph(workspace, { ...manifest, crossTaskEdges: [] });
    for (const id of [legalId, oldRemove, oldAdd]) await log.markUndone(id);
    if (inverse === "unrelated inverse") {
      const db = await openDatabase(indexPath);
      try {
        db.prepare("UPDATE operation_log SET inverse_json = ? WHERE id = ?").run(
          JSON.stringify({
            type: "removeCrossTaskDependency",
            from: { ...legal.from, taskId: "T-002" },
            to: legal.to
          }),
          legalId
        );
      } finally {
        db.close();
      }
    }

    const graphPath = projectGraphPath(workspace);
    const graphBefore = await readFile(graphPath, "utf8");
    const mtimeBefore = (await stat(graphPath)).mtimeMs;
    const rowsBefore = await historyRows(canvas);
    const cursorsBefore = [await log.latestUndoable(), await log.latestRedoable()];
    expect(cursorsBefore.map((row) => row?.id)).toEqual([titleId, oldAdd]);
    const result = await redoPlanGraphCommand(options);
    if (inverse === "unrelated inverse") {
      expect(result).toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: "project_cross_task_edge_same_canvas" })]
      });
      expect(await historyRows(canvas)).toEqual(rowsBefore);
      expect([await log.latestUndoable(), await log.latestRedoable()]).toEqual(cursorsBefore);
      expect(await readFile(graphPath, "utf8")).toBe(graphBefore);
      expect((await stat(graphPath)).mtimeMs).toBe(mtimeBefore);
      return;
    }

    expect(result).toMatchObject({
      ok: true,
      command: { type: "addCrossTaskDependency", from: legal.from, to: legal.to }
    });
    const rowsAfter = await historyRows(canvas);
    expect(rowsAfter).toEqual(
      rowsBefore.map((row) => {
        if (row.id === oldAdd || row.id === oldRemove) return { ...row, retired: 1 };
        if (row.id === legalId)
          return { ...row, command_json: expect.any(String), undone_at: null };
        return row;
      })
    );
    expect(JSON.parse(String(rowsAfter.find((row) => row.id === legalId)?.command_json))).toEqual(
      JSON.parse(String(rowsBefore.find((row) => row.id === legalId)?.command_json))
    );
    await assertHistory(root, titleId, legalId);
  });

  it.each([
    "undo",
    "redo"
  ] as const)("settles the recovered %s cursor after the project write is interrupted", async (interrupted) => {
    const setup =
      interrupted === "undo"
        ? await previouslyCleaned("legal-top", [a, b])
        : await pendingRedo(false, true);
    const { root, canvas, titleId, legalId } = setup;
    const options = { projectRoot: canvas };
    const { indexPath } = await createSqlitePlanGraphStore(options);
    if (interrupted === "redo") expect((await redoPlanGraphCommand(options)).ok).toBe(true);
    const db = await openDatabase(indexPath);
    const [apply, reverse] =
      interrupted === "undo"
        ? [undoPlanGraphCommand, redoPlanGraphCommand]
        : [redoPlanGraphCommand, undoPlanGraphCommand];
    try {
      db.exec(`CREATE TRIGGER abort_recovered_cursor BEFORE INSERT ON retired_project_graph_history
        BEGIN SELECT RAISE(ABORT, 'interrupted recovered cursor'); END`);
      await expect(apply(options)).rejects.toThrow("interrupted recovered cursor");
      expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual(
        interrupted === "undo" ? [] : [legal]
      );
      db.exec("DROP TRIGGER abort_recovered_cursor");
    } finally {
      db.close();
    }
    const reopened = { projectRoot: await resolveProjectCanvasWorkspace(root, "default") };
    expect((await reverse(reopened)).ok).toBe(true);
    if (interrupted === "redo") {
      const { log } = await createSqlitePlanGraphStore(reopened);
      expect((await log.latestUndoable())?.id).toBe(titleId);
      expect((await log.latestRedoable())?.id).toBe(legalId);
      expect((await redoPlanGraphCommand(reopened)).ok).toBe(true);
    }
    await assertHistory(root, titleId, legalId);
  });
});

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
    "repeat-cleanup",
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
      if (nextAction === "undo") {
        db.exec("ALTER TABLE pending_project_graph_history_cleanup DROP COLUMN replay_direction");
      }
    } finally {
      db.close();
    }

    const options = { projectRoot: await resolveProjectCanvasWorkspace(root, "default") };
    const { log: reopened } = await createSqlitePlanGraphStore(options);
    if (nextAction === "repeat-cleanup") {
      const { workspace } = await loadProjectGraph(root);
      const graphPath = projectGraphPath(workspace);
      const bytes = await readFile(graphPath);
      await expect(removeCrossTaskDependency(root, a.from, a.to)).resolves.toMatchObject({
        ok: true
      });
      expect(await readFile(graphPath)).toEqual(bytes);
      expect((await reopened.latestUndoable())?.id).toBe(legalId);
      expect(
        (await historyRows(options.projectRoot)).find((row) => row.id === legacyId)
      ).toMatchObject({ retired: 1 });
    }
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
