import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { beforeAll, expect, it } from "vitest";
import { updateTaskPrompt } from "../desktop/index.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  undoPlanGraphCommand
} from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import {
  canvasWithOrderedDependencies,
  originalEdges,
  removeFirst
} from "./canvasDependencyHistoryTestHelpers.js";
import { temporaryLockHome } from "./support/temporaryLockHome.mjs";

beforeAll(temporaryLockHome);
const body = "# 新正文\r\n  内容\t\r\n";
const child = `
  import fs from "node:fs/promises";
  import { syncBuiltinESMExports } from "node:module";
  const [root, action, markdown, exitAtManifest] = process.argv.slice(1);
  const { resolveProjectCanvasWorkspace } = await import(${JSON.stringify(new URL("../projectGraph/index.ts", import.meta.url).href)});
  const canvas = await resolveProjectCanvasWorkspace(root, "default");
  if (exitAtManifest === "yes") {
    const rename = fs.rename;
    fs.rename = async (src, dst) => {
      if (dst === canvas.manifestFile) process.exit(77);
      return rename(src, dst);
    };
    syncBuiltinESMExports();
  }
  const api = await import(${JSON.stringify(new URL("../desktop/index.ts", import.meta.url).href)});
  const runtime = await import(${JSON.stringify(new URL("../plangraph/index.ts", import.meta.url).href)});
  let result;
  if (action === "edit") {
    const detail = await api.getTaskDetail(canvas, "T-001");
    result = await api.updateTaskFields(canvas, "T-001",
      { executor: "codex", promptMarkdown: markdown },
      { baseGraphVersion: detail.graphVersion, basePromptHash: detail.promptHash }
    );
  } else {
    const replay = action === "undo" ? runtime.undoPlanGraphCommand : runtime.redoPlanGraphCommand;
    result = await replay({ projectRoot: canvas });
  }
  process.stdout.write(JSON.stringify(result));
`;

async function command(root: string, action: "edit" | "undo" | "redo", crash = false) {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      child,
      root,
      action,
      body,
      crash ? "yes" : "no"
    ],
    { timeout: 20_000 }
  );
  return JSON.parse(stdout);
}

