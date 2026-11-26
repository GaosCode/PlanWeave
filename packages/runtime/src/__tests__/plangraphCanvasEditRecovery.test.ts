import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { renameTaskCanvas } from "../desktop/canvasApi.js";
import {
  createDesktopPackageFileSnapshot,
  refreshPackageFileChanges
} from "../desktop/fileSyncApi.js";
import {
  bulkRemoveGraphItems,
  removeDependencyEdge
} from "../desktop/graph/editModelDependency.js";
import { applyAuthorizedCanvasCommand } from "../graph/canvasCommandPort.js";
import * as json from "../json.js";
import { writeNewCanvasStorageIdentity } from "../package/packageStorageIdentity.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  loadPlanGraphPackage,
  redoPlanGraphCommand,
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
import {
  canvasWithOrderedDependencies,
  inspectCanvasHistory,
  originalEdges,
  removeFirst
} from "./canvasDependencyHistoryTestHelpers.js";

const removeLast = { ...removeFirst, toTaskId: "T-003" } as const;
const addThird = { type: "addTaskDependency", fromTaskId: "T-002", toTaskId: "T-003" } as const;
const reconnectFirst = {
  type: "reconnectTaskDependency",
  fromTaskId: "T-001",
  oldToTaskId: "T-002",
  newFromTaskId: "T-002",
  newToTaskId: "T-003"
} as const;
const newEdge = { from: "T-002", to: "T-003", type: "depends_on" };
const positionedAdd = { ...addThird, insertIndex: 1 };
const canvasEdits = {
  addition: {
    command: addThird,
    targetEdges: [...originalEdges, newEdge],
    duplicateDiagnostic: "edge_duplicate"
  },
  "positioned addition": {
    command: positionedAdd,
    targetEdges: [originalEdges[0], newEdge, originalEdges[1]],
    duplicateDiagnostic: "edge_duplicate"
  },
  reconnection: {
    command: reconnectFirst,
    targetEdges: [newEdge, originalEdges[1]],
    duplicateDiagnostic: "edge_missing"
  }
} as const;
const runInFreshProcess = promisify(execFile);
const conflict = {
  ok: false,
  changedPaths: [],
  diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
};

