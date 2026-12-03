import { spawn } from "node:child_process";
import { once } from "node:events";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { withProjectMutationLock } from "../fs/withProjectMutationLock.js";
import { open, readFile, readdir, truncate, writeFile } from "node:fs/promises";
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

async function legacyPlanningEdit(count: number) {
  const manifest = basicManifest();
  const task = manifest.nodes[0];
  manifest.nodes = Array.from({ length: count }, (_, index) => {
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
  for (let i = 0; i < count; i++) if (i % 2 === 0) raw.nodes[i].blocks[0].parallel = {};
  await writeFile(canvas.manifestFile, JSON.stringify(raw));
  const source = await loadPlanGraphPackage(canvas);
  const expected = Buffer.from(`${JSON.stringify(source.manifest, null, 2)}\n`);
  await expect(
    updateBlockPlanning(canvas, "T-001#B-001", { sharedResources: ["both"] })
  ).resolves.toMatchObject({ ok: true });
  const saved = await readFile(canvas.manifestFile);
  const store = await createSqlitePlanGraphStore({ projectRoot: canvas });
  const db = await openDatabase(store.indexPath);
  db.exec("UPDATE operation_log SET source_manifest_text=NULL");
  return { root, canvas, source, expected, saved, store, db };
}

it("reopens and proves mixed empty policies for an old planning row before moving either cursor", async () => {
  const { root, canvas, source, expected, saved, store, db } = await legacyPlanningEdit(18);
  const cache = await openDatabase(legacyLayoutCachePath(store.indexPath));
  try {
    cache.exec("PRAGMA busy_timeout=1000");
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

it.each([
  "cache alone",
  "cache checkpoint write",
  "cache and external manifest"
] as const)("recovers damaged layout progress across processes with %s", async (damage) => {
  const { root, canvas, source, expected, saved, store, db } = await legacyPlanningEdit(18);
  const cachePath = legacyLayoutCachePath(store.indexPath);
  const rows = (table: string) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
  const cursors = async () => [
    (await store.log.latestUndoable())?.id,
    (await store.log.latestRedoable())?.id
  ];
  const contents = async () => ({
    bytes: await readFile(canvas.manifestFile),
    prompts: await Promise.all(
      [...source.promptMarkdownByPath.keys()].map((path) => readFile(join(canvas.packageDir, path)))
    ),
    edges: (await loadPlanGraphPackage(canvas)).manifest.edges
  });
  const snapshot = async () => ({
    ...(await contents()),
    cursors: await cursors(),
    tables: [
      "operation_log",
      "retired_project_graph_history",
      "pending_project_graph_edit",
      "pending_project_graph_history_cleanup",
      "completed_project_graph_history_replay"
    ].map(rows)
  });
  try {
    const progress = await openDatabase(cachePath);
    progress.exec("PRAGMA busy_timeout=1000");
    const paused = startUndo(root);
    try {
      const deadline = Date.now() + 15_000;
      let checkpoint: Record<string, unknown> | undefined;
      while (Date.now() < deadline) {
        if (
          progress
            .prepare("SELECT 1 FROM sqlite_schema WHERE name='legacy_field_layout_search'")
            .get()
        ) {
          checkpoint = progress
            .prepare("SELECT next_candidate,witness FROM legacy_field_layout_search")
            .get();
          if (Number(checkpoint?.next_candidate) > 512) break;
        }
        await delay(5);
      }
      expect(Number(checkpoint?.next_candidate)).toBeGreaterThan(512);
      expect(checkpoint?.witness).toBeNull();
    } finally {
      paused.child.kill();
      await paused.closed;
      progress.close();
    }
    const before = await snapshot();
    expect(before.bytes).toEqual(saved);
    expect(before.edges).toEqual(originalEdges);
    expect(before.cursors).toEqual([1, undefined]);
    expect(before.tables[0]).toHaveLength(1);
    const row = before.tables[0][0];
    expect(row).toMatchObject({ id: 1, undone_at: null });
    const cache = await openDatabase(cachePath);
    let indexPage: number, pageSize: number;
    try {
      if (damage === "cache checkpoint write")
        cache.exec("CREATE INDEX checkpoint_order ON legacy_field_layout_search(next_candidate)");
      const indexName =
        damage === "cache checkpoint write"
          ? "checkpoint_order"
          : "sqlite_autoindex_legacy_field_layout_search_1";
      indexPage = Number(
        cache.prepare("SELECT rootpage FROM sqlite_schema WHERE name=?").get(indexName)?.rootpage
      );
      pageSize = Number(cache.prepare("PRAGMA page_size").get()?.page_size);
    } finally {
      cache.close();
    }
    if (damage === "cache alone") {
      await truncate(cachePath, 256);
    } else {
      expect(indexPage).toBeGreaterThan(1);
      const file = await open(cachePath, "r+");
      try {
        await file.write(Buffer.from([0xff]), 0, 1, (indexPage - 1) * pageSize);
      } finally {
        await file.close();
      }
    }
    if (damage === "cache and external manifest") {
      const changed = JSON.parse(saved.toString());
      changed.nodes[1].title = "External title";
      await writeFile(canvas.manifestFile, JSON.stringify(changed));
      const external = await snapshot();
      await expect(runCanvasInFreshProcess(root, "undo")).resolves.toMatchObject({
        ok: false,
        diagnostics: [expect.objectContaining({ code: "graph_version_conflict" })]
      });
      expect(await snapshot()).toEqual(external);
      await writeFile(canvas.manifestFile, saved);
    }
    const corrupt = await readFile(cachePath);
    async function undo() {
      for (let attempt = 0; attempt < 4; attempt++) {
        const result = await startUndo(root).result();
        if (result.diagnostics?.[0]?.code !== "history_proof_pending") return result;
      }
      throw new Error("Layout proof did not finish");
    }
    const results = await Promise.all(
      Array.from({ length: damage === "cache alone" ? 2 : 1 }, undo)
    );
    expect(results.filter((result) => result.ok)).toEqual([
      expect.objectContaining({ ok: true, operationId: 1 })
    ]);
    if (damage === "cache alone") {
      const other = results.find((result) => !result.ok);
      expect(["graph_version_conflict", "history_empty"]).toContain(other?.diagnostics[0]?.code);
    }
    const quarantined = (await readdir(dirname(cachePath))).filter(
      (name) =>
        name.startsWith(`${basename(cachePath)}.corrupt-`) &&
        !name.endsWith("-journal") &&
        !name.endsWith("-wal") &&
        !name.endsWith("-shm")
    );
    expect(quarantined).toHaveLength(1);
    expect(await readFile(join(dirname(cachePath), quarantined[0]))).toEqual(corrupt);
    expect(await contents()).toEqual({
      bytes: expected,
      prompts: before.prompts,
      edges: originalEdges
    });
    const verifiedRow = {
      ...row,
      graph_version_before: (await loadPlanGraphPackage(canvas)).graph.graphVersion
    };
    expect(rows("operation_log")).toEqual([{ ...verifiedRow, undone_at: expect.any(String) }]);
    expect(await cursors()).toEqual([undefined, 1]);
    await expect(runCanvasInFreshProcess(root, "redo")).resolves.toMatchObject({
      ok: true,
      operationId: 1
    });
    expect(await contents()).toEqual({
      bytes: saved,
      prompts: before.prompts,
      edges: originalEdges
    });
    expect(rows("operation_log")).toEqual([verifiedRow]);
    expect(await cursors()).toEqual([1, undefined]);
  } finally {
    db.close();
  }
}, 60000);

it("preserves a locked proof cache and propagates main history corruption", async () => {
  const { root, store, db } = await legacyPlanningEdit(4);
  db.close();
  const cachePath = legacyLayoutCachePath(store.indexPath);
  const cache = await openDatabase(cachePath);
  try {
    cache.exec("CREATE TABLE marker(value); BEGIN EXCLUSIVE");
    await expect(runCanvasInFreshProcess(root, "undo")).rejects.toThrow(/database is locked/);
    cache.exec("ROLLBACK");
    expect(cache.prepare("SELECT 1 FROM marker").all()).toEqual([]);
  } finally {
    cache.close();
  }
  const bytes = await readFile(cachePath);
  await truncate(store.indexPath, 256);
  const main = await readFile(store.indexPath);
  await expect(runCanvasInFreshProcess(root, "undo")).rejects.toThrow(
    /database disk image is malformed/
  );
  expect(await readFile(store.indexPath)).toEqual(main);
  expect(await readFile(cachePath)).toEqual(bytes);
}, 30000);
