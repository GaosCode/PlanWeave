import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createTaskCanvas,
  duplicateTaskCanvas,
  removeTaskCanvas,
  renameTaskCanvas
} from "../desktop/canvasApi.js";
import { defaultPlanGraphCommandDependencies } from "../plangraph/adapters.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  loadPlanGraphPackage,
  redoPlanGraphCommand,
  undoPlanGraphCommand
} from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import * as projectGraph from "../projectGraph/index.js";
import {
  removeProjectCanvas,
  renameProjectCanvas
} from "../projectGraph/projectCanvasLifecycleMutation.js";
import {
  createProjectCanvas,
  duplicateProjectCanvas,
  loadProjectGraph,
  materializeProjectGraph,
  resolveProjectCanvasWorkspace,
  writeProjectGraph
} from "../projectGraph/index.js";
import {
  inspectProjectDependencyHistory,
  projectWithFourCrossTaskEdges
} from "./projectDependencyHistoryTestHelpers.js";

describe("project dependency history interrupted at the SQLite cursor write", () => {
  it.each([
    ["undo", "direct retry"],
    ["redo", "direct retry"],
    ["undo", "zero-row cursor write"],
    ["redo", "zero-row cursor write"],
    ["undo", "legacy no-op"],
    ["redo", "legacy no-op"],
    ["undo", "failed edit"],
    ["redo", "failed edit"],
    ["undo", "failed append"],
    ["undo", "source restored after failed append"],
    ["undo", "committed edit"]
  ] as const)("keeps the correct next operation for %s after %s", async (direction, intermediate) => {
    const { root, canvas, original, lastAdditionId, graphPath } =
      await projectWithFourCrossTaskEdges(true);
    const originalBytes = await readFile(graphPath);
    const { from, to } = original[0];
    const removal = await executePlanGraphCommand({
      projectRoot: canvas,
      command: { type: "removeCrossTaskDependency", from, to }
    });
    if (!removal.ok || removal.operationId === undefined)
      throw new Error("Expected deletion history");
    const id = removal.operationId;
    const removedBytes = await readFile(graphPath);
    let nextRedoId: number | undefined;
    if (direction === "redo") {
      const last = original[3];
      const next = await executePlanGraphCommand({
        projectRoot: canvas,
        command: { type: "removeCrossTaskDependency", from: last.from, to: last.to }
      });
      if (!next.ok || next.operationId === undefined) throw new Error("Expected second deletion");
      nextRedoId = next.operationId;
      await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
        ok: true
      });
      await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
        ok: true
      });
    }
    const [apply, reverse] =
      direction === "undo"
        ? [undoPlanGraphCommand, redoPlanGraphCommand]
        : [redoPlanGraphCommand, undoPlanGraphCommand];
    const before = await inspectProjectDependencyHistory(canvas, id);
    const restoring = direction === "undo";
    const [targetBytes, targetEdges] = restoring
      ? [originalBytes, original]
      : [removedBytes, original.slice(1)];
    expect(before.bytes).toEqual(restoring ? removedBytes : originalBytes);
    expect(before.edges).toEqual(restoring ? original.slice(1) : original);
    expect(before.undo?.id).toBe(restoring ? id : lastAdditionId);
    expect(before.redo?.id).toBe(restoring ? undefined : id);
    expect(before.row?.undone_at).toEqual(restoring ? null : expect.any(String));
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const fault = await openDatabase(indexPath);
    try {
      const zeroRows = intermediate === "zero-row cursor write";
      const faultMode = zeroRows ? "IGNORE" : "ABORT, 'interrupted project history cursor'";
      fault.exec(`CREATE TRIGGER interrupted_project_history BEFORE UPDATE OF undone_at ON operation_log
        BEGIN SELECT RAISE(${faultMode}); END`);
      await expect(apply({ projectRoot: canvas })).rejects.toThrow(
        zeroRows ? "update the PlanGraph operation history" : "interrupted project history cursor"
      );
      expect(await inspectProjectDependencyHistory(canvas, id)).toEqual({
        ...before,
        bytes: targetBytes,
        edges: targetEdges
      });
    } finally {
      fault.exec("DROP TRIGGER interrupted_project_history");
      fault.close();
    }

    const reopened = await resolveProjectCanvasWorkspace(root, "default");
    const edit = (promptMarkdown?: string) =>
      executePlanGraphCommand({
        projectRoot: reopened,
        command: {
          type: "updateTaskFields",
          taskId: "T-001",
          fields: { title: "Edited title", promptMarkdown }
        }
      });
    if (intermediate === "legacy no-op") {
      await expect(
        executePlanGraphCommand({
          projectRoot: reopened,
          command: {
            type: "removeCrossTaskDependency",
            from: { canvasId: "default", taskId: "T-001" },
            to: { canvasId: "default", taskId: "T-002" }
          }
        })
      ).resolves.toMatchObject({ ok: true, changedPaths: [] });
    } else if (intermediate === "failed edit") {
      const repository = defaultPlanGraphCommandDependencies.repository;
      const manifest = await readFile(reopened.manifestFile);
      const commit = vi
        .spyOn(repository, "commit")
        .mockRejectedValueOnce(new Error("interrupted canvas edit"));
      try {
        await expect(edit()).rejects.toThrow("interrupted canvas edit");
      } finally {
        commit.mockRestore();
      }
      expect(await readFile(reopened.manifestFile)).toEqual(manifest);
    } else if (
      intermediate === "failed append" ||
      intermediate === "source restored after failed append"
    ) {
      const beforeEdit = await loadPlanGraphPackage(reopened);
      const promptPath = join(reopened.packageDir, beforeEdit.manifest.nodes[0].prompt);
      const oldManifest = await readFile(reopened.manifestFile);
      const oldPrompt = await readFile(promptPath);
      const prompt = "# Confirm the edited task\n";
      const db = await openDatabase(indexPath);
      try {
        db.exec(`CREATE TRIGGER interrupted_history_append BEFORE INSERT ON operation_log
          BEGIN SELECT RAISE(ABORT, 'interrupted history append'); END`);
        await expect(edit(prompt)).rejects.toThrow("interrupted history append");
        const { manifest, promptMarkdownByPath } = await loadPlanGraphPackage(reopened);
        const task = manifest.nodes.find(({ id }) => id === "T-001");
        expect(task?.title).toBe("Edited title");
        expect(task && promptMarkdownByPath.get(task.prompt)).toBe(prompt);
        expect(
          db.prepare("SELECT graph_version_before FROM pending_project_graph_edit").get()
        ).toEqual({ graph_version_before: beforeEdit.graph.graphVersion });
      } finally {
        db.exec("DROP TRIGGER interrupted_history_append");
        db.close();
      }
      if (intermediate === "failed append") {
        const reverted = await apply({ projectRoot: reopened });
        expect(reverted).toMatchObject({ ok: true, command: { type: "updateTaskFields" } });
        expect((await loadPlanGraphPackage(reopened)).manifest).toEqual(beforeEdit.manifest);
        expect(await readFile(promptPath)).toEqual(oldPrompt);
        const current = await inspectProjectDependencyHistory(reopened, id);
        expect(current.bytes).toEqual(targetBytes);
        expect(current.edges).toEqual(targetEdges);
        expect(current.undo?.id).toBe(lastAdditionId);
        expect(current.redo?.id).toBe(reverted.ok ? reverted.operationId : undefined);
        return;
      }
      await writeFile(reopened.manifestFile, oldManifest);
      await writeFile(promptPath, oldPrompt);
    } else if (intermediate === "committed edit") {
      const title = async () =>
        (await loadPlanGraphPackage(reopened)).graph.tasks.get("T-001")?.title;
      const previousTitle = await title();
      const edited = await edit();
      expect(edited).toMatchObject({ ok: true, operationId: expect.any(Number) });
      expect(await title()).toBe("Edited title");
      const retried = await apply({ projectRoot: reopened });
      expect(retried).toMatchObject({ ok: true, command: { type: "updateTaskFields" } });
      const current = await inspectProjectDependencyHistory(reopened, id);
      expect(current.bytes).toEqual(targetBytes);
      expect(current.edges).toEqual(targetEdges);
      expect(current.undo?.id).toBe(lastAdditionId);
      expect(current.redo?.id).toBe(edited.ok ? edited.operationId : undefined);
      expect(await title()).toBe(previousTitle);
      return;
    }
    const intermediateState = await inspectProjectDependencyHistory(reopened, id);
    await expect(apply({ projectRoot: reopened })).resolves.toMatchObject({
      ok: true,
      operationId: id,
      changedPaths: [graphPath]
    });
    if (intermediate === "legacy no-op") {
      expect(intermediateState).toEqual({ ...before, bytes: targetBytes, edges: targetEdges });
    }
    const recovered = await inspectProjectDependencyHistory(reopened, id);
    expect(recovered.bytes).toEqual(targetBytes);
    expect(recovered.edges).toEqual(targetEdges);
    expect(recovered.undo?.id).toBe(restoring ? lastAdditionId : id);
    expect(recovered.redo?.id).toBe(restoring ? id : nextRedoId);
    expect(recovered.row).toEqual({
      ...before.row,
      undone_at: restoring ? expect.any(String) : null
    });
    await expect(reverse({ projectRoot: reopened })).resolves.toMatchObject({ ok: true });
    const reversed = await inspectProjectDependencyHistory(reopened, id);
    expect(reversed.edges).toEqual(before.edges);
    expect(reversed.bytes).toEqual(before.bytes);
    expect(reversed.undo?.id).toBe(before.undo?.id);
    expect(reversed.redo?.id).toBe(before.redo?.id);
    expect(reversed.row).toEqual({
      ...before.row,
      undone_at: restoring ? null : expect.any(String)
    });
  });

  it.each([
    "source graph",
    "third graph",
    "changed operation marker"
  ] as const)("reopens an interrupted undo with the %s", async (state) => {
    const { root, canvas, original, lastAdditionId, graphPath } =
      await projectWithFourCrossTaskEdges(true);
    const originalBytes = await readFile(graphPath);
    const { from, to } = original[0];
    const command = { type: "removeCrossTaskDependency", from, to } as const;
    const removal = await executePlanGraphCommand({ projectRoot: canvas, command });
    if (!removal.ok || removal.operationId === undefined)
      throw new Error("Expected deletion history");
    const id = removal.operationId;
    const before = await inspectProjectDependencyHistory(canvas, id);
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const pending = async () => {
      const db = await openDatabase(indexPath);
      try {
        return db.prepare("SELECT * FROM pending_project_graph_history_cleanup").get();
      } finally {
        db.close();
      }
    };
    const write = vi.spyOn(projectGraph, "writeProjectGraph").mockImplementationOnce(async () => {
      expect(await pending()).toMatchObject({
        operation_id: id,
        replay_direction: "undo",
        replay_before: removal.graphVersion,
        cleanup_after: before.undo?.graphVersionBefore
      });
      throw new Error("interrupted project graph write");
    });
    try {
      await expect(undoPlanGraphCommand({ projectRoot: canvas })).rejects.toThrow(
        "interrupted project graph write"
      );
    } finally {
      write.mockRestore();
    }
    const intent = await pending();
    expect(await inspectProjectDependencyHistory(canvas, id)).toEqual(before);
    const reopened = await resolveProjectCanvasWorkspace(root, "default");
    await expect(renameTaskCanvas(root, "default", "Unexpected title")).rejects.toMatchObject({
      code: "graph_version_conflict"
    });
    expect(await inspectProjectDependencyHistory(reopened, id)).toEqual(before);
    expect(await pending()).toEqual(intent);
    if (state !== "source graph") {
      if (state === "third graph") {
        const { workspace, manifest } = await loadProjectGraph(root);
        await writeProjectGraph(workspace, {
          ...manifest,
          canvases: [
            { ...manifest.canvases[0], title: "Changed outside the replay" },
            ...manifest.canvases.slice(1)
          ]
        });
      } else {
        const db = await openDatabase(indexPath);
        try {
          db.prepare("UPDATE operation_log SET undone_at = ? WHERE id = ?").run(
            "external marker",
            id
          );
        } finally {
          db.close();
        }
      }
      const conflicted = await inspectProjectDependencyHistory(reopened, id);
      await expect(renameTaskCanvas(root, "default", "Third title")).rejects.toMatchObject({
        code: "graph_version_conflict"
      });
      for (const apply of [undoPlanGraphCommand, redoPlanGraphCommand]) {
        await expect(apply({ projectRoot: reopened })).resolves.toMatchObject({
          ok: false,
          changedPaths: [],
          diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
        });
        expect(await inspectProjectDependencyHistory(reopened, id)).toEqual(conflicted);
        expect(await pending()).toEqual(intent);
      }
      const taskBefore = await readFile(reopened.manifestFile);
      await expect(
        executePlanGraphCommand({
          projectRoot: reopened,
          command: { type: "updateTaskFields", taskId: "T-001", fields: { title: "Edited task" } }
        })
      ).resolves.toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
      });
      expect(await readFile(reopened.manifestFile)).toEqual(taskBefore);
      const { log } = await createSqlitePlanGraphStore({ projectRoot: reopened });
      await expect(log.clear()).rejects.toThrow("interrupted project graph replay");
      expect(await inspectProjectDependencyHistory(reopened, id)).toEqual(conflicted);
      expect(await pending()).toEqual(intent);
      if (state === "third graph") await writeFile(graphPath, before.bytes);
      else {
        const db = await openDatabase(indexPath);
        try {
          db.prepare("UPDATE operation_log SET undone_at = NULL WHERE id = ?").run(id);
        } finally {
          db.close();
        }
      }
    }
    await expect(undoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
      ok: true,
      operationId: id,
      graphVersion: before.undo?.graphVersionBefore
    });
    const recovered = await inspectProjectDependencyHistory(reopened, id);
    expect(recovered).toMatchObject({
      bytes: originalBytes,
      edges: original,
      undo: { id: lastAdditionId },
      redo: { id },
      row: { ...before.row, undone_at: expect.any(String) }
    });
    expect(await pending()).toBeUndefined();
    await expect(redoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
      ok: true
    });
    expect(await inspectProjectDependencyHistory(reopened, id)).toEqual(before);
  });
});

