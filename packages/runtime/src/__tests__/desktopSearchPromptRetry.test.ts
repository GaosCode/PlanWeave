import * as fs from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTaskCanvas,
  resolveTaskCanvasWorkspace,
  searchProjectWithDiagnostics
} from "../desktop/index.js";
import * as projectionBuild from "../desktop/graph/projectProjectionBuild.js";
import {
  peekCachedDesktopProjectProjection,
  projectProjectionKey,
  projectionContextCache,
  useDesktopProjectProjectionCacheCapacityForTests
} from "../desktop/graph/projectProjectionCache.js";
import {
  invalidateDesktopCanvasProjection,
  invalidateDesktopProjectProjection,
  readDesktopProjectProjectionContext,
  readDesktopProjectSearchIndexFromContext
} from "../desktop/graph/projectProjectionModel.js";
import { maxIndexedResultFileBytes } from "../desktop/graph/resultsFileIndex.js";
import { searchDesktopSearchIndex } from "../desktop/graph/searchIndexModel.js";
import { writeJsonFile } from "../json.js";
import { basicManifest, createTestWorkspace, writePromptFiles } from "./promptTestHelpers.js";

const io = vi.hoisted(() => ({
  failOnce: "",
  persistent: "",
  gate: null as { path: string; entered: () => void; release: Promise<void> } | null
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: vi.fn(async (...args: Parameters<typeof actual.readFile>) => {
      const fail = args[0] === io.failOnce || args[0] === io.persistent;
      if (args[0] === io.failOnce) io.failOnce = "";
      if (io.gate && args[0] === io.gate.path) {
        const gate = io.gate;
        io.gate = null;
        gate.entered();
        await gate.release;
      }
      if (fail) throw Object.assign(new Error("Body read failed"), { code: "EIO" });
      return actual.readFile(...args);
    })
  };
});

afterEach(() => {
  invalidateDesktopProjectProjection();
  io.failOnce = io.persistent = "";
  io.gate = null;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  delete process.env.PLANWEAVE_HOME;
  delete process.env.PLANWEAVE_DESKTOP_SETTINGS_FILE;
});

const task = "nodes/T-001/prompt.md";
const block = "nodes/T-001/blocks/B-001.prompt.md";
const query = "spring ledger 317";
const targets = [
  { path: task, ref: "T-001", healthy: "T-001#B-001" },
  { path: block, ref: "T-001#B-001", healthy: "T-001" }
];

function pause(path: string) {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  io.gate = { path, entered: entered.resolve, release: release.promise };
  return { entered: entered.promise, release: release.resolve };
}

function reads(path: string) {
  return vi.mocked(fs.readFile).mock.calls.filter(([file]) => file === path).length;
}

function cacheFor(root: string) {
  const project = peekCachedDesktopProjectProjection(projectProjectionKey(root));
  const canvas = project?.canvases.get("default");
  if (!project || !canvas) throw new Error("Expected the default canvas projection");
  return { project, canvas };
}

async function fixture(path: string, content = query) {
  const { root, home, init } = await createTestWorkspace();
  const file = join(init.workspace.packageDir, path);
  const healthyFile = join(init.workspace.packageDir, path === task ? block : task);
  await fs.writeFile(file, content);
  await fs.writeFile(healthyFile, `${query} healthy`);
  const sibling = await createTaskCanvas(root, { name: "Sibling" });
  const workspace = await resolveTaskCanvasWorkspace(root, sibling.canvasId);
  await writeJsonFile(workspace.manifestFile, basicManifest());
  await writePromptFiles(workspace.packageDir, basicManifest());
  const prompts = [task, block, "nodes/T-001/blocks/R-001.prompt.md"];
  const own = prompts.map((source) => join(init.workspace.packageDir, source));
  const others = prompts.map((source) => join(workspace.packageDir, source));
  vi.mocked(fs.readFile).mockClear();
  const context = await readDesktopProjectProjectionContext(root);
  const summary = await readDesktopProjectSearchIndexFromContext(context, { includeBodies: false });
  expect(summary.diagnostics).toEqual([]);
  expect(searchDesktopSearchIndex(summary, query)).toEqual([]);
  expect([...own, ...others].map(reads)).toEqual([0, 0, 0, 0, 0, 0]);
  return { root, home, file, context, own, others, siblingId: sibling.canvasId };
}

