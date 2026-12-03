import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "vitest";
import { updateBlockPlanning } from "../desktop/graphApi.js";
import { createSqlitePlanGraphStore, loadPlanGraphPackage } from "../plangraph/index.js";
import { openDatabase } from "../plangraph/sqlite/connection.js";
import { resolveProjectCanvasWorkspace } from "../projectGraph/index.js";
import { originalEdges } from "./canvasDependencyHistoryTestHelpers.js";
import { basicManifest, createTestWorkspace } from "./promptTestHelpers.js";

export function startUndo(root: string) {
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

export async function legacyPlanningEdit(count: number) {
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
  return { root, canvas, source, expected, saved, store, db, rows, cursors, contents, snapshot };
}

export async function finishUndo(root: string) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await startUndo(root).result();
    if (result.diagnostics?.[0]?.code !== "history_proof_pending") return result;
  }
  throw new Error("Layout proof did not finish");
}
