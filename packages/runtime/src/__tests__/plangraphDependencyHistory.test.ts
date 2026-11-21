import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { readJsonFile, writeJsonFile } from "../json.js";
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
