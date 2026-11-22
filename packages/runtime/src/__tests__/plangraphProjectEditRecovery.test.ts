import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { createTaskCanvas } from "../desktop/canvasApi.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  redoPlanGraphCommand,
  undoPlanGraphCommand
} from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import * as projectGraph from "../projectGraph/index.js";
import { loadProjectGraph, resolveProjectCanvasWorkspace } from "../projectGraph/index.js";
import { projectWithFourCrossTaskEdges } from "./projectDependencyHistoryTestHelpers.js";

async function projectWithRedoBranch() {
  const fixture = await projectWithFourCrossTaskEdges(false);
  const { canvas, original } = fixture;
  const { from, to } = original[0];
  const removed = await executePlanGraphCommand({
    projectRoot: canvas,
    command: { type: "removeCrossTaskDependency", from, to }
  });
  if (!removed.ok || removed.operationId === undefined)
    throw new Error("Expected original deletion history");
  const restored = await undoPlanGraphCommand({ projectRoot: canvas });
  if (!restored.ok) throw new Error("Expected original undo");
  return { ...fixture, oldId: removed.operationId, sourceVersion: restored.graphVersion };
}

describe("interrupted new project edit with an existing redo branch", () => {
  it.each([
    ["retry", "aborted insert"],
    ["retry with original base", "aborted insert"],
    ["undo", "aborted insert"],
    ["redo", "aborted insert"],
    ["retry with original base", "zero-row insert"],
    ["retry", "zero-row redo truncation"]
  ] as const)("recovers history through %s after %s", async (entryPoint, failure) => {
    const { root, canvas, original, oldId, sourceVersion, graphPath } =
      await projectWithRedoBranch();
    const { from, to } = original[3];
    const command = {
      type: "removeCrossTaskDependency",
      from,
      to,
      ...(entryPoint === "retry with original base" ? { baseGraphVersion: sourceVersion } : {})
    } as const;
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    const history = () => db.prepare("SELECT * FROM operation_log ORDER BY id").all();
    const pending = () => db.prepare("SELECT * FROM pending_project_graph_edit").get();
    const edges = async () => (await loadProjectGraph(root)).manifest.crossTaskEdges;
    const bytes = () => readFile(graphPath);
    try {
      const sourceBytes = await bytes();
      const oldRows = history();
      expect(oldRows).toEqual([
        expect.objectContaining({ id: oldId, undone_at: expect.any(String) })
      ]);
      expect(await edges()).toEqual(original);

      const [triggerBody, error] = {
        "aborted insert": [
          "BEFORE INSERT ON operation_log BEGIN SELECT RAISE(ABORT, 'interrupted project edit append'); END",
          "interrupted project edit append"
        ],
        "zero-row insert": [
          "BEFORE INSERT ON operation_log BEGIN SELECT RAISE(IGNORE); END",
          "insert a PlanGraph operation history row"
        ],
        "zero-row redo truncation": [
          "BEFORE DELETE ON operation_log WHEN OLD.undone_at IS NOT NULL BEGIN SELECT RAISE(IGNORE); END",
          "truncate the PlanGraph redo branch"
        ]
      }[failure];
      db.exec(`CREATE TRIGGER interrupted_project_edit ${triggerBody}`);
      await expect(executePlanGraphCommand({ projectRoot: canvas, command })).rejects.toThrow(
        error
      );
      const targetBytes = await bytes();
      expect(targetBytes).not.toEqual(sourceBytes);
      expect(await edges()).toEqual(original.slice(0, -1));
      expect(history()).toEqual(oldRows);
      expect(pending()).toMatchObject({ graph_version_before: sourceVersion });
      db.exec("DROP TRIGGER interrupted_project_edit");

      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      const { log } = await createSqlitePlanGraphStore({ projectRoot: reopened });
      const cursors = async () => [
        (await log.latestUndoable())?.id,
        (await log.latestRedoable())?.id
      ];
      expect(await cursors()).toEqual([undefined, oldId]);
      const options = { projectRoot: reopened };
      if (entryPoint === "retry with original base") {
        const currentPackage = await readFile(reopened.manifestFile);
        const next = original[1];
        await expect(
          executePlanGraphCommand({
            ...options,
            command: { type: "removeCrossTaskDependency", from: next.from, to: next.to }
          })
        ).resolves.toMatchObject({
          ok: false,
          diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
        });
        await expect(
          executePlanGraphCommand({
            ...options,
            command: {
              type: "updateTaskFields",
              taskId: "T-001",
              fields: { title: "Competing edit" }
            }
          })
        ).resolves.toMatchObject({
          ok: false,
          diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
        });
        await expect(createTaskCanvas(root, { name: "Competing canvas" })).rejects.toMatchObject({
          code: "graph_version_conflict"
        });
        await expect(log.clear()).rejects.toThrow("interrupted project graph edit");
        expect(await readFile(reopened.manifestFile)).toEqual(currentPackage);
        expect(await bytes()).toEqual(targetBytes);
        expect(await cursors()).toEqual([undefined, oldId]);
        expect(history()).toEqual(oldRows);
      }
      const result =
        entryPoint === "undo"
          ? await undoPlanGraphCommand(options)
          : entryPoint === "redo"
            ? await redoPlanGraphCommand(options)
            : await executePlanGraphCommand({ ...options, command });
      if (entryPoint === "redo") {
        expect(result).toMatchObject({
          ok: false,
          diagnostics: [expect.objectContaining({ code: "history_empty" })]
        });
      } else {
        expect(result).toMatchObject({
          ok: true,
          operationId: expect.any(Number),
          changedPaths: [graphPath]
        });
      }
      const newRows = history();
      expect(newRows).toEqual([
        expect.objectContaining({
          graph_version_before: sourceVersion,
          undone_at: entryPoint === "undo" ? expect.any(String) : null
        })
      ]);
      const id = newRows[0].id;
      expect(id).not.toBe(oldId);
      expect(id).toEqual(expect.any(Number));
      expect(Number.isSafeInteger(id) && Number(id) > 0).toBe(true);
      if (result.ok) expect(result.operationId).toBe(id);
      expect(pending()).toBeUndefined();
      if (entryPoint === "retry" || failure === "zero-row insert") {
        const repeated = await executePlanGraphCommand({
          ...options,
          command: { type: "removeCrossTaskDependency", from, to }
        });
        expect(repeated).toMatchObject({ ok: true, changedPaths: [] });
        if (repeated.ok) expect(repeated.operationId).toBeUndefined();
        expect(history()).toEqual(newRows);
      }
      if (entryPoint !== "undo") {
        expect(await cursors()).toEqual([id, undefined]);
        expect(await bytes()).toEqual(targetBytes);
        expect(await edges()).toEqual(original.slice(0, -1));
        await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
          ok: true,
          operationId: id
        });
      }
      expect(await cursors()).toEqual([undefined, id]);
      expect(await bytes()).toEqual(sourceBytes);
      expect(await edges()).toEqual(original);
      expect(history()).toEqual([{ ...newRows[0], undone_at: expect.any(String) }]);
      await expect(redoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: true,
        operationId: id
      });
      expect(await cursors()).toEqual([id, undefined]);
      expect(await bytes()).toEqual(targetBytes);
      expect(await edges()).toEqual(original.slice(0, -1));
      expect(history()).toEqual([{ ...newRows[0], undone_at: null }]);
    } finally {
      db.close();
    }
  });

  it("does not write a new graph if the recovery intent insert is skipped", async () => {
    const { canvas, original, graphPath, oldId } = await projectWithRedoBranch();
    const { from, to } = original[3];
    const { indexPath, log } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    try {
      const sourceBytes = await readFile(graphPath);
      db.exec(`CREATE TRIGGER ignored_project_edit_intent BEFORE INSERT ON pending_project_graph_edit
        BEGIN SELECT RAISE(IGNORE); END`);
      await expect(
        executePlanGraphCommand({
          projectRoot: canvas,
          command: { type: "removeCrossTaskDependency", from, to }
        })
      ).rejects.toThrow("stage the PlanGraph project edit");
      expect(await readFile(graphPath)).toEqual(sourceBytes);
      expect(await log.latestUndoable()).toBeNull();
      expect((await log.latestRedoable())?.id).toBe(oldId);
    } finally {
      db.close();
    }
  });

  it.each([
    "source",
    "third digest",
    "changed marker",
    "changed project identity"
  ] as const)("preserves the redo branch at %s after a graph file write failure", async (state) => {
    const { root, canvas, original, oldId, sourceVersion, graphPath } =
      await projectWithRedoBranch();
    const { from, to } = original[3];
    const command = {
      type: "removeCrossTaskDependency",
      from,
      to,
      baseGraphVersion: sourceVersion
    } as const;
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    const pending = () => db.prepare("SELECT * FROM pending_project_graph_edit").get();
    const old = () => db.prepare("SELECT * FROM operation_log WHERE id = ?").get(oldId);
    try {
      const oldRow = old();
      const sourceBytes = await readFile(graphPath);
      const write = vi.spyOn(projectGraph, "writeProjectGraph").mockImplementationOnce(async () => {
        expect(pending()).toMatchObject({
          graph_version_before: sourceVersion,
          graph_version_after: expect.any(String)
        });
        throw new Error("interrupted graph write");
      });
      try {
        await expect(executePlanGraphCommand({ projectRoot: canvas, command })).rejects.toThrow(
          "interrupted graph write"
        );
      } finally {
        write.mockRestore();
      }
      expect(await readFile(graphPath)).toEqual(sourceBytes);
      expect(old()).toEqual(oldRow);
      if (state === "third digest") {
        const { workspace, manifest } = await loadProjectGraph(root);
        await projectGraph.writeProjectGraph(workspace, {
          ...manifest,
          canvases: [
            { ...manifest.canvases[0], title: "Outside edit" },
            ...manifest.canvases.slice(1)
          ]
        });
      }
      if (state === "changed marker")
        db.prepare("UPDATE operation_log SET undone_at = ? WHERE id = ?").run(
          "changed timestamp",
          oldId
        );
      if (state === "changed project identity")
        db.prepare("UPDATE pending_project_graph_edit SET project_identity = ?").run(
          "different project"
        );
      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      const { log } = await createSqlitePlanGraphStore({ projectRoot: reopened });
      if (state !== "source") {
        const rejectedGraph = await readFile(graphPath);
        const rejectedIntent = pending();
        const rejectedHistory = old();
        const conflict = {
          ok: false,
          changedPaths: [],
          diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
        };
        await expect(
          executePlanGraphCommand({ projectRoot: reopened, command })
        ).resolves.toMatchObject(conflict);
        await expect(redoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject(
          conflict
        );
        expect(await readFile(graphPath)).toEqual(rejectedGraph);
        expect(pending()).toEqual(rejectedIntent);
        expect(old()).toEqual(rejectedHistory);
        expect((await log.latestRedoable())?.id).toBe(oldId);
        return;
      }
      await expect(redoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
        ok: true,
        operationId: oldId
      });
      expect(pending()).toBeUndefined();
      expect(old()).toEqual({ ...oldRow, undone_at: null });
      expect((await log.latestUndoable())?.id).toBe(oldId);
      expect(await log.latestRedoable()).toBeNull();
      expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual(original.slice(1));
      await expect(undoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
        ok: true,
        operationId: oldId
      });
      expect(await readFile(graphPath)).toEqual(sourceBytes);
    } finally {
      db.close();
    }
  });
});
