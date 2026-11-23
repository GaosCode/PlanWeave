import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTaskCanvas, duplicateTaskCanvas, renameTaskCanvas } from "../desktop/canvasApi.js";
import {
  createDesktopPackageFileSnapshot,
  refreshPackageFileChanges
} from "../desktop/fileSyncApi.js";
import { bulkRemoveGraphItems } from "../desktop/graph/editModelDependency.js";
import { applyAuthorizedCanvasCommand } from "../graph/canvasCommandPort.js";
import { initWorkspace } from "../initWorkspace.js";
import * as json from "../json.js";
import { writeJsonFile } from "../json.js";
import { capturePackageSnapshot, restorePackageSnapshot } from "../package/packageSnapshot.js";
import { writeNewCanvasStorageIdentity } from "../package/packageStorageIdentity.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  loadPlanGraphPackage,
  redoPlanGraphCommand,
  undoPlanGraphCommand
} from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import { loadProjectGraph, resolveProjectCanvasWorkspace } from "../projectGraph/index.js";
import type { ProjectWorkspace } from "../types.js";
import { basicManifest, createTestWorkspace } from "./promptTestHelpers.js";

const removeFirst = {
  type: "removeTaskDependency",
  fromTaskId: "T-001",
  toTaskId: "T-002"
} as const;

const originalEdges = [
  { from: "T-001", to: "T-002", type: "depends_on" },
  { from: "T-001", to: "T-003", type: "depends_on" }
];

