import { mkdir, utimes, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createTaskCanvas,
  resolveTaskCanvasWorkspace,
  searchProjectWithDiagnostics
} from "../desktop/index.js";
import { createTestWorkspace } from "./promptTestHelpers.js";

const width = 150_000;
const fileSize = 250_000;
const isDirectory = { isDirectory: () => true, isFile: () => false };
const isFile = { isDirectory: () => false, isFile: () => true };

function numbered(index: number) {
  return String(index).padStart(6, "0");
}

function wideTree(root: string, kind: "directories" | "files") {
  const entries = Array.from({ length: width }, (_, index) => {
    const number = numbered(index);
    if (kind === "directories") return { name: number, ...isDirectory };
    const prefix = index === 0 || index === width - 1 ? "edge" : "record";
    return { name: `${prefix}-${number}.txt`, ...isFile };
  });
  if (kind === "directories") entries.reverse();
  return { root, kind, entries, childReads: 0, fileStats: 0, bodyReads: [] as string[] };
}

let tree: ReturnType<typeof wideTree> | undefined;

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      const [path] = args;
      if (tree && path === tree.root) return tree.entries;
      if (tree?.kind === "directories" && typeof path === "string" && dirname(path) === tree.root) {
        tree.childReads++;
        const name = path.slice(tree.root.length + 1);
        if (name === "000002" || name === "149998") throw new Error("unreadable run");
        if (name !== "000000" && name !== "149999") return [];
      }
      return actual.readdir(...args);
    },
    stat: async (...args: Parameters<typeof actual.stat>) => {
      const [path] = args;
      if (tree?.kind === "files" && typeof path === "string" && dirname(path) === tree.root) {
        tree.fileStats++;
        if (path.slice(tree.root.length + 1).startsWith("record-")) {
          return { ctimeMs: 1, mtimeMs: 1, size: fileSize };
        }
      }
      return actual.stat(...args);
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const [path] = args;
      if (tree && typeof path === "string" && path.startsWith(tree.root + sep)) {
        tree.bodyReads.push(path);
      }
      return actual.readFile(...args);
    }
  };
});

afterEach(() => {
  tree = undefined;
});

it("searches bodies at both ends of 150000 sibling result directories and reports unreadable siblings in order", async () => {
  const { root, init } = await createTestWorkspace();
  const wide = join(init.workspace.resultsDir, "wide");
  const ends = ["000000", "149999"];
  for (const name of ends) {
    await mkdir(join(wide, name), { recursive: true });
    const report = join(wide, name, "report.md");
    await writeFile(report, "wide directory needle");
    await utimes(report, 1000, 1000);
  }
  tree = wideTree(wide, "directories");
  const search = await searchProjectWithDiagnostics(root, "wide directory needle", {
    kinds: ["run_record"]
  });
  expect(search.results.map((hit) => [hit.canvasId, hit.ref, hit.excerpt])).toEqual(
    ends.map((name) => ["default", `wide/${name}/report.md`, "wide directory needle"])
  );
  expect(search.truncated).toBe(false);
  expect(search.diagnostics.map(({ code, path }) => [code, path])).toEqual([
    ["desktop_results_read_failed", "results/wide/149998"],
    ["desktop_results_read_failed", "results/wide/000002"]
  ]);
  expect(tree.childReads).toBeGreaterThanOrEqual(width);
  expect(tree.childReads).toBeLessThanOrEqual(width * 2);
  expect(tree.bodyReads.sort()).toEqual(ends.map((name) => join(wide, name, "report.md")));
});

it("searches 150000 sibling result files within the index budgets and hydrates only the requested small canvas", async () => {
  const { root, init } = await createTestWorkspace();
  const small = await createTaskCanvas(root, { name: "Small" });
  const smallWorkspace = await resolveTaskCanvasWorkspace(root, small.canvasId);
  await mkdir(smallWorkspace.resultsDir, { recursive: true });
  await writeFile(join(smallWorkspace.resultsDir, "small.md"), "small canvas body needle");

  const wide = join(init.workspace.resultsDir, "wide");
  await mkdir(wide, { recursive: true });
  const ends = ["edge-000000.txt", "edge-149999.txt"];
  for (const name of ends) {
    const report = join(wide, name);
    await writeFile(report, "physical report".padEnd(fileSize));
    await utimes(report, 1000, name === "edge-149999.txt" ? 2000 : 1000);
  }
  tree = wideTree(wide, "files");
  const search = await searchProjectWithDiagnostics(root, "edge-", {
    kinds: ["run_record"],
    includeBodies: false
  });
  expect(search.results.map((hit) => [hit.canvasId, hit.ref])).toEqual([
    ["default", "wide/edge-149999.txt"],
    ["default", "wide/edge-000000.txt"]
  ]);
  expect(search.truncated).toBe(false);
  expect(search.diagnostics).toEqual([
    {
      code: "desktop_results_index_file_limit_exceeded",
      path: "results",
      message: expect.stringContaining("total=150000, indexed=192, skipped=149808, limit=10000")
    },
    {
      code: "desktop_results_index_byte_limit_exceeded",
      path: "results",
      message: expect.stringContaining(
        "total=37500000000, indexed=48000000, skipped=37452000000, limit=48000000; skippedFiles=149808"
      )
    }
  ]);
  expect(tree.fileStats).toBeGreaterThanOrEqual(width);
  expect(tree.fileStats).toBeLessThanOrEqual(width * 2);
  expect(tree.bodyReads).toEqual([]);
  const scoped = await searchProjectWithDiagnostics(root, "small canvas body needle", {
    canvasId: small.canvasId,
    kinds: ["run_record"]
  });
  expect(scoped.results.map((hit) => [hit.canvasId, hit.ref, hit.excerpt])).toEqual([
    [small.canvasId, "small.md", "small canvas body needle"]
  ]);
  expect(tree.bodyReads).toEqual([]);
});
