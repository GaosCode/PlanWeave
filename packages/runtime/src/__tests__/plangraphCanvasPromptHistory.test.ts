import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import { updateTaskPrompt } from "../desktop/index.js";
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
  canvasWithRedoBranch,
  originalEdges,
  rejectAppend,
  runCanvasInFreshProcess
} from "./canvasDependencyHistoryTestHelpers.js";
import { temporaryLockHome } from "./support/temporaryLockHome.mjs";

beforeAll(temporaryLockHome);
const newPrompt = "# 修改\r\n\t正文  \r\n";

async function promptHistoryFixture(block: boolean) {
  const { root, canvas } = await canvasWithRedoBranch("canvas only");
  const { manifest } = await loadPlanGraphPackage(canvas);
  const task = manifest.nodes[0];
  const path = join(canvas.packageDir, block ? task.blocks[0].prompt : task.prompt);
  const store = await createSqlitePlanGraphStore({ projectRoot: canvas });
  const db = await openDatabase(store.indexPath);
  const state = async () => {
    const bytes = await readFile(canvas.manifestFile);
    const manifest = JSON.parse(bytes.toString());
    return {
      files: {
        manifest: bytes,
        prompt: await readFile(path),
        edges: manifest.edges,
        title: manifest.nodes[0].title
      },
      history: {
        rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
        undo: (await store.log.latestUndoable())?.id,
        redo: (await store.log.latestRedoable())?.id
      }
    };
  };
  return { root, canvas, path, db, state };
}

for (const direction of ["undo", "redo"] as const) {
  it.each([
    "target",
    "source",
    "control"
  ])(`recovers task Prompt ${direction} across reopen at %s`, async (scenario) => {
    const { root, canvas, path, db, state } = await promptHistoryFixture(false);
    const undo = direction === "undo";
    const reverse = undo ? "redo" : "undo";
    const options = { projectRoot: canvas };
    const replay = undo ? undoPlanGraphCommand : redoPlanGraphCommand;
    try {
      const original = (await state()).files;
      expect(original.edges).toEqual(originalEdges);
      await expect(updateTaskPrompt(canvas, "T-001", newPrompt)).resolves.toMatchObject({
        ok: true
      });
      if (!undo) await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({ ok: true });
      const before = await state();
      const target = { ...original, prompt: undo ? original.prompt : Buffer.from(newPrompt) };
      expect(before.history).toMatchObject({
        rows: [{ id: 2, undone_at: undo ? null : expect.any(String) }],
        undo: undo ? 2 : undefined,
        redo: undo ? undefined : 2
      });
      if (scenario !== "control") {
        db.exec(`CREATE TRIGGER reject_prompt_cursor BEFORE UPDATE OF undone_at ON operation_log
            BEGIN SELECT RAISE(ABORT, 'interrupted prompt cursor'); END`);
        try {
          await expect(replay(options)).rejects.toThrow("interrupted prompt cursor");
        } finally {
          db.exec("DROP TRIGGER reject_prompt_cursor");
        }
        expect(await state()).toEqual({ files: target, history: before.history });
        await writeFile(path, "external change");
        const third = await state();
        await expect(runCanvasInFreshProcess(root, direction)).resolves.toMatchObject({
          ok: false,
          diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
        });
        expect(await state()).toEqual(third);
        await writeFile(path, scenario === "source" ? before.files.prompt : target.prompt);
      }
      await expect(runCanvasInFreshProcess(root, direction)).resolves.toMatchObject({
        ok: true,
        changedPaths: [path]
      });
      expect(await state()).toEqual({
        files: target,
        history: {
          rows: [{ ...before.history.rows[0], undone_at: undo ? expect.any(String) : null }],
          undo: undo ? undefined : 2,
          redo: undo ? 2 : undefined
        }
      });
      await expect(runCanvasInFreshProcess(root, reverse)).resolves.toMatchObject({ ok: true });
      expect(await state()).toEqual({
        files: before.files,
        history: {
          ...before.history,
          rows: [{ ...before.history.rows[0], undone_at: undo ? null : expect.any(String) }]
        }
      });
    } finally {
      db.close();
    }
  }, 30000);
}

