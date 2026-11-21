import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readJsonFile, writeJsonFile } from "../json.js";
import * as graphHash from "../plangraph/hash.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  loadPlanGraphPackage,
  redoPlanGraphCommand,
  undoPlanGraphCommand
} from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import {
  canonicalProjectCanvasNode,
  loadProjectGraph,
  projectGraphPath,
  resolveProjectCanvasWorkspace,
  writeProjectGraph,
  type ProjectCrossTaskEdge
} from "../projectGraph/index.js";
import type { PlanPackageManifest, ProjectWorkspace } from "../types.js";
import { basicManifest, createTestWorkspace, writePromptFiles } from "./promptTestHelpers.js";

describe("PlanGraph dependency deletion history", () => {
  it.each([
    "complete",
    "external"
  ])("preserves versions and single-step history for multi-edge deletion: %s", async (scenario) => {
    const manifest = basicManifest({ includeSecondTask: true });
    for (const taskId of ["T-003", "T-004"])
      manifest.nodes.push({
        id: taskId,
        type: "task",
        title: taskId,
        prompt: `nodes/${taskId}/prompt.md`,
        acceptance: ["Done"],
        blocks: [
          {
            id: "B-001",
            type: "implementation",
            title: "Implement",
            prompt: `nodes/${taskId}/blocks/B-001.prompt.md`,
            depends_on: []
          }
        ]
      });
    const originalEdges: PlanPackageManifest["edges"] = ["T-002", "T-003", "T-004"].map((to) => ({
      from: "T-001",
      to,
      type: "depends_on"
    }));
    manifest.edges = originalEdges;
    const { root, init } = await createTestWorkspace(manifest);
    let version = (await loadPlanGraphPackage(root)).graph.graphVersion;
    const versions = [version];
    for (let index = 0; index < originalEdges.length; index += 1) {
      if (scenario === "external" && index === 1) {
        const external = await readJsonFile<PlanPackageManifest>(init.workspace.manifestFile);
        external.project.title = "External graph edit";
        await writeJsonFile(init.workspace.manifestFile, external);
        const before = await readFile(init.workspace.manifestFile, "utf8");
        const refused = await executePlanGraphCommand({
          projectRoot: root,
          command: {
            type: "removeTaskDependency",
            fromTaskId: originalEdges[index].from,
            toTaskId: originalEdges[index].to,
            baseGraphVersion: version
          }
        });
        expect(refused.ok).toBe(false);
        expect(refused.diagnostics.map((item) => item.code)).toContain("graph_version_conflict");
        expect(await readFile(init.workspace.manifestFile, "utf8")).toBe(before);
        const persisted = await readJsonFile<PlanPackageManifest>(init.workspace.manifestFile);
        expect(persisted.project.title).toBe("External graph edit");
        expect(persisted.edges).toEqual(originalEdges.slice(1));
        return;
      }
      const result = await executePlanGraphCommand({
        projectRoot: root,
        command: {
          type: "removeTaskDependency",
          fromTaskId: originalEdges[index].from,
          toTaskId: originalEdges[index].to,
          baseGraphVersion: version
        }
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error("Expected a persisted dependency deletion");
      expect(result.graphVersion).not.toBe(version);
      const loaded = await loadPlanGraphPackage(root);
      expect(result.graphVersion).toBe(loaded.graph.graphVersion);
      expect((await readJsonFile<PlanPackageManifest>(init.workspace.manifestFile)).edges).toEqual(
        originalEdges.slice(index + 1)
      );
      version = result.graphVersion;
      versions.push(version);
    }
    expect(new Set(versions).size).toBe(4);
    for (let count = 1; count <= originalEdges.length; count += 1) {
      const undone = await undoPlanGraphCommand({ projectRoot: root });
      expect(undone.ok, `undo step ${count}: ${JSON.stringify(undone.diagnostics)}`).toBe(true);
      expect(undone.graphVersion).toBe((await loadPlanGraphPackage(root)).graph.graphVersion);
      expect((await readJsonFile<PlanPackageManifest>(init.workspace.manifestFile)).edges).toEqual(
        originalEdges.slice(-count)
      );
    }
    await expect(undoPlanGraphCommand({ projectRoot: root })).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "history_empty" })]
    });
    for (let count = 1; count <= originalEdges.length; count += 1) {
      const redone = await redoPlanGraphCommand({ projectRoot: root });
      expect(redone.ok).toBe(true);
      expect(redone.graphVersion).toBe((await loadPlanGraphPackage(root)).graph.graphVersion);
      expect((await readJsonFile<PlanPackageManifest>(init.workspace.manifestFile)).edges).toEqual(
        originalEdges.slice(count)
      );
    }
    await expect(redoPlanGraphCommand({ projectRoot: root })).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "history_empty" })]
    });
  });

  it.each([
    -1, 0.5, 2
  ])("rejects an invalid dependency insertion index %s without writing or recording history", async (insertIndex) => {
    const { root, init } = await createTestWorkspace(basicManifest({ includeSecondTask: true }));
    const before = await readFile(init.workspace.manifestFile, "utf8");
    const result = await executePlanGraphCommand({
      projectRoot: root,
      command: { type: "addTaskDependency", fromTaskId: "T-001", toTaskId: "T-002", insertIndex }
    });
    expect(result.ok).toBe(false);
    expect(result.diagnostics.map((item) => item.code)).toContain("edge_insert_index_invalid");
    expect(await readFile(init.workspace.manifestFile, "utf8")).toBe(before);
    await expect(undoPlanGraphCommand({ projectRoot: root })).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "history_empty" })]
    });
  });
});

