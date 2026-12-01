import { execFile } from "node:child_process";
import { link, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { createTestWorkspace } from "./promptTestHelpers.js";
import { writeJsonFile } from "../json.js";
import {
  getTaskDetail,
  updateTaskPrompt,
  updateTaskTitle,
  updateTaskFields
} from "../desktop/index.js";
import {
  createSqlitePlanGraphStore,
  executePlanGraphCommand,
  loadPlanGraphPackage,
  undoPlanGraphCommand
} from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import {
  canvasWithOrderedDependencies,
  removeFirst,
  runCanvasInFreshProcess
} from "./canvasDependencyHistoryTestHelpers.js";

async function taskEditState(
  workspace: Awaited<ReturnType<typeof createTestWorkspace>>["init"]["workspace"],
  store: Awaited<ReturnType<typeof createSqlitePlanGraphStore>>
) {
  const db = await openDatabase(store.indexPath, { readOnly: true });
  try {
    return {
      manifest: await readFile(workspace.manifestFile),
      prompt: await readFile(join(workspace.packageDir, "nodes/T-001/prompt.md")),
      rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
      undo: await store.log.latestUndoable(),
      redo: await store.log.latestRedoable()
    };
  } finally {
    db.close();
  }
}

it.each([
  "current",
  "omitted"
])("checks the supplied prompt hash when the graph version is %s", async (graphBase) => {
  const { root, init } = await createTestWorkspace();
  const first = await getTaskDetail(root, "T-001");
  expect((await updateTaskPrompt(root, "T-001", "Peer prompt")).ok).toBe(true);
  const peer = await getTaskDetail(root, "T-001");
  expect(peer.promptHash).toBeTruthy();
  expect(first.promptHash).toBeTruthy();
  expect(peer.promptHash).not.toBe(first.promptHash);
  const store = await createSqlitePlanGraphStore({ projectRoot: init.workspace });
  const before = await taskEditState(init.workspace, store);
  const graph = graphBase === "current" ? { baseGraphVersion: peer.graphVersion } : {};
  const fields = { title: "My combined title", promptMarkdown: "My combined prompt" };
  expect(
    await updateTaskFields(root, "T-001", fields, { ...graph, basePromptHash: first.promptHash })
  ).toMatchObject({
    ok: false,
    diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
  });
  expect(await taskEditState(init.workspace, store)).toEqual(before);
  expect(
    (await updateTaskFields(root, "T-001", fields, { ...graph, basePromptHash: peer.promptHash }))
      .ok
  ).toBe(true);
  expect(await getTaskDetail(root, "T-001")).toMatchObject(fields);
  const after = await taskEditState(init.workspace, store);
  expect(after.rows).toHaveLength(before.rows.length + 1);
  expect(after.undo?.id).not.toBe(before.undo?.id);
  expect(after.redo).toEqual(before.redo);
});

it("guards every field of a combined prompt edit before changing files or history", async () => {
  const { root, init } = await createTestWorkspace();
  const base = await getTaskDetail(root, "T-001");
  expect((await updateTaskTitle(root, "T-001", "Peer title")).ok).toBe(true);
  const store = await createSqlitePlanGraphStore({ projectRoot: init.workspace });
  const state = () => taskEditState(init.workspace, store);
  const before = await state();
  const fields = { title: "My title", promptMarkdown: "My prompt" };
  const options = { baseGraphVersion: base.graphVersion, basePromptHash: base.promptHash };
  expect(await updateTaskFields(root, "T-001", fields, options)).toMatchObject({
    ok: false,
    diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
  });
  expect(await state()).toEqual(before);
  expect(
    (await updateTaskFields(root, "T-001", { promptMarkdown: "Prompt only" }, options)).ok
  ).toBe(true);
  const latest = await getTaskDetail(root, "T-001");
  expect(latest.title).toBe("Peer title");
  expect(
    (
      await updateTaskFields(root, "T-001", fields, {
        baseGraphVersion: latest.graphVersion,
        basePromptHash: latest.promptHash
      })
    ).ok
  ).toBe(true);
  expect(await getTaskDetail(root, "T-001")).toMatchObject(fields);
});

const nextText = "# 新正文\r\n\t内容  \r\n\r\n";

async function retryAfterReopening(
  root: string,
  markdown: string,
  basePromptHash?: string,
  baseGraphVersion?: string
) {
  const script = `
    const { getTaskDetail, updateTaskPrompt } = await import(${JSON.stringify(new URL("../desktop/index.ts", import.meta.url).href)});
    const [root, markdown, hash, version] = process.argv.slice(1);
    const detail = await getTaskDetail(root, "T-001");
    const { ok, diagnostics } = await updateTaskPrompt(root, "T-001", markdown, {
      baseGraphVersion: version ?? detail.graphVersion, basePromptHash: hash ?? detail.promptHash
    });
    process.stdout.write(JSON.stringify({ ok, diagnostics }));
  `;
  const args = ["--import", "tsx", "--input-type=module", "-e", script, root, markdown];
  if (basePromptHash !== undefined) args.push(basePromptHash);
  if (baseGraphVersion !== undefined) args.push(baseGraphVersion);
  const { stdout } = await promisify(execFile)(process.execPath, args, { timeout: 15000 });
  return JSON.parse(stdout);
}

describe("Desktop task prompt edit history", () => {
  it.each([
    "insert failure",
    "insert failure with original base",
    "no fault",
    "hard link with insert failure",
    "hard link without fault"
  ])("restores exact prompt bytes after %s", async (scenario) => {
    const { root, canvas } = await canvasWithOrderedDependencies(false);
    const { manifest } = await loadPlanGraphPackage(canvas);
    const prompt = join(canvas.packageDir, manifest.nodes[0].prompt);
    const sourceBytes = Buffer.from("# 原文\n\t尾部空白  ");
    await writeFile(prompt, sourceBytes);
    const options = { projectRoot: canvas };
    const hardLink = scenario.startsWith("hard link");
    const interruptedInsert = scenario !== "no fault" && scenario !== "hard link without fault";
    const linkedPrompt = `${manifest.nodes[0].prompt}.linked.md`;
    const aliasPath = join(canvas.packageDir, linkedPrompt);
    const separatePath = join(canvas.packageDir, manifest.nodes[1].prompt);
    if (hardLink) {
      await link(prompt, aliasPath);
      manifest.nodes[0].blocks[0].prompt = linkedPrompt;
      await writeJsonFile(canvas.manifestFile, manifest);
      await writeFile(separatePath, sourceBytes);
      await link(separatePath, `${separatePath}.linked.md`);
      await expect(
        executePlanGraphCommand({ ...options, command: removeFirst })
      ).resolves.toMatchObject({ ok: true, operationId: 1 });
    } else {
      await expect(updateTaskPrompt(canvas, "T-001", "discarded branch")).resolves.toMatchObject({
        ok: true
      });
    }
    await expect(undoPlanGraphCommand(options)).resolves.toMatchObject({
      ok: true
    });
    const source = await getTaskDetail(canvas, "T-001");
    const base = { basePromptHash: source.promptHash, baseGraphVersion: source.graphVersion };
    const { log, indexPath } = await createSqlitePlanGraphStore(options);
    const db = await openDatabase(indexPath);
    const targetBytes = {
      bytes: Buffer.from(nextText),
      ...(hardLink && { linkedBytes: Buffer.from(nextText) })
    };
    const snapshot = async () => ({
      ...(hardLink && {
        linkedBytes: await readFile(aliasPath),
        separateBytes: await readFile(separatePath)
      }),
      bytes: await readFile(prompt),
      manifest: await readFile(canvas.manifestFile),
      undo: (await log.latestUndoable())?.id,
      redo: (await log.latestRedoable())?.id,
      rows: db.prepare("SELECT * FROM operation_log ORDER BY id").all(),
      pending: db.prepare("SELECT * FROM pending_project_graph_edit").get()
    });
    try {
      const before = await snapshot();
      expect(before).toMatchObject({
        bytes: sourceBytes,
        ...(hardLink && { linkedBytes: sourceBytes, separateBytes: sourceBytes }),
        undo: undefined,
        redo: 1,
        rows: [{ id: 1, undone_at: expect.any(String) }],
        pending: undefined
      });
      if (interruptedInsert) {
        db.exec(
          `CREATE TRIGGER prompt_insert_failure BEFORE INSERT ON operation_log BEGIN SELECT RAISE(ABORT, 'interrupted prompt append'); END`
        );
        try {
          await expect(updateTaskPrompt(canvas, "T-001", nextText, base)).rejects.toThrow(
            "interrupted prompt append"
          );
        } finally {
          db.exec("DROP TRIGGER prompt_insert_failure");
        }
        const interrupted = await snapshot();
        const refreshed = await getTaskDetail(canvas, "T-001");
        expect(interrupted).toEqual({
          ...before,
          ...targetBytes,
          pending: expect.objectContaining({
            graph_version_before: source.graphVersion,
            graph_version_after: refreshed.graphVersion
          })
        });
        if (scenario === "insert failure") {
          const conflict = {
            ok: false,
            diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
          };
          await expect(retryAfterReopening(root, nextText, "9".repeat(64))).resolves.toMatchObject(
            conflict
          );
          expect(await snapshot()).toEqual(interrupted);
          await writeFile(prompt, "third version");
          const third = await snapshot();
          await expect(retryAfterReopening(root, nextText)).resolves.toMatchObject(conflict);
          expect(await snapshot()).toEqual(third);
          await writeFile(prompt, nextText);
        }
      }
      const retry =
        scenario === "insert failure with original base"
          ? retryAfterReopening(root, nextText, source.promptHash, source.graphVersion)
          : retryAfterReopening(root, nextText);
      await expect(retry).resolves.toMatchObject({ ok: true });
      const recovered = await snapshot();
      expect(recovered).toEqual({
        ...before,
        ...targetBytes,
        pending: undefined,
        rows: [expect.objectContaining({ id: 2, undone_at: null })],
        undo: 2,
        redo: undefined
      });
      if (interruptedInsert) {
        await expect(retryAfterReopening(root, nextText)).resolves.toMatchObject({ ok: true });
        expect(await snapshot()).toEqual(recovered);
      }
      await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
        ok: true,
        changedPaths: [prompt]
      });
      expect(await snapshot()).toEqual({
        ...before,
        redo: 2,
        rows: [{ ...recovered.rows[0], undone_at: expect.any(String) }]
      });
      await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
        ok: true,
        changedPaths: [prompt]
      });
      expect(await snapshot()).toEqual(recovered);
    } finally {
      db.close();
    }
  });
  it("coalesces an interrupted second autosave and preserves every reference to the task prompt", async () => {
    const { root, canvas } = await canvasWithOrderedDependencies(false);
    const { manifest } = await loadPlanGraphPackage(canvas);
    const task = manifest.nodes[0];
    task.blocks[0].prompt = `./${task.prompt}`;
    await writeJsonFile(canvas.manifestFile, manifest);
    const file = join(canvas.packageDir, task.prompt);
    const source = await readFile(file);
    const options = { projectRoot: canvas };
    await expect(updateTaskPrompt(canvas, task.id, "first autosave")).resolves.toMatchObject({
      ok: true
    });
    const { indexPath, log } = await createSqlitePlanGraphStore(options);
    const db = await openDatabase(indexPath);
    try {
      const rows = () => db.prepare("SELECT * FROM operation_log ORDER BY id").all();
      const first = rows();
      expect(first).toEqual([expect.objectContaining({ id: 1, undone_at: null })]);
      db.exec(`CREATE TRIGGER prompt_coalesce_failure BEFORE UPDATE OF command_json ON operation_log
        BEGIN SELECT RAISE(ABORT, 'interrupted prompt coalesce'); END`);
      try {
        await expect(updateTaskPrompt(canvas, task.id, nextText)).rejects.toThrow(
          "interrupted prompt coalesce"
        );
      } finally {
        db.exec("DROP TRIGGER prompt_coalesce_failure");
      }
      expect(await readFile(file)).toEqual(Buffer.from(nextText));
      expect(rows()).toEqual(first);
      await expect(retryAfterReopening(root, nextText)).resolves.toMatchObject({ ok: true });
      expect(rows()).toEqual([
        expect.objectContaining({ id: 1, inverse_json: first[0].inverse_json, undone_at: null })
      ]);
      await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({ ok: true });
      expect((await log.latestRedoable())?.id).toBe(1);
      expect(await readFile(file)).toEqual(source);
      await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({ ok: true });
      expect((await log.latestUndoable())?.id).toBe(1);
      expect(await readFile(file)).toEqual(Buffer.from(nextText));
    } finally {
      db.close();
    }
  });
});