for (const mode of ["block Prompt", "task title and Prompt"] as const) {
  it.each([
    "interrupted",
    "control"
  ])(`restores both byte snapshots for ${mode} (%s)`, async (scenario) => {
    const block = mode === "block Prompt";
    const { root, canvas, db, state } = await promptHistoryFixture(block);
    const command: PlanGraphCommand = block
      ? {
          type: "updateBlockFields",
          blockRef: "T-001#B-001",
          fields: { promptMarkdown: newPrompt }
        }
      : {
          type: "updateTaskFields",
          taskId: "T-001",
          fields: { title: "Edited title", promptMarkdown: newPrompt }
        };
    try {
      const before = await state();
      expect(before.files.edges).toEqual(originalEdges);
      expect(before.history).toMatchObject({
        rows: [{ id: 1, undone_at: expect.any(String) }],
        undo: undefined,
        redo: 1
      });
      if (scenario === "interrupted") {
        await rejectAppend(canvas, command);
        const interrupted = await state();
        expect(interrupted.history).toEqual(before.history);
        expect(interrupted.files).toMatchObject({
          prompt: Buffer.from(newPrompt),
          title: block ? before.files.title : "Edited title",
          edges: originalEdges
        });
      }
      await expect(runCanvasInFreshProcess(root, "edit", command)).resolves.toMatchObject({
        ok: true,
        operationId: 2
      });
      const after = await state();
      expect(after.history).toMatchObject({
        rows: [{ id: 2, undone_at: null }],
        undo: 2,
        redo: undefined
      });
      expect(after.files).toMatchObject({
        title: block ? before.files.title : "Edited title",
        prompt: Buffer.from(newPrompt),
        edges: originalEdges
      });
      await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({ ok: true });
      expect(await state()).toEqual({
        files: before.files,
        history: {
          rows: [{ ...after.history.rows[0], undone_at: expect.any(String) }],
          undo: undefined,
          redo: 2
        }
      });
      await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({ ok: true });
      expect(await state()).toEqual(after);
      if (scenario === "interrupted") {
        await expect(
          executePlanGraphCommand({ projectRoot: canvas, command })
        ).resolves.toMatchObject({ ok: true, changedPaths: [] });
        expect(await state()).toEqual(after);
      }
    } finally {
      db.close();
    }
  }, 30000);
}

it.each([
  "task",
  "block"
] as const)("replays coalesced %s Prompt history across both public command forms", async (kind) => {
  const block = kind === "block";
  const { canvas, root, db, state } = await promptHistoryFixture(block);
  try {
    const original = (await state()).files;
    const direct: PlanGraphCommand = block
      ? { type: "updateBlockPrompt", blockRef: "T-001#B-001", promptMarkdown: "first" }
      : { type: "updateTaskPrompt", taskId: "T-001", promptMarkdown: newPrompt };
    const fields: PlanGraphCommand = block
      ? {
          type: "updateBlockFields",
          blockRef: "T-001#B-001",
          fields: { promptMarkdown: newPrompt }
        }
      : { type: "updateTaskFields", taskId: "T-001", fields: { promptMarkdown: "first" } };
    for (const command of block ? [direct, fields] : [fields, direct]) {
      await expect(
        executePlanGraphCommand({ projectRoot: canvas, command })
      ).resolves.toMatchObject({ ok: true, operationId: 2 });
    }
    const saved = await state();
    expect(saved.files).toEqual({ ...original, prompt: Buffer.from(newPrompt) });
    expect(saved.history).toMatchObject({ undo: 2, redo: undefined, rows: [{ id: 2 }] });
    await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
      ok: true,
      operationId: 2
    });
    expect((await state()).files).toEqual(original);
    await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
      ok: true,
      operationId: 2
    });
    expect(await state()).toEqual(saved);
  } finally {
    db.close();
  }
}, 30000);

const combined = {
  type: "updateTaskFields",
  taskId: "T-001",
  fields: { title: "Recovered title", promptMarkdown: newPrompt }
} as const;

