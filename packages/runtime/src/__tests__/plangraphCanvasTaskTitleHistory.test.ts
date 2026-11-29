import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { updateTaskFields, updateTaskTitle } from "../desktop/graphApi.js";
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

async function retryTitleInFreshProcess(root: string, title: string, baseTitle: string) {
  const script = `
    const { updateTaskTitle } = await import(${JSON.stringify(new URL("../desktop/graphApi.ts", import.meta.url).href)});
    const [root, title, baseTitle] = process.argv.slice(1);
    process.stdout.write(JSON.stringify(await updateTaskTitle(root, "T-001", title, { baseTitle })));
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script, root, title, baseTitle],
    { timeout: 10_000 }
  );
  return JSON.parse(stdout);
}

describe("canvas task title history", () => {
  it("rejects a stale base title even when the requested value matches the peer title", async () => {
    const { canvas } = await canvasWithOrderedDependencies(false);
    const { manifest } = await loadPlanGraphPackage(canvas);
    const baseTitle = manifest.nodes[0].title;
    await expect(updateTaskTitle(canvas, "T-001", "Peer title")).resolves.toMatchObject({
      ok: true
    });
    const { log, indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const peer = await log.latestUndoable();
    if (!peer) throw new Error("Expected peer history");
    const db = await openDatabase(indexPath);
    try {
      const rows = () => db.prepare("SELECT * FROM operation_log ORDER BY id").all();
      const before = await inspectCanvasHistory(canvas, peer.id);
      const peerRows = rows();
      expect(before).toMatchObject({ edges: originalEdges, undo: peer.id, redo: undefined });
      for (const title of ["Local draft", "Peer title"]) {
        await expect(updateTaskTitle(canvas, "T-001", title, { baseTitle })).resolves.toMatchObject(
          {
            ok: false,
            diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
          }
        );
        expect(await inspectCanvasHistory(canvas, peer.id)).toEqual(before);
        expect(rows()).toEqual(peerRows);
      }
      await expect(
        updateTaskTitle(canvas, "T-001", "Local retry", { baseTitle: "Peer title" })
      ).resolves.toMatchObject({ ok: true });
      expect(rows()).toHaveLength(2);
      expect((await loadPlanGraphPackage(canvas)).manifest.nodes[0].title).toBe("Local retry");
    } finally {
      db.close();
    }
  });

  it("accepts the exact original title after other task and field edits", async () => {
    const { canvas } = await canvasWithOrderedDependencies(false);
    const { manifest } = await loadPlanGraphPackage(canvas);
    const baseTitle = "  Original task \t";
    manifest.nodes[0].title = baseTitle;
    await writeJsonFile(canvas.manifestFile, manifest);
    await expect(updateTaskTitle(canvas, "T-002", "Peer task title")).resolves.toMatchObject({
      ok: true
    });
    await expect(
      updateTaskFields(canvas, "T-001", { acceptance: ["Peer criterion"] })
    ).resolves.toMatchObject({ ok: true });
    await expect(
      updateTaskTitle(canvas, "T-001", "Wrong", { baseTitle: baseTitle.trim() })
    ).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
    });
    await expect(
      updateTaskTitle(canvas, "T-001", "Local title", { baseTitle })
    ).resolves.toMatchObject({ ok: true });
    const { manifest: saved } = await loadPlanGraphPackage(canvas);
    expect(saved.nodes[0]).toMatchObject({ title: "Local title", acceptance: ["Peer criterion"] });
    expect(saved.nodes[1].title).toBe("Peer task title");
    expect(saved.edges).toEqual(originalEdges);
  });

  it.each([
    "source",
    "target"
  ] as const)("recovers an exact same-value pending rename with the %s title", async (retryBase) => {
    const { root, canvas, oldId } = await canvasWithRedoBranch("canvas only");
    const { indexPath, log } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    const title = "Interrupted rename";
    try {
      const originalTitle = (await loadPlanGraphPackage(canvas)).manifest.nodes[0].title;
      const state = async () => ({
        ...(await inspectCanvasHistory(canvas, oldId)),
        rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
        pending: db.prepare("SELECT * FROM pending_project_graph_edit").get()
      });
      const before = await state();
      db.exec(`CREATE TRIGGER title_append_failure BEFORE INSERT ON operation_log
        BEGIN SELECT RAISE(ABORT, 'interrupted title append'); END`);
      try {
        await expect(
          updateTaskTitle(canvas, "T-001", title, { baseTitle: originalTitle })
        ).rejects.toThrow("interrupted title append");
      } finally {
        db.exec("DROP TRIGGER title_append_failure");
      }
      const interrupted = await state();
      expect(interrupted).toMatchObject({
        rows: before.rows,
        undo: undefined,
        redo: oldId,
        edges: originalEdges
      });
      expect(interrupted.pending).toBeDefined();
      expect(interrupted.bytes).not.toEqual(before.bytes);
      await expect(retryTitleInFreshProcess(root, title, "Unrelated title")).resolves.toMatchObject(
        { ok: false, diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })] }
      );
      expect(await state()).toEqual(interrupted);
      const baseTitle = retryBase === "source" ? originalTitle : title;
      await expect(retryTitleInFreshProcess(root, title, baseTitle)).resolves.toMatchObject({
        ok: true
      });
      const latest = await log.latestUndoable();
      if (!latest) throw new Error("Expected recovered title history");
      const after = await state();
      expect(after).toMatchObject({
        bytes: interrupted.bytes,
        edges: originalEdges,
        undo: latest.id,
        redo: undefined
      });
      expect(after.rows).toHaveLength(1);
      expect(after.rows[0]).toMatchObject({ id: latest.id, undone_at: null });
      expect(after.pending).toBeUndefined();
      await expect(retryTitleInFreshProcess(root, title, title)).resolves.toMatchObject({
        ok: true
      });
      expect(await state()).toEqual(after);
      await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
        ok: true
      });
      expect(await state()).toMatchObject({
        bytes: before.bytes,
        edges: originalEdges,
        undo: undefined,
        redo: latest.id
      });
      await expect(redoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
        ok: true
      });
      expect(await state()).toEqual(after);
    } finally {
      db.close();
    }
  });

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