describe("project cross-task dependency deletion history", () => {
  it.each([
    "verified target",
    "mismatched target",
    "explicit empty target",
    "mismatched target for an unchanged graph"
  ])("requires the recorded undo target for %s", async (scenario) => {
    const manifest = basicManifest({ includeSecondTask: true });
    const { root, init } = await createTestWorkspace(manifest);
    const project = await loadProjectGraph(root);
    await writeProjectGraph(init.workspace, {
      ...project.manifest,
      canvases: [
        ...project.manifest.canvases,
        canonicalProjectCanvasNode({ id: "other", title: "Other canvas" })
      ]
    });
    const other = await resolveProjectCanvasWorkspace(root, "other");
    await writeJsonFile(other.manifestFile, manifest);
    await writePromptFiles(other.packageDir, manifest);

    const taskIds = ["T-001", "T-002"];
    const original: ProjectCrossTaskEdge[] = taskIds.flatMap((from) =>
      taskIds.map((to) => ({
        from: { canvasId: "default", taskId: from },
        to: { canvasId: "other", taskId: to },
        type: "depends_on"
      }))
    );
    const canvas = await resolveProjectCanvasWorkspace(root, "default");
    for (const { from, to } of original) {
      await expect(
        executePlanGraphCommand({
          projectRoot: canvas,
          command: { type: "addCrossTaskDependency", from, to }
        })
      ).resolves.toMatchObject({ ok: true, operationId: expect.any(Number) });
    }

    const graphPath = projectGraphPath(project.workspace);
    const originalBytes = await readFile(graphPath);
    const { from, to } = original[0];
    const removal = await executePlanGraphCommand({
      projectRoot: canvas,
      command: { type: "removeCrossTaskDependency", from, to }
    });
    if (!removal.ok || removal.operationId === undefined)
      throw new Error("Expected deletion history");
    const removalId = removal.operationId;
    const { indexPath } = await createSqlitePlanGraphStore({ projectRoot: canvas });

    const inspect = async (workspace: ProjectWorkspace) => {
      const { log } = await createSqlitePlanGraphStore({ projectRoot: workspace });
      const db = await openDatabase(indexPath);
      try {
        return {
          edges: (await loadProjectGraph(root)).manifest.crossTaskEdges,
          bytes: await readFile(graphPath),
          undo: await log.latestUndoable(),
          redo: await log.latestRedoable(),
          row: db.prepare("SELECT * FROM operation_log WHERE id = ?").get(removalId)
        };
      } finally {
        db.close();
      }
    };
    const deleted = await inspect(canvas);
    expect(deleted.edges).toEqual(original.slice(1));
    expect(deleted.undo).toMatchObject({ id: removalId, graphVersionAfter: removal.graphVersion });
    expect(deleted.redo).toBeNull();
    expect(deleted.row?.undone_at).toBeNull();
    expect(deleted.undo?.graphVersionBefore).toMatch(/^pgg-[a-f0-9]{64}$/);

    if (scenario === "verified target") {
      await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
        ok: true,
        graphVersion: deleted.undo?.graphVersionBefore
      });
      const reopened = await resolveProjectCanvasWorkspace(root, "default");
      const restored = await inspect(reopened);
      expect(restored.bytes).toEqual(originalBytes);
      expect(restored.edges).toEqual(original);
      expect(restored.undo?.id).toBeLessThan(removalId);
      expect(restored.redo?.id).toBe(removalId);
      expect(restored.row?.undone_at).toEqual(expect.any(String));
      await expect(redoPlanGraphCommand({ projectRoot: reopened })).resolves.toMatchObject({
        ok: true,
        graphVersion: removal.graphVersion
      });
      const redone = await inspect(reopened);
      expect(redone).toEqual(deleted);
      return;
    }

    const wrongTarget = scenario === "explicit empty target" ? "" : `pgg-${"9".repeat(64)}`;
    expect(wrongTarget).not.toBe(deleted.undo?.graphVersionBefore);
    const db = await openDatabase(indexPath);
    try {
      db.prepare("UPDATE operation_log SET graph_version_before = ? WHERE id = ?").run(
        wrongTarget,
        removalId
      );
      if (scenario === "mismatched target for an unchanged graph") {
        const existing = original[1];
        db.prepare("UPDATE operation_log SET inverse_json = ? WHERE id = ?").run(
          JSON.stringify({ type: "addCrossTaskDependency", from: existing.from, to: existing.to }),
          removalId
        );
      }
    } finally {
      db.close();
    }
    const before = await inspect(canvas);
    expect(before.bytes).toEqual(deleted.bytes);
    expect(before.undo?.graphVersionAfter).toBe(removal.graphVersion);
    if (scenario !== "mismatched target for an unchanged graph") {
      expect(before.row).toEqual({ ...deleted.row, graph_version_before: wrongTarget });
    }

    const assertRefused = async (workspace: ProjectWorkspace) => {
      const refusal = await undoPlanGraphCommand({ projectRoot: workspace });
      expect(refusal).toMatchObject({
        ok: false,
        graphVersion: removal.graphVersion,
        diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })],
        changedPaths: []
      });
      expect(await inspect(workspace)).toEqual(before);
    };
    await assertRefused(canvas);
    await assertRefused(await resolveProjectCanvasWorkspace(root, "default"));
  });
});

