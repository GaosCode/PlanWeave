import { access, cp, mkdir, mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canonicalProjectCanvasNode,
  claimNext,
  compileProjectGraph,
  projectGraphManifestSchema,
  projectWorkspacePaths,
  resolveTaskCanvasWorkspace,
  submitBlockResult,
  submitReviewResult,
  type InitWorkspaceResult,
  type PackageDraftValidationResult,
  type PlanPackageManifest,
  type ValidationIssue
} from "@planweave-ai/runtime";
import { customDefaultCanvasMigrationFixture } from "../../../runtime/src/__tests__/customDefaultCanvasMigrationFixture.js";
import {
  basicManifest,
  writePromptFiles
} from "../../../runtime/src/__tests__/promptTestHelpers.js";
import { runtimeGateway } from "../../../mcp/src/toolRuntime.js";
import { handlePlanweaveTool } from "../../../mcp/src/tools.js";
import { readJson } from "../../../mcp/src/__tests__/toolTestHelpers.js";
import { runCli, runCliExpectFailure } from "./support/cliTestHarness.js";

async function workspaceFiles(root: string) {
  const files: Record<string, "directory" | { bytes: string; modified: number }> = {};
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        files[path] = "directory";
        await visit(path);
      } else {
        files[path] = {
          bytes: (await readFile(join(root, path))).toString("base64"),
          modified: (await stat(join(root, path))).mtimeMs
        };
      }
    }
  }
  await visit("");
  return files;
}

type ProjectGraphManifest = Parameters<typeof compileProjectGraph>[0]["manifest"];
type DraftDiagnostic = Pick<ValidationIssue, "code" | "path">;

function canvasWait(from: string, to: string): ProjectGraphManifest["edges"][number] {
  return { from, to, type: "depends_on" };
}

function taskWait(
  from: string,
  to: string,
  fromTask = "T-001",
  toTask = "T-001"
): ProjectGraphManifest["crossTaskEdges"][number] {
  return {
    from: { canvasId: from, taskId: fromTask },
    to: { canvasId: to, taskId: toTask },
    type: "depends_on"
  };
}

async function createProjectDraft(manifests: Record<string, PlanPackageManifest>) {
  const root = await mkdtemp(join(tmpdir(), "planweave-graph-draft-"));
  const home = await mkdtemp(join(tmpdir(), "planweave-graph-home-"));
  const canvases = Object.keys(manifests).map((id) =>
    canonicalProjectCanvasNode({ id, title: id })
  );
  for (const canvas of canvases) {
    const packageDir = join(root, canvas.packageDir);
    const manifest = manifests[canvas.id];
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, "manifest.json"), JSON.stringify(manifest));
    await writePromptFiles(packageDir, manifest);
  }
  const workspace = projectWorkspacePaths({
    id: "graph-draft",
    projectCreatedAt: null,
    kind: "managed",
    rootPath: root,
    sourceRoot: null,
    planweaveHome: home,
    workspaceRoot: root
  });
  return { root, home, canvases, workspace };
}

async function checkProjectDraft(
  draft: Awaited<ReturnType<typeof createProjectDraft>>,
  edges: ProjectGraphManifest["edges"],
  crossTaskEdges: ProjectGraphManifest["crossTaskEdges"],
  expectedErrors: DraftDiagnostic[] = []
): Promise<PackageDraftValidationResult> {
  const graphPath = join(draft.root, "project-graph.json");
  await writeFile(
    graphPath,
    JSON.stringify({ version: "plan-project/v1", canvases: draft.canvases, edges, crossTaskEdges })
  );
  const manifest = projectGraphManifestSchema.parse(JSON.parse(await readFile(graphPath, "utf8")));
  const { diagnostics } = await compileProjectGraph({
    workspace: draft.workspace,
    manifest,
    source: "project_graph",
    diagnostics: []
  });
  const env = { ...process.env, PLANWEAVE_HOME: draft.home };
  const args = ["package-draft", "validate", "--draft-root", draft.root, "--json"];
  const ok = expectedErrors.length === 0;
  const cli = ok ? await runCli(args, env) : await runCliExpectFailure(args, env);
  if ("code" in cli) expect(cli.code).toBe(1);
  const result = JSON.parse(cli.stdout) as PackageDraftValidationResult;
  expect(result).toMatchObject({ ok, mode: "project", draftRoot: draft.root });
  expect(result.validation.errors).toEqual(diagnostics.errors);
  expect(diagnostics.errors.map(({ code, path }) => ({ code, path }))).toEqual(expectedErrors);
  return result;
}

