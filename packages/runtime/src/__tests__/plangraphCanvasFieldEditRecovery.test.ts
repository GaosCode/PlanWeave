import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { updateTaskAcceptance } from "../desktop/graphApi.js";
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

describe("Desktop acceptance recovery after reopening", () => {
  const original = ["  criterion  ", "second"];
  const normalized = ["criterion", "second"];

  async function retry(root: string, input?: string[]) {
    const script = `
      const { updateTaskAcceptance } = await import(${JSON.stringify(new URL("../desktop/graphApi.ts", import.meta.url).href)});
      const { loadPlanGraphPackage } = await import(${JSON.stringify(new URL("../plangraph/index.ts", import.meta.url).href)});
      const [root, input] = process.argv.slice(1);
      const { manifest } = await loadPlanGraphPackage(root);
      const acceptance = JSON.parse(input) ?? manifest.nodes[0].acceptance;
      const { ok, diagnostics } = await updateTaskAcceptance(root, "T-001", acceptance);
      process.stdout.write(JSON.stringify({ ok, diagnostics }));
    `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script, root, JSON.stringify(input ?? null)],
      { timeout: 10_000 }
    );
    return JSON.parse(stdout);
  }

  it.each([
    "disk readback",
    "original input",
    "legacy raw intent"
  ])("can complete the interrupted save once with %s", async (scenario) => {
    const { root, canvas } = await canvasWithOrderedDependencies(false);
    const options = { projectRoot: canvas };
    await expect(updateTaskAcceptance(canvas, "T-001", ["Previous edit"])).resolves.toMatchObject({
      ok: true
    });
    await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
      ok: true,
      operationId: 1
    });
    const { indexPath, log } = await createSqlitePlanGraphStore(options);
    const db = await openDatabase(indexPath);
    const state = async () => {
      const { manifest, graph } = await loadPlanGraphPackage(canvas);
      return {
        bytes: await readFile(canvas.manifestFile),
        version: graph.graphVersion,
        acceptance: manifest.nodes[0].acceptance,
        edges: manifest.edges,
        undo: (await log.latestUndoable())?.id,
        redo: (await log.latestRedoable())?.id,
        rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
        pending: db.prepare("SELECT * FROM pending_project_graph_edit").get()
      };
    };
    try {
      const source = await state();
      expect(source).toMatchObject({
        edges: originalEdges,
        undo: undefined,
        redo: 1,
        rows: [{ id: 1, undone_at: expect.any(String) }],
        pending: undefined
      });
      db.exec(`CREATE TRIGGER acceptance_insert_failure BEFORE INSERT ON operation_log
          BEGIN SELECT RAISE(ABORT, 'interrupted acceptance insert'); END`);
      try {
        await expect(updateTaskAcceptance(canvas, "T-001", original)).rejects.toThrow(
          "interrupted acceptance insert"
        );
      } finally {
        db.exec("DROP TRIGGER acceptance_insert_failure");
      }
      if (scenario === "legacy raw intent") {
        const command = {
          fields: { acceptance: original },
          taskId: "T-001",
          type: "updateTaskFields"
        };
        const legacyKey = JSON.stringify(command);
        db.prepare("UPDATE pending_project_graph_edit SET command_json = ?, command_key = ?").run(
          legacyKey,
          legacyKey
        );
      }
      const interrupted = await state();
      expect(interrupted).toMatchObject({
        rows: source.rows,
        acceptance: normalized,
        edges: originalEdges,
        undo: undefined,
        redo: 1,
        pending: { graph_version_before: source.version, graph_version_after: interrupted.version }
      });
      expect(interrupted.version).not.toBe(source.version);
      const conflict = {
        ok: false,
        diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
      };
      if (scenario === "disk readback") {
        for (const acceptance of [
          ["second", "criterion"],
          ["criterion", "changed"]
        ]) {
          await expect(updateTaskAcceptance(canvas, "T-001", acceptance)).resolves.toMatchObject(
            conflict
          );
          expect(await state()).toEqual(interrupted);
        }
        await expect(
          executePlanGraphCommand({
            ...options,
            command: {
              type: "updateTaskFields",
              taskId: "T-001",
              fields: { acceptance: normalized },
              baseGraphVersion: `pgv-pkg-${"9".repeat(64)}`
            }
          })
        ).resolves.toMatchObject(conflict);
        expect(await state()).toEqual(interrupted);
      }
      await expect(
        retry(root, scenario === "original input" ? original : undefined)
      ).resolves.toMatchObject({
        ok: true
      });
      const recovered = await state();
      expect(recovered).toEqual({
        ...interrupted,
        rows: [expect.objectContaining({ id: 2, undone_at: null })],
        undo: 2,
        redo: undefined,
        pending: undefined
      });
      await expect(updateTaskAcceptance(canvas, "T-001", original)).resolves.toMatchObject({
        ok: true
      });
      expect(await state()).toEqual(recovered);
      await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
        ok: true,
        operationId: 2
      });
      expect(await state()).toEqual({
        ...source,
        redo: 2,
        rows: [{ ...recovered.rows[0], undone_at: expect.any(String) }]
      });
      await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
        ok: true,
        operationId: 2
      });
      expect(await state()).toEqual(recovered);
    } finally {
      db.close();
    }
  });
});
