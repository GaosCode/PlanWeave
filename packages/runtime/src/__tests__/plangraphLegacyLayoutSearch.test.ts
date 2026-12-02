import { spawn } from "node:child_process";
import { once } from "node:events";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withProjectMutationLock } from "../fs/withProjectMutationLock.js";
import { readFile, writeFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { updateBlockPlanning } from "../desktop/graphApi.js";
import { createSqlitePlanGraphStore, loadPlanGraphPackage } from "../plangraph/index.js";
import { legacyLayoutCachePath } from "../plangraph/sqlite/legacyLayoutSearch.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import { resolveProjectCanvasWorkspace } from "../projectGraph/index.js";
import { runCanvasInFreshProcess, originalEdges } from "./canvasDependencyHistoryTestHelpers.js";
import { basicManifest, createTestWorkspace } from "./promptTestHelpers.js";

function startUndo(root: string) {
  const script = `
    const {undoPlanGraphCommand}=await import(${JSON.stringify(new URL("../plangraph/index.ts", import.meta.url).href)});
    const {resolveProjectCanvasWorkspace}=await import(${JSON.stringify(new URL("../projectGraph/index.ts", import.meta.url).href)});
    const projectRoot=await resolveProjectCanvasWorkspace(process.argv[1],"default");
    console.log(JSON.stringify(await undoPlanGraphCommand({projectRoot})));
  `;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script, root],
    { stdio: ["ignore", "pipe", "pipe"] }
  );
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const closed = once(child, "close");
  return {
    child,
    closed,
    result: async () => {
      const [code] = await closed;
      expect(code, stderr).toBe(0);
      return JSON.parse(stdout);
    }
  };
}

it("reopens and proves mixed empty policies for an old planning row before moving either cursor", async () => {
  const manifest = basicManifest();
  const task = manifest.nodes[0];
  manifest.nodes = Array.from({ length: 18 }, (_, index) => {
    const id = `T-${String(index + 1).padStart(3, "0")}`;
    return {
      ...task,
      id,
      prompt: task.prompt.replace(task.id, id),
      blocks: task.blocks.map((block) => ({ ...block, prompt: block.prompt.replace(task.id, id) }))
    };
  });
  manifest.edges = [...originalEdges];
  const { root } = await createTestWorkspace(manifest);
  const canvas = await resolveProjectCanvasWorkspace(root, "default");
  const raw = JSON.parse(await readFile(canvas.manifestFile, "utf8"));
  for (let i = 0; i < 18; i++) if (i % 2 === 0) raw.nodes[i].blocks[0].parallel = {};
  await writeFile(canvas.manifestFile, JSON.stringify(raw));
  const source = await loadPlanGraphPackage(canvas);
  const expected = Buffer.from(`${JSON.stringify(source.manifest, null, 2)}\n`);
  await expect(
    updateBlockPlanning(canvas, "T-001#B-001", { sharedResources: ["both"] })
  ).resolves.toMatchObject({ ok: true });
  const saved = await readFile(canvas.manifestFile);
  const store = await createSqlitePlanGraphStore({ projectRoot: canvas });
  const db = await openDatabase(store.indexPath);
  const cache = await openDatabase(legacyLayoutCachePath(store.indexPath));
  try {
    cache.exec("PRAGMA busy_timeout=1000");
    db.exec("UPDATE operation_log SET source_manifest_text=NULL");
    const before = db.prepare("SELECT * FROM operation_log").all();
    const third = JSON.parse(saved.toString());
    third.nodes[1].title = "External";
    const external = Buffer.from(JSON.stringify(third));
    await writeFile(canvas.manifestFile, external);
    await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
      ok: false,
      diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
    });
    expect(await readFile(canvas.manifestFile)).toEqual(external);
    expect(db.prepare("SELECT * FROM operation_log").all()).toEqual(before);
    await writeFile(canvas.manifestFile, saved);
    const progress = () =>
      cache
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_field_layout_search'"
        )
        .get()
        ? cache.prepare("SELECT next_candidate,witness FROM legacy_field_layout_search").get()
        : undefined;
    const cursor = () => Number(progress()?.next_candidate ?? 0);
    const waitFor = async (condition: () => boolean) => {
      const deadline = Date.now() + 10000;
      while (!condition() && Date.now() < deadline) await delay(5);
      expect(condition()).toBe(true);
    };
    expect(progress()).toBeUndefined();
    const stopped = startUndo(root);
    try {
      await waitFor(() => cursor() > 1024);
      await withProjectMutationLock(dirname(canvas.projectFile), async () => {
        const start = cursor();
        await waitFor(() => cursor() > start);
        expect(progress()?.witness).toBe(null);
        stopped.child.kill();
        await stopped.closed;
      });
    } finally {
      if (stopped.child.exitCode === null && stopped.child.signalCode === null)
        stopped.child.kill();
    }
    const checkpoint = cursor();
    expect(await readFile(canvas.manifestFile)).toEqual(saved);
    expect(db.prepare("SELECT * FROM operation_log").all()).toEqual(before);
    const resumed = startUndo(root);
    try {
      await waitFor(() => cursor() > checkpoint);
      await withProjectMutationLock(dirname(canvas.projectFile), async () => {
        await writeFile(canvas.manifestFile, external);
        await waitFor(() => typeof progress()?.witness === "string");
      });
      await expect(resumed.result()).resolves.toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
      });
    } finally {
      if (resumed.child.exitCode === null && resumed.child.signalCode === null)
        resumed.child.kill();
    }
    const proof = progress();
    cache.exec(
      "CREATE TRIGGER reject_rescan BEFORE UPDATE ON legacy_field_layout_search BEGIN SELECT RAISE(ABORT,'layout was already proved'); END"
    );
    expect(proof?.witness).toBe(String(0b101010101010101010));
    expect(await readFile(canvas.manifestFile)).toEqual(external);
    expect(db.prepare("SELECT * FROM operation_log").all()).toEqual(before);
    expect((await store.log.latestUndoable())?.id).toBe(1);
    expect((await store.log.latestRedoable())?.id).toBeUndefined();
    await writeFile(canvas.manifestFile, saved);
    for (let round = 0; round < 2; round++) {
      await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
        ok: true,
        operationId: 1
      });
      expect(await readFile(canvas.manifestFile)).toEqual(expected);
      expect((await store.log.latestUndoable())?.id).toBeUndefined();
      expect((await store.log.latestRedoable())?.id).toBe(1);
      expect(db.prepare("select undone_at from operation_log").get()?.undone_at).toEqual(
        expect.any(String)
      );
      await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
        ok: true,
        operationId: 1
      });
      expect(await readFile(canvas.manifestFile)).toEqual(saved);
      expect((await store.log.latestUndoable())?.id).toBe(1);
      expect((await store.log.latestRedoable())?.id).toBeUndefined();
      expect(db.prepare("select undone_at from operation_log").get()?.undone_at).toBe(null);
      expect(progress()).toEqual(proof);
      const loaded = await loadPlanGraphPackage(canvas);
      expect(loaded.manifest.edges).toEqual(originalEdges);
      expect(loaded.promptMarkdownByPath).toEqual(source.promptMarkdownByPath);
    }
  } finally {
    cache.close();
    db.close();
  }
}, 60000);