async function projectWithTasks(taskCount: number) {
  const manifest = basicManifest();
  const template = manifest.nodes[0];
  if (template.type !== "task") throw new Error("Expected a task template");
  const taskIds = Array.from(
    { length: taskCount },
    (_, index) => `T-${String(index + 1).padStart(3, "0")}`
  );
  manifest.nodes = taskIds.map((id) => ({
    ...template,
    id,
    title: id,
    prompt: `nodes/${id}/prompt.md`,
    blocks: template.blocks.map((block) => ({
      ...block,
      prompt: `nodes/${id}/blocks/${block.id}.prompt.md`
    }))
  }));
  const { root, init } = await createTestWorkspace(manifest);
  const project = await loadProjectGraph(root);
  await writeProjectGraph(init.workspace, {
    ...project.manifest,
    canvases: [
      ...project.manifest.canvases,
      canonicalProjectCanvasNode({ id: "other", title: "Other canvas" })
    ],
    crossTaskEdges: taskIds.flatMap((from) =>
      taskIds.map((to) => ({
        from: { canvasId: "default", taskId: from },
        to: { canvasId: "other", taskId: to },
        type: "depends_on"
      }))
    )
  });
  const other = await resolveProjectCanvasWorkspace(root, "other");
  await writeJsonFile(other.manifestFile, manifest);
  await writePromptFiles(other.packageDir, manifest);
  return { root, canvas: await resolveProjectCanvasWorkspace(root, "default") };
}

