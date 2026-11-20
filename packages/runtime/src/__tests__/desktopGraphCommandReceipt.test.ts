import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  getGraphViewModel,
  redoDesktopPlanGraphCommand,
  removeDependencyEdge,
  undoDesktopPlanGraphCommand,
  updateTaskTitle
} from "../desktop/index.js";
import { readJsonFile, writeJsonFile } from "../json.js";
import { loadPackage } from "../package/loadPackage.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  undoPlanGraphCommand
} from "../plangraph/index.js";
import {
  canonicalProjectCanvasNode,
  loadProjectGraph,
  resolveProjectCanvasWorkspace,
  writeProjectGraph
} from "../projectGraph/index.js";
import type { PlanPackageManifest } from "../types.js";
import { basicManifest, createTestWorkspace, writePromptFiles } from "./promptTestHelpers.js";

afterEach(() => {
  delete process.env.PLANWEAVE_HOME;
});

describe("Desktop graph command receipts", () => {
  it("reads the initiating canvas for project history and the edited canvas for local history", async () => {
    const { root, home } = await createTestWorkspace();
    const { workspace, manifest } = await loadProjectGraph(root);
    await writeProjectGraph(workspace, {
      ...manifest,
      canvases: ["A", "B", "C"].map((id) => canonicalProjectCanvasNode({ id, title: id }))
    });
    await rename(
      join(workspace.workspaceRoot, "canvases", "default"),
      join(home, "previous-default")
    );
    const [a, b, c] = await Promise.all(
      ["A", "B", "C"].map(async (id) => {
        const canvas = await resolveProjectCanvasWorkspace(root, id);
        const packageManifest = basicManifest({ includeSecondTask: true });
        packageManifest.nodes[0].title = `Task in ${id}`;
        await writePromptFiles(canvas.packageDir, packageManifest);
        await writeJsonFile(canvas.manifestFile, packageManifest);
        return resolveProjectCanvasWorkspace(root, id);
      })
    );
    const dependency = {
      from: { canvasId: "A", taskId: "T-001" },
      to: { canvasId: "B", taskId: "T-002" }
    };
    const projectEdit = await executePlanGraphCommand({
      projectRoot: a,
      command: { type: "addCrossTaskDependency", ...dependency }
    });
    expect(projectEdit).toMatchObject({ ok: true });
    const undo = await undoDesktopPlanGraphCommand(c);
    expect(undo).toMatchObject({
      ok: true,
      diagnostics: [],
      committed: { graphVersion: undo.graphVersion }
    });
    expect(undo.graph?.tasksById.get("T-001")?.title).toBe("Task in C");
    expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual([]);
    const { log } = await createSqlitePlanGraphStore({ projectRoot: a });
    expect((await log.latestRedoable())?.command.type).toBe("addCrossTaskDependency");

    const redo = await redoDesktopPlanGraphCommand(a);
    expect(redo).toMatchObject({
      ok: true,
      diagnostics: [],
      committed: { graphVersion: projectEdit.graphVersion }
    });
    expect(redo.graph?.tasksById.get("T-001")?.title).toBe("Task in A");
    expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual([
      { ...dependency, type: "depends_on" }
    ]);

    await expect(updateTaskTitle(b, "T-001", "Edited from B")).resolves.toMatchObject({ ok: true });
    const localUndo = await undoDesktopPlanGraphCommand(a);
    expect(localUndo).toMatchObject({ ok: true, diagnostics: [] });
    expect(localUndo.graph?.tasksById.get("T-001")?.title).toBe("Task in B");
    const localRedo = await redoDesktopPlanGraphCommand(c);
    expect(localRedo).toMatchObject({ ok: true, diagnostics: [] });
    expect(localRedo.graph?.tasksById.get("T-001")?.title).toBe("Edited from B");
    expect((await loadPackage(b)).manifest.nodes[0]?.title).toBe("Edited from B");
    expect(await log.latestRedoable()).toBeNull();
  });

  it("preserves a committed deletion receipt when Desktop layout persistence fails", async () => {
    const { root, init } = await createTestWorkspace(
      basicManifest({ includeSecondTask: true, taskDependsOn: ["T-002"] })
    );
    const { workspace } = await loadPackage(root);
    await mkdir(join(workspace.workspaceRoot, "desktop/layout.json"), { recursive: true });
    const beforeVersion = (await getGraphViewModel(root)).graphVersion;
    const result = await removeDependencyEdge(root, "T-001", "T-002", beforeVersion, {
      version: "desktop-layout/v1",
      projectId: init.workspace.id,
      nodes: [],
      updatedAt: new Date(0).toISOString()
    });
    expect(result.ok).toBe(false);
    expect(result.committed?.graphVersion).toBe((await getGraphViewModel(root)).graphVersion);
    expect(result.committed?.graphVersion).not.toBe(beforeVersion);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "desktop_post_commit_failed",
        message: expect.stringContaining("EISDIR")
      })
    ]);
    expect((await readJsonFile<PlanPackageManifest>(init.workspace.manifestFile)).edges).toEqual(
      []
    );
    await expect(undoPlanGraphCommand({ projectRoot: root })).resolves.toMatchObject({ ok: true });
    expect((await readJsonFile<PlanPackageManifest>(init.workspace.manifestFile)).edges).toEqual([
      { from: "T-001", to: "T-002", type: "depends_on" }
    ]);
    await expect(undoPlanGraphCommand({ projectRoot: root })).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "history_empty" })]
    });
  });
});
