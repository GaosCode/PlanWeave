import { access, mkdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addCrossTaskDependency,
  removeCrossTaskDependency
} from "../desktop/projectGraphEditApi.js";
import { writeJsonFile } from "../json.js";
import { loadPackage } from "../package/loadPackage.js";
import {
  executePlanGraphCommand,
  redoPlanGraphCommand,
  undoPlanGraphCommand
} from "../plangraph/index.js";
import {
  canonicalCanvasWorkspacePaths,
  canonicalProjectCanvasNode,
  applyDefaultCanvasWorkspaceMigration,
  compileProjectGraph,
  detectDefaultCanvasWorkspaceMigration,
  loadProjectGraph,
  projectCanvasWorkspace,
  projectGraphPath,
  projectGraphSchema,
  resolveProjectCanvasWorkspace
} from "../projectGraph/index.js";
import type { ProjectCrossTaskEdge, ProjectGraphManifest } from "../projectGraph/types.js";
import { manifestSchema } from "../schema/manifest.js";
import { createEmptyState } from "../state.js";
import { claimBlock, claimNext } from "../taskManager/index.js";
import type { PlanPackageManifest } from "../types.js";
import { basicManifest, createTestWorkspace, writePromptFiles } from "./promptTestHelpers.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    stat: vi.fn(actual.stat)
  };
});

let actualFs: typeof import("node:fs/promises");

beforeEach(async () => {
  actualFs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(stat).mockImplementation((path, options) => actualFs.stat(path, options));
});

afterEach(() => {
  delete process.env.PLANWEAVE_HOME;
  vi.restoreAllMocks();
});

function projectGraph() {
  return {
    version: "plan-project/v1" as const,
    canvases: [
      canonicalProjectCanvasNode({ id: "default", title: "Runtime" }),
      canonicalProjectCanvasNode({ id: "desktop", title: "Desktop" })
    ],
    edges: [],
    crossTaskEdges: []
  };
}

function codes(graph: Awaited<ReturnType<typeof compileProjectGraph>>): string[] {
  return graph.diagnostics.errors.map((error) => error.code);
}

function nodeIoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code} simulated`), { code });
}

function pathEndsWith(path: string | Buffer | URL, suffix: string): boolean {
  return String(path).split("\\").join("/").endsWith(suffix);
}

async function createTwoCanvasProject(manifest = projectGraph()) {
  const { root, init } = await createTestWorkspace();
  const desktopPackageDir = join(init.workspace.workspaceRoot, "canvases", "desktop", "package");
  const desktopManifest = basicManifest();
  await writeJsonFile(join(desktopPackageDir, "manifest.json"), desktopManifest);
  await writePromptFiles(desktopPackageDir, desktopManifest);
  await writeJsonFile(projectGraphPath(init.workspace), manifest);
  return loadProjectGraph(root);
}

async function createCycleProject(
  canvasManifests: Record<string, PlanPackageManifest>,
  edges: ProjectGraphManifest["edges"],
  crossTaskEdges: ProjectGraphManifest["crossTaskEdges"]
) {
  const { root, init } = await createTestWorkspace();
  for (const [id, manifest] of Object.entries(canvasManifests)) {
    const packageDir = join(init.workspace.workspaceRoot, "canvases", id, "package");
    await writeJsonFile(join(packageDir, "manifest.json"), manifest);
    await writePromptFiles(packageDir, manifest);
  }
  await writeJsonFile(projectGraphPath(init.workspace), {
    version: "plan-project/v1",
    canvases: Object.keys(canvasManifests).map((id) =>
      canonicalProjectCanvasNode({ id, title: id })
    ),
    edges,
    crossTaskEdges
  });
  return loadProjectGraph(root);
}

function crossTaskEdge(
  fromCanvas: string,
  toCanvas: string,
  fromTask = "T-001",
  toTask = "T-001"
): ProjectCrossTaskEdge {
  return {
    from: { canvasId: fromCanvas, taskId: fromTask },
    to: { canvasId: toCanvas, taskId: toTask },
    type: "depends_on"
  };
}

async function writeLegacyRootDefaultCanvas(
  workspaceRoot: string,
  manifest: PlanPackageManifest = basicManifest()
) {
  const packageDir = join(workspaceRoot, "package");
  await writeJsonFile(join(packageDir, "manifest.json"), manifest);
  await writePromptFiles(packageDir, manifest);
  await writeJsonFile(join(workspaceRoot, "state.json"), createEmptyState());
  await mkdir(join(workspaceRoot, "results"), { recursive: true });
}

describe("project graph schema and compiler", () => {
  it("builds canonical canvas workspace paths without filesystem access", () => {
    expect(canonicalCanvasWorkspacePaths("default")).toEqual({
      packageDir: "canvases/default/package",
      stateFile: "canvases/default/state.json",
      resultsDir: "canvases/default/results"
    });
    expect(
      canonicalProjectCanvasNode({
        id: "canvas-123",
        title: "Canvas 123",
        description: "Test canvas"
      })
    ).toEqual({
      id: "canvas-123",
      type: "canvas",
      title: "Canvas 123",
      description: "Test canvas",
      packageDir: "canvases/canvas-123/package",
      stateFile: "canvases/canvas-123/state.json",
      resultsDir: "canvases/canvas-123/results"
    });
  });

  it("accepts project-graph.json without changing single-canvas manifest nodes", () => {
    expect(() => projectGraphSchema.parse(projectGraph())).not.toThrow();

    const baseManifest = basicManifest();
    const manifestWithCanvasNode: unknown = {
      ...baseManifest,
      nodes: [
        ...baseManifest.nodes,
        {
          id: "canvas-node",
          type: "canvas",
          title: "Canvas",
          packageDir: "package",
          stateFile: "state.json",
          resultsDir: "results"
        }
      ]
    };

    expect(manifestSchema.safeParse(manifestWithCanvasNode).success).toBe(false);
  });

  it("detects duplicate canvas ids and edges pointing at missing canvases", async () => {
    const manifest = projectGraph();
    manifest.canvases.push({ ...manifest.canvases[0], title: "Duplicate default" });
    manifest.edges.push({ from: "desktop", to: "missing", type: "depends_on" });

    const loaded = await createTwoCanvasProject(manifest);
    const graph = await compileProjectGraph({ ...loaded, manifest });

    expect(codes(graph)).toEqual(
      expect.arrayContaining(["project_canvas_id_duplicate", "project_canvas_edge_to_missing"])
    );
  });

  it("detects missing tasks in cross-canvas task edges", async () => {
    const manifest = projectGraph();
    manifest.crossTaskEdges.push({
      from: { canvasId: "desktop", taskId: "T-DOES-NOT-EXIST" },
      to: { canvasId: "default", taskId: "T-001" },
      type: "depends_on"
    });

    const loaded = await createTwoCanvasProject(manifest);
    const graph = await compileProjectGraph(loaded);

    expect(codes(graph)).toContain("project_cross_task_from_missing");
  });

  it("detects canvas dependency cycles", async () => {
    const manifest = projectGraph();
    manifest.edges.push({ from: "desktop", to: "default", type: "depends_on" });
    manifest.edges.push({ from: "default", to: "desktop", type: "depends_on" });

    const loaded = await createTwoCanvasProject(manifest);
    const graph = await compileProjectGraph(loaded);

    expect(codes(graph)).toContain("project_canvas_depends_on_cycle");
    expect(graph.canvasReachable("desktop", "default")).toBe(true);
  });

  it("detects mixed canvas and cross-task cycles", async () => {
    const { root, init } = await createTestWorkspace();
    for (const canvasId of ["B", "C", "D"]) {
      const manifest =
        canvasId === "B" ? basicManifest({ includeSecondTask: true }) : basicManifest();
      const packageDir = join(init.workspace.workspaceRoot, "canvases", canvasId, "package");
      await writeJsonFile(join(packageDir, "manifest.json"), manifest);
      await writePromptFiles(packageDir, manifest);
    }
    await writeJsonFile(projectGraphPath(init.workspace), {
      version: "plan-project/v1",
      canvases: [
        canonicalProjectCanvasNode({ id: "default", title: "Default" }),
        canonicalProjectCanvasNode({ id: "B", title: "B" }),
        canonicalProjectCanvasNode({ id: "C", title: "C" }),
        canonicalProjectCanvasNode({ id: "D", title: "D" })
      ],
      edges: [{ from: "C", to: "D", type: "depends_on" }],
      crossTaskEdges: [
        {
          from: { canvasId: "default", taskId: "T-001" },
          to: { canvasId: "B", taskId: "T-001" },
          type: "depends_on"
        },
        {
          from: { canvasId: "B", taskId: "T-002" },
          to: { canvasId: "default", taskId: "T-001" },
          type: "depends_on"
        },
        {
          from: { canvasId: "D", taskId: "T-001" },
          to: { canvasId: "C", taskId: "T-001" },
          type: "depends_on"
        }
      ]
    });

    const loaded = await loadProjectGraph(root);
    const graph = await compileProjectGraph(loaded);

    expect(codes(graph)).toContain("project_mixed_depends_on_cycle");
    expect(codes(graph)).not.toContain("project_task_depends_on_cycle");
    expect(codes(graph)).not.toContain("project_canvas_depends_on_cycle");
  });

  it("reports the same closed task path for all six cross-task edge orders", async () => {
    const loaded = await createCycleProject(
      {
        A: basicManifest({ includeSecondTask: true }),
        B: basicManifest({ includeSecondTask: true }),
        C: basicManifest()
      },
      [{ from: "C", to: "B", type: "depends_on" }],
      [crossTaskEdge("A", "B", "T-002", "T-002"), crossTaskEdge("B", "A"), crossTaskEdge("A", "C")]
    );
    const results = [];
    for (const order of [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0]
    ]) {
      const graph = await compileProjectGraph({
        ...loaded,
        manifest: {
          ...loaded.manifest,
          crossTaskEdges: order.map((index) => loaded.manifest.crossTaskEdges[index])
        }
      });
      results.push({ order: order.join(""), errors: graph.diagnostics.errors });
    }
    for (const { order, errors } of results) {
      expect.soft(errors, order).toEqual([
        {
          code: "project_mixed_depends_on_cycle",
          message:
            "Mixed project dependency cycle detected: A::T-001 -> C::T-001 -> B::T-001 -> A::T-001.",
          path: "crossTaskEdges"
        }
      ]);
    }
  });

  it("also follows same-canvas task blockers on a mixed cycle", async () => {
    const loaded = await createCycleProject(
      {
        C: basicManifest(),
        B: basicManifest(),
        A: basicManifest(),
        D: basicManifest({ includeSecondTask: true, taskDependsOn: ["T-002"] })
      },
      [{ from: "C", to: "B", type: "depends_on" }],
      [crossTaskEdge("A", "C"), crossTaskEdge("B", "D"), crossTaskEdge("D", "A", "T-002")]
    );

    const graph = await compileProjectGraph(loaded);

    expect(graph.diagnostics.errors).toEqual([
      {
        code: "project_mixed_depends_on_cycle",
        path: "crossTaskEdges",
        message:
          "Mixed project dependency cycle detected: A::T-001 -> C::T-001 -> B::T-001 -> D::T-001 -> D::T-002 -> A::T-001."
      }
    ]);
  });

  it("accepts opposite canvas references when task endpoints cannot form a waiting cycle", async () => {
    const loaded = await createCycleProject(
      {
        A: basicManifest({ includeSecondTask: true }),
        B: basicManifest({ includeSecondTask: true }),
        C: basicManifest()
      },
      [{ from: "C", to: "A", type: "depends_on" }],
      [
        crossTaskEdge("A", "B"),
        crossTaskEdge("B", "A", "T-002", "T-002"),
        crossTaskEdge("B", "C", "T-002")
      ]
    );

    const graph = await compileProjectGraph(loaded);

    expect(graph.diagnostics.errors).toEqual([]);
  });

  it.each([
    { description: "disjoint", from: "C" },
    { description: "sharing one task", from: "A" }
  ])("keeps pure cycles $description separate", async ({ from }) => {
    const loaded = await createCycleProject(
      {
        A: basicManifest({ includeSecondTask: true, taskDependsOn: ["T-002"] }),
        B: basicManifest(),
        C: basicManifest(),
        D: basicManifest()
      },
      [
        { from: "A", to: "B", type: "depends_on" },
        { from: "B", to: "A", type: "depends_on" }
      ],
      [crossTaskEdge(from, "D"), crossTaskEdge("D", from)]
    );

    expect(codes(await compileProjectGraph(loaded))).toEqual([
      "project_canvas_depends_on_cycle",
      "project_task_depends_on_cycle"
    ]);
  });

  it("finds a mixed cycle even when every participating edge is also on a pure cycle", async () => {
    const loaded = await createCycleProject(
      { A: basicManifest(), B: basicManifest(), C: basicManifest() },
      [
        { from: "A", to: "B", type: "depends_on" },
        { from: "B", to: "A", type: "depends_on" }
      ],
      [crossTaskEdge("A", "B"), crossTaskEdge("B", "C"), crossTaskEdge("C", "A")]
    );

    const graph = await compileProjectGraph(loaded);

    expect(codes(graph)).toEqual([
      "project_canvas_depends_on_cycle",
      "project_task_depends_on_cycle",
      "project_mixed_depends_on_cycle"
    ]);
    expect(graph.diagnostics.errors[2].message).toMatch(
      /A::T-001 -> B::T-001 -> (?:A::T-001\. Used A::T-001 -> B::T-001 via task dependency|C::T-001 -> A::T-001\. Used A::T-001 -> B::T-001 via canvas dependency)\.$/
    );
  });

  it("preserves canvas-only diagnostics but does not propagate a mixed wait through an empty canvas", async () => {
    const loaded = await createCycleProject(
      { A: basicManifest(), B: basicManifest(), Empty: { ...basicManifest(), nodes: [] } },
      [
        { from: "A", to: "Empty", type: "depends_on" },
        { from: "Empty", to: "B", type: "depends_on" },
        { from: "B", to: "A", type: "depends_on" }
      ],
      [crossTaskEdge("B", "A")]
    );

    expect(codes(await compileProjectGraph(loaded))).toEqual(["project_canvas_depends_on_cycle"]);
  });

  it("detects task cycles from same-canvas and cross-task edges", async () => {
    const manifest = projectGraph();
    const defaultManifest = basicManifest({ includeSecondTask: true, taskDependsOn: ["T-002"] });
    manifest.crossTaskEdges.push(
      {
        from: { canvasId: "default", taskId: "T-002" },
        to: { canvasId: "desktop", taskId: "T-001" },
        type: "depends_on"
      },
      {
        from: { canvasId: "desktop", taskId: "T-001" },
        to: { canvasId: "default", taskId: "T-001" },
        type: "depends_on"
      }
    );

    const loaded = await createTwoCanvasProject(manifest);
    await writeJsonFile(loaded.workspace.manifestFile, defaultManifest);
    const graph = await compileProjectGraph(loaded);

    expect(codes(graph)).toContain("project_task_depends_on_cycle");
  });

  it("indexes cross-task dependencies with structured task refs", async () => {
    const manifest = projectGraph();
    manifest.crossTaskEdges.push({
      from: { canvasId: "desktop", taskId: "T-001" },
      to: { canvasId: "default", taskId: "T-001" },
      type: "depends_on"
    });

    const loaded = await createTwoCanvasProject(manifest);
    const graph = await compileProjectGraph(loaded);

    expect(graph.crossTaskDependencies({ canvasId: "desktop", taskId: "T-001" })).toEqual([
      { canvasId: "default", taskId: "T-001" }
    ]);
    expect(graph.taskDependencies({ canvasId: "desktop", taskId: "T-001" })).toEqual([
      { canvasId: "default", taskId: "T-001" }
    ]);
  });

  it("rejects a same-canvas cross-task edge even when the project is acyclic", async () => {
    const loaded = await createCycleProject(
      { A: basicManifest({ includeSecondTask: true }), B: basicManifest() },
      [],
      [crossTaskEdge("B", "A"), crossTaskEdge("A", "A", "T-001", "T-002")]
    );

    const graph = await compileProjectGraph(loaded);

    expect(graph.diagnostics.errors).toEqual([
      {
        code: "project_cross_task_edge_same_canvas",
        path: "crossTaskEdges.1",
        message: expect.stringMatching(/A::T-001 -> A::T-002.*manifest\.edges.*canvas 'A'/)
      }
    ]);
    expect(graph.taskDependencies({ canvasId: "A", taskId: "T-001" })).toEqual([]);
    expect(graph.crossTaskDependencies({ canvasId: "B", taskId: "T-001" })).toEqual([
      { canvasId: "A", taskId: "T-001" }
    ]);
  });
});

describe("project graph claim admission", () => {
  it.each([
    false,
    true
  ])("rejects an invalid formal project graph before claiming or writing state (current=%s)", async (current) => {
    const { root, init } = await createTestWorkspace(
      basicManifest({ includeSecondTask: true, parallel: true, maxConcurrent: 2 })
    );
    if (current) {
      expect(await claimNext({ projectRoot: root })).toMatchObject({
        kind: "block",
        ref: "T-001#B-001"
      });
    }
    await writeJsonFile(projectGraphPath(init.workspace), {
      version: "plan-project/v1",
      canvases: [canonicalProjectCanvasNode({ id: "default", title: "Test" })],
      edges: [],
      crossTaskEdges: [
        {
          from: { canvasId: "default", taskId: "T-001" },
          to: { canvasId: "default", taskId: "T-002" },
          type: "depends_on"
        }
      ]
    });
    const stateBefore = await readFile(init.workspace.stateFile, "utf8");
    const blocked = {
      kind: "blocked",
      reason: expect.stringContaining("project_cross_task_edge_same_canvas [crossTaskEdges.0]")
    };

    expect(await claimNext({ projectRoot: root, dryRun: true })).toMatchObject(blocked);
    expect(
      await claimBlock({ projectRoot: root, ref: "T-002#B-001", dispatch: true })
    ).toMatchObject({ ...blocked, ref: "T-002#B-001" });
    expect(await readFile(init.workspace.stateFile, "utf8")).toBe(stateBefore);
    expect(await claimNext({ projectRoot: root })).toMatchObject(blocked);
    expect(await claimNext({ projectRoot: root, parallel: true })).toMatchObject(blocked);
    expect(await readFile(init.workspace.stateFile, "utf8")).toBe(stateBefore);
  });
});

describe("project graph dependency repair", () => {
  it.each([
    "A",
    "B"
  ])("removes historical same-canvas edges independently, starting with %s", async (firstCanvas) => {
    const a = crossTaskEdge("A", "A", "T-001", "T-002");
    const b = crossTaskEdge("B", "B", "T-001", "T-002");
    const legal = crossTaskEdge("B", "A", "T-001", "T-002");
    const loaded = await createCycleProject(
      {
        A: basicManifest({ includeSecondTask: true }),
        B: basicManifest({ includeSecondTask: true })
      },
      [],
      [legal, a, b]
    );
    const root = loaded.workspace.rootPath;
    const [first, second] = firstCanvas === "A" ? [a, b] : [b, a];
    const before = await compileProjectGraph(loaded);
    const remaining = before.diagnostics.errors.find((error) =>
      error.message.includes(`${second.from.canvasId}::T-001 -> ${second.to.canvasId}::T-002`)
    );
    expect(remaining).toMatchObject({
      code: "project_cross_task_edge_same_canvas",
      path: firstCanvas === "A" ? "crossTaskEdges.2" : "crossTaskEdges.1"
    });

    await expect(removeCrossTaskDependency(root, first.from, first.to)).resolves.toMatchObject({
      ok: true,
      diagnostics: [],
      graph: { crossTaskEdges: [legal, second] }
    });
    const after = await loadProjectGraph(root);
    expect(after.manifest.crossTaskEdges).toEqual([legal, second]);
    expect((await compileProjectGraph(after)).diagnostics.errors).toEqual([
      { ...remaining, path: "crossTaskEdges.1" }
    ]);

    await expect(addCrossTaskDependency(root, first.from, first.to)).resolves.toMatchObject({
      ok: false,
      diagnostics: [
        { code: "project_cross_task_edge_same_canvas" },
        { code: "project_cross_task_edge_same_canvas" }
      ],
      graph: { crossTaskEdges: [legal, second] }
    });
    await expect(removeCrossTaskDependency(root, legal.from, legal.to)).resolves.toMatchObject({
      ok: false,
      diagnostics: [{ code: "project_cross_task_edge_same_canvas" }],
      graph: { crossTaskEdges: [legal, second] }
    });

    await expect(removeCrossTaskDependency(root, second.from, second.to)).resolves.toMatchObject({
      ok: true,
      diagnostics: [],
      graph: { crossTaskEdges: [legal] }
    });
    expect((await compileProjectGraph(await loadProjectGraph(root))).diagnostics.errors).toEqual(
      []
    );
  });

  it("preserves canvas undo and redo across partial and final historical removals", async () => {
    const a = crossTaskEdge("A", "A", "T-001", "T-002");
    const b = crossTaskEdge("B", "B", "T-001", "T-002");
    const legal = crossTaskEdge("B", "A", "T-001", "T-002");
    const loaded = await createCycleProject(
      {
        A: basicManifest({ includeSecondTask: true }),
        B: basicManifest({ includeSecondTask: true })
      },
      [],
      [legal, a, b]
    );
    const root = loaded.workspace.rootPath;
    const canvas = await resolveProjectCanvasWorkspace(root, "A");
    const readTitle = async () => (await loadPackage(canvas)).manifest.nodes[0].title;
    const originalTitle = await readTitle();
    const title = "Edited task title";
    const edit = await executePlanGraphCommand({
      projectRoot: canvas,
      command: { type: "updateTaskFields", taskId: "T-001", fields: { title } }
    });
    expect(edit).toMatchObject({ ok: true, operationId: expect.any(Number) });

    async function checkHistory(action: "undo" | "redo", expectedEdges: ProjectCrossTaskEdge[]) {
      const apply = action === "undo" ? undoPlanGraphCommand : redoPlanGraphCommand;
      expect(await apply({ projectRoot: canvas })).toMatchObject({
        ok: true,
        command: { type: "updateTaskFields", taskId: "T-001" }
      });
      expect(await readTitle()).toBe(action === "undo" ? originalTitle : title);
      expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual(expectedEdges);
    }

    await expect(removeCrossTaskDependency(root, a.from, a.to)).resolves.toMatchObject({
      ok: true
    });
    await checkHistory("undo", [legal, b]);
    await checkHistory("redo", [legal, b]);
    await checkHistory("undo", [legal, b]);

    await expect(removeCrossTaskDependency(root, b.from, b.to)).resolves.toMatchObject({
      ok: true
    });
    await checkHistory("redo", [legal]);
    await checkHistory("undo", [legal]);

    await expect(removeCrossTaskDependency(root, legal.from, legal.to)).resolves.toMatchObject({
      ok: true
    });
    await expect(undoPlanGraphCommand({ projectRoot: canvas })).resolves.toMatchObject({
      ok: true,
      command: { type: "addCrossTaskDependency", from: legal.from, to: legal.to }
    });
    expect((await loadProjectGraph(root)).manifest.crossTaskEdges).toEqual([legal]);
  });
});

describe("project graph loader", () => {
  it("reads formal project-graph.json and canvas manifests", async () => {
    const { root, init } = await createTestWorkspace();
    const graphManifest = projectGraph();
    graphManifest.canvases = [graphManifest.canvases[0]];
    await writeJsonFile(projectGraphPath(init.workspace), graphManifest);

    const loaded = await loadProjectGraph(root);
    const graph = await compileProjectGraph(loaded);

    expect(loaded.source).toBe("project_graph");
    expect(loaded.diagnostics).toEqual([]);
    expect(graph.diagnostics).toEqual({ errors: [], warnings: [] });
    expect(graph.canvasIdsInOrder).toEqual(["default"]);
    expect(graph.taskRefsInProjectOrder).toEqual([{ canvasId: "default", taskId: "T-001" }]);
  });

  it("derives a legacy graph from desktop/canvases.json with a warning", async () => {
    const { root, init } = await createTestWorkspace();
    await rm(projectGraphPath(init.workspace));
    await mkdir(join(init.workspace.workspaceRoot, "desktop"), { recursive: true });
    await writeJsonFile(join(init.workspace.workspaceRoot, "desktop", "canvases.json"), {
      version: "desktop-canvases/v1",
      canvases: [
        {
          canvasId: "default",
          name: "Test Plan",
          packageDir: "package",
          stateFile: "state.json",
          resultsDir: "results",
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z"
        },
        {
          canvasId: "second",
          name: "Second canvas",
          packageDir: "canvases/second/package",
          stateFile: "canvases/second/state.json",
          resultsDir: "canvases/second/results",
          createdAt: "2020-01-01T00:00:00.000Z",
          updatedAt: "2020-01-01T00:00:00.000Z"
        }
      ]
    });

    const loaded = await loadProjectGraph(root);

    expect(loaded.source).toBe("legacy_registry");
    expect(loaded.diagnostics.map((warning) => warning.code)).toContain(
      "project_graph_missing_legacy_registry_used"
    );
    expect(loaded.manifest.canvases.map((canvas) => canvas.id)).toEqual(["default", "second"]);
    expect(loaded.manifest.canvases[0]).toMatchObject({
      id: "default",
      packageDir: "package",
      stateFile: "state.json",
      resultsDir: "results"
    });
  });

  it("derives a default canvas graph when no formal graph or legacy registry exists", async () => {
    const { root } = await createTestWorkspace();
    const loadedBeforeLegacy = await loadProjectGraph(root);
    await rm(projectGraphPath(loadedBeforeLegacy.workspace));

    const loaded = await loadProjectGraph(root);

    expect(loaded.source).toBe("legacy_default_canvas");
    expect(loaded.diagnostics.map((warning) => warning.code)).toContain(
      "project_graph_missing_default_canvas_used"
    );
    expect(loaded.manifest.canvases.map((canvas) => canvas.id)).toEqual(["default"]);
    expect(loaded.manifest.canvases[0]).toMatchObject({
      packageDir: "canvases/default/package",
      stateFile: "canvases/default/state.json",
      resultsDir: "canvases/default/results"
    });
  });

  it("detects a legacy root default canvas that can be migrated explicitly", async () => {
    const { root, init } = await createTestWorkspace();
    const manifest = basicManifest();
    await rm(projectGraphPath(init.workspace));
    await rm(join(init.workspace.workspaceRoot, "canvases"), { recursive: true, force: true });
    await writeLegacyRootDefaultCanvas(init.workspace.workspaceRoot, manifest);

    const loaded = await loadProjectGraph(root);
    const migration = await detectDefaultCanvasWorkspaceMigration(init.workspace);

    expect(loaded.source).toBe("legacy_default_canvas");
    expect(loaded.manifest.canvases[0]).toMatchObject({
      id: "default",
      packageDir: "canvases/default/package",
      stateFile: "canvases/default/state.json",
      resultsDir: "canvases/default/results"
    });
    expect(migration).toMatchObject({
      action: "migrate",
      legacyFiles: expect.arrayContaining(["package/manifest.json", "state.json"]),
      canonicalFiles: []
    });
  });

  it("does not treat legacy default package stat failures as no migration data", async () => {
    const { init } = await createTestWorkspace();
    await rm(projectGraphPath(init.workspace));
    await rm(join(init.workspace.workspaceRoot, "canvases"), { recursive: true, force: true });
    await writeLegacyRootDefaultCanvas(init.workspace.workspaceRoot, basicManifest());
    const legacyPackageDir = join(init.workspace.workspaceRoot, "package");
    vi.mocked(stat).mockImplementation((path, options) => {
      if (path === legacyPackageDir) {
        throw nodeIoError("EACCES");
      }
      return actualFs.stat(path, options);
    });

    await expect(detectDefaultCanvasWorkspaceMigration(init.workspace)).rejects.toMatchObject({
      code: "EACCES"
    });
  });

  it("does not treat legacy default state stat failures as missing state data", async () => {
    const { init } = await createTestWorkspace();
    await rm(projectGraphPath(init.workspace));
    await rm(join(init.workspace.workspaceRoot, "canvases"), { recursive: true, force: true });
    await writeLegacyRootDefaultCanvas(init.workspace.workspaceRoot, basicManifest());
    const legacyStateFile = join(init.workspace.workspaceRoot, "state.json");
    vi.mocked(stat).mockImplementation((path, options) => {
      if (path === legacyStateFile) {
        throw nodeIoError("EIO");
      }
      return actualFs.stat(path, options);
    });

    await expect(detectDefaultCanvasWorkspaceMigration(init.workspace)).rejects.toMatchObject({
      code: "EIO"
    });
  });

  it("does not treat project graph stat failures as missing during default canvas migration", async () => {
    const { init } = await createTestWorkspace();
    await rm(join(init.workspace.workspaceRoot, "canvases"), { recursive: true, force: true });
    await writeLegacyRootDefaultCanvas(init.workspace.workspaceRoot, basicManifest());
    const path = projectGraphPath(init.workspace);
    vi.mocked(stat).mockImplementation((candidate, options) => {
      if (candidate === path) {
        throw nodeIoError("EPERM");
      }
      return actualFs.stat(candidate, options);
    });

    await expect(applyDefaultCanvasWorkspaceMigration(init.workspace)).rejects.toMatchObject({
      code: "EPERM"
    });
  });

  it("explicitly migrates legacy root default canvas data and quarantines root files", async () => {
    const { init } = await createTestWorkspace();
    const manifest = basicManifest({ includeSecondTask: true });
    await rm(projectGraphPath(init.workspace));
    await rm(join(init.workspace.workspaceRoot, "canvases"), { recursive: true, force: true });
    await writeLegacyRootDefaultCanvas(init.workspace.workspaceRoot, manifest);

    const result = await applyDefaultCanvasWorkspaceMigration(init.workspace);
    const graph = JSON.parse(await readFile(projectGraphPath(init.workspace), "utf8"));

    expect(result.action).toBe("migrate");
    expect(result.legacyBackupPaths.packageDir).toBeTruthy();
    await expect(
      access(join(init.workspace.workspaceRoot, "canvases", "default", "package", "manifest.json"))
    ).resolves.toBeUndefined();
    await expect(access(join(init.workspace.workspaceRoot, "package"))).rejects.toThrow();
    await expect(access(result.legacyBackupPaths.packageDir!)).resolves.toBeUndefined();
    expect(graph.canvases[0]).toMatchObject({
      id: "default",
      packageDir: "canvases/default/package",
      stateFile: "canvases/default/state.json",
      resultsDir: "canvases/default/results"
    });
  });

  it("preserves legacy registry canvases when migrating root default canvas data", async () => {
    const { init } = await createTestWorkspace();
    const manifest = basicManifest({ includeSecondTask: true });
    const secondManifest = basicManifest();
    const secondPackageDir = join(init.workspace.workspaceRoot, "canvases", "second", "package");
    await rm(projectGraphPath(init.workspace));
    await rm(join(init.workspace.workspaceRoot, "canvases"), { recursive: true, force: true });
    await writeLegacyRootDefaultCanvas(init.workspace.workspaceRoot, manifest);
    await writeJsonFile(join(secondPackageDir, "manifest.json"), secondManifest);
    await writePromptFiles(secondPackageDir, secondManifest);
    await writeJsonFile(
      join(init.workspace.workspaceRoot, "canvases", "second", "state.json"),
      createEmptyState()
    );
    await mkdir(join(init.workspace.workspaceRoot, "canvases", "second", "results"), {
      recursive: true
    });
    await writeJsonFile(join(init.workspace.workspaceRoot, "desktop", "canvases.json"), {
      version: "desktop-canvases/v1",
      canvases: [
        {
          canvasId: "default",
          name: "Legacy default",
          packageDir: "package",
          stateFile: "state.json",
          resultsDir: "results",
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString()
        },
        {
          canvasId: "second",
          name: "Second",
          packageDir: "canvases/second/package",
          stateFile: "canvases/second/state.json",
          resultsDir: "canvases/second/results",
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString()
        }
      ]
    });

    await applyDefaultCanvasWorkspaceMigration(init.workspace);
    const graph = JSON.parse(await readFile(projectGraphPath(init.workspace), "utf8"));

    expect(graph.canvases.map((canvas: { id: string }) => canvas.id)).toEqual([
      "default",
      "second"
    ]);
    expect(graph.canvases[0]).toMatchObject({
      id: "default",
      packageDir: "canvases/default/package",
      stateFile: "canvases/default/state.json",
      resultsDir: "canvases/default/results"
    });
    expect(graph.canvases[1]).toMatchObject({
      id: "second",
      packageDir: "canvases/second/package",
      stateFile: "canvases/second/state.json",
      resultsDir: "canvases/second/results"
    });
  });

  it("does not write when legacy and canonical default canvas data conflict", async () => {
    const { init } = await createTestWorkspace();
    const beforeProjectGraph = await readFile(projectGraphPath(init.workspace), "utf8");
    await writeLegacyRootDefaultCanvas(
      init.workspace.workspaceRoot,
      basicManifest({ includeSecondTask: true })
    );

    const migration = await detectDefaultCanvasWorkspaceMigration(init.workspace);

    expect(migration.action).toBe("conflict");
    await expect(applyDefaultCanvasWorkspaceMigration(init.workspace)).rejects.toThrow(
      "default_canvas_legacy_root_conflict"
    );
    await expect(readFile(projectGraphPath(init.workspace), "utf8")).resolves.toBe(
      beforeProjectGraph
    );
    await expect(
      access(join(init.workspace.workspaceRoot, "package", "manifest.json"))
    ).resolves.toBeUndefined();
    await expect(
      access(join(init.workspace.workspaceRoot, "migration-quarantine"))
    ).rejects.toThrow();
  });

  it("resolves legacy canvas workspaces and validates missing manifests as diagnostics", async () => {
    const { root, init } = await createTestWorkspace();
    await rm(projectGraphPath(init.workspace));
    const registry = {
      version: "desktop-canvases/v1",
      canvases: [
        {
          canvasId: "broken",
          name: "Broken",
          packageDir: "canvases/broken/package",
          stateFile: "canvases/broken/state.json",
          resultsDir: "canvases/broken/results",
          createdAt: new Date(0).toISOString(),
          updatedAt: new Date(0).toISOString()
        }
      ]
    };
    await writeJsonFile(join(init.workspace.workspaceRoot, "desktop", "canvases.json"), registry);

    const loaded = await loadProjectGraph(root);
    const graph = await compileProjectGraph(loaded);

    expect(loaded.source).toBe("legacy_registry");
    expect(graph.diagnostics.errors.map((error) => error.code)).toContain(
      "project_canvas_manifest_read_failed"
    );
  });

  it("can compile a formal two-canvas graph from disk", async () => {
    const { root, init } = await createTestWorkspace();
    const manifest = projectGraph();
    const desktopPackageDir = join(init.workspace.workspaceRoot, "canvases", "desktop", "package");
    const desktopManifest: PlanPackageManifest = basicManifest({ includeSecondTask: true });
    await writeJsonFile(join(desktopPackageDir, "manifest.json"), desktopManifest);
    await writePromptFiles(desktopPackageDir, desktopManifest);
    await writeJsonFile(projectGraphPath(init.workspace), manifest);

    const loaded = await loadProjectGraph(root);
    const graph = await compileProjectGraph(loaded);

    expect(graph.diagnostics.errors).toEqual([]);
    expect(graph.taskRefsInProjectOrder).toEqual([
      { canvasId: "default", taskId: "T-001" },
      { canvasId: "desktop", taskId: "T-001" },
      { canvasId: "desktop", taskId: "T-002" }
    ]);
  });

  it("rejects invalid project-graph.json schema", async () => {
    const { root, init } = await createTestWorkspace();
    await writeJsonFile(projectGraphPath(init.workspace), {
      version: "plan-project/v1",
      canvases: []
    });

    await expect(loadProjectGraph(root)).rejects.toThrow();
  });

  it("does not fall back to legacy graph when project-graph.json stat fails with EACCES", async () => {
    const { root } = await createTestWorkspace();
    vi.mocked(stat).mockImplementation((path, options) => {
      if (pathEndsWith(path, "project-graph.json")) {
        throw nodeIoError("EACCES");
      }
      return actualFs.stat(path, options);
    });

    await expect(loadProjectGraph(root)).rejects.toMatchObject({ code: "EACCES" });
  });

  it("does not fall back to default graph when project-graph.json stat fails with EPERM", async () => {
    const { root, init } = await createTestWorkspace();
    await rm(join(init.workspace.workspaceRoot, "desktop", "canvases.json"), { force: true });
    vi.mocked(stat).mockImplementation((path, options) => {
      if (pathEndsWith(path, "project-graph.json")) {
        throw nodeIoError("EPERM");
      }
      return actualFs.stat(path, options);
    });

    await expect(loadProjectGraph(root)).rejects.toMatchObject({ code: "EPERM" });
  });
});

describe("project graph workspace resolution", () => {
  it("resolves the default canvas under canvases/default", async () => {
    const { init } = await createTestWorkspace();
    const canvas = canonicalProjectCanvasNode({ id: "default", title: "Default" });
    const workspace = projectCanvasWorkspace(init.workspace, canvas);

    expect(workspace.workspaceRoot).toBe(join(init.workspace.workspaceRoot, "canvases", "default"));
    expect(workspace.packageDir).toBe(
      join(init.workspace.workspaceRoot, "canvases", "default", "package")
    );
    expect(workspace.stateFile).toBe(
      join(init.workspace.workspaceRoot, "canvases", "default", "state.json")
    );
    expect(workspace.resultsDir).toBe(
      join(init.workspace.workspaceRoot, "canvases", "default", "results")
    );
  });
});