describe("prompt search retries", () => {
  it.each(
    targets.flatMap((target) => [
      { ...target, scope: "current", canvasId: "default" },
      { ...target, scope: "all", canvasId: undefined }
    ])
  )("keeps healthy hits and retries $path in $scope on the same fingerprint", async ({
    path,
    ref,
    healthy,
    canvasId
  }) => {
    const { root, file, own, others, siblingId } = await fixture(path);
    const { canvas } = cacheFor(root);
    const before = await fs.stat(file);
    const search = (includeBodies: boolean) =>
      searchProjectWithDiagnostics(root, query, { canvasId, includeBodies });
    const gate = pause(file);
    io.failOnce = file;
    const first = search(true);
    try {
      await gate.entered;
      expect(canvas.bodySearchIndexBuild).not.toBeNull();
      expect(canvas.bodySearchIndex).toBeNull();
    } finally {
      gate.release();
    }
    const result = await first;
    expect(result.results).toEqual([
      expect.objectContaining({ ref: healthy, kind: "prompt", canvasId: "default" })
    ]);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "prompt_read_failed", path })
    ]);
    expect(result.truncated).toBe(false);
    const partial = cacheFor(root);
    expect(partial.canvas).toBe(canvas);
    expect(partial.canvas.bodySearchIndexBuild).toBeNull();
    expect(partial.canvas.bodySearchIndex).toBeNull();
    expect(partial.project.bodySearchIndex).toBeNull();
    const sibling = partial.project.canvases.get(siblingId);
    if (!sibling) throw new Error("Expected sibling projection");
    expect(Boolean(sibling.bodySearchIndex)).toBe(!canvasId);
    const siblingReads = canvasId ? [0, 0, 0] : [1, 1, 1];
    expect(own.map(reads)).toEqual([1, 1, 1]);
    expect(others.map(reads)).toEqual(siblingReads);
    expect(await search(false)).toEqual({ results: [], diagnostics: [], truncated: false });
    expect(own.map(reads)).toEqual([1, 1, 1]);
    expect(others.map(reads)).toEqual(siblingReads);
    for (let retry = 0; retry < 2; retry++) {
      const recovered = await search(true);
      expect(recovered.results.map((hit) => hit.ref).sort()).toEqual([ref, healthy].sort());
      expect(recovered.diagnostics).toEqual([]);
      expect(recovered.truncated).toBe(false);
      expect(own.map(reads)).toEqual([2, 2, 2]);
      expect(others.map(reads)).toEqual(siblingReads);
      const current = cacheFor(root);
      expect(current.canvas).toBe(canvas);
      expect(current.canvas.bodySearchIndex).not.toBeNull();
      expect(current.project.canvases.get(siblingId)).toBe(sibling);
      expect(Boolean(current.project.bodySearchIndex)).toBe(!canvasId);
    }
    const after = await fs.stat(file);
    expect([after.ino, after.size, after.mtimeMs]).toEqual([
      before.ino,
      before.size,
      before.mtimeMs
    ]);
    expect(await fs.readFile(file, "utf8")).toBe(query);
  });

  it.each(
    targets.flatMap((target) => ["public", "context"].map((api) => ({ ...target, api })))
  )("recovers $path after a real ENOENT during $api body loading", async ({
    path,
    ref,
    healthy,
    api
  }) => {
    const { root, file, context } = await fixture(path);
    const read = async () => {
      if (api === "public") return searchProjectWithDiagnostics(root, query);
      const index = await readDesktopProjectSearchIndexFromContext(context, {
        includeBodies: true
      });
      return { results: searchDesktopSearchIndex(index, query), diagnostics: index.diagnostics };
    };
    const { canvas } = cacheFor(root);
    const before = await fs.stat(file);
    const held = `${file}.held`;
    const gate = pause(file);
    const first = read();
    await gate.entered;
    try {
      await fs.rename(file, held);
      gate.release();
      const partial = await first;
      expect(partial.results.map((hit) => hit.ref)).toEqual([healthy]);
      expect(partial.diagnostics).toEqual([
        expect.objectContaining({ code: "prompt_missing", path })
      ]);
      expect(reads(file)).toBe(1);
      expect(canvas.bodySearchIndex).toBeNull();
      expect(cacheFor(root).project.bodySearchIndex).toBeNull();
    } finally {
      gate.release();
      await fs.rename(held, file);
    }
    const recovered = await read();
    expect(recovered.diagnostics).toEqual([]);
    expect(recovered.results.map((hit) => hit.ref).sort()).toEqual([ref, healthy].sort());
    expect(reads(file)).toBe(2);
    const current = cacheFor(root).canvas;
    if (api === "public" && (await fs.stat(file)).ctimeMs !== before.ctimeMs) {
      expect(current).not.toBe(canvas);
      expect(canvas.retired).toBe(true);
    } else expect(current).toBe(canvas);
    expect(current.bodySearchIndex).not.toBeNull();
    expect(await read()).toEqual(recovered);
    expect(cacheFor(root).canvas).toBe(current);
    expect(reads(file)).toBe(2);
  });

  it.each(
    targets
  )("retries every persistent failure for $path without duplicating diagnostics", async ({
    path,
    healthy
  }) => {
    const { context, file, root } = await fixture(path);
    io.persistent = file;
    for (let attempt = 1; attempt <= 3; attempt++) {
      const index = await readDesktopProjectSearchIndexFromContext(context, {
        includeBodies: true
      });
      expect(searchDesktopSearchIndex(index, query).map((hit) => hit.ref)).toEqual([healthy]);
      expect(index.diagnostics).toEqual([
        expect.objectContaining({ code: "prompt_read_failed", path })
      ]);
      expect(reads(file)).toBe(attempt);
      expect(cacheFor(root).canvas.bodySearchIndex).toBeNull();
      expect(cacheFor(root).project.bodySearchIndex).toBeNull();
    }
    io.persistent = "";
    const recovered = await searchProjectWithDiagnostics(root, query);
    expect(recovered.results).toHaveLength(2);
    expect(recovered.diagnostics).toEqual([]);
    expect(reads(file)).toBe(4);
  });

  it.each(targets)("caches a valid empty body for $path", async ({ path, ref, healthy }) => {
    const { context, root, file } = await fixture(path, "");
    for (let attempt = 0; attempt < 2; attempt++) {
      const index = await readDesktopProjectSearchIndexFromContext(context, {
        includeBodies: true
      });
      expect(index.diagnostics).toEqual([]);
      expect(searchDesktopSearchIndex(index, query).map((hit) => hit.ref)).toEqual([healthy]);
      expect(index.documents).toContainEqual(
        expect.objectContaining({
          kind: "prompt",
          canvasId: "default",
          tier: "body",
          ref,
          body: ""
        })
      );
      expect(cacheFor(root).project.bodySearchIndex).not.toBeNull();
      expect(cacheFor(root).canvas.bodySearchIndex).not.toBeNull();
      expect(reads(file)).toBe(1);
    }
  });

  it.each([
    "selected",
    "project"
  ])("shares a failed %s build across scopes but not projects", async (scope) => {
    const { root, home, file, context, others } = await fixture(block);
    const other = await createTestWorkspace(basicManifest(), { planweaveHome: home });
    const independentFile = join(other.init.workspace.packageDir, block);
    await fs.writeFile(independentFile, `${query} independent`);
    const read = (canvasId?: string) =>
      readDesktopProjectSearchIndexFromContext(context, { canvasId, includeBodies: true });
    const gate = pause(file);
    io.failOnce = file;
    const first = read(scope === "selected" ? "default" : undefined);
    await gate.entered;
    const second = read(scope === "selected" ? undefined : "default");
    try {
      await setImmediate();
      const independent = await searchProjectWithDiagnostics(other.root, query);
      expect(independent.results).toEqual([
        expect.objectContaining({ ref: "T-001#B-001", excerpt: `${query} independent` })
      ]);
      expect(independent.diagnostics).toEqual([]);
      expect(reads(independentFile)).toBe(1);
      expect(reads(file)).toBe(1);
      expect(cacheFor(root).canvas.bodySearchIndexBuild).not.toBeNull();
      gate.release();
      for (const partial of await Promise.all([first, second])) {
        expect(searchDesktopSearchIndex(partial, query).map((hit) => hit.ref)).toEqual(["T-001"]);
        expect(partial.diagnostics).toEqual([
          expect.objectContaining({ code: "prompt_read_failed", path: block })
        ]);
      }
      expect(reads(file)).toBe(1);
      expect(cacheFor(root).canvas.bodySearchIndex).toBeNull();
      expect(cacheFor(root).project.bodySearchIndex).toBeNull();
      expect(others.map(reads)).toEqual([1, 1, 1]);
      const [selected, all] = await Promise.all([read("default"), read()]);
      for (const complete of [selected, all]) {
        expect(complete.diagnostics).toEqual([]);
        expect(searchDesktopSearchIndex(complete, query)).toHaveLength(2);
      }
      expect(cacheFor(root).project.bodySearchIndex).not.toBeNull();
      expect((await read()).diagnostics).toEqual([]);
      expect(reads(file)).toBe(2);
      expect(others.map(reads)).toEqual([1, 1, 1]);
    } finally {
      gate.release();
      await Promise.all([first, second]);
    }
  });

  it.each([
    "invalidate",
    "evict"
  ])("keeps a late failed request retired after %s", async (action) => {
    const restore = useDesktopProjectProjectionCacheCapacityForTests(1);
    try {
      const { root, home, file, context } = await fixture(task);
      const { canvas } = cacheFor(root);
      io.failOnce = file;
      const gate = pause(file);
      const old = readDesktopProjectSearchIndexFromContext(context, { includeBodies: true });
      await gate.entered;
      try {
        if (action === "invalidate") invalidateDesktopCanvasProjection(root, "default");
        else {
          const other = await createTestWorkspace(basicManifest(), { planweaveHome: home });
          await readDesktopProjectProjectionContext(other.root);
        }
        expect(canvas.retired).toBe(true);
        expect(canvas.bodySearchIndexBuild).toBeNull();
        const fresh = await searchProjectWithDiagnostics(root, query);
        expect(fresh.results).toHaveLength(2);
        expect(fresh.diagnostics).toEqual([]);
        const current = cacheFor(root);
        expect(current.canvas).not.toBe(canvas);
        expect(current.project.bodySearchIndex).not.toBeNull();
        gate.release();
        const late = await old;
        expect(late.diagnostics).toEqual([
          expect.objectContaining({ code: "prompt_read_failed", path: task })
        ]);
        expect(searchDesktopSearchIndex(late, query).map((hit) => hit.ref)).toEqual([
          "T-001#B-001"
        ]);
        expect(canvas.bodySearchIndex).toBeNull();
        expect(cacheFor(root).project).toBe(current.project);
        expect(await searchProjectWithDiagnostics(root, query)).toEqual(fresh);
        expect(reads(file)).toBe(2);
      } finally {
        gate.release();
        await old;
      }
    } finally {
      restore();
    }
  });

  it("retries failed result and prompt reads while caching valid oversized omissions", async () => {
    const { root, init } = await createTestWorkspace();
    const prompt = join(init.workspace.packageDir, task);
    const result = join(init.workspace.resultsDir, "report.md");
    const oversized = join(init.workspace.resultsDir, "large.md");
    await fs.mkdir(init.workspace.resultsDir, { recursive: true });
    await fs.writeFile(prompt, query);
    await fs.writeFile(result, query);
    await fs.writeFile(oversized, query.padEnd(maxIndexedResultFileBytes + 1, "x"));
    vi.mocked(fs.readFile).mockClear();
    expect(
      (await searchProjectWithDiagnostics(root, query, { includeBodies: false })).results
    ).toEqual([]);
    expect([prompt, result, oversized].map(reads)).toEqual([0, 0, 0]);
    io.failOnce = prompt;
    io.persistent = result;
    const first = await searchProjectWithDiagnostics(root, query);
    expect(first.results).toEqual([]);
    expect(first.diagnostics.map(({ code, path }) => [code, path]).sort()).toEqual([
      ["desktop_result_file_read_failed", "results/report.md"],
      ["prompt_read_failed", task]
    ]);
    expect([prompt, result, oversized].map(reads)).toEqual([1, 1, 0]);
    const second = await searchProjectWithDiagnostics(root, query);
    expect(second.results.map((hit) => hit.ref)).toEqual(["T-001"]);
    expect(second.diagnostics).toEqual([
      expect.objectContaining({
        code: "desktop_result_file_read_failed",
        path: "results/report.md"
      })
    ]);
    expect([prompt, result, oversized].map(reads)).toEqual([2, 2, 0]);
    expect(cacheFor(root).canvas.bodySearchIndex).toBeNull();
    io.persistent = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const recovered = await searchProjectWithDiagnostics(root, query);
      expect(recovered.diagnostics).toEqual([]);
      expect(recovered.results.map((hit) => hit.ref)).toEqual(["T-001", "report.md"]);
      expect(recovered.truncated).toBe(false);
      expect([prompt, result, oversized].map(reads)).toEqual([3, 3, 0]);
      expect(cacheFor(root).project.bodySearchIndex).not.toBeNull();
    }
  });

  it.each([
    "selected",
    "project"
  ])("does not publish a partial merge after a %s retry", async (scope) => {
    const { root, init } = await createTestWorkspace();
    const context = await readDesktopProjectProjectionContext(root);
    const cache = projectionContextCache.get(context);
    if (!cache) throw new Error("Expected a project cache");
    const read = (canvasId?: string) =>
      readDesktopProjectSearchIndexFromContext(context, { includeBodies: true, canvasId });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const capture = projectionBuild.captureProjectionPart;
    let paused = false;
    vi.spyOn(projectionBuild, "captureProjectionPart").mockImplementation(
      async (diagnostics, label, path, action) => {
        const result = await capture(diagnostics, label, path, action);
        if (!paused && label === "body search index construction" && path === root) {
          paused = true;
          entered.resolve();
          await release.promise;
        }
        return result;
      }
    );
    io.failOnce = join(init.workspace.packageDir, task);
    const first = read();
    try {
      await entered.promise;
      const repaired = await read(scope === "selected" ? "default" : undefined);
      const current = cache.bodySearchIndex;
      release.resolve();
      const partial = await first;
      expect(partial.diagnostics).toEqual([
        expect.objectContaining({ code: "prompt_read_failed", path: task })
      ]);
      expect(searchDesktopSearchIndex(partial, "task prompt")).toEqual([]);
      expect(searchDesktopSearchIndex(repaired, "task prompt")).toHaveLength(1);
      expect(cache.searchIndex?.diagnostics).toEqual([]);
      if (scope === "project") expect(current).not.toBeNull();
      else expect(current).toBeNull();
      expect(cache.bodySearchIndex).toBe(current);
      const next = await read();
      expect(next.diagnostics).toEqual([]);
      expect(searchDesktopSearchIndex(next, "task prompt")).toHaveLength(1);
    } finally {
      release.resolve();
      await first;
    }
  });
});
