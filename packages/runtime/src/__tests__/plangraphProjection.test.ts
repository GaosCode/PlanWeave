import { utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildAgentClaimMarkdown,
  buildCanvasMapProjection,
  buildPlanGraphContentProjection,
  buildPlanGraphViewProjection,
  buildReviewProjection,
  buildStatisticsProjection,
  buildTodoProjection,
  createSqlitePlanGraphStore,
  loadPlanGraphPackage
} from "../plangraph/index.js";
import { loadPlanGraphPackageMetadata } from "../plangraph/packageRepository.js";
import { loadProjectTodoContext } from "../desktop/graph/todoModel.js";
import { buildResultsFileIndex } from "../desktop/graph/resultsFileIndex.js";
import { buildExecutionStatus } from "../taskManager/executionStatus.js";
import { claimBlock, renderPrompt } from "../taskManager/index.js";
import { loadRuntime } from "../taskManager/runtimeContext.js";
import { basicManifest, createTestWorkspace } from "./promptTestHelpers.js";

describe("PlanGraph projections", () => {
  it("builds todo and review projections from PlanGraph and runtime status", async () => {
    const { root } = await createTestWorkspace(
      basicManifest({ includeSecondTask: true, taskDependsOn: ["T-002"] })
    );
    const runtime = await loadRuntime({ projectRoot: root });
    const status = await buildExecutionStatus(runtime);
    const { graph } = await loadPlanGraphPackage(root);

    const todo = buildTodoProjection({
      graphVersion: graph.graphVersion,
      runtime,
      status,
      planGraph: graph
    });
    const review = buildReviewProjection({
      graphVersion: graph.graphVersion,
      runtime,
      status,
      planGraph: graph
    });

    expect(todo.graphVersion).toBe(graph.graphVersion);
    expect(todo.groups.ready.map((item) => item.ref)).toEqual(["T-002#B-001"]);
    expect(
      todo.groups.planned.find((item) => item.ref === "T-001#B-001")?.dependencyBlockers
    ).toEqual(["T-002"]);
    expect(review.graphVersion).toBe(graph.graphVersion);
    expect(review.items.map((item) => item.ref)).toEqual(["T-001#R-001", "T-002#R-001"]);
    expect(review.ready).toEqual([]);
  });

  it("builds statistics and canvas map projections with graph versions", async () => {
    const { root } = await createTestWorkspace();
    const todoContext = await loadProjectTodoContext(root);
    const defaultCanvas = todoContext.aggregation.canvasesById.get("default");
    if (!defaultCanvas) {
      throw new Error("Default canvas missing.");
    }
    const resultsByCanvas = new Map([
      ["default", await buildResultsFileIndex(defaultCanvas.workspace)]
    ]);
    const graphVersion = todoContext.snapshotsByCanvas.get("default")?.graphVersion;
    if (!graphVersion) {
      throw new Error("Default canvas graph version missing.");
    }

    const statistics = buildStatisticsProjection({
      graphVersion,
      context: todoContext,
      resultsByCanvas
    });
    const canvasMap = buildCanvasMapProjection({
      graphVersion,
      context: todoContext,
      projectId: todoContext.aggregation.loaded.workspace.id,
      projectTitle: "Projection test"
    });

    expect(statistics.graphVersion).toBe(graphVersion);
    expect(statistics.statistics).toMatchObject({
      taskTotal: 1,
      blockTotal: 2,
      estimatedRemainingBlocks: 2
    });
    expect(canvasMap.graphVersion).toBe(graphVersion);
    expect(canvasMap.viewModel.canvases.map((canvas) => canvas.canvasId)).toEqual(["default"]);
    expect(canvasMap.viewModel.health.canvases.map((canvas) => canvas.canvasId)).toEqual([
      "default"
    ]);
  });

  it("projects an in-progress task as an in-progress canvas", async () => {
    const { root } = await createTestWorkspace();
    await claimBlock({ projectRoot: root, ref: "T-001#B-001" });
    const todoContext = await loadProjectTodoContext(root);
    const graphVersion = todoContext.snapshotsByCanvas.get("default")?.graphVersion;
    if (!graphVersion) {
      throw new Error("Default canvas graph version missing.");
    }

    const canvasMap = buildCanvasMapProjection({
      graphVersion,
      context: todoContext,
      projectId: todoContext.aggregation.loaded.workspace.id,
      projectTitle: "Projection test"
    });

    expect(canvasMap.viewModel.canvases[0]).toMatchObject({ status: "in_progress" });
  });

  it("keeps open review feedback in progress instead of projecting an exception", async () => {
    const { root } = await createTestWorkspace();
    const runtime = await loadRuntime({ projectRoot: root });
    const taskState = runtime.state.tasks["T-001"];
    const reviewState = runtime.state.blocks["T-001#R-001"];
    if (!(taskState && reviewState)) {
      throw new Error("Expected task and review state fixtures.");
    }
    taskState.status = "in_progress";
    taskState.openFeedbackCount = 1;
    reviewState.status = "in_progress";
    const status = await buildExecutionStatus(runtime);
    const { graph } = await loadPlanGraphPackage(root);

    const projection = buildPlanGraphViewProjection({ graph, runtime, status });
    const task = projection.tasks.find((item) => item.taskId === "T-001");

    expect(task).toMatchObject({ status: "in_progress", exceptions: [] });
  });

  it("keeps block order and preview fields in content and execution projections", async () => {
    const manifest = basicManifest({ includeSecondTask: true });
    const node = manifest.nodes[0]!;
    const template = node.blocks[0]!;
    const ids = ["B-090", "B-010", "B-080", "B-020", "B-070", "B-030"];
    node.blocks = ids.map((id) => ({ ...template, id, title: id }));
    const { root } = await createTestWorkspace(manifest);
    const runtime = await loadRuntime({ projectRoot: root });
    const status = await buildExecutionStatus(runtime);
    const { graph } = await loadPlanGraphPackage(root);
    const task = graph.tasks.get(node.id)!;
    const refs = ids.map((id) => `${node.id}#${id}`);
    const [first, second, third, fourth, fifth, sixth] = refs;
    const affected = status.blocks.find((block) => block.ref === third)!;
    affected.status = "blocked";
    affected.reason = "waiting";
    const verify = (ordered: string[], visible = ordered) => {
      for (const [projection, planned] of [
        [buildPlanGraphContentProjection({ graph, runtime }), true],
        [buildPlanGraphViewProjection({ graph, runtime, status }), false]
      ] as const) {
        const row = projection.tasks.find((item) => item.taskId === node.id)!;
        expect(row.blocks.map((block) => block.ref)).toEqual(visible);
        expect(row.blockPreview).toEqual(row.blocks.slice(0, 4));
        expect(row.hiddenBlockRefs).toEqual(ordered.slice(4));
        expect(row.overflowBlockCount).toBe(ordered.length - 4);
        expect(row.blocks.find((block) => block.ref === third)).toMatchObject({
          blockId: ids[2],
          title: ids[2],
          status: planned ? "planned" : "blocked",
          exceptionReason: planned ? null : "waiting"
        });
        expect(row.exceptions).toEqual(
          planned ? [] : [{ ref: third, source: "blocked", reason: "waiting" }]
        );
      }
    };
    verify(refs);
    graph.blocks.get(sixth)!.dependsOn = [first];
    verify(refs);
    graph.blocks.get(sixth)!.dependsOn = [];
    graph.blocks.get(first)!.dependsOn = [fifth, fifth];
    verify([second, third, fourth, fifth, first, sixth]);
    graph.blocks.get(second)!.dependsOn = [first];
    verify([third, fourth, fifth, first, second, sixth]);
    graph.blocks.get(second)!.dependsOn = [];
    graph.blocks.get(fifth)!.dependsOn = [first];
    verify(refs);
    graph.blocks.get(fifth)!.dependsOn = [];
    graph.blocks.get(first)!.dependsOn = ["T-001#missing"];
    verify(refs);
    graph.blocks.get(first)!.dependsOn = ["T-002#B-001"];
    verify(refs);
    graph.blocks.get(first)!.dependsOn = [];
    task.blockRefs = [first, second, first, third, fourth, fifth, sixth];
    verify(task.blockRefs);
    graph.blocks.get(first)!.dependsOn = [fifth];
    verify(task.blockRefs);
    graph.blocks.get(first)!.dependsOn = [];
    task.blockRefs = ["T-001#missing", ...refs];
    verify(task.blockRefs, refs);
  });

  it.each([
    false,
    true
  ])("bounds dependency reads for an ordered projection (one edge: %s)", async (oneEdge) => {
    const { root } = await createTestWorkspace();
    const runtime = await loadRuntime({ projectRoot: root });
    const { graph } = await loadPlanGraphPackage(root);
    const task = graph.tasks.get("T-001")!;
    const template = graph.blocks.get("T-001#B-001")!;
    task.blockRefs = Array.from({ length: 1000 }, (_, i) => `T-001#B-${1000 - i}`);
    let reads = 0;
    for (const ref of task.blockRefs) {
      const dependencies = oneEdge && ref === task.blockRefs.at(-1) ? [task.blockRefs[0]!] : [];
      graph.blocks.set(ref, {
        ...template,
        ref,
        get dependsOn() {
          reads += 1;
          return dependencies;
        }
      });
    }
    const projection = buildPlanGraphContentProjection({ graph, runtime });
    expect(projection.tasks[0]!.blocks.map((block) => block.ref)).toEqual(task.blockRefs);
    if (oneEdge) expect(reads).toBeLessThanOrEqual(2 * task.blockRefs.length);
    else expect(reads).toBe(task.blockRefs.length);
  });

  it("bounds block lookups when a reversed dependency leaves a wide ready queue", async () => {
    const { root } = await createTestWorkspace();
    const runtime = await loadRuntime({ projectRoot: root });
    const { graph } = await loadPlanGraphPackage(root);
    const task = graph.tasks.get("T-001")!;
    const template = graph.blocks.get("T-001#B-001")!;
    const refs = Array.from({ length: 256 }, (_, i) => `T-001#B-${i}`);
    task.blockRefs = refs;
    for (const ref of refs) {
      graph.blocks.set(ref, { ...template, ref, dependsOn: ref === refs[0] ? [refs.at(-1)!] : [] });
    }
    const get = Map.prototype.get;
    let lookups = 0;
    let projection: ReturnType<typeof buildPlanGraphContentProjection>;
    try {
      Map.prototype.get = function (key) {
        lookups++;
        return get.call(this, key);
      };
      projection = buildPlanGraphContentProjection({ graph, runtime });
    } finally {
      Map.prototype.get = get;
    }
    expect(projection.tasks[0]!.blocks.map((block) => block.ref)).toEqual([
      ...refs.slice(1),
      refs[0]
    ]);
    expect(lookups).toBeLessThan(8 * refs.length * Math.log2(refs.length));
  });

  describe("execution status lookup", () => {
    it("preserves graph order and first matches across reversed, duplicate and remote records", async () => {
      const { root } = await createTestWorkspace(
        basicManifest({ includeSecondTask: true, taskDependsOn: ["T-002"] })
      );
      const runtime = await loadRuntime({ projectRoot: root });
      const status = await buildExecutionStatus(runtime);
      const { graph } = await loadPlanGraphPackage(root);
      const stopped = {
        identity: { operationId: "op-stopped" },
        controlPlane: "owner",
        phase: "terminal",
        status: "stopped",
        actionRequired: false,
        source: { revision: "revision-1", graphFingerprint: "fp-1" },
        dispatchAttempt: { dispatchId: "dispatch-1", executionAttemptId: "attempt-1" }
      } as const;
      status.tasks.reverse();
      const firstTask = status.tasks.find((item) => item.taskId === "T-001")!;
      firstTask.status = "in_progress";
      status.tasks.push({ ...firstTask, status: "implemented" });
      status.blocks.reverse();
      for (const block of status.blocks.filter((item) => item.blockId === "B-001")) {
        block.status = "blocked";
        block.reason = "waiting for " + block.taskId;
        if (block.taskId === "T-002") block.remoteExecution = stopped;
        status.blocks.push({ ...block, status: "completed", reason: null, remoteExecution: null });
      }
      const input = { graph, runtime, taskPromptMarkdownById: new Map([["T-001", "# first"]]) };
      const projection = buildPlanGraphViewProjection({ ...input, status });
      expect(projection.tasks.map((task) => task.taskId)).toEqual(["T-001", "T-002"]);
      expect(projection.tasks[0]).toMatchObject({
        status: "in_progress",
        promptMarkdown: "# first",
        exceptions: [{ ref: "T-001#B-001", source: "blocked", reason: "waiting for T-001" }]
      });
      expect(projection.tasks[0]!.blocks[0]).toMatchObject({
        ref: "T-001#B-001",
        status: "blocked",
        exceptionReason: "waiting for T-001",
        remoteExecution: null
      });
      expect(projection.tasks[1]!.blocks[0]).toMatchObject({
        ref: "T-002#B-001",
        status: "blocked",
        exceptionReason: "waiting for T-002",
        remoteExecution: stopped
      });
      expect(projection.tasks[1]!.exceptions).toEqual([]);
      const content = buildPlanGraphContentProjection(input);
      expect(content.tasks.map((task) => task.status)).toEqual(["planned", "planned"]);
      for (const task of content.tasks) {
        expect(task.exceptions).toEqual([]);
        for (const block of task.blocks) {
          expect(block).toMatchObject({
            status: "planned",
            remoteExecution: null,
            exceptionReason: null
          });
        }
      }
      expect(() =>
        buildPlanGraphViewProjection({ ...input, status: { ...status, tasks: [] } })
      ).toThrow(
        "Internal runtime invariant violated: missing task status for 'T-001' in execution status."
      );
      expect(() =>
        buildPlanGraphViewProjection({ ...input, status: { ...status, blocks: [] } })
      ).toThrow(
        "Internal runtime invariant violated: missing block status for 'T-001#B-001' in execution status."
      );
      status.tasks[status.tasks.indexOf(firstTask)] = { ...firstTask, status: "ready" };
      expect(buildPlanGraphViewProjection({ ...input, status }).tasks[0]!.status).toBe("ready");
    });

    it.each([100, 1000])("bounds state identifier reads for %i one-block tasks", async (size) => {
      const { root } = await createTestWorkspace();
      const runtime = await loadRuntime({ projectRoot: root });
      const status = await buildExecutionStatus(runtime);
      const { graph } = await loadPlanGraphPackage(root);
      const templateTask = graph.tasks.get("T-001")!;
      const templateBlock = graph.blocks.get("T-001#B-001")!;
      const taskState = status.tasks[0]!;
      const blockState = status.blocks.find((item) => item.ref === templateBlock.ref)!;
      graph.tasks.clear();
      graph.blocks.clear();
      status.tasks = [];
      status.blocks = [];
      let taskReads = 0;
      let blockReads = 0;
      for (let i = 1; i <= size; i++) {
        const taskId = "T-" + String(i).padStart(4, "0");
        const ref = taskId + "#B-001";
        graph.tasks.set(taskId, { ...templateTask, taskId, blockRefs: [ref] });
        graph.blocks.set(ref, { ...templateBlock, ref, taskId });
        status.tasks.push({
          ...taskState,
          get taskId() {
            taskReads++;
            return taskId;
          }
        });
        status.blocks.push({
          ...blockState,
          taskId,
          get ref() {
            blockReads++;
            return ref;
          }
        });
      }
      status.tasks.reverse();
      status.blocks.reverse();
      const projection = buildPlanGraphViewProjection({ graph, runtime, status });
      expect(projection.tasks).toHaveLength(size);
      expect(projection.tasks.at(-1)!.blocks[0]!.ref).toBe(status.blocks[0]!.taskId + "#B-001");
      expect(taskReads).toBeGreaterThan(0);
      expect(blockReads).toBeGreaterThan(0);
      expect(taskReads).toBeLessThanOrEqual(2 * size);
      expect(blockReads).toBeLessThanOrEqual(2 * size);
    });
  });

  it("stores projection version metadata and invalidates it on index rebuild", async () => {
    const { root } = await createTestWorkspace();
    const { graph } = await loadPlanGraphPackage(root);
    const store = await createSqlitePlanGraphStore({ projectRoot: root });

    await store.rebuild();
    await store.setProjectionVersion({
      projectionName: "todo",
      graphVersion: graph.graphVersion,
      projectionVersion: "todo/v1",
      cacheKey: `todo:${graph.graphVersion}`,
      updatedAt: "2026-01-01T00:00:00.000Z"
    });

    await expect(
      store.getProjectionVersion("todo", `todo:${graph.graphVersion}`)
    ).resolves.toMatchObject({
      projectionName: "todo",
      graphVersion: graph.graphVersion,
      projectionVersion: "todo/v1",
      cacheKey: `todo:${graph.graphVersion}`
    });

    await store.rebuild();
    await expect(
      store.getProjectionVersion("todo", `todo:${graph.graphVersion}`)
    ).resolves.toBeNull();
  });

  it("invalidates projection version metadata on changed package paths", async () => {
    const { root } = await createTestWorkspace();
    const { graph } = await loadPlanGraphPackage(root);
    const store = await createSqlitePlanGraphStore({ projectRoot: root });

    await store.rebuild();
    await store.setProjectionVersion({
      projectionName: "todo",
      graphVersion: graph.graphVersion,
      projectionVersion: "todo/v1",
      cacheKey: `todo:${graph.graphVersion}`,
      updatedAt: "2026-01-01T00:00:00.000Z"
    });
    await store.indexChangedPaths(["nodes/T-001/prompt.md"]);

    await expect(
      store.getProjectionVersion("todo", `todo:${graph.graphVersion}`)
    ).resolves.toBeNull();
  });

  it("changes metadata graphVersion for same-size restored-mtime prompt edits", async () => {
    const { root, init } = await createTestWorkspace();
    const promptPath = join(init.workspace.packageDir, "nodes", "T-001", "prompt.md");
    const fixedTime = new Date(10_000);

    await writeFile(promptPath, "metadata prompt body alpha\n", "utf8");
    await utimes(promptPath, fixedTime, fixedTime);
    const before = await loadPlanGraphPackageMetadata(root);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await writeFile(promptPath, "metadata prompt body bravo\n", "utf8");
    await utimes(promptPath, fixedTime, fixedTime);
    const after = await loadPlanGraphPackageMetadata(root);

    expect(after.graph.graphVersion).not.toBe(before.graph.graphVersion);
  });

  it("builds agent claim markdown and includes it in rendered prompts", async () => {
    const { root } = await createTestWorkspace();
    const runtime = await loadRuntime({ projectRoot: root });
    const status = await buildExecutionStatus(runtime);
    const { graph } = await loadPlanGraphPackage(root);

    const markdown = buildAgentClaimMarkdown({
      graph,
      ref: "T-001#R-001",
      status
    });
    const renderedPrompt = await renderPrompt({ projectRoot: root, ref: "T-001#R-001" });

    expect(markdown).toContain(`PlanGraph version: ${graph.graphVersion}`);
    expect(markdown).toContain("Current claim: T-001#R-001 (review)");
    expect(markdown).toContain("T-001#B-001 [implementation] Implement task");
    expect(renderedPrompt).toContain("## PlanGraph Claim Context");
    expect(renderedPrompt).toContain("Current claim: T-001#R-001 (review)");
  });
});
