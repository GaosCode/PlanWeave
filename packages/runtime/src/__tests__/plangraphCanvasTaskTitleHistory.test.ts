import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { updateTaskFields } from "../desktop/graph/editModelUpdate.js";
import { writeJsonFile } from "../json.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  loadPlanGraphPackage,
  redoPlanGraphCommand,
  undoPlanGraphCommand
} from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import { resolveProjectCanvasWorkspace } from "../projectGraph/index.js";
import {
  canvasWithOrderedDependencies,
  canvasWithRedoBranch,
  inspectCanvasHistory,
  originalEdges,
  rejectAppend,
  runCanvasInFreshProcess
} from "./canvasDependencyHistoryTestHelpers.js";

const conflict = {
  ok: false,
  changedPaths: [],
  diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
};

describe("canvas task title history", () => {
  it.each([
    ["surrounding whitespace", "  Original task \t"],
    ["only whitespace", " \t "]
  ])("preserves old titles with %s through undo and redo", async (_label, originalTitle) => {
    const { canvas } = await canvasWithOrderedDependencies(false);
    const options = { projectRoot: canvas };
    const { manifest } = await loadPlanGraphPackage(canvas);
    manifest.nodes[0].title = originalTitle;
    await writeJsonFile(canvas.manifestFile, manifest);
    const sourceBytes = await readFile(canvas.manifestFile);
    const source = await loadPlanGraphPackage(canvas);
    expect(source.manifest.nodes[0].title).toBe(originalTitle);
    await expect(
      executePlanGraphCommand({
        ...options,
        command: { type: "updateTaskFields", taskId: "T-001", fields: { title: " \t " } }
      })
    ).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "command_validation_failed" })]
    });
    expect(await readFile(canvas.manifestFile)).toEqual(sourceBytes);
    const result = await executePlanGraphCommand({
      ...options,
      command: {
        type: "updateTaskFields",
        taskId: "T-001",
        fields: { title: "  New title  " },
        baseGraphVersion: source.graph.graphVersion
      }
    });
    expect(result).toMatchObject({ ok: true, operationId: expect.any(Number) });
    if (!result.ok || result.operationId === undefined) throw new Error("Expected title history");
    const id = result.operationId;
    const target = await inspectCanvasHistory(canvas, id);
    expect((await loadPlanGraphPackage(canvas)).manifest.nodes[0].title).toBe("New title");
    expect(target).toMatchObject({
      edges: originalEdges,
      undo: id,
      redo: undefined,
      row: { undone_at: null }
    });
    await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
      ok: true,
      graphVersion: source.graph.graphVersion
    });
    expect(await inspectCanvasHistory(canvas, id)).toEqual({
      ...target,
      bytes: sourceBytes,
      undo: undefined,
      redo: id,
      row: { ...target.row, undone_at: expect.any(String) }
    });
    await expect(redoPlanGraphCommand(options)).resolves.toMatchObject({
      ok: true,
      graphVersion: result.graphVersion
    });
    expect(await inspectCanvasHistory(canvas, id)).toEqual(target);
  });

  it.each([
    "undo",
    "redo"
  ] as const)("keeps the title and history unchanged on a mismatched %s target version", async (direction) => {
    const { canvas } = await canvasWithOrderedDependencies(false);
    const options = { projectRoot: canvas };
    const command = {
      type: "updateTaskFields",
      taskId: "T-001",
      fields: { title: "New title" }
    } as const;
    const edited = await executePlanGraphCommand({ ...options, command });
    if (!edited.ok || edited.operationId === undefined) throw new Error("Expected title history");
    const id = edited.operationId;
    if (direction === "redo")
      await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({ ok: true });
    const { indexPath } = await createSqlitePlanGraphStore(options);
    const db = await openDatabase(indexPath);
    try {
      const versionColumn = direction === "undo" ? "graph_version_before" : "graph_version_after";
      db.prepare(`UPDATE operation_log SET ${versionColumn} = ? WHERE id = ?`).run(
        `pgv-pkg-${"9".repeat(64)}`,
        id
      );
      const before = await inspectCanvasHistory(canvas, id);
      const replay = direction === "undo" ? undoPlanGraphCommand : redoPlanGraphCommand;
      await expect(replay(options)).resolves.toMatchObject(conflict);
      expect(await inspectCanvasHistory(canvas, id)).toEqual(before);
      expect(
        db.prepare("SELECT * FROM pending_project_graph_history_cleanup").get()
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it.each([
    "target",
    "source",
    "no fault"
  ] as const)("records a title edit once with %s", async (retryBase) => {
    const { root, canvas, oldId, sourceVersion } = await canvasWithRedoBranch("canvas only");
    const { indexPath, log } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    const state = async () => ({
      ...(await inspectCanvasHistory(canvas, oldId)),
      title: (await loadPlanGraphPackage(canvas)).manifest.nodes[0].title,
      rows: db.prepare("SELECT id, undone_at FROM operation_log ORDER BY id").all(),
      pending: db.prepare("SELECT * FROM pending_project_graph_edit").get()
    });
    try {
      const before = await state();
      const title = "After database failure";
      const command = {
        type: "updateTaskFields",
        taskId: "T-001",
        fields: { title, basePromptHash: undefined },
        baseGraphVersion: sourceVersion
      } as const;
      expect(before).toMatchObject({ edges: originalEdges, undo: undefined, redo: oldId });
      expect(before.rows).toEqual([{ id: oldId, undone_at: expect.any(String) }]);
      if (retryBase !== "no fault") await rejectAppend(canvas, command);
      const interrupted = await state();
      const retryVersion = (await loadPlanGraphPackage(canvas)).graph.graphVersion;
      if (retryBase === "source") {
        await expect(
          runCanvasInFreshProcess(root, "edit", {
            ...command,
            fields: { title: "Another title" },
            baseGraphVersion: retryVersion
          })
        ).resolves.toMatchObject(conflict);
        expect(await state()).toEqual(interrupted);
      }
      const retry = await runCanvasInFreshProcess(root, "edit", {
        ...command,
        baseGraphVersion: retryBase === "target" ? retryVersion : sourceVersion
      });
      expect(retry).toMatchObject({ ok: true, operationId: expect.any(Number) });
      const entry = await log.latestUndoable();
      if (!entry) throw new Error("Expected title edit history");
      const after = await state();
      expect(entry.id).toBeGreaterThan(oldId);
      expect(retry).toMatchObject({ operationId: entry.id, changedPaths: [canvas.manifestFile] });
      expect(after).toMatchObject({ title, edges: originalEdges, undo: entry.id, redo: undefined });
      expect(after.rows).toEqual([{ id: entry.id, undone_at: null }]);
      expect(after.pending).toBeUndefined();
      expect(after.bytes).not.toEqual(before.bytes);
      if (retryBase !== "no fault") {
        expect(interrupted).toEqual({
          ...before,
          title,
          bytes: after.bytes,
          pending: expect.objectContaining({
            graph_version_before: sourceVersion,
            graph_version_after: entry.graphVersionAfter
          })
        });
      }
      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      const options = { projectRoot: reopened };
      const duplicate = await executePlanGraphCommand({
        ...options,
        command: { ...command, baseGraphVersion: entry.graphVersionAfter }
      });
      expect(duplicate).toMatchObject({ ok: true, changedPaths: [] });
      expect(duplicate).not.toHaveProperty("operationId");
      expect(await state()).toEqual(after);
      await expect(
        updateTaskFields(
          reopened,
          command.taskId,
          { title },
          { baseGraphVersion: entry.graphVersionAfter }
        )
      ).resolves.toMatchObject({ ok: true, graphVersion: entry.graphVersionAfter });
      expect(await state()).toEqual(after);
      await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: true,
        graphVersion: sourceVersion
      });
      expect(await state()).toEqual({
        ...after,
        bytes: before.bytes,
        title: before.title,
        undo: undefined,
        redo: entry.id,
        rows: [{ id: entry.id, undone_at: expect.any(String) }]
      });
      await expect(redoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: true,
        graphVersion: entry.graphVersionAfter
      });
      expect(await state()).toEqual(after);
    } finally {
      db.close();
    }
  });
});