describe("persisted project edge restoration", () => {
  it.each([
    { taskCount: 32, position: "first" },
    { taskCount: 32, position: "last" },
    { taskCount: 45, position: "first" },
    { taskCount: 45, position: "last" }
  ])("restores the $position edge between two $taskCount-task canvases with bounded full graph hashes", async ({
    taskCount,
    position
  }) => {
    const { root, canvas } = await projectWithTasks(taskCount);
    const { workspace, manifest } = await loadProjectGraph(root);
    const original = manifest.crossTaskEdges;
    expect(original).toHaveLength(taskCount * taskCount);
    const index = position === "first" ? 0 : original.length - 1;
    const { from, to } = original[index];
    const after = original.filter((_edge, edgeIndex) => edgeIndex !== index);
    const titleEdit = await executePlanGraphCommand({
      projectRoot: canvas,
      command: { type: "updateTaskFields", taskId: "T-001", fields: { title: "Edited task" } }
    });
    const removal = await executePlanGraphCommand({
      projectRoot: canvas,
      command: { type: "removeCrossTaskDependency", from, to }
    });
    if (
      !titleEdit.ok ||
      titleEdit.operationId === undefined ||
      !removal.ok ||
      removal.operationId === undefined
    )
      throw new Error("Missing graph history");

    const graphPath = projectGraphPath(workspace);
    const afterBytes = await readFile(graphPath);
    const reopened = { projectRoot: await resolveProjectCanvasWorkspace(root, "default") };
    const { log, indexPath } = await createSqlitePlanGraphStore(reopened);
    const cursors = async () => [
      (await log.latestUndoable())?.id,
      (await log.latestRedoable())?.id
    ];
    expect(await cursors()).toEqual([removal.operationId, undefined]);
    const hash = vi.spyOn(graphHash, "sha256Hex");
    try {
      await expect(undoPlanGraphCommand(reopened)).resolves.toMatchObject({ ok: true });
      const projectHashes = hash.mock.calls.filter(([value]) =>
        value.includes('"version":"plan-project/v1"')
      ).length;
      expect(projectHashes).toBeGreaterThan(0);
      expect(projectHashes).toBeLessThanOrEqual(5);
    } finally {
      hash.mockRestore();
    }

    const db = await openDatabase(indexPath);
    try {
      expect(
        db.prepare("SELECT * FROM operation_log WHERE id = ?").get(removal.operationId)
      ).toMatchObject({ project_edge_restore_index: index, undone_at: expect.any(String) });
    } finally {
      db.close();
    }
    expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual(original);
    expect(await cursors()).toEqual([titleEdit.operationId, removal.operationId]);
    await expect(redoPlanGraphCommand(reopened)).resolves.toMatchObject({
      ok: true,
      graphVersion: removal.graphVersion
    });
    expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual(after);
    expect(await readFile(graphPath)).toEqual(afterBytes);
    expect(await cursors()).toEqual([removal.operationId, undefined]);
  });

  it.each([
    "valid",
    "legacy schema",
    "wrong position",
    "out of range",
    "noninteger position",
    "wrong edge scope"
  ])("uses persisted whole-canvas positions safely with %s", async (scenario) => {
    const { root, canvas } = await projectWithTasks(2);
    const { workspace, manifest } = await loadProjectGraph(root);
    await writeProjectGraph(workspace, {
      ...manifest,
      canvases: [
        ...manifest.canvases,
        canonicalProjectCanvasNode({ id: "third", title: "Third canvas" })
      ]
    });
    const third = await resolveProjectCanvasWorkspace(root, "third");
    const canvasManifest = basicManifest();
    await writeJsonFile(third.manifestFile, canvasManifest);
    await writePromptFiles(third.packageDir, canvasManifest);

    const options = { projectRoot: canvas };
    for (const toCanvasId of ["other", "third"]) {
      await expect(
        executePlanGraphCommand({
          ...options,
          command: { type: "addCanvasDependency", fromCanvasId: "default", toCanvasId }
        })
      ).resolves.toMatchObject({ ok: true });
    }
    const original = (await loadProjectGraph(root)).manifest;
    const removal = await executePlanGraphCommand({
      ...options,
      command: { type: "removeCanvasDependency", fromCanvasId: "default", toCanvasId: "other" }
    });
    if (!removal.ok || removal.operationId === undefined)
      throw new Error("Missing deletion history");

    const { log, indexPath } = await createSqlitePlanGraphStore(options);
    const before = await readFile(projectGraphPath(workspace));
    const db = await openDatabase(indexPath);
    try {
      expect(
        db.prepare("SELECT * FROM operation_log WHERE id = ?").get(removal.operationId)
      ).toMatchObject({ project_edge_restore_index: 0, undone_at: null });
      if (scenario === "legacy schema") {
        db.exec("ALTER TABLE operation_log DROP COLUMN project_edge_restore_index");
      } else if (scenario === "wrong edge scope") {
        const { from, to } = original.crossTaskEdges[0];
        db.prepare("UPDATE operation_log SET inverse_json = ? WHERE id = ?").run(
          JSON.stringify({ type: "addCrossTaskDependency", from, to }),
          removal.operationId
        );
      } else if (scenario !== "valid") {
        const index = scenario === "wrong position" ? 1 : scenario === "out of range" ? 2 : 0.5;
        db.prepare("UPDATE operation_log SET project_edge_restore_index = ? WHERE id = ?").run(
          index,
          removal.operationId
        );
      }
    } finally {
      db.close();
    }

    const reopened = { projectRoot: await resolveProjectCanvasWorkspace(root, "default") };
    if (scenario === "valid" || scenario === "legacy schema") {
      await expect(undoPlanGraphCommand(reopened)).resolves.toMatchObject({ ok: true });
      expect((await loadProjectGraph(root)).manifest).toEqual(original);
      expect((await log.latestRedoable())?.id).toBe(removal.operationId);
      const migrated = await openDatabase(indexPath);
      try {
        const row = migrated
          .prepare("SELECT * FROM operation_log WHERE id = ?")
          .get(removal.operationId);
        expect(row?.project_edge_restore_index).toBe(scenario === "legacy schema" ? null : 0);
        if (scenario === "valid") {
          migrated
            .prepare("UPDATE operation_log SET project_edge_restore_index = 1 WHERE id = ?")
            .run(removal.operationId);
          const undoBytes = await readFile(projectGraphPath(workspace));
          await expect(redoPlanGraphCommand(reopened)).resolves.toMatchObject({
            ok: false,
            diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
          });
          expect(await readFile(projectGraphPath(workspace))).toEqual(undoBytes);
          expect((await log.latestRedoable())?.id).toBe(removal.operationId);
          migrated
            .prepare("UPDATE operation_log SET project_edge_restore_index = 0 WHERE id = ?")
            .run(removal.operationId);
        }
      } finally {
        migrated.close();
      }
      await expect(redoPlanGraphCommand(reopened)).resolves.toMatchObject({ ok: true });
      expect(await readFile(projectGraphPath(workspace))).toEqual(before);
      return;
    }

    const code =
      scenario === "noninteger position" || scenario === "wrong edge scope"
        ? "history_command_invalid"
        : "graph_version_conflict";
    for (const replay of [options, reopened]) {
      await expect(undoPlanGraphCommand(replay)).resolves.toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code })],
        changedPaths: []
      });
      expect(await readFile(projectGraphPath(workspace))).toEqual(before);
      const history = await openDatabase(indexPath);
      try {
        expect(
          history
            .prepare("SELECT undone_at FROM operation_log WHERE id = ?")
            .get(removal.operationId)
        ).toMatchObject({ undone_at: null });
      } finally {
        history.close();
      }
    }
  });
});

