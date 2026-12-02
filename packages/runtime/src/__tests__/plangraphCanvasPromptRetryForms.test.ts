import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import {
  updateBlockFields,
  updateBlockPrompt,
  updateTaskFields,
  updateTaskPrompt
} from "../desktop/index.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  loadPlanGraphPackage,
  type PlanGraphCommand
} from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import {
  canvasWithRedoBranch,
  runCanvasInFreshProcess
} from "./canvasDependencyHistoryTestHelpers.js";

const body = "新正文\r\n\tend  \r\n";
type Scope = "task" | "block";
type Form = "dedicated" | "fields";
type Base = { baseGraphVersion: string; basePromptHash: string };

function direct(scope: Scope, base: Base, text = body): PlanGraphCommand {
  return scope === "task"
    ? { type: "updateTaskPrompt", taskId: "T-001", promptMarkdown: text, ...base }
    : { type: "updateBlockPrompt", blockRef: "T-001#B-001", promptMarkdown: text, ...base };
}

async function retry(root: string, scope: Scope, form: Form, base: Base) {
  if (form === "dedicated") return runCanvasInFreshProcess(root, "edit", direct(scope, base));
  const script = `
    const [root, scope, body, options] = process.argv.slice(1);
    const { resolveProjectCanvasWorkspace } = await import(${JSON.stringify(new URL("../projectGraph/index.ts", import.meta.url).href)});
    const desktop = await import(${JSON.stringify(new URL("../desktop/index.ts", import.meta.url).href)});
    const canvas = await resolveProjectCanvasWorkspace(root,"default");
    const result = scope === "task"
      ? await desktop.updateTaskPrompt(canvas,"T-001",body,JSON.parse(options))
      : await desktop.updateBlockPrompt(canvas,"T-001#B-001",body,JSON.parse(options));
    process.stdout.write(JSON.stringify({ok:result.ok,diagnostics:result.diagnostics}));
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      script,
      root,
      scope,
      body,
      JSON.stringify(base)
    ],
    { timeout: 15000 }
  );
  return JSON.parse(stdout);
}

for (const scope of ["task", "block"] as const) {
  it.each([
    ["dedicated", "fields"],
    ["fields", "dedicated"],
    ["dedicated", "dedicated"],
    ["fields", "fields"]
  ] as const)(
    `recovers the ${scope} Prompt from %s through %s`,
    async (initial, resumed) => {
      const { root, canvas } = await canvasWithRedoBranch("canvas only");
      const { indexPath, log } = await createSqlitePlanGraphStore({ projectRoot: canvas });
      const db = await openDatabase(indexPath);
      const load = () => loadPlanGraphPackage(canvas);
      const readBase = async () => {
        const { graph } = await load();
        const item = scope === "task" ? graph.tasks.get("T-001") : graph.blocks.get("T-001#B-001");
        if (!item) throw new Error("Missing test target");
        return { baseGraphVersion: graph.graphVersion, basePromptHash: item.promptRef.contentHash };
      };
      const state = async () => {
        const { promptMarkdownByPath } = await load();
        return {
          manifest: await readFile(canvas.manifestFile),
          prompts: Object.fromEntries(
            await Promise.all(
              [...promptMarkdownByPath.keys()].map(async (path) => [
                path,
                await readFile(join(canvas.packageDir, path))
              ])
            )
          ),
          rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
          pending: db.prepare("SELECT * FROM pending_project_graph_edit").all(),
          undo: (await log.latestUndoable())?.id,
          redo: (await log.latestRedoable())?.id
        };
      };
      const desktop = scope === "task" ? updateTaskPrompt : updateBlockPrompt;
      const id = scope === "task" ? "T-001" : "T-001#B-001";
      const conflict = {
        ok: false,
        diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
      };
      try {
        const source = await state(),
          base = await readBase();
        expect(source).toMatchObject({
          rows: [{ id: 1, undone_at: expect.any(String) }],
          undo: undefined,
          redo: 1,
          pending: []
        });
        db.exec(
          "CREATE TRIGGER reject_append BEFORE INSERT ON operation_log BEGIN SELECT RAISE(ABORT, 'interrupted Prompt save'); END"
        );
        try {
          const save =
            initial === "fields"
              ? desktop(canvas, id, body, base)
              : executePlanGraphCommand({ projectRoot: canvas, command: direct(scope, base) });
          await expect(save).rejects.toThrow("interrupted Prompt save");
        } finally {
          db.exec("DROP TRIGGER reject_append");
        }
        const failed = await state(),
          targetBase = await readBase();
        const file =
          scope === "task" ? "nodes/T-001/prompt.md" : "nodes/T-001/blocks/B-001.prompt.md";
        expect(failed).toEqual({
          ...source,
          prompts: { ...source.prompts, [file]: Buffer.from(body) },
          pending: [expect.any(Object)]
        });
        if (initial !== resumed) {
          const other = scope === "task" ? updateBlockPrompt : updateTaskPrompt;
          const extra = { promptMarkdown: body, title: "Also rename" };
          const probes = [
            () => desktop(canvas, id, `${body}!`, targetBase),
            () => desktop(canvas, scope === "task" ? "T-002" : "T-001#R-001", body, targetBase),
            () => other(canvas, scope === "task" ? "T-001#B-001" : "T-001", body, targetBase),
            () =>
              scope === "task"
                ? updateTaskFields(canvas, id, extra, targetBase)
                : updateBlockFields(canvas, id, extra, targetBase),
            () =>
              desktop(canvas, id, body, {
                ...targetBase,
                baseGraphVersion: `pgv-pkg-${"9".repeat(64)}`
              }),
            () => desktop(canvas, id, body, { ...targetBase, basePromptHash: "0".repeat(64) }),
            () => desktop(canvas, id, body, { ...base, basePromptHash: targetBase.basePromptHash }),
            () => desktop(canvas, id, body, { ...targetBase, basePromptHash: base.basePromptHash })
          ];
          for (const reject of probes) {
            await expect(reject()).resolves.toMatchObject(conflict);
            expect(await state()).toEqual(failed);
          }
        }
        await expect(
          retry(root, scope, resumed, resumed === "fields" ? targetBase : base)
        ).resolves.toMatchObject({ ok: true });
        const after = await state();
        expect(after).toEqual({
          ...failed,
          pending: [],
          rows: [expect.objectContaining({ id: 2, undone_at: null })],
          undo: 2,
          redo: undefined
        });
        await expect(retry(root, scope, resumed, targetBase)).resolves.toMatchObject({ ok: true });
        expect(await state()).toEqual(after);
        await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
          ok: true,
          operationId: 2
        });
        expect(await state()).toEqual({
          ...source,
          rows: [{ ...after.rows[0], undone_at: expect.any(String) }],
          undo: undefined,
          redo: 2
        });
        await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
          ok: true,
          operationId: 2
        });
        expect(await state()).toEqual(after);
      } finally {
        db.close();
      }
    },
    30000
  );
}
