import * as fs from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTaskCanvas,
  getStatisticsProjection,
  resolveTaskCanvasWorkspace,
  searchProjectWithDiagnostics
} from "../desktop/index.js";
import {
  peekCachedDesktopProjectProjection,
  projectProjectionKey,
  useDesktopProjectProjectionCacheCapacityForTests
} from "../desktop/graph/projectProjectionCache.js";
import {
  invalidateDesktopCanvasProjection,
  invalidateDesktopProjectProjection,
  readDesktopProjectProjectionContext,
  readDesktopProjectSearchIndexFromContext,
  readDesktopProjectStatisticsProjection
} from "../desktop/graph/projectProjectionModel.js";
import { writeJsonFile } from "../json.js";
import { basicManifest, createTestWorkspace, writePromptFiles } from "./promptTestHelpers.js";

const io = vi.hoisted(() => ({
  failOnce: "",
  pause: null as {
    method: "stat" | "readFile";
    path: string;
    start: () => void;
    wait: Promise<void>;
  } | null
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const pauseAt = async (method: "stat" | "readFile", path: unknown) => {
    const pause = io.pause;
    if (!pause || method !== pause.method || path !== pause.path) return;
    io.pause = null;
    pause.start();
    await pause.wait;
  };
  return {
    ...actual,
    readFile: vi.fn(async (...args: Parameters<typeof actual.readFile>) => {
      if (args[0] === io.failOnce) {
        io.failOnce = "";
        throw Object.assign(new Error("Synthetic read error"), { code: "EIO" });
      }
      await pauseAt("readFile", args[0]);
      return actual.readFile(...args);
    }),
    stat: async (...args: Parameters<typeof actual.stat>) => {
      await pauseAt("stat", args[0]);
      return actual.stat(...args);
    }
  };
});

afterEach(() => {
  invalidateDesktopProjectProjection();
  io.failOnce = "";
  io.pause = null;
  vi.clearAllMocks();
  delete process.env.PLANWEAVE_HOME;
  delete process.env.PLANWEAVE_DESKTOP_SETTINGS_FILE;
});

const query = "capture ledger 884";
const paths = [
  "nodes/T-001/prompt.md",
  "nodes/T-001/blocks/B-001.prompt.md",
  "nodes/T-001/blocks/R-001.prompt.md"
];

async function fixture() {
  const { root, home, init } = await createTestWorkspace();
  const sibling = await createTaskCanvas(root, { name: "Second" });
  const second = await resolveTaskCanvasWorkspace(root, sibling.canvasId);
  await writeJsonFile(second.manifestFile, basicManifest());
  await writePromptFiles(second.packageDir, basicManifest());
  const files = [init.workspace, second].flatMap((workspace) =>
    paths.map((path) => join(workspace.packageDir, path))
  );
  for (const file of files) await fs.writeFile(file, query);
  vi.mocked(fs.readFile).mockClear();
  const cache = () => peekCachedDesktopProjectProjection(projectProjectionKey(root));
  const reads = () =>
    files.map(
      (file) => vi.mocked(fs.readFile).mock.calls.filter(([source]) => source === file).length
    );
  const start = <T>(read: () => Promise<T>, file?: string) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    io.pause = {
      method: file ? "readFile" : "stat",
      path: file ?? second.resultsDir,
      start: entered.resolve,
      wait: release.promise
    };
    const pending = read();
    const paused = Promise.race([
      entered.promise,
      pending.then(() => {
        throw new Error("Projection completed before the expected I/O");
      })
    ]);
    return { paused, pending, release: release.resolve };
  };
  const summary = () => searchProjectWithDiagnostics(root, query, { includeBodies: false });
  return {
    root,
    home,
    resultsDir: init.workspace.resultsDir,
    siblingId: sibling.canvasId,
    files,
    cache,
    reads,
    start,
    summary
  };
}