async function canvasWithOrderedDependencies(mixed: boolean, withPeer = false) {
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

async function inspectCanvasHistory(canvas: ProjectWorkspace, id: number) {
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

async function rejectCursorWrite(canvas: ProjectWorkspace, replay: typeof undoPlanGraphCommand) {
  const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
  const fault = await openDatabase(indexPath);
  try {
    fault.exec(`CREATE TRIGGER canvas_cursor_failure BEFORE UPDATE OF undone_at ON operation_log
      BEGIN SELECT RAISE(ABORT, 'interrupted canvas history cursor'); END`);
    await expect(replay({ projectRoot: canvas })).rejects.toThrow(
      "interrupted canvas history cursor"
    );
    fault.exec("DROP TRIGGER canvas_cursor_failure");
  } finally {
    fault.close();
  }
}

describe("canvas dependency replay interrupted at the SQLite cursor write", () => {
  it.each([
    ["undo", "canvas only"],
    ["redo", "canvas only"],
    ["undo", "mixed"],
    ["redo", "mixed"]
  ] as const)("recovers %s with %s history after reopening", async (direction, history) => {
    const { root, canvas, crossId } = await canvasWithOrderedDependencies(history === "mixed");
    const originalBytes = await readFile(canvas.manifestFile);
    const removed = await executePlanGraphCommand({ projectRoot: canvas, command: removeFirst });
    if (!removed.ok || removed.operationId === undefined) throw new Error("Expected deletion");
    const id = removed.operationId;
    const removedBytes = await readFile(canvas.manifestFile);
    const undo = direction === "undo";
    const replay = undo ? undoPlanGraphCommand : redoPlanGraphCommand;
    if (!undo)
      await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
        ok: true
      });
    const before = await inspectCanvasHistory(canvas, id);
    expect(before).toMatchObject({
      bytes: undo ? removedBytes : originalBytes,
      edges: undo ? originalEdges.slice(1) : originalEdges,
      undo: undo ? id : crossId,
      redo: undo ? undefined : id,
      row: { undone_at: undo ? null : expect.any(String) }
    });
    const bytes = undo ? originalBytes : removedBytes;
    const edges = undo ? originalEdges : originalEdges.slice(1);
    await rejectCursorWrite(canvas, replay);
    expect(await inspectCanvasHistory(canvas, id)).toEqual({ ...before, bytes, edges });
    const reopened = await resolveProjectCanvasWorkspace(root, "default");
    const options = { projectRoot: reopened };
    expect(await inspectCanvasHistory(reopened, id)).toEqual({ ...before, bytes, edges });
    await expect(replay(options)).resolves.toMatchObject({ ok: true, operationId: id });
    expect(await inspectCanvasHistory(reopened, id)).toEqual({
      bytes,
      edges,
      undo: undo ? crossId : id,
      redo: undo ? id : undefined,
      row: { ...before.row, undone_at: undo ? expect.any(String) : null }
    });

    await expect(
      (undo ? redoPlanGraphCommand : undoPlanGraphCommand)(options)
    ).resolves.toMatchObject({
      ok: true,
      operationId: id
    });
    expect(await inspectCanvasHistory(reopened, id)).toMatchObject({
      bytes: before.bytes,
      edges: before.edges,
      undo: before.undo,
      redo: before.redo,
      row: { ...before.row, undone_at: undo ? null : expect.any(String) }
    });
    if (undo)
      await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: true,
        operationId: id
      });
    if (crossId !== undefined) {
      await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: true,
        operationId: crossId
      });
      expect((await loadProjectGraph(root)).manifest.edges).toEqual([]);
      await expect(redoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: true,
        operationId: crossId
      });
      expect((await loadProjectGraph(root)).manifest.edges).toHaveLength(1);
      expect(await readFile(reopened.manifestFile)).toEqual(originalBytes);
    }
  });

  it.each([
    ["undo", "bulk"],
    ["redo", "staged"],
    ["undo", "recorded edit"],
    ["undo", "opposite replay"]
  ] as const)("keeps a consistent timeline for watcher %s followed by %s", async (direction, write) => {
    const { root, canvas, crossId, peer } = await canvasWithOrderedDependencies(true, true);
    if (!peer) throw new Error("Expected independent canvas");
    const other = await resolveProjectCanvasWorkspace(root, peer.canvasId);
    const originalBytes = await readFile(canvas.manifestFile);
    const removed = await executePlanGraphCommand({ projectRoot: canvas, command: removeFirst });
    if (!removed.ok || removed.operationId === undefined) throw new Error("Expected deletion");
    const id = removed.operationId;
    const removedBytes = await readFile(canvas.manifestFile);
    const undo = direction === "undo";
    const replay = undo ? undoPlanGraphCommand : redoPlanGraphCommand;
    if (!undo)
      await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
        ok: true,
        operationId: id
      });
    await createDesktopPackageFileSnapshot(canvas);
    const before = await inspectCanvasHistory(canvas, id);
    await rejectCursorWrite(canvas, replay);
    const bytes = undo ? originalBytes : removedBytes;
    const edges = undo ? originalEdges : originalEdges.slice(1);
    expect(await inspectCanvasHistory(canvas, id)).toEqual({ ...before, bytes, edges });
    const reopened = await resolveProjectCanvasWorkspace(root, "default");
    await expect(
      refreshPackageFileChanges(reopened, { changedPaths: ["manifest.json"] })
    ).resolves.toMatchObject({ ok: true });
    const watched = await inspectCanvasHistory(reopened, id);
    expect(watched).toMatchObject({
      bytes,
      edges,
      undo: undo ? crossId : id,
      redo: undo ? id : undefined,
      row: { undone_at: undo ? expect.any(String) : null }
    });
    const { indexPath, log } = await createSqlitePlanGraphStore({ projectRoot: reopened });
    const db = await openDatabase(indexPath);
    try {
      const receipts = () =>
        db.prepare("SELECT * FROM completed_project_graph_history_replay").all();
      const receipt = receipts();
      expect(receipt).toEqual([
        expect.objectContaining({ operation_id: id, replay_direction: direction })
      ]);
      await expect(log.clear()).rejects.toThrow("interrupted canvas replay");
      if (write === "opposite replay") {
        await expect(redoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
          ok: true,
          operationId: id
        });
        expect(await inspectCanvasHistory(reopened, id)).toEqual({
          ...watched,
          bytes: removedBytes,
          edges: originalEdges.slice(1),
          undo: id,
          redo: undefined,
          row: { ...watched.row, undone_at: null }
        });
        expect(receipts()).toEqual([]);
        return;
      }
      if (write === "recorded edit") {
        const command = {
          type: "updateTaskFields",
          taskId: "T-001",
          fields: { title: "Recorded title" }
        } as const;
        const conflict = {
          ok: false,
          changedPaths: [],
          diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
        };
        await expect(
          executePlanGraphCommand({ projectRoot: reopened, command, recordOperation: false })
        ).resolves.toMatchObject(conflict);
        await expect(
          executePlanGraphCommand({
            projectRoot: reopened,
            command,
            indexPath: join(dirname(indexPath), "separate.sqlite")
          })
        ).resolves.toMatchObject(conflict);
        expect(await inspectCanvasHistory(reopened, id)).toEqual(watched);
        expect(receipts()).toEqual(receipt);
        const recorded = await executePlanGraphCommand({
          projectRoot: reopened,
          command,
          indexPath
        });
        if (!recorded.ok || recorded.operationId === undefined)
          throw new Error("Expected tracked edit");
        expect(recorded.operationId).toBeGreaterThan(id);
        expect(receipts()).toEqual([]);
        expect(await inspectCanvasHistory(reopened, id)).toMatchObject({
          edges,
          undo: recorded.operationId,
          redo: undefined,
          row: undefined
        });
        await expect(undoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
          ok: true
        });
        expect(await readFile(reopened.manifestFile)).toEqual(originalBytes);
        expect((await log.latestUndoable())?.id).toBe(crossId);
        expect((await log.latestRedoable())?.id).toBe(recorded.operationId);
        return;
      }
      await expect(
        applyAuthorizedCanvasCommand({
          projectRoot: reopened,
          canvasId: "default",
          intent: {
            kind: "update_layout",
            nodes: [{ nodeId: "T-001", x: 20, y: 40 }],
            updatedAt: "2026-11-23T00:00:00.000Z"
          }
        })
      ).resolves.toMatchObject({ ok: true });
      const staged = (workspace: ProjectWorkspace, canvasId: string) =>
        applyAuthorizedCanvasCommand({
          projectRoot: workspace,
          canvasId,
          intent: {
            kind: "update_task_fields",
            taskId: "T-001",
            fields: { title: "Changed by staged edit" }
          }
        });
      const peerBytes = await readFile(other.manifestFile);
      await createDesktopPackageFileSnapshot(other);
      await expect(staged(other, peer.canvasId)).resolves.toMatchObject({ ok: true });
      expect(await readFile(other.manifestFile)).not.toEqual(peerBytes);
      await expect(
        refreshPackageFileChanges(other, { changedPaths: ["manifest.json"] })
      ).resolves.toMatchObject({ ok: true });
      const competing = await (write === "bulk"
        ? bulkRemoveGraphItems(reopened, {
            taskDependencyEdges: [{ dependentTaskId: "T-001", dependsOnTaskId: "T-003" }]
          }).catch((error: unknown) => error)
        : staged(reopened, "default"));
      const afterWrite = await inspectCanvasHistory(reopened, id);
      const afterWriteReceipts = receipts();
      const retry = await replay({ projectRoot: reopened });
      expect({ competing, retry }).toMatchObject({
        competing: { code: write === "bulk" ? "graph_version_conflict" : "mutation_failed" },
        retry: { ok: true, operationId: id }
      });
      expect(afterWrite).toEqual(watched);
      expect(afterWriteReceipts).toEqual(receipt);
      expect(await inspectCanvasHistory(reopened, id)).toEqual(watched);
      expect(receipts()).toEqual([]);
      if (!undo)
        await expect(undoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
          ok: true,
          operationId: id
        });
      await expect(undoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
        ok: true,
        operationId: crossId
      });
      expect((await loadProjectGraph(root)).manifest.edges).toEqual([]);
      expect(await readFile(reopened.manifestFile)).toEqual(originalBytes);
    } finally {
      db.close();
    }
  });

  it.each([
    "undo",
    "redo"
  ] as const)("replays %s when the first file commit fails at the source", async (direction) => {
    const { root, canvas, crossId } = await canvasWithOrderedDependencies(true);
    const originalBytes = await readFile(canvas.manifestFile);
    const removed = await executePlanGraphCommand({ projectRoot: canvas, command: removeFirst });
    if (!removed.ok || removed.operationId === undefined) throw new Error("Expected deletion");
    const id = removed.operationId;
    const removedBytes = await readFile(canvas.manifestFile);
    if (direction === "redo") {
      await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
        ok: true,
        operationId: id
      });
    }
    const before = await inspectCanvasHistory(canvas, id);
    const replay = direction === "undo" ? undoPlanGraphCommand : redoPlanGraphCommand;
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const write = json.writeJsonFile;
    const commit = vi.spyOn(json, "writeJsonFile").mockImplementation(async (path, ...args) => {
      if (path !== canvas.manifestFile) return write(path, ...args);
      const db = await openDatabase(indexPath);
      try {
        expect(
          db.prepare("SELECT operation_id FROM pending_project_graph_history_cleanup").get()
        ).toEqual({ operation_id: id });
      } finally {
        db.close();
      }
      throw new Error("interrupted before canvas write");
    });
    try {
      await expect(replay({ projectRoot: canvas })).rejects.toThrow(
        "interrupted before canvas write"
      );
    } finally {
      commit.mockRestore();
    }
    const reopened = await resolveProjectCanvasWorkspace(root, "default");
    expect(await inspectCanvasHistory(reopened, id)).toEqual(before);
    await expect(replay({ projectRoot: reopened })).resolves.toMatchObject({
      ok: true,
      operationId: id
    });
    expect(await inspectCanvasHistory(reopened, id)).toEqual({
      bytes: direction === "undo" ? originalBytes : removedBytes,
      edges: direction === "undo" ? originalEdges : originalEdges.slice(1),
      undo: direction === "undo" ? crossId : id,
      redo: direction === "undo" ? id : undefined,
      row: { ...before.row, undone_at: direction === "undo" ? expect.any(String) : null }
    });
  });

  it.each([
    "third version",
    "replaced storage",
    "undo cursor",
    "redo cursor"
  ] as const)("keeps the interrupted replay when the %s no longer matches", async (diverged) => {
    const { root, canvas } = await canvasWithOrderedDependencies(true);
    const peer = await duplicateTaskCanvas(root, "default", { name: "Identical canvas" });
    const snapshot =
      diverged === "third version"
        ? await capturePackageSnapshot({ projectRoot: canvas })
        : undefined;
    const removed = await executePlanGraphCommand({ projectRoot: canvas, command: removeFirst });
    if (!removed.ok || removed.operationId === undefined) throw new Error("Expected deletion");
    const id = removed.operationId;
    await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
      ok: true,
      operationId: id
    });
    await rejectCursorWrite(canvas, redoPlanGraphCommand);
    const { indexPath, log } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    try {
      const intent = () => db.prepare("SELECT * FROM pending_project_graph_history_cleanup").get();
      const pending = intent();
      expect(pending).toBeDefined();
      if (diverged === "third version") {
        const { manifest } = await loadPlanGraphPackage(canvas);
        await writeJsonFile(canvas.manifestFile, {
          ...manifest,
          project: { ...manifest.project, description: "External change" }
        });
      } else if (diverged === "replaced storage") {
        await writeNewCanvasStorageIdentity(canvas);
      } else {
        db.prepare(`INSERT INTO operation_log
          (project_root, workspace_ref_json, graph_version_before, graph_version_after, command_json, inverse_json, affected_json, created_at, undone_at)
          SELECT project_root, workspace_ref_json, graph_version_before, graph_version_after, command_json, inverse_json, affected_json, created_at, ?
          FROM operation_log WHERE id = ?`).run(
          diverged === "undo cursor" ? null : "2200-01-01T00:00:00.000Z",
          id
        );
      }
      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      const other = await resolveProjectCanvasWorkspace(root, peer.canvasId);
      const peerBefore = await readFile(other.manifestFile);
      const third = await inspectCanvasHistory(reopened, id);
      const conflict = {
        ok: false,
        changedPaths: [],
        diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
      };
      await expect(redoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject(
        conflict
      );
      await expect(undoPlanGraphCommand({ projectRoot: other })).resolves.toMatchObject(conflict);
      await expect(
        executePlanGraphCommand({
          projectRoot: reopened,
          recordOperation: false,
          command: {
            type: "updateTaskFields",
            taskId: "T-001",
            fields: { title: "Competing canvas edit" }
          }
        })
      ).resolves.toMatchObject(conflict);
      await expect(
        executePlanGraphCommand({
          projectRoot: other,
          command: {
            type: "addCanvasDependency",
            fromCanvasId: "default",
            toCanvasId: peer.canvasId
          }
        })
      ).resolves.toMatchObject(conflict);
      await expect(renameTaskCanvas(root, peer.canvasId, "Competing rename")).rejects.toMatchObject(
        { code: "graph_version_conflict" }
      );
      if (diverged === "third version") {
        await expect(
          bulkRemoveGraphItems(reopened, {
            taskDependencyEdges: [{ dependentTaskId: "T-001", dependsOnTaskId: "T-003" }]
          })
        ).rejects.toMatchObject({ code: "graph_version_conflict" });
        await expect(
          applyAuthorizedCanvasCommand({
            projectRoot: reopened,
            canvasId: "default",
            intent: {
              kind: "update_task_fields",
              taskId: "T-001",
              fields: { title: "Competing authorized edit" }
            }
          })
        ).resolves.toMatchObject({
          ok: false,
          code: "mutation_failed",
          detail: expect.stringContaining("interrupted canvas replay")
        });
        await expect(
          applyAuthorizedCanvasCommand({
            projectRoot: reopened,
            canvasId: "default",
            intent: {
              kind: "update_layout",
              nodes: [{ nodeId: "T-001", x: 20, y: 40 }],
              updatedAt: "2026-11-23T00:00:00.000Z"
            }
          })
        ).resolves.toMatchObject({ ok: true });
        if (!snapshot) throw new Error("Expected original snapshot");
        await expect(
          restorePackageSnapshot({ projectRoot: reopened, snapshot: snapshot.snapshot })
        ).rejects.toMatchObject({ code: "graph_version_conflict" });
      }
      await expect(initWorkspace({ projectRoot: root, resetPackage: true })).rejects.toMatchObject({
        code: "graph_version_conflict"
      });
      await expect(log.clear()).rejects.toThrow("interrupted canvas replay");
      expect(await readFile(other.manifestFile)).toEqual(peerBefore);
      expect(await inspectCanvasHistory(reopened, id)).toEqual(third);
      expect(intent()).toEqual(pending);
    } finally {
      db.close();
    }
  });

  it("migrates old SQLite replay tables and replays pre-identity canvas history", async () => {
    const { canvas } = await canvasWithOrderedDependencies(false);
    const originalBytes = await readFile(canvas.manifestFile);
    const removed = await executePlanGraphCommand({ projectRoot: canvas, command: removeFirst });
    if (!removed.ok || removed.operationId === undefined) throw new Error("Expected deletion");
    const id = removed.operationId;
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    try {
      db.exec(`ALTER TABLE pending_project_graph_history_cleanup DROP COLUMN replay_canvas;
        ALTER TABLE pending_project_graph_history_cleanup DROP COLUMN replay_peer_cursor;
        ALTER TABLE completed_project_graph_history_replay DROP COLUMN replay_canvas;`);
      db.prepare("UPDATE operation_log SET workspace_ref_json = NULL WHERE id = ?").run(id);
    } finally {
      db.close();
    }
    await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
      ok: true,
      operationId: id
    });
    expect(await readFile(canvas.manifestFile)).toEqual(originalBytes);
    await expect(redoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
      ok: true,
      operationId: id
    });
    expect((await loadPlanGraphPackage(canvas)).manifest.edges).toEqual(originalEdges.slice(1));
  });

  it.each([
    "undo",
    "redo"
  ] as const)("rejects %s with a wrong target digest before writing", async (direction) => {
    const { root, canvas } = await canvasWithOrderedDependencies(true);
    const removed = await executePlanGraphCommand({ projectRoot: canvas, command: removeFirst });
    if (!removed.ok || removed.operationId === undefined) throw new Error("Expected deletion");
    const id = removed.operationId;
    if (direction === "redo")
      await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
        ok: true,
        operationId: id
      });
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    try {
      const field = direction === "undo" ? "graph_version_before" : "graph_version_after";
      db.prepare(`UPDATE operation_log SET ${field} = ? WHERE id = ?`).run(
        `pgv-pkg-${"9".repeat(64)}`,
        id
      );
    } finally {
      db.close();
    }
    const before = await inspectCanvasHistory(canvas, id);
    const reopened = await resolveProjectCanvasWorkspace(root, "default");
    const replay = direction === "undo" ? undoPlanGraphCommand : redoPlanGraphCommand;
    await expect(replay({ projectRoot: reopened })).resolves.toMatchObject({
      ok: false,
      changedPaths: [],
      diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
    });
    expect(await inspectCanvasHistory(reopened, id)).toEqual(before);
  });
});