async function rejectAppend(canvas: ProjectWorkspace, command: PlanGraphCommand = removeLast) {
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

async function runCanvasInFreshProcess(
  root: string,
  action: "edit",
  command: PlanGraphCommand
): Promise<unknown>;
async function runCanvasInFreshProcess(root: string, action: "redo"): Promise<unknown>;
async function runCanvasInFreshProcess(
  root: string,
  action: "edit" | "redo",
  command?: PlanGraphCommand
): Promise<unknown> {
  const script = `
    const { executePlanGraphCommand, redoPlanGraphCommand } = await import(${JSON.stringify(new URL("../plangraph/index.ts", import.meta.url).href)});
    const { resolveProjectCanvasWorkspace } = await import(${JSON.stringify(new URL("../projectGraph/index.ts", import.meta.url).href)});
    const [root, action, command] = process.argv.slice(1);
    const projectRoot = await resolveProjectCanvasWorkspace(root, "default");
    const result = action === "edit"
      ? await executePlanGraphCommand({ projectRoot, command: JSON.parse(command) })
      : await redoPlanGraphCommand({ projectRoot });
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

describe("ordinary canvas dependency edit interrupted at the SQLite history insert", () => {
  it.each([
    ["addition", "absent", "source"],
    ["addition", "source", "source"],
    ["addition", "target", "source"],
    ["positioned addition", "target", "source"],
    ["addition", "source", "absent"],
    ["reconnection", "absent", "source"],
    ["reconnection", "source", "source"],
    ["reconnection", "target", "source"]
  ] as const)("recovers %s once with %s retry base and %s initial base", async (edit, base, initialBase) => {
    const { root, canvas, crossId, sourceBytes, sourceVersion, graphPath, projectBytes, oldId } =
      await canvasWithRedoBranch("mixed");
    const { command: request, targetEdges, duplicateDiagnostic } = canvasEdits[edit];
    const command = {
      ...request,
      ...(initialBase === "source" ? { baseGraphVersion: sourceVersion } : {})
    };
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    const rows = () => db.prepare("SELECT * FROM operation_log ORDER BY id").all();
    const pending = () => db.prepare("SELECT * FROM pending_project_graph_edit").get();
    try {
      const before = await inspectCanvasHistory(canvas, oldId);
      const oldRows = rows();
      expect(before).toMatchObject({
        bytes: sourceBytes,
        edges: originalEdges,
        undo: crossId,
        redo: oldId,
        row: { id: oldId, undone_at: expect.any(String) }
      });
      await rejectAppend(canvas, command);
      const target = await inspectCanvasHistory(canvas, oldId);
      const targetVersion = (await loadPlanGraphPackage(canvas)).graph.graphVersion;
      expect(target).toEqual({ ...before, bytes: target.bytes, edges: targetEdges });
      expect(target.bytes).not.toEqual(sourceBytes);
      expect(rows()).toEqual(oldRows);
      const staged = pending();
      const retry = {
        ...command,
        baseGraphVersion:
          base === "target" ? targetVersion : base === "source" ? sourceVersion : undefined
      };
      const recovered = await runCanvasInFreshProcess(root, "edit", retry);
      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      const options = { projectRoot: reopened };
      const latest = (await createSqlitePlanGraphStore(options)).log;
      const entry = await latest.latestUndoable();
      expect(recovered).toMatchObject({
        ok: true,
        graphVersion: targetVersion,
        operationId: entry?.id,
        changedPaths: [canvas.manifestFile],
        diagnostics: []
      });
      expect(staged).toMatchObject({
        graph_version_before: sourceVersion,
        graph_version_after: targetVersion,
        source_before: "canvas_package"
      });
      if (!entry) throw new Error("Expected recovered history");
      const { id } = entry;
      expect(id).toBeGreaterThan(oldId);
      expect(entry).toMatchObject({
        command,
        graphVersionBefore: sourceVersion,
        graphVersionAfter: targetVersion
      });
      expect(entry.command.baseGraphVersion).toBe(command.baseGraphVersion);
      const newRows = rows();
      expect(newRows).toEqual([
        ...oldRows.filter((row) => row.id !== oldId),
        expect.objectContaining({ id, undone_at: null })
      ]);
      expect(pending()).toBeUndefined();
      const recorded = await inspectCanvasHistory(reopened, id);
      expect(recorded).toMatchObject({
        bytes: target.bytes,
        edges: targetEdges,
        undo: id,
        redo: undefined
      });
      await expect(redoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: "history_empty" })]
      });
      await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: true,
        operationId: id,
        graphVersion: sourceVersion
      });
      expect(await inspectCanvasHistory(reopened, id)).toEqual({
        bytes: sourceBytes,
        edges: originalEdges,
        undo: crossId,
        redo: id,
        row: { ...recorded.row, undone_at: expect.any(String) }
      });
      await expect(redoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: true,
        operationId: id,
        graphVersion: targetVersion
      });
      expect(await inspectCanvasHistory(reopened, id)).toEqual(recorded);
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(
          executePlanGraphCommand({
            ...options,
            command: { ...command, baseGraphVersion: targetVersion }
          })
        ).resolves.toMatchObject({
          ok: false,
          changedPaths: [],
          diagnostics: [expect.objectContaining({ code: duplicateDiagnostic })]
        });
      }
      expect(rows()).toEqual(newRows);
      expect(await inspectCanvasHistory(reopened, id)).toEqual(recorded);
      expect(await readFile(graphPath)).toEqual(projectBytes);
    } finally {
      db.close();
    }
  });

  it.each([
    "addition",
    "reconnection"
  ] as const)("keeps the existing redo executable in a new process when the %s file never changed", async (edit) => {
    const { root, canvas, oldId, sourceVersion, sourceBytes, graphPath, projectBytes } =
      await canvasWithRedoBranch("mixed");
    const before = await inspectCanvasHistory(canvas, oldId);
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    const pending = () => db.prepare("SELECT * FROM pending_project_graph_edit").get();
    const rows = () => db.prepare("SELECT * FROM operation_log ORDER BY id").all();
    const oldRows = rows();
    const write = json.writeJsonFile;
    const fail = vi.spyOn(json, "writeJsonFile").mockImplementation(async (path, ...args) => {
      if (path !== canvas.manifestFile) return write(path, ...args);
      throw new Error("interrupted before the canvas file write");
    });
    try {
      try {
        await expect(
          executePlanGraphCommand({
            projectRoot: canvas,
            command: { ...canvasEdits[edit].command, baseGraphVersion: sourceVersion }
          })
        ).rejects.toThrow("interrupted before the canvas file write");
      } finally {
        fail.mockRestore();
      }
      expect(await inspectCanvasHistory(canvas, oldId)).toEqual(before);
      expect(rows()).toEqual(oldRows);
      expect(pending()).toMatchObject({ graph_version_before: sourceVersion });
      await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
        ok: true,
        operationId: oldId
      });
      expect(pending()).toBeUndefined();
      expect(await inspectCanvasHistory(canvas, oldId)).toMatchObject({
        edges: originalEdges.slice(1),
        undo: oldId,
        redo: undefined,
        row: { ...before.row, undone_at: null }
      });
      await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
        ok: true,
        operationId: oldId
      });
      expect(await readFile(canvas.manifestFile)).toEqual(sourceBytes);
      expect(await readFile(graphPath)).toEqual(projectBytes);
    } finally {
      db.close();
    }
  });

  it.each([
    ["positioned addition", addThird],
    ["reconnection", { ...reconnectFirst, newToTaskId: "T-001" }]
  ] as const)("protects the pending %s against a different version, command, canvas, or payload", async (edit, mismatch) => {
    const { root, canvas, peer, oldId, sourceVersion, graphPath, projectBytes } =
      await canvasWithRedoBranch("mixed", true);
    if (!peer) throw new Error("Expected peer canvas");
    const command = { ...canvasEdits[edit].command, baseGraphVersion: sourceVersion };
    await rejectAppend(canvas, command);
    const targetVersion = (await loadPlanGraphPackage(canvas)).graph.graphVersion;
    const current = await resolveProjectCanvasWorkspace(root, "default");
    const other = await resolveProjectCanvasWorkspace(root, peer.canvasId);
    const otherBytes = await readFile(other.manifestFile);
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: current });
    const db = await openDatabase(indexPath);
    const snapshot = async () => ({
      canvas: await inspectCanvasHistory(current, oldId),
      rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
      intent: db.prepare("SELECT * FROM pending_project_graph_edit").get()
    });
    try {
      const before = await snapshot();
      expect(before.intent).toMatchObject({ graph_version_after: targetVersion });
      for (const options of [
        {
          projectRoot: current,
          command: { ...command, baseGraphVersion: `pgv-pkg-${"9".repeat(64)}` }
        },
        {
          projectRoot: current,
          command: { ...removeLast, baseGraphVersion: targetVersion }
        },
        {
          projectRoot: current,
          command: { ...mismatch, baseGraphVersion: targetVersion }
        },
        {
          projectRoot: other,
          command
        }
      ]) {
        await expect(executePlanGraphCommand(options)).resolves.toMatchObject(conflict);
        expect(await snapshot()).toEqual(before);
        expect(await readFile(other.manifestFile)).toEqual(otherBytes);
      }
      const malformed = { ...command, baseGraphVersion: targetVersion, requestId: "invalid" };
      await expect(
        executePlanGraphCommand({ projectRoot: current, command: malformed })
      ).resolves.toMatchObject({
        ok: false,
        changedPaths: [],
        diagnostics: [
          expect.objectContaining({
            code: "command_validation_failed",
            message: expect.stringContaining("requestId")
          })
        ]
      });
      expect(await snapshot()).toEqual(before);
      await expect(
        executePlanGraphCommand({
          projectRoot: current,
          command: { ...command, baseGraphVersion: targetVersion }
        })
      ).resolves.toMatchObject({ ok: true, graphVersion: targetVersion });
      expect(await readFile(graphPath)).toEqual(projectBytes);
    } finally {
      db.close();
    }
  });

  it.each([
    "addition",
    "reconnection"
  ] as const)("%s preserves an external third version and both cursors after reopening", async (edit) => {
    const { root, canvas, crossId, oldId, sourceVersion, graphPath, projectBytes } =
      await canvasWithRedoBranch("mixed");
    const { command, targetEdges } = canvasEdits[edit];
    await rejectAppend(canvas, { ...command, baseGraphVersion: sourceVersion });
    const { manifest } = await loadPlanGraphPackage(canvas);
    await json.writeJsonFile(canvas.manifestFile, {
      ...manifest,
      project: { ...manifest.project, description: "External change after dependency edit" }
    });
    const externalVersion = (await loadPlanGraphPackage(canvas)).graph.graphVersion;
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    const snapshot = async () => ({
      canvas: await inspectCanvasHistory(canvas, oldId),
      rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
      intent: db.prepare("SELECT * FROM pending_project_graph_edit").get()
    });
    try {
      const before = await snapshot();
      expect(before.canvas).toMatchObject({
        edges: targetEdges,
        undo: crossId,
        redo: oldId,
        row: { id: oldId, undone_at: expect.any(String) }
      });
      expect(before.intent).toBeDefined();
      expect(before.intent?.graph_version_after).not.toBe(externalVersion);
      await expect(
        runCanvasInFreshProcess(root, "edit", { ...command, baseGraphVersion: externalVersion })
      ).resolves.toMatchObject({ ...conflict, graphVersion: externalVersion });
      expect(await snapshot()).toEqual(before);
      await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject(conflict);
      expect(await snapshot()).toEqual(before);
      expect(await readFile(graphPath)).toEqual(projectBytes);
    } finally {
      db.close();
    }
  });
});

async function canvasWithRedoBranch(history: "canvas only" | "mixed", withPeer = false) {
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

describe("interrupted new canvas edit with an existing redo branch", () => {
  it("rejects a command outside the persisted schema before writing and keeps the old redo usable", async () => {
    const { root, canvas, oldId, sourceBytes } = await canvasWithRedoBranch("mixed");
    const command = { ...removeLast, requestId: "caller metadata" };
    const before = await inspectCanvasHistory(canvas, oldId);
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    const rows = () => db.prepare("SELECT * FROM operation_log ORDER BY id").all();
    try {
      const originalRows = rows();
      const outcome = await executePlanGraphCommand({ projectRoot: canvas, command }).catch(
        (error: unknown) => ({
          error: error instanceof Error ? error.name : String(error)
        })
      );
      expect({
        outcome,
        sameBytes: (await readFile(canvas.manifestFile)).equals(sourceBytes),
        pending: db.prepare("SELECT 1 FROM pending_project_graph_edit").get()
      }).toMatchObject({
        outcome: {
          ok: false,
          changedPaths: [],
          diagnostics: [
            expect.objectContaining({
              code: "command_validation_failed",
              message: expect.stringContaining("requestId")
            })
          ]
        },
        sameBytes: true,
        pending: undefined
      });
      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      expect(await inspectCanvasHistory(reopened, oldId)).toEqual(before);
      expect(rows()).toEqual(originalRows);
      await expect(redoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
        ok: true,
        operationId: oldId
      });
      expect((await inspectCanvasHistory(reopened, oldId)).edges).toEqual(originalEdges.slice(1));
      await expect(undoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
        ok: true,
        operationId: oldId
      });
      expect(await readFile(reopened.manifestFile)).toEqual(sourceBytes);
    } finally {
      db.close();
    }
  });

  it("rejects a Desktop deletion of duplicate legacy edges when one inverse cannot restore them", async () => {
    const { root, canvas, crossId } = await canvasWithOrderedDependencies(true);
    const project = await loadProjectGraph(root);
    const edge = project.manifest.edges[0];
    const removed = await executePlanGraphCommand({
      projectRoot: canvas,
      command: {
        type: "removeCanvasDependency",
        fromCanvasId: edge.from,
        toCanvasId: edge.to
      }
    });
    if (!removed.ok || removed.operationId === undefined) throw new Error("Expected project redo");
    const id = removed.operationId;
    await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
      ok: true,
      operationId: id
    });
    const { manifest } = await loadPlanGraphPackage(canvas);
    const duplicate = [...manifest.edges, manifest.edges[1]];
    await json.writeJsonFile(canvas.manifestFile, { ...manifest, edges: duplicate });
    const before = await inspectCanvasHistory(canvas, id);
    expect(before).toMatchObject({
      edges: duplicate,
      undo: crossId,
      redo: id,
      row: { undone_at: expect.any(String) }
    });
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    try {
      const outcome = await removeDependencyEdge(canvas, "T-001", "T-003");
      expect({
        outcome,
        sameBytes: (await readFile(canvas.manifestFile)).equals(before.bytes),
        pending: db.prepare("SELECT 1 FROM pending_project_graph_edit").get()
      }).toMatchObject({
        outcome: {
          ok: false,
          diagnostics: expect.arrayContaining([
            expect.objectContaining({ code: "history_inverse_mismatch" }),
            expect.objectContaining({ code: "edge_duplicate" })
          ])
        },
        sameBytes: true,
        pending: undefined
      });
      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      expect(await inspectCanvasHistory(reopened, id)).toEqual(before);
      await expect(redoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
        ok: true,
        operationId: id
      });
      expect((await loadProjectGraph(root)).manifest.edges).toEqual([]);
      await expect(undoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
        ok: true,
        operationId: id
      });
      expect((await loadProjectGraph(root)).manifest.edges).toEqual([edge]);
      expect(await readFile(reopened.manifestFile)).toEqual(before.bytes);
    } finally {
      db.close();
    }
  });

  it.each([
    ["canvas only", "no base"],
    ["mixed", "no base"],
    ["canvas only", "original base"],
    ["mixed", "original base"]
  ] as const)("records the edit once after reopening %s history with %s", async (history, base) => {
    const { root, canvas, crossId, sourceBytes, sourceVersion, graphPath, projectBytes, oldId } =
      await canvasWithRedoBranch(history);
    const command = {
      ...removeLast,
      ...(base === "original base" ? { baseGraphVersion: sourceVersion } : {})
    };
    const before = await inspectCanvasHistory(canvas, oldId);
    expect(before).toMatchObject({
      bytes: sourceBytes,
      edges: originalEdges,
      undo: crossId,
      redo: oldId,
      row: { undone_at: expect.any(String) }
    });
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    const rows = () => db.prepare("SELECT * FROM operation_log ORDER BY id").all();
    try {
      const oldRows = rows();
      db.exec(`CREATE TRIGGER canvas_edit_append_failure BEFORE INSERT ON operation_log
        BEGIN SELECT RAISE(ABORT, 'interrupted canvas edit append'); END`);
      await expect(executePlanGraphCommand({ projectRoot: canvas, command })).rejects.toThrow(
        "interrupted canvas edit append"
      );
      db.exec("DROP TRIGGER canvas_edit_append_failure");
      const targetBytes = await readFile(canvas.manifestFile);
      expect(targetBytes).not.toEqual(sourceBytes);
      expect(rows()).toEqual(oldRows);
      expect(await inspectCanvasHistory(canvas, oldId)).toEqual({
        ...before,
        bytes: targetBytes,
        edges: originalEdges.slice(0, 1)
      });
      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      const options = { projectRoot: reopened };
      const recovered = await executePlanGraphCommand({ ...options, command });
      const oldRedo = await redoPlanGraphCommand(options);
      expect({ recovered, oldRedo }).toMatchObject({
        recovered: {
          ok: true,
          operationId: expect.any(Number),
          changedPaths: [canvas.manifestFile]
        },
        oldRedo: { ok: false, diagnostics: [expect.objectContaining({ code: "history_empty" })] }
      });
      if (!recovered.ok || recovered.operationId === undefined)
        throw new Error("Expected recovered history");
      const id = recovered.operationId;
      expect(id).toBeGreaterThan(oldId);
      const newRows = rows();
      expect(newRows).toEqual([
        ...oldRows.filter(({ id }) => id !== oldId),
        expect.objectContaining({ id, undone_at: null })
      ]);
      expect(await inspectCanvasHistory(reopened, id)).toMatchObject({
        bytes: targetBytes,
        edges: originalEdges.slice(0, 1),
        undo: id,
        redo: undefined
      });
      await expect(executePlanGraphCommand({ ...options, command })).resolves.toMatchObject({
        ok: false,
        changedPaths: []
      });
      expect(rows()).toEqual(newRows);
      await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: true,
        operationId: id
      });
      expect(await inspectCanvasHistory(reopened, id)).toMatchObject({
        bytes: sourceBytes,
        edges: originalEdges,
        undo: crossId,
        redo: id,
        row: { undone_at: expect.any(String) }
      });
      await expect(redoPlanGraphCommand(options)).resolves.toMatchObject({
        ok: true,
        operationId: id
      });
      expect(await inspectCanvasHistory(reopened, id)).toMatchObject({
        bytes: targetBytes,
        edges: originalEdges.slice(0, 1),
        undo: id,
        redo: undefined,
        row: { undone_at: null }
      });
      expect(await readFile(graphPath)).toEqual(projectBytes);
      if (crossId !== undefined) {
        await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
          ok: true,
          operationId: id
        });
        await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
          ok: true,
          operationId: crossId
        });
        expect((await loadProjectGraph(root)).manifest.edges).toEqual([]);
        await expect(redoPlanGraphCommand(options)).resolves.toMatchObject({
          ok: true,
          operationId: crossId
        });
        expect(await readFile(graphPath)).toEqual(projectBytes);
        expect(await readFile(canvas.manifestFile)).toEqual(sourceBytes);
      }
    } finally {
      db.close();
    }
  });

  it("keeps the old redo executable when the first manifest write fails", async () => {
    const { root, canvas, oldId, sourceBytes, graphPath, projectBytes } =
      await canvasWithRedoBranch("mixed");
    const before = await inspectCanvasHistory(canvas, oldId);
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    const pending = () => db.prepare("SELECT * FROM pending_project_graph_edit").get();
    const write = json.writeJsonFile;
    const failManifest = vi
      .spyOn(json, "writeJsonFile")
      .mockImplementation(async (path, ...args) => {
        if (path !== canvas.manifestFile) return write(path, ...args);
        expect(pending()).toMatchObject({
          source_before: "canvas_package",
          graph_version_before: expect.any(String)
        });
        throw new Error("interrupted canvas manifest write");
      });
    try {
      await expect(
        executePlanGraphCommand({ projectRoot: canvas, command: removeLast })
      ).rejects.toThrow("interrupted canvas manifest write");
    } finally {
      failManifest.mockRestore();
    }
    try {
      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      expect(await inspectCanvasHistory(reopened, oldId)).toEqual(before);
      expect(pending()).toBeDefined();
      await expect(redoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
        ok: true,
        operationId: oldId
      });
      expect(pending()).toBeUndefined();
      expect(await inspectCanvasHistory(reopened, oldId)).toMatchObject({
        edges: originalEdges.slice(1),
        undo: oldId,
        redo: undefined,
        row: { ...before.row, undone_at: null }
      });
      await expect(undoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
        ok: true,
        operationId: oldId
      });
      expect(await readFile(canvas.manifestFile)).toEqual(sourceBytes);
      expect(await readFile(graphPath)).toEqual(projectBytes);
    } finally {
      db.close();
    }
  });

  it.each([
    "retry",
    "undo"
  ] as const)("lets the watcher index the target before an explicit %s", async (resume) => {
    const { root, canvas, crossId, oldId, peer, sourceBytes } = await canvasWithRedoBranch(
      "mixed",
      true
    );
    if (!peer) throw new Error("Expected independent canvas");
    const sibling = await resolveProjectCanvasWorkspace(root, peer.canvasId);
    await expect(
      executePlanGraphCommand({
        projectRoot: sibling,
        command: { ...removeLast, type: "addTaskDependency" },
        recordOperation: false
      })
    ).resolves.toMatchObject({ ok: true });
    const siblingBytes = await readFile(sibling.manifestFile);
    await createDesktopPackageFileSnapshot(canvas);
    await rejectAppend(canvas);
    const reopened = await resolveProjectCanvasWorkspace(root, "default");
    const { indexPath, log, load } = await createSqlitePlanGraphStore({ projectRoot: reopened });
    const db = await openDatabase(indexPath);
    try {
      const intent = () => db.prepare("SELECT * FROM pending_project_graph_edit").get();
      const protectedEdit = intent();
      expect(protectedEdit).toBeDefined();
      const before = await inspectCanvasHistory(reopened, oldId);
      await expect(
        refreshPackageFileChanges(reopened, { changedPaths: ["manifest.json"] })
      ).resolves.toMatchObject({ ok: true });
      expect((await load())?.graphVersion).toBe(
        (await loadPlanGraphPackage(reopened)).graph.graphVersion
      );
      expect(await inspectCanvasHistory(reopened, oldId)).toEqual(before);
      expect(intent()).toEqual(protectedEdit);
      await expect(
        executePlanGraphCommand({ projectRoot: reopened, command: removeFirst })
      ).resolves.toMatchObject(conflict);
      await expect(
        executePlanGraphCommand({ projectRoot: sibling, command: removeLast })
      ).resolves.toMatchObject(conflict);
      await expect(
        executePlanGraphCommand({
          projectRoot: reopened,
          command: {
            type: "removeCanvasDependency",
            fromCanvasId: "default",
            toCanvasId: (await loadProjectGraph(root)).manifest.edges[0].to
          }
        })
      ).resolves.toMatchObject(conflict);
      await expect(
        bulkRemoveGraphItems(reopened, {
          taskDependencyEdges: [{ dependentTaskId: "T-001", dependsOnTaskId: "T-002" }]
        })
      ).rejects.toMatchObject({ code: "graph_version_conflict" });
      await expect(
        applyAuthorizedCanvasCommand({
          projectRoot: reopened,
          canvasId: "default",
          intent: {
            kind: "update_task_fields",
            taskId: "T-001",
            fields: { title: "Competing edit" }
          }
        })
      ).resolves.toMatchObject({ ok: false, code: "mutation_failed" });
      await expect(renameTaskCanvas(root, "default", "Competing rename")).rejects.toMatchObject({
        code: "graph_version_conflict"
      });
      await expect(log.clear()).rejects.toThrow("interrupted project graph edit");
      expect(await readFile(sibling.manifestFile)).toEqual(siblingBytes);
      expect(await inspectCanvasHistory(reopened, oldId)).toEqual(before);
      expect(intent()).toEqual(protectedEdit);
      const recovered =
        resume === "retry"
          ? await executePlanGraphCommand({ projectRoot: reopened, command: removeLast })
          : await undoPlanGraphCommand({ projectRoot: reopened });
      if (!recovered.ok || recovered.operationId === undefined)
        throw new Error("Expected a recoverable edit");
      const id = recovered.operationId;
      expect(id).toBeGreaterThan(oldId);
      expect(intent()).toBeUndefined();
      expect((await inspectCanvasHistory(reopened, oldId)).row).toBeUndefined();
      if (resume === "retry")
        await expect(undoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
          ok: true,
          operationId: id
        });
      expect(await inspectCanvasHistory(reopened, id)).toMatchObject({
        bytes: sourceBytes,
        edges: originalEdges,
        undo: crossId,
        redo: id,
        row: { undone_at: expect.any(String) }
      });
      await expect(redoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
        ok: true,
        operationId: id
      });
      expect(await inspectCanvasHistory(reopened, id)).toMatchObject({
        bytes: before.bytes,
        edges: before.edges,
        undo: id,
        redo: undefined,
        row: { undone_at: null }
      });
    } finally {
      db.close();
    }
  });

  it.each([
    "third version",
    "replaced storage",
    "undo cursor",
    "redo cursor"
  ] as const)("preserves the interrupted edit on a changed %s", async (diverged) => {
    const { root, canvas, oldId, crossId } = await canvasWithRedoBranch("mixed");
    await rejectAppend(canvas);
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    try {
      const intent = () => db.prepare("SELECT * FROM pending_project_graph_edit").get();
      const protectedEdit = intent();
      expect(protectedEdit).toBeDefined();
      if (diverged === "third version") {
        const { manifest } = await loadPlanGraphPackage(canvas);
        await json.writeJsonFile(canvas.manifestFile, {
          ...manifest,
          project: { ...manifest.project, description: "Real external edit" }
        });
      } else if (diverged === "replaced storage") {
        await writeNewCanvasStorageIdentity(canvas);
      } else {
        db.prepare(`INSERT INTO operation_log
          (project_root, workspace_ref_json, graph_version_before, graph_version_after, command_json, inverse_json, affected_json, created_at, undone_at)
          SELECT project_root, workspace_ref_json, graph_version_before, graph_version_after, command_json, inverse_json, affected_json, created_at, ?
          FROM operation_log WHERE id = ?`).run(
          diverged === "undo cursor" ? null : "2200-01-01T00:00:00.000Z",
          oldId
        );
      }
      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      const before = await inspectCanvasHistory(reopened, oldId);
      if (diverged === "undo cursor") {
        expect(before.undo).toBeGreaterThan(oldId);
        expect(before.redo).toBe(oldId);
      }
      if (diverged === "redo cursor") {
        expect(before.undo).toBe(crossId);
        expect(before.redo).toBeGreaterThan(oldId);
      }
      const readRows = () => db.prepare("SELECT * FROM operation_log ORDER BY id").all();
      const rows = readRows();
      await expect(
        executePlanGraphCommand({ projectRoot: reopened, command: removeLast })
      ).resolves.toMatchObject(conflict);
      await expect(undoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject(
        conflict
      );
      await expect(redoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject(
        conflict
      );
      expect(await inspectCanvasHistory(reopened, oldId)).toEqual(before);
      expect(readRows()).toEqual(rows);
      expect(intent()).toEqual(protectedEdit);
    } finally {
      db.close();
    }
  });
});