function expectClosedDependencyPath(message: string, expectedSteps: string[]) {
  const path = message.match(/: ([^.]+)\./)?.[1]?.split(" -> ") ?? [];
  expect(path.at(-1)).toBe(path[0]);
  expect(
    path
      .slice(0, -1)
      .map((from, index) => `${from} -> ${path[index + 1]}`)
      .sort()
  ).toEqual([...expectedSteps].sort());
}

describe("STEP-1 CLI contract: project graph", () => {
  it("preserves the mixed-cycle witness in all six project draft orders and previews read-only", async () => {
    const draft = await createProjectDraft({
      A: basicManifest({ includeSecondTask: true }),
      B: basicManifest({ includeSecondTask: true }),
      C: basicManifest()
    });
    const wholeCanvasWaits = [canvasWait("C", "B")];
    const taskWaits = [
      taskWait("A", "B", "T-002", "T-002"),
      taskWait("B", "A"),
      taskWait("A", "C")
    ];
    const targetRoot = await mkdtemp(join(tmpdir(), "planweave-draft-target-"));
    const env = { ...process.env, PLANWEAVE_HOME: draft.home };
    const init = JSON.parse(
      (await runCli(["--project-root", targetRoot, "init", "--project-graph", "--json"], env))
        .stdout
    ) as InitWorkspaceResult;
    await writeFile(join(init.workspace.resultsDir, "sentinel.txt"), "Keep target results.\n");
    const targetBefore = await workspaceFiles(init.workspace.workspaceRoot);

    let witness: string | undefined;
    for (const order of [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0]
    ]) {
      const { validation } = await checkProjectDraft(
        draft,
        wholeCanvasWaits,
        order.map((index) => taskWaits[index]),
        [{ code: "project_mixed_depends_on_cycle", path: "crossTaskEdges" }]
      );
      const [{ message }] = validation.errors;
      expectClosedDependencyPath(message, [
        "A::T-001 -> C::T-001",
        "C::T-001 -> B::T-001",
        "B::T-001 -> A::T-001"
      ]);
      witness ??= message;
      expect(message, `cross-task order ${order.join("")}`).toBe(witness);
    }

    const invalidDraftBefore = await workspaceFiles(draft.root);
    const preview = await runCliExpectFailure(
      [
        "--project-root",
        targetRoot,
        "package",
        "import",
        "--from",
        draft.root,
        "--dry-run",
        "--json"
      ],
      env
    );
    expect(preview.code).toBe(1);
    expect(JSON.parse(preview.stdout)).toMatchObject({
      ok: false,
      mode: "project",
      validation: {
        errors: [
          { code: "project_mixed_depends_on_cycle", path: "crossTaskEdges", message: witness }
        ]
      },
      fileDiffs: expect.arrayContaining([{ path: "project-graph.json", type: "changed" }])
    });
    expect(await workspaceFiles(draft.root)).toEqual(invalidDraftBefore);
    expect(await workspaceFiles(init.workspace.workspaceRoot)).toEqual(targetBefore);

    await checkProjectDraft(draft, [], taskWaits);
    await checkProjectDraft(draft, [], [...taskWaits, taskWait("A", "B", "T-001", "T-002")]);
  }, 30_000);

  it("refuses to apply a draft with a same-canvas project edge and preserves target files", async () => {
    const draft = await createProjectDraft({
      A: basicManifest({ includeSecondTask: true }),
      B: basicManifest(),
      C: basicManifest()
    });
    await writeFile(
      join(draft.root, "project-graph.json"),
      JSON.stringify({
        version: "plan-project/v1",
        canvases: draft.canvases,
        edges: [canvasWait("C", "B")],
        crossTaskEdges: [
          taskWait("B", "A"),
          taskWait("A", "C", "T-002"),
          taskWait("A", "A", "T-001", "T-002")
        ]
      })
    );
    const targetRoot = await mkdtemp(join(tmpdir(), "planweave-draft-target-"));
    const env = { ...process.env, PLANWEAVE_HOME: draft.home };
    const init = JSON.parse(
      (await runCli(["--project-root", targetRoot, "init", "--project-graph", "--json"], env))
        .stdout
    ) as InitWorkspaceResult;
    await writeFile(join(init.workspace.resultsDir, "sentinel.txt"), "Keep target results.\n");
    const targetBefore = await workspaceFiles(init.workspace.workspaceRoot);

    const failure = await runCliExpectFailure(
      [
        "--project-root",
        targetRoot,
        "package",
        "import",
        "--from",
        draft.root,
        "--apply",
        "--json"
      ],
      env
    );

    expect(failure.code).toBe(1);
    expect(JSON.parse(failure.stdout)).toMatchObject({
      ok: false,
      applied: false,
      validation: {
        errors: [{ code: "project_cross_task_edge_same_canvas", path: "crossTaskEdges.2" }]
      }
    });
    expect(await workspaceFiles(init.workspace.workspaceRoot)).toEqual(targetBefore);
  }, 20_000);

  it("preserves pure cycle and missing-endpoint diagnostics without adding a mixed cycle", async () => {
    const draft = await createProjectDraft({
      A: basicManifest(),
      B: basicManifest(),
      C: basicManifest(),
      Empty: { ...basicManifest(), nodes: [] }
    });
    const { validation } = await checkProjectDraft(
      draft,
      [canvasWait("A", "B"), canvasWait("B", "A")],
      [taskWait("A", "C"), taskWait("C", "A")],
      [
        { code: "project_canvas_depends_on_cycle", path: "edges" },
        { code: "project_task_depends_on_cycle", path: "crossTaskEdges" }
      ]
    );
    expectClosedDependencyPath(validation.errors[0].message, ["A -> B", "B -> A"]);
    expectClosedDependencyPath(validation.errors[1].message, [
      "A::T-001 -> C::T-001",
      "C::T-001 -> A::T-001"
    ]);

    await checkProjectDraft(
      draft,
      [canvasWait("A", "Empty"), canvasWait("Empty", "B")],
      [taskWait("B", "A")]
    );
    await checkProjectDraft(
      draft,
      [canvasWait("A", "Missing")],
      [taskWait("A", "B", "T-999"), taskWait("C", "Empty")],
      [
        { code: "project_canvas_edge_to_missing", path: "edges" },
        { code: "project_cross_task_from_missing", path: "crossTaskEdges" },
        { code: "project_cross_task_to_missing", path: "crossTaskEdges" }
      ]
    );
  }, 20_000);

  it("accepts a long chain of acyclic mixed dependency diamonds in a project draft", async () => {
    const manifests: Record<string, PlanPackageManifest> = { Start: basicManifest() };
    const wholeCanvasWaits: ProjectGraphManifest["edges"] = [];
    const taskWaits: ProjectGraphManifest["crossTaskEdges"] = [];
    let start = "Start";
    for (let index = 0; index < 24; index += 1) {
      const left = `Left-${index}`;
      const right = `Right-${index}`;
      const end = `End-${index}`;
      for (const canvasId of [left, right, end]) manifests[canvasId] = basicManifest();
      wholeCanvasWaits.push(canvasWait(start, left), canvasWait(right, end));
      taskWaits.push(taskWait(start, right), taskWait(left, end));
      start = end;
    }
    await checkProjectDraft(await createProjectDraft(manifests), wholeCanvasWaits, taskWaits);
  }, 20_000);

  it("initializes and materializes a formal project graph through the CLI", async () => {
    const home = await mkdtemp(join(tmpdir(), "planweave-home-"));
    const root = await mkdtemp(join(tmpdir(), "planweave-project-"));
    const env = { ...process.env, PLANWEAVE_HOME: home, INIT_CWD: root };

    const init = JSON.parse((await runCli(["init", "--project-graph", "--json"], env)).stdout);
    expect(init.projectGraph).toMatchObject({
      path: join(init.workspace.workspaceRoot, "project-graph.json"),
      created: true,
      source: "legacy_default_canvas",
      canvasCount: 1
    });
    expect(JSON.parse(await readFile(init.projectGraph.path, "utf8"))).toMatchObject({
      version: "plan-project/v1",
      canvases: [expect.objectContaining({ id: "default", packageDir: "canvases/default/package" })]
    });

    const migrate = JSON.parse((await runCli(["project-graph", "migrate", "--json"], env)).stdout);
    expect(migrate).toMatchObject({
      path: init.projectGraph.path,
      created: false,
      source: "project_graph",
      canvasCount: 1
    });
  }, 20_000);

  it("rejects project-graph migrate before init", async () => {
    const home = await mkdtemp(join(tmpdir(), "planweave-home-"));
    const root = await mkdtemp(join(tmpdir(), "planweave-project-"));
    const env = { ...process.env, PLANWEAVE_HOME: home, INIT_CWD: root };

    await expect(runCli(["project-graph", "migrate", "--json"], env)).rejects.toMatchObject({
      stderr: expect.stringContaining("planweave init --project-graph --json")
    });
  }, 20_000);

  it("reports default canvas migration conflicts without writing or quarantining root data", async () => {
    const home = await mkdtemp(join(tmpdir(), "planweave-home-"));
    const root = await mkdtemp(join(tmpdir(), "planweave-project-"));
    const env = { ...process.env, PLANWEAVE_HOME: home, INIT_CWD: root };
    const init = JSON.parse((await runCli(["init", "--project-graph", "--json"], env)).stdout);
    const projectGraphBefore = await readFile(
      join(init.workspace.workspaceRoot, "project-graph.json"),
      "utf8"
    );
    const legacyPackageDir = join(init.workspace.workspaceRoot, "package");
    await cp(init.workspace.packageDir, legacyPackageDir, { recursive: true });
    await writeFile(
      join(legacyPackageDir, "manifest.json"),
      JSON.stringify(
        {
          version: "plan-package/v1",
          project: { title: "Conflicting root package" },
          execution: { parallel: { enabled: false, maxConcurrent: 1 } },
          review: { maxFeedbackCycles: 1, completionPolicy: "strict" },
          nodes: [],
          edges: []
        },
        null,
        2
      ),
      "utf8"
    );

    const failure = await runCliExpectFailure(["project-graph", "migrate", "--json"], env);
    const result = JSON.parse(failure.stdout);

    expect(failure.code).not.toBe(0);
    expect(result).toMatchObject({
      action: "conflict",
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: "default_canvas_legacy_root_conflict" })
      ])
    });
    await expect(
      readFile(join(init.workspace.workspaceRoot, "project-graph.json"), "utf8")
    ).resolves.toBe(projectGraphBefore);
    await expect(
      access(join(init.workspace.workspaceRoot, "package", "manifest.json"))
    ).resolves.toBeUndefined();
    await expect(
      access(join(init.workspace.workspaceRoot, "migration-quarantine"))
    ).rejects.toThrow();
  }, 20_000);

  it.each([
    { absolute: false, residue: false },
    { absolute: false, residue: true },
    { absolute: true, residue: false },
    { absolute: true, residue: true }
  ])("migrates registered custom storage via CLI ($absolute absolute, $residue root residue)", async ({
    absolute,
    residue
  }) => {
    const f = await customDefaultCanvasMigrationFixture(absolute, residue);
    const env = { ...process.env, PLANWEAVE_HOME: f.home, INIT_CWD: f.root };
    const rootStatePath = join(f.init.workspace.workspaceRoot, "state.json");
    const rootStateBefore = residue ? await readFile(rootStatePath, "utf8") : null;
    const result = JSON.parse((await runCli(["project-graph", "migrate", "--json"], env)).stdout);
    expect(result).toMatchObject({ action: "migrate", legacyPaths: f.sourcePaths });
    expect(await readFile(f.init.workspace.stateFile, "utf8")).toBe(f.sourceStateBytes);
    expect(await readFile(join(f.init.workspace.resultsDir, f.reportRelativePath), "utf8")).toBe(
      f.report
    );
    const migratedFiles = await workspaceFiles(f.init.workspace.workspaceRoot);
    expect(JSON.parse((await runCli(["validate", "--json"], env)).stdout)).toMatchObject({
      ok: true,
      errors: []
    });
    expect(
      JSON.parse((await runCli(["project-graph", "migrate", "--json"], env)).stdout)
    ).toMatchObject({ action: "none", created: false, legacyBackupPaths: {} });
    expect(await workspaceFiles(f.init.workspace.workspaceRoot)).toEqual(migratedFiles);
    expect(
      readJson(
        await handlePlanweaveTool("get_status", { projectId: f.init.project.id }, runtimeGateway)
      )
    ).toMatchObject({
      currentRefs: ["T-001#R-001"],
      blocks: expect.arrayContaining([
        expect.objectContaining({ ref: "T-001#B-001", status: "completed" })
      ])
    });
    expect(
      readJson(
        await handlePlanweaveTool(
          "list_ready_blocks",
          { projectId: f.init.project.id },
          runtimeGateway
        )
      )
    ).toMatchObject({
      readyBlocks: [expect.objectContaining({ ref: "T-002#B-001", canvasId: "default" })]
    });
    expect(
      await runtimeGateway.getBlockDetail(f.init.project.id, "T-001#B-001", "default")
    ).toMatchObject({ status: "completed", latestRunId: "RUN-001" });
    expect(
      (await runtimeGateway.getPrompt(f.init.project.id, "default", "T-001#R-001")).markdown
    ).toContain(f.report.trim());
    const canonical = await resolveTaskCanvasWorkspace(f.root, "default");
    expect(canonical).toMatchObject({
      packageDir: f.init.workspace.packageDir,
      stateFile: f.init.workspace.stateFile,
      resultsDir: f.init.workspace.resultsDir
    });
    const reviewPath = join(f.home, "review.json");
    await writeFile(
      reviewPath,
      JSON.stringify({
        reviewBlockRef: "T-001#R-001",
        taskId: "T-001",
        verdict: "passed",
        content: "Migrated implementation history is intact."
      })
    );
    await submitReviewResult({
      projectRoot: canonical,
      ref: "T-001#R-001",
      resultPath: reviewPath
    });
    expect(await claimNext({ projectRoot: canonical })).toMatchObject({
      kind: "block",
      ref: "T-002#B-001",
      reason: "claimed"
    });
    const newReportPath = join(f.home, "post-migration.md");
    await writeFile(newReportPath, "Post-migration implementation.\n");
    expect(
      await submitBlockResult({
        projectRoot: canonical,
        ref: "T-002#B-001",
        reportPath: newReportPath
      })
    ).toMatchObject({ status: "completed", runId: "RUN-001" });
    expect(
      await readFile(
        join(canonical.resultsDir, "T-002/blocks/B-001/runs/RUN-001/report.md"),
        "utf8"
      )
    ).toBe("Post-migration implementation.\n");
    expect(await readFile(join(canonical.resultsDir, f.reportRelativePath), "utf8")).toBe(f.report);
    expect(
      await readFile(join(result.legacyBackupPaths.resultsDir, f.reportRelativePath), "utf8")
    ).toBe(f.report);
    if (residue) {
      expect(await readFile(rootStatePath, "utf8")).toBe(rootStateBefore);
      expect(
        await readFile(join(f.init.workspace.workspaceRoot, "results", "unrelated.txt"), "utf8")
      ).toBe("Root residue");
    }
  }, 20_000);
});