describe("canvas lifecycle writes with interrupted project history", () => {
  it.each([
    ["rename", "pending"],
    ["rename", "reconciled"],
    ["create", "pending"],
    ["duplicate", "pending"],
    ["create with a canvas workspace", "pending"],
    ["duplicate with a canvas workspace", "pending"],
    ["rename with a canvas workspace", "pending"],
    ["remove", "pending"],
    ["remove with a canvas workspace", "pending"]
  ] as const)("protects the %s against %s undo before any lifecycle writes", async (action, phase) => {
    const { root, canvas, original, lastAdditionId, graphPath } =
      await projectWithFourCrossTaskEdges(true);
    const spare =
      action === "remove" || action === "remove with a canvas workspace"
        ? await createTaskCanvas(root, { name: "Spare" })
        : undefined;
    const originalBytes = await readFile(graphPath);
    const { from, to } = original[0];
    const removal = await executePlanGraphCommand({
      projectRoot: canvas,
      command: { type: "removeCrossTaskDependency", from, to }
    });
    if (!removal.ok || removal.operationId === undefined)
      throw new Error("Expected deletion history");
    const id = removal.operationId;
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(indexPath);
    try {
      db.exec(`CREATE TRIGGER lifecycle_cursor_failure BEFORE UPDATE OF undone_at ON operation_log
        BEGIN SELECT RAISE(ABORT, 'interrupted lifecycle cursor'); END`);
      await expect(undoPlanGraphCommand({ projectRoot: canvas })).rejects.toThrow(
        "interrupted lifecycle cursor"
      );
      db.exec("DROP TRIGGER lifecycle_cursor_failure");

      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      if (phase === "reconciled") {
        const commit = vi
          .spyOn(defaultPlanGraphCommandDependencies.repository, "commit")
          .mockRejectedValueOnce(new Error("interrupted canvas edit"));
        try {
          await expect(
            executePlanGraphCommand({
              projectRoot: reopened,
              command: { type: "updateTaskFields", taskId: "T-001", fields: { title: "Changed" } }
            })
          ).rejects.toThrow("interrupted canvas edit");
        } finally {
          commit.mockRestore();
        }
      }
      const before = await inspectProjectDependencyHistory(reopened, id);
      const pending = () => db.prepare("SELECT * FROM pending_project_graph_history_cleanup").all();
      const acknowledgement = () =>
        db.prepare("SELECT * FROM completed_project_graph_history_replay").all();
      const pendingRows = pending();
      const completedRows = acknowledgement();
      expect(pendingRows).toHaveLength(phase === "pending" ? 1 : 0);
      expect(completedRows).toHaveLength(phase === "reconciled" ? 1 : 0);
      expect(before.bytes).toEqual(originalBytes);
      if (action === "rename") {
        await expect(materializeProjectGraph(root)).resolves.toMatchObject({ created: false });
        await expect(materializeProjectGraph(reopened)).resolves.toMatchObject({ created: false });
        await expect(
          createProjectCanvas({ projectRoot: root, title: "Preview", dryRun: true })
        ).resolves.toMatchObject({ persisted: false });
      }
      const packageBytes = await readFile(reopened.manifestFile);
      const { workspace } = await loadProjectGraph(root);
      const canvases = () => readdir(join(workspace.workspaceRoot, "canvases"));
      const folderNames = await canvases();
      const change = () => {
        if (action === "create") return createTaskCanvas(root, { name: "New canvas" });
        if (action === "duplicate") return duplicateTaskCanvas(root, "default", { name: "Copy" });
        if (action === "create with a canvas workspace") {
          return createProjectCanvas({ projectRoot: reopened, title: "New canvas" });
        }
        if (action === "duplicate with a canvas workspace") {
          return duplicateProjectCanvas({
            projectRoot: reopened,
            sourceCanvasId: "default",
            name: "Copy"
          });
        }
        if (action === "rename with a canvas workspace") {
          return renameProjectCanvas({
            projectRoot: reopened,
            canvasId: "default",
            name: "Renamed canvas"
          });
        }
        if (spare) {
          return action === "remove with a canvas workspace"
            ? removeProjectCanvas({ projectRoot: reopened, canvasId: spare.canvasId })
            : removeTaskCanvas(root, spare.canvasId);
        }
        return renameTaskCanvas(root, "default", "Renamed canvas");
      };
      const rejected = await change().catch((error: unknown) => error);
      const after = await inspectProjectDependencyHistory(reopened, id);
      const afterPackage = await readFile(reopened.manifestFile);
      const afterFolders = await canvases();
      const afterPending = pending();
      const afterAck = acknowledgement();

      await expect(undoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
        ok: true,
        operationId: id
      });
      expect(rejected).toMatchObject({ code: "graph_version_conflict" });
      expect(after).toEqual(before);
      expect(afterPackage).toEqual(packageBytes);
      expect(afterFolders).toEqual(folderNames);
      expect(afterPending).toEqual(pendingRows);
      expect(afterAck).toEqual(completedRows);
      const restored = await inspectProjectDependencyHistory(reopened, id);
      expect(restored).toMatchObject({
        bytes: originalBytes,
        edges: original,
        undo: { id: lastAdditionId },
        redo: { id },
        row: { undone_at: expect.any(String) }
      });
      expect(pending()).toEqual([]);
      expect(acknowledgement()).toEqual([]);
      await expect(change()).resolves.toBeDefined();
      expect(await readFile(graphPath)).not.toEqual(originalBytes);
    } finally {
      db.close();
    }
  });
});