describe("project edge history with a SQLite integer outside the JavaScript safe range", () => {
  it.each(["undo", "redo", "save prompt"])("keeps %s structured and consistent", async (action) => {
    const { root, canvas } = await projectWithTasks(2);
    const { workspace, manifest } = await loadProjectGraph(root);
    const { from, to } = manifest.crossTaskEdges[0];
    const options = { projectRoot: canvas };
    const removal = await executePlanGraphCommand({
      ...options,
      command: { type: "removeCrossTaskDependency", from, to }
    });
    if (!removal.ok || removal.operationId === undefined)
      throw new Error("Missing deletion history");
    if (action === "redo") {
      await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({ ok: true });
    }

    const { log, indexPath } = await createSqlitePlanGraphStore(options);
    const graphPath = projectGraphPath(workspace);
    const graphBefore = await readFile(graphPath);
    const promptPath = join(canvas.packageDir, "nodes", "T-001", "prompt.md");
    const promptBefore = await readFile(promptPath, "utf8");
    const db = await openDatabase(indexPath);
    try {
      db.prepare(
        "UPDATE operation_log SET project_edge_restore_index = 9007199254740992 WHERE id = ?"
      ).run(removal.operationId);
      const rows = () =>
        db
          .prepare(`SELECT id, graph_version_before, graph_version_after,
        command_json, inverse_json, undone_at, typeof(project_edge_restore_index) AS index_type,
        CAST(project_edge_restore_index AS TEXT) AS edge_index
        FROM operation_log ORDER BY id`)
          .all();
      const before = rows();
      expect(before).toEqual([
        expect.objectContaining({
          id: removal.operationId,
          index_type: "integer",
          edge_index: "9007199254740992",
          undone_at: action === "redo" ? expect.any(String) : null
        })
      ]);

      const reopened = { projectRoot: await resolveProjectCanvasWorkspace(root, "default") };
      if (action === "save prompt") {
        const markdown = "# New task prompt\n";
        const saved = await executePlanGraphCommand({
          ...reopened,
          command: { type: "updateTaskPrompt", taskId: "T-001", promptMarkdown: markdown }
        }).catch((error: unknown) => error);
        expect({
          saved,
          prompt: await readFile(promptPath, "utf8"),
          rows: rows().length
        }).toMatchObject({
          saved: { ok: true, operationId: expect.any(Number) },
          prompt: markdown,
          rows: 2
        });
        expect(rows()[0]).toEqual(before[0]);
        const latest = await log.latestUndoable();
        expect(latest).toMatchObject({ command: { type: "updateTaskPrompt", taskId: "T-001" } });
        await expect(undoPlanGraphCommand(reopened)).resolves.toMatchObject({ ok: true });
        expect(await readFile(promptPath, "utf8")).toBe(promptBefore);
        expect((await log.latestRedoable())?.id).toBe(latest?.id);
        await expect(log.latestCanvasHistoryVersions()).resolves.toEqual({
          undo: undefined,
          redo: latest?.graphVersionBefore
        });
        expect(rows()[0]).toEqual(before[0]);
      } else {
        const replay = action === "undo" ? undoPlanGraphCommand : redoPlanGraphCommand;
        const rejected = await replay(reopened).catch((error: unknown) => error);
        expect(rejected).toMatchObject({
          ok: false,
          changedPaths: [],
          diagnostics: [
            expect.objectContaining({
              code: "history_command_invalid",
              path: `operation_log.${removal.operationId}.project_edge_restore_index`
            })
          ]
        });
        expect(rows()).toEqual(before);
      }
      expect(await readFile(graphPath)).toEqual(graphBefore);
    } finally {
      db.close();
    }
  });
});