async function interruptCombinedWrite(
  root: string,
  manifest: string,
  action: string,
  fault: string
) {
  const driver = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const [root, manifest, action, fault, command] = process.argv.slice(1);
    const rename = fs.rename;
    fs.rename = async (temp, dest) => {
      if (dest === manifest) {
        if (fault === "exit") process.exit(77);
        throw new Error("injected rename failure");
      }
      return rename(temp, dest);
    };
    syncBuiltinESMExports();
    const api = await import(${JSON.stringify(new URL("../plangraph/index.ts", import.meta.url).href)});
    const { resolveProjectCanvasWorkspace } = await import(${JSON.stringify(new URL("../projectGraph/index.ts", import.meta.url).href)});
    const projectRoot = await resolveProjectCanvasWorkspace(root, "default");
    if (action === "edit") await api.executePlanGraphCommand({projectRoot, command: JSON.parse(command)});
    else await (action === "undo" ? api.undoPlanGraphCommand : api.redoPlanGraphCommand)({projectRoot});
  `;
  const child = promisify(execFile)(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      driver,
      root,
      manifest,
      action,
      fault,
      JSON.stringify(combined)
    ],
    { timeout: 20000 }
  );
  await expect(child).rejects.toMatchObject(
    fault === "exit"
      ? { code: 77 }
      : { code: 1, stderr: expect.stringContaining("injected rename failure") }
  );
}

for (const action of ["edit", "undo", "redo"] as const) {
  it.each([
    "exit",
    "throw"
  ])(`recovers a combined ${action} after %s between the Prompt and manifest writes`, async (fault) => {
    const { canvas, root, state, path, db } = await promptHistoryFixture(false);
    try {
      const original = (await state()).files;
      if (action !== "edit") {
        await expect(
          executePlanGraphCommand({ projectRoot: canvas, command: combined })
        ).resolves.toMatchObject({ ok: true, operationId: 2 });
        if (action === "redo")
          await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
            ok: true
          });
      }
      const source = await state();
      await interruptCombinedWrite(root, canvas.manifestFile, action, fault);
      const partial = await state();
      const expectedPrompt = action === "undo" ? original.prompt : Buffer.from(newPrompt);
      expect(partial).toEqual({
        ...source,
        files: { ...source.files, prompt: fault === "exit" ? expectedPrompt : source.files.prompt }
      });
      const currentRequest = async () => {
        const current = await loadPlanGraphPackage(canvas);
        return {
          ...combined,
          baseGraphVersion: current.graph.graphVersion,
          fields: {
            ...combined.fields,
            basePromptHash: current.graph.tasks.get("T-001")?.promptRef.contentHash
          }
        };
      };
      const retry = async () =>
        action === "edit"
          ? runCanvasInFreshProcess(root, "edit", await currentRequest())
          : runCanvasInFreshProcess(root, action);
      if (fault === "exit") {
        const conflict = {
          ok: false,
          diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
        };
        if (action === "edit") {
          await expect(
            runCanvasInFreshProcess(root, "edit", {
              ...combined,
              fields: { ...combined.fields, title: "different request" }
            })
          ).resolves.toMatchObject(conflict);
          expect(await state()).toEqual(partial);
        }
        await writeFile(path, "other partial content");
        const external = await state();
        await expect(retry()).resolves.toMatchObject(conflict);
        expect(await state()).toEqual(external);
        await writeFile(path, partial.files.prompt);
        const row = partial.history.rows[0];
        db.prepare("UPDATE operation_log SET undone_at = ? WHERE id = ?").run(
          row.undone_at === null ? "changed" : null,
          row.id
        );
        const changedCursor = await state();
        await expect(retry()).resolves.toMatchObject(conflict);
        expect(await state()).toEqual(changedCursor);
        db.prepare("UPDATE operation_log SET undone_at = ? WHERE id = ?").run(
          row.undone_at,
          row.id
        );
        if (action === "edit") {
          const partialRequest = await currentRequest();
          db.exec(
            "CREATE TRIGGER fail_recovery_append BEFORE INSERT ON operation_log BEGIN SELECT RAISE(ABORT, 'second append failure'); END"
          );
          try {
            await expect(runCanvasInFreshProcess(root, "edit", partialRequest)).rejects.toThrow(
              "second append failure"
            );
          } finally {
            db.exec("DROP TRIGGER fail_recovery_append");
          }
          const afterRepair = await state();
          expect(afterRepair.history).toEqual(partial.history);
          expect(afterRepair.files).toMatchObject({
            title: combined.fields.title,
            prompt: expectedPrompt,
            edges: originalEdges
          });
          await expect(
            runCanvasInFreshProcess(root, "edit", partialRequest)
          ).resolves.toMatchObject({ ok: true, operationId: 2 });
        }
      }
      if (action !== "edit" || fault !== "exit")
        await expect(retry()).resolves.toMatchObject({ ok: true, operationId: 2 });
      const target = await state();
      expect(target.files).toMatchObject({
        prompt: expectedPrompt,
        title: action === "undo" ? original.title : combined.fields.title,
        edges: originalEdges
      });
      expect(target.history).toMatchObject({
        rows: [{ id: 2, undone_at: action === "undo" ? expect.any(String) : null }],
        undo: action === "undo" ? undefined : 2,
        redo: action === "undo" ? 2 : undefined
      });
      if (action === "edit") {
        await expect(retry()).resolves.toMatchObject({ ok: true, changedPaths: [] });
        expect(await state()).toEqual(target);
      }
      const reverse = action === "undo" ? "redo" : "undo";
      await expect(runCanvasInFreshProcess(root, reverse)).resolves.toMatchObject({
        ok: true,
        operationId: 2
      });
      expect((await state()).files).toEqual(action === "edit" ? original : source.files);
      await expect(
        runCanvasInFreshProcess(root, action === "undo" ? "undo" : "redo")
      ).resolves.toMatchObject({ ok: true, operationId: 2 });
      expect((await state()).files).toEqual(target.files);
    } finally {
      db.close();
    }
  }, 40000);
}