describe("project projection capture during search", () => {
  it.each([
    { slot: 3, request: "summary" },
    { slot: 4, request: "summary" },
    { slot: 0, request: "invalidate" },
    { slot: 1, request: "invalidate" },
    { slot: 3, request: "invalidate" },
    { slot: 3, request: "context" },
    { slot: 4, request: "statistics" }
  ])("keeps a repaired prompt while an older $request finishes for file $slot", async ({
    slot,
    request
  }) => {
    const { root, siblingId, files, cache, reads, start, summary } = await fixture();
    const oldContext = await readDesktopProjectProjectionContext(root);
    const canvasId = slot < 3 ? "default" : siblingId;
    const entry = () => cache()?.canvases.get(canvasId);
    const original = entry();
    if (!original) throw new Error("Expected a captured canvas");
    const search = () =>
      searchProjectWithDiagnostics(root, query, { canvasId, includeBodies: true });
    io.failOnce = files[slot];
    const failed = await search();
    expect(failed.results).toHaveLength(2);
    expect(failed.diagnostics).toEqual([
      expect.objectContaining({ code: "prompt_read_failed", path: paths[slot % 3] })
    ]);
    expect(reads()[slot]).toBe(1);
    const old = start(async () => {
      if (request === "context")
        return readDesktopProjectSearchIndexFromContext(oldContext, { includeBodies: false });
      if (request === "statistics") return readDesktopProjectStatisticsProjection(root);
      return summary();
    });
    try {
      await old.paused;
      if (request === "invalidate") invalidateDesktopCanvasProjection(root, canvasId);
      const recovered = await search();
      expect(recovered.results.map((hit) => hit.ref).sort()).toEqual([
        "T-001",
        "T-001#B-001",
        "T-001#R-001"
      ]);
      expect(recovered.diagnostics).toEqual([]);
      const current = cache();
      const repaired = entry();
      if (!current || !repaired?.bodySearchIndex) throw new Error("Expected a completed canvas");
      const body = repaired.bodySearchIndex;
      expect(original.retired).toBe(request === "invalidate");
      expect(original === repaired).toBe(request !== "invalidate");
      const expected = slot < 3 ? [2, 2, 2, 0, 0, 0] : [0, 0, 0, 2, 2, 2];
      expect(reads()).toEqual(expected);
      old.release();
      const returned = await old.pending;
      expect(returned.diagnostics).toEqual([]);
      if ("results" in returned) expect(returned.results).toEqual([]);
      expect(reads()).toEqual(expected);
      expect(cache() === current).toBe(true);
      expect(current.statisticsProjection).toBeNull();
      for (let attempt = 0; attempt < 3; attempt++) {
        expect(repaired.retired).toBe(false);
        expect(entry() === repaired).toBe(true);
        expect(repaired.bodySearchIndex).toBe(body);
        expect(await search()).toEqual(recovered);
        expect(reads()).toEqual(expected);
      }
    } finally {
      old.release();
      await old.pending;
    }
  });

  it("keeps newer result bodies when an earlier metadata read finishes late", async () => {
    const { root, resultsDir, start, summary } = await fixture();
    const folder = join(resultsDir, "run");
    const metadata = join(folder, "metadata.json");
    const report = join(folder, "report.md");
    await fs.mkdir(folder, { recursive: true });
    await writeJsonFile(metadata, {});
    await fs.writeFile(report, query);
    const read = () =>
      searchProjectWithDiagnostics(root, query, { canvasId: "default", kinds: ["run_record"] });
    const reads = () =>
      vi.mocked(fs.readFile).mock.calls.filter(([file]) => file === report).length;
    const old = start(summary, metadata);
    try {
      await old.paused;
      const fresh = await read();
      expect(fresh.results.map((hit) => hit.ref)).toEqual(["run/report.md"]);
      expect(reads()).toBe(1);
      old.release();
      expect((await old.pending).results).toEqual([]);
      invalidateDesktopCanvasProjection(root, "default");
      expect(await read()).toEqual(fresh);
      expect(reads()).toBe(1);
    } finally {
      old.release();
      await old.pending;
    }
  });

  it.each([
    false,
    true
  ])("keeps both new metadata and earlier report bodies when hydration publishes first (fail on reread: %s)", async (failOnReread) => {
    const { root, resultsDir, files, start } = await fixture();
    const addRun = async (runId: string, duration: number) => {
      const folder = join(resultsDir, "T-001", "blocks", "B-001", "runs", runId);
      const metadata = join(folder, "metadata.json");
      const report = join(folder, "report.md");
      await fs.mkdir(folder, { recursive: true });
      await writeJsonFile(metadata, {
        taskId: "T-001",
        blockId: "B-001",
        ref: "T-001#B-001",
        runId,
        startedAt: new Date(0).toISOString(),
        finishedAt: new Date(duration).toISOString()
      });
      await fs.writeFile(report, query);
      return { metadata, report };
    };
    const reads = (file: string) =>
      vi.mocked(fs.readFile).mock.calls.filter(([path]) => path === file).length;
    const summary = () =>
      searchProjectWithDiagnostics(root, basicManifest().nodes[0].title, {
        includeBodies: false,
        kinds: ["task"]
      });
    const reports = () =>
      searchProjectWithDiagnostics(root, query, { canvasId: "default", kinds: ["run_record"] });
    const first = await addRun("RUN-001", 60_000);
    await summary();
    const body = start(reports, first.report);
    try {
      await body.paused;
      const second = await addRun("RUN-002", 180_000);
      const next = start(summary);
      try {
        await next.paused;
        expect(reads(second.metadata)).toBe(1);
        expect(reads(second.report)).toBe(0);
        body.release();
        expect((await body.pending).results).toHaveLength(1);
        next.release();
        const published = await next.pending;
        expect(published.results).toHaveLength(2);
        expect(published.diagnostics).toEqual([]);
        const baseline = await getStatisticsProjection(root);
        expect(baseline).toMatchObject({
          diagnostics: [],
          statistics: {
            timedImplementationRunCount: 2,
            totalImplementationTimeMs: 240_000,
            averageImplementationTimeMs: 120_000
          }
        });

        const edit = `${query} edited`;
        await fs.writeFile(files[1], edit);
        if (failOnReread) io.failOnce = second.metadata;
        const edited = await summary();
        const hot = await summary();
        const metadataReads = reads(second.metadata);
        io.failOnce = "";
        expect(reads(second.report)).toBe(0);
        const prompts = await searchProjectWithDiagnostics(root, edit, {
          canvasId: "default",
          kinds: ["prompt"]
        });
        expect(prompts.results.map((hit) => hit.ref)).toEqual(["T-001#B-001"]);
        expect(await getStatisticsProjection(root)).toEqual(baseline);
        expect(await getStatisticsProjection(root)).toEqual(baseline);
        expect(edited).toEqual(published);
        expect(hot).toEqual(published);
        expect(prompts.diagnostics).toEqual([]);
        expect(metadataReads).toBe(1);
        expect((await reports()).results).toHaveLength(2);
        expect(reads(first.report)).toBe(1);
        expect(reads(second.report)).toBe(1);
      } finally {
        next.release();
        await next.pending;
      }
    } finally {
      body.release();
      await body.pending;
    }
  });

  it("does not keep nested metadata from an invalidated cold projection", async () => {
    const { root, resultsDir, start, summary } = await fixture();
    const folder = join(resultsDir, "run");
    const metadata = join(folder, "metadata.json");
    await fs.mkdir(folder, { recursive: true });
    await writeJsonFile(metadata, {});
    const reads = () =>
      vi.mocked(fs.readFile).mock.calls.filter(([file]) => file === metadata).length;
    const old = start(summary);
    try {
      await old.paused;
      expect(reads()).toBe(1);
      invalidateDesktopProjectProjection(root);
      old.release();
      const returned = await old.pending;
      expect(returned.results).toEqual([]);
      expect(await summary()).toEqual(returned);
      expect(reads()).toBe(2);
      expect(await summary()).toEqual(returned);
      expect(reads()).toBe(2);
    } finally {
      old.release();
      await old.pending;
    }
  });

  it("publishes a complete search across unrelated project invalidation", async () => {
    const { root, home, cache, reads, start } = await fixture();
    const other = await createTestWorkspace(basicManifest(), { planweaveHome: home });
    const search = () => searchProjectWithDiagnostics(root, query);
    const old = start(search);
    try {
      await old.paused;
      await readDesktopProjectProjectionContext(other.root);
      invalidateDesktopProjectProjection(other.root);
      old.release();
      const hits = await old.pending;
      expect(hits.results).toHaveLength(6);
      expect(cache()?.bodySearchIndex).toBeDefined();
      expect(cache()?.bodySearchIndex).not.toBeNull();
      expect(await search()).toEqual(hits);
      expect(reads()).toEqual([1, 1, 1, 1, 1, 1]);
    } finally {
      old.release();
      await old.pending;
    }
  });

  it.each([
    "canvas",
    "cold project",
    "eviction"
  ])("returns the old summary without republishing after %s invalidation", async (reason) => {
    const restore = useDesktopProjectProjectionCacheCapacityForTests(1);
    try {
      const { root, home, cache, reads, start, summary } = await fixture();
      if (reason !== "cold project") await readDesktopProjectProjectionContext(root);
      const first = cache()?.canvases.get("default");
      const old = start(summary);
      try {
        await old.paused;
        let otherKey: string | undefined;
        if (reason === "canvas") invalidateDesktopCanvasProjection(root, "default");
        else if (reason === "cold project") invalidateDesktopProjectProjection(root);
        else {
          const other = await createTestWorkspace(basicManifest(), { planweaveHome: home });
          otherKey = (await readDesktopProjectProjectionContext(other.root)).key;
        }
        const owner = cache();
        if (first) expect(first.retired).toBe(true);
        old.release();
        expect(await old.pending).toEqual({ diagnostics: [], results: [], truncated: false });
        expect(cache() === owner).toBe(true);
        expect(cache()?.canvases.get("default")).toBeUndefined();
        expect(reads()).toEqual([0, 0, 0, 0, 0, 0]);
        if (otherKey) expect(peekCachedDesktopProjectProjection(otherKey)).toBeDefined();
      } finally {
        old.release();
        await old.pending;
      }
    } finally {
      restore();
    }
  });
});