for (const overrides of [false, true]) {
  it.each(
    overrides ? ["control", "append", "source", "partial"] : ["control", "append"]
  )(`preserves executor and Prompt history with block overrides=${overrides} (%s)`, async (scenario) => {
    const { root, canvas } = await canvasWithOrderedDependencies(false);
    if (overrides) {
      await expect(
        executePlanGraphCommand({
          projectRoot: canvas,
          recordOperation: false,
          command: {
            type: "addBlock",
            snapshot: {
              taskId: "T-001",
              block: {
                id: "B-002",
                type: "implementation",
                title: "Additional step",
                prompt: "nodes/T-001/blocks/B-002.prompt.md",
                depends_on: []
              },
              promptMarkdown: "Another step",
              insertIndex: 1,
              affectedDependsOn: []
            }
          }
        })
      ).resolves.toMatchObject({ ok: true });
      for (const change of [
        { type: "updateTaskFields", taskId: "T-001", fields: { executor: "manual" } },
        { type: "updateBlockFields", blockRef: "T-001#B-001", fields: { executor: "opencode" } },
        { type: "updateBlockFields", blockRef: "T-001#R-001", fields: { executor: "manual" } }
      ] as const)
        await expect(
          executePlanGraphCommand({ projectRoot: canvas, recordOperation: false, command: change })
        ).resolves.toMatchObject({ ok: true });
    }
    await expect(
      executePlanGraphCommand({ projectRoot: canvas, command: removeFirst })
    ).resolves.toMatchObject({ ok: true, operationId: 1 });
    await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
      ok: true,
      operationId: 1
    });
    const store = await createSqlitePlanGraphStore({ projectRoot: canvas });
    const db = await openDatabase(store.indexPath);
    const path = join(canvas.packageDir, "nodes/T-001/prompt.md");
    const state = async () => {
      const manifest = await readFile(canvas.manifestFile);
      const parsed = JSON.parse(manifest.toString());
      const task = parsed.nodes.find((node: { id: string }) => node.id === "T-001");
      return {
        files: {
          manifest,
          body: await readFile(path),
          edges: parsed.edges,
          executor: task.executor,
          blocks: task.blocks.map((b: { executor?: string }) => b.executor)
        },
        history: {
          rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
          undo: (await store.log.latestUndoable())?.id,
          redo: (await store.log.latestRedoable())?.id
        },
        pending: db.prepare("SELECT * FROM pending_project_graph_edit").all()
      };
    };
    try {
      if (scenario === "partial") {
        const old = JSON.parse((await readFile(canvas.manifestFile)).toString());
        old.nodes[0].blocks[1].parallel = { sharedResources: [] };
        await writeFile(canvas.manifestFile, `${JSON.stringify(old, null, 4)}\r\n`);
      }
      const original = await state();
      expect(original.files).toMatchObject({
        edges: originalEdges,
        executor: overrides ? "manual" : undefined,
        blocks: overrides ? ["opencode", undefined, "manual"] : [undefined, undefined]
      });
      expect(original.history).toMatchObject({
        rows: [{ id: 1, undone_at: expect.any(String) }],
        undo: undefined,
        redo: 1
      });
      if (scenario === "append" || scenario === "source") {
        db.exec(
          "CREATE TRIGGER reject_edit BEFORE INSERT ON operation_log BEGIN SELECT RAISE(ABORT, 'failed appending executor edit'); END"
        );
        try {
          await expect(command(root, "edit")).rejects.toThrow("failed appending executor edit");
        } finally {
          db.exec("DROP TRIGGER reject_edit");
        }
        const interrupted = await state();
        expect(interrupted.history).toEqual(original.history);
        expect(interrupted.files).toMatchObject({
          edges: originalEdges,
          body: Buffer.from(body),
          executor: "codex",
          blocks: overrides ? [undefined, undefined, undefined] : [undefined, undefined]
        });
        expect(interrupted.pending).toHaveLength(1);
        if (scenario === "source") {
          await writeFile(path, original.files.body);
          await writeFile(canvas.manifestFile, original.files.manifest);
          expect(await state()).toEqual({ ...original, pending: interrupted.pending });
        }
      } else if (scenario === "partial") {
        await expect(command(root, "edit", true)).rejects.toMatchObject({ code: 77 });
        const partial = await state();
        expect(partial.files).toEqual({ ...original.files, body: Buffer.from(body) });
        expect(partial.history).toEqual(original.history);
        expect(partial.pending).toHaveLength(1);
        await writeFile(path, "external unrelated body");
        const third = await state();
        await expect(command(root, "edit")).resolves.toMatchObject({
          ok: false,
          diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
        });
        expect(await state()).toEqual(third);
        await writeFile(path, body);
      }
      await expect(command(root, "edit")).resolves.toMatchObject({ ok: true });
      const target = await state();
      expect(target.files).toMatchObject({
        edges: originalEdges,
        body: Buffer.from(body),
        executor: "codex",
        blocks: overrides ? [undefined, undefined, undefined] : [undefined, undefined]
      });
      expect(target.history).toMatchObject({
        rows: [{ id: 2, undone_at: null }],
        undo: 2,
        redo: undefined
      });
      expect(target.pending).toEqual([]);
      await expect(command(root, "edit")).resolves.toMatchObject({ ok: true });
      expect(await state()).toEqual(target);
      if (scenario === "partial") {
        await expect(command(root, "undo", true)).rejects.toMatchObject({ code: 77 });
        const between = await state();
        expect(between.files).toEqual({ ...target.files, body: original.files.body });
        expect(between.history).toEqual(target.history);
      }
      await expect(command(root, "undo")).resolves.toMatchObject({ ok: true, operationId: 2 });
      expect(await state()).toEqual({
        files: original.files,
        pending: [],
        history: {
          rows: [{ ...target.history.rows[0], undone_at: expect.any(String) }],
          undo: undefined,
          redo: 2
        }
      });
      if (scenario === "partial") {
        const source = await state();
        await expect(command(root, "redo", true)).rejects.toMatchObject({ code: 77 });
        const between = await state();
        expect(between.files).toEqual({ ...source.files, body: Buffer.from(body) });
        expect(between.history).toEqual(source.history);
      }
      await expect(command(root, "redo")).resolves.toMatchObject({ ok: true, operationId: 2 });
      expect(await state()).toEqual(target);
      if (overrides && scenario === "control") {
        await expect(
          updateTaskPrompt(canvas, "T-001", "a later pure Prompt edit")
        ).resolves.toMatchObject({ ok: true });
        await expect(store.log.latestUndoable()).resolves.toMatchObject({ id: 3 });
        await expect(command(root, "undo")).resolves.toMatchObject({ ok: true, operationId: 3 });
        expect((await state()).files).toEqual(target.files);
      }
    } finally {
      db.close();
    }
  }, 60_000);
}
