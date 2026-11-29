import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { writeJsonFile } from "../json.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  loadPlanGraphPackage,
  undoPlanGraphCommand,
  type PlanGraphCommand
} from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import {
  canvasWithOrderedDependencies,
  originalEdges,
  rejectAppend,
  removeFirst,
  runCanvasInFreshProcess
} from "./canvasDependencyHistoryTestHelpers.js";

const edits = {
  block: {
    command: {
      type: "updateBlockFields",
      blockRef: "T-001#B-001",
      fields: { title: "  Updated block title ", basePromptHash: undefined }
    },
    expected: { blockTitle: "Updated block title" }
  },
  task: {
    command: {
      type: "updateTaskFields",
      taskId: "T-001",
      fields: {
        title: "  Updated task title ",
        acceptance: ["  New acceptance criterion ", "Second criterion"],
        basePromptHash: undefined
      }
    },
    expected: {
      taskTitle: "Updated task title",
      acceptance: ["New acceptance criterion", "Second criterion"]
    }
  },
  acceptance: {
    command: {
      type: "updateTaskFields",
      taskId: "T-001",
      fields: {
        acceptance: ["  Standalone first criterion ", "Standalone second criterion"],
        basePromptHash: undefined
      }
    },
    expected: { acceptance: ["Standalone first criterion", "Standalone second criterion"] }
  }
} satisfies Record<string, { command: PlanGraphCommand; expected: object }>;

describe("canvas manifest field edit history", () => {
  it.each([
    ["block", "failed insert"],
    ["task", "failed insert"],
    ["acceptance", "failed insert"],
    ["block", "no fault"],
    ["task", "no fault"],
    ["acceptance", "no fault"],
    ["block", "legacy values"],
    ["task", "legacy values"],
    ["acceptance", "legacy values"]
  ] as const)("recovers the %s edit and its exact source and target after %s", async (kind, scenario) => {
    const { root, canvas } = await canvasWithOrderedDependencies(false);
    const options = { projectRoot: canvas };
    if (scenario === "legacy values") {
      const { manifest } = await loadPlanGraphPackage(canvas);
      const task = manifest.nodes[0];
      task.title = "  Original task \t";
      task.blocks[0].title = " \t ";
      task.acceptance = ["  Original acceptance ", " \t "];
      await writeJsonFile(canvas.manifestFile, manifest);
    }
    await expect(
      executePlanGraphCommand({ ...options, command: removeFirst })
    ).resolves.toMatchObject({
      ok: true,
      operationId: 1
    });
    await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
      ok: true,
      operationId: 1
    });
    const { indexPath, log } = await createSqlitePlanGraphStore(options);
    const db = await openDatabase(indexPath);
    try {
      const snapshot = async () => {
        const { manifest, graph, promptMarkdownByPath } = await loadPlanGraphPackage(canvas);
        const task = manifest.nodes[0];
        return {
          manifest: await readFile(canvas.manifestFile),
          version: graph.graphVersion,
          taskTitle: task.title,
          blockTitle: task.blocks[0].title,
          acceptance: task.acceptance,
          edges: manifest.edges,
          prompts: [...promptMarkdownByPath.entries()],
          undo: (await log.latestUndoable())?.id,
          redo: (await log.latestRedoable())?.id,
          rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
          pending: db.prepare("SELECT * FROM pending_project_graph_edit").get()
        };
      };
      const source = await snapshot();
      expect(source).toMatchObject({
        edges: originalEdges,
        undo: undefined,
        redo: 1,
        rows: [{ id: 1, undone_at: expect.any(String) }]
      });
      const { command, expected } = edits[kind];
      const fault = scenario === "failed insert";
      if (fault) await rejectAppend(canvas, { ...command, baseGraphVersion: source.version });
      const beforeRetry = await snapshot();
      if (fault) {
        expect(beforeRetry).toMatchObject({
          ...expected,
          undo: undefined,
          redo: 1,
          edges: originalEdges,
          prompts: source.prompts
        });
        expect(beforeRetry.rows).toEqual(source.rows);
        expect(beforeRetry.manifest).not.toEqual(source.manifest);
      }
      await expect(
        runCanvasInFreshProcess(root, "edit", { ...command, baseGraphVersion: beforeRetry.version })
      ).resolves.toMatchObject({ ok: true, operationId: 2, changedPaths: [canvas.manifestFile] });
      const afterRetry = await snapshot();
      expect(afterRetry).toMatchObject({
        taskTitle: source.taskTitle,
        blockTitle: source.blockTitle,
        acceptance: source.acceptance,
        ...expected,
        prompts: source.prompts,
        edges: originalEdges,
        undo: 2,
        redo: undefined,
        rows: [{ id: 2, undone_at: null }],
        pending: undefined
      });
      expect(afterRetry.manifest).not.toEqual(source.manifest);
      expect(afterRetry.version).not.toBe(source.version);
      if (fault) {
        expect(beforeRetry.pending).toMatchObject({
          graph_version_before: source.version,
          graph_version_after: afterRetry.version
        });
        expect(afterRetry.manifest).toEqual(beforeRetry.manifest);
      }
      const repeat = await runCanvasInFreshProcess(root, "edit", {
        ...command,
        baseGraphVersion: afterRetry.version
      });
      expect(repeat).toMatchObject({ ok: true, changedPaths: [] });
      expect(repeat).not.toHaveProperty("operationId");
      expect(await snapshot()).toEqual(afterRetry);
      await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
        ok: true,
        graphVersion: source.version
      });
      expect(await snapshot()).toEqual({
        ...source,
        redo: 2,
        rows: [{ ...afterRetry.rows[0], undone_at: expect.any(String) }]
      });
      await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
        ok: true,
        graphVersion: afterRetry.version
      });
      expect(await snapshot()).toEqual(afterRetry);
    } finally {
      db.close();
    }
  });
});
