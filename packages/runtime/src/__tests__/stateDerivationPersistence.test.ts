import { readFile, stat } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { runtimeStateSchema } from "../schema/runtimeState.js";
import { createEmptyState, ensureStateForManifest, readState, writeState } from "../state.js";
import { buildClaimReadiness } from "../taskManager/claimReadiness.js";
import { claimNext } from "../taskManager/claimScheduler.js";
import { getExecutionStatus } from "../taskManager/executionStatus.js";
import { loadRuntime, loadRuntimeReadonly } from "../taskManager/runtimeContext.js";
import { basicManifest, createTestWorkspace } from "./promptTestHelpers.js";
import { completedPrefixChain } from "./stateDerivationFixture.js";

async function snapshot(file: string) {
  const { ino, mtimeNs, ctimeNs } = await stat(file, { bigint: true });
  return { ino, mtimeNs, ctimeNs, content: await readFile(file, "utf8") };
}

describe("derived state loading and claim order", () => {
  it.each([
    { order: "forward", ready: ["T-002#B-001", "T-003#B-001", "T-005#R-001", "T-006#B-001"] },
    { order: "reverse", ready: ["T-006#B-001", "T-005#R-001", "T-003#B-001", "T-002#B-001"] },
    { order: "shuffle", ready: ["T-003#B-001", "T-006#B-001", "T-005#R-001", "T-002#B-001"] }
  ] as const)("keeps the $order diamond's declaration order across repair and claim", async ({
    order,
    ready
  }) => {
    const { manifest } = completedPrefixChain(6, order);
    manifest.edges = [
      { from: "T-004", to: "T-002", type: "depends_on" },
      { from: "T-004", to: "T-003", type: "depends_on" },
      { from: "T-002", to: "T-001", type: "depends_on" },
      { from: "T-003", to: "T-001", type: "depends_on" }
    ];
    const input = createEmptyState();
    input.blocks["T-001#B-001"] = { status: "completed", lastRunId: "RUN-001" };
    input.blocks["T-001#R-001"] = { status: "completed", completionReason: "passed" };
    input.blocks["T-004#B-001"] = { status: "ready", lastRunId: null };
    input.blocks["T-005#B-001"] = { status: "completed" };
    input.feedback.stale = {
      sourceReviewBlockRef: "T-404#R-001",
      status: "open",
      content: "Removed",
      latestSubmissionId: null
    };
    input.currentRefs = ["T-404#B-001"];
    input.currentFeedbackId = "stale";
    input.currentReviewBlockRef = "T-404#R-001";

    const { root, init } = await createTestWorkspace(manifest, { trustPackageExecutors: false });
    const options = { projectRoot: root };
    const file = init.workspace.stateFile;
    await writeState(file, input);
    const before = await snapshot(file);
    const context = await loadRuntimeReadonly(options);
    const { state } = context;
    expect(context.rawState).toEqual(input);
    expect(state.currentRefs).toEqual([]);
    expect(state.currentReviewBlockRef).toBeNull();
    expect(state.currentFeedbackId).toBeNull();
    expect(state.feedback).toEqual({});
    expect(state.tasks["T-001"].status).toBe("implemented");
    expect(state.tasks["T-004"].status).toBe("planned");
    expect(state.blocks["T-004#B-001"].status).toBe("planned");
    expect(Object.keys(state.tasks)).toEqual(manifest.nodes.map((node) => node.id));
    expect(Object.keys(state.blocks)).toEqual(context.graph.blockRefsInManifestOrder);
    expect(runtimeStateSchema.parse(state)).toEqual(state);
    const implementations = ready.filter((ref) => ref.endsWith("#B-001"));
    const batch = implementations.slice(0, 2);
    expect(buildClaimReadiness(context)).toMatchObject({
      nextClaimable: ready,
      nextParallelClaimable: implementations,
      parallelBatchRefs: batch
    });
    const status = await getExecutionStatus(options);
    expect(status.tasks.map((task) => task.taskId)).toEqual(Object.keys(state.tasks));
    expect(status.nextClaimable).toEqual(ready);
    expect(await claimNext({ ...options, dryRun: true })).toMatchObject({
      kind: "block",
      ref: "T-005#R-001"
    });
    expect(await snapshot(file)).toEqual(before);

    const repaired = await loadRuntime(options);
    expect(repaired.state).toEqual(state);
    expect(await readState(file)).toEqual(state);
    const written = await snapshot(file);
    expect(written.content).not.toBe(before.content);
    const reloaded = await loadRuntime(options);
    expect(reloaded.rawState).toEqual(state);
    expect(reloaded.state).toEqual(state);
    expect(await snapshot(file)).toEqual(written);

    expect(await claimNext({ ...options, parallel: true })).toMatchObject({
      kind: "batch",
      refs: batch
    });
    const claimed = await readState(file);
    expect(claimed.currentRefs).toEqual(batch);
    for (const ref of batch) {
      expect(claimed.blocks[ref].status).toBe("in_progress");
      expect(claimed.blocks[ref].submissionAttemptId).toBeTruthy();
    }
    expect(claimed.blocks["T-005#R-001"].status).toBe("ready");
    expect(claimed.blocks[implementations[2]].status).toBe("ready");
  });

  it("invalidates a previously ready tail when a middle review stops passing", async () => {
    const { manifest, state, ids } = completedPrefixChain(150, "reverse");
    const initial = ensureStateForManifest(manifest, state);
    expect(initial.tasks["T-150"].status).toBe("ready");
    initial.blocks["T-075#R-001"].completionReason = "max_cycles_reached";
    const { root, init } = await createTestWorkspace(manifest, { trustPackageExecutors: false });
    await writeState(init.workspace.stateFile, initial);
    const { state: blocked } = await loadRuntime({ projectRoot: root });
    expect(ids.map((id) => blocked.tasks[id].status)).toEqual([
      ...Array(74).fill("implemented"),
      "in_progress",
      ...Array(75).fill("planned")
    ]);
    expect(blocked.blocks["T-076#B-001"]).toEqual(initial.blocks["T-076#B-001"]);
    expect(blocked.blocks["T-150#B-001"].status).toBe("planned");
    expect(await readState(init.workspace.stateFile)).toEqual(blocked);
    const middle = manifest.nodes.find(({ id }) => id === "T-075");
    const review = middle?.blocks.find((block) => block.type === "review");
    if (!review) throw new Error("Missing middle review");
    review.review.required = false;
    const restored = ensureStateForManifest(manifest, blocked);
    expect(ids.map((id) => restored.tasks[id].status)).toEqual([
      ...Array(149).fill("implemented"),
      "ready"
    ]);
    expect(restored.blocks["T-150#B-001"].status).toBe("ready");
    expect(restored.blocks["T-075#R-001"].completionReason).toBe("max_cycles_reached");
  });

  it("prunes stale state on an empty graph and refuses to discard active remote ownership", async () => {
    const manifest = basicManifest();
    manifest.nodes = [];
    const { root, init } = await createTestWorkspace(manifest, { trustPackageExecutors: false });
    const options = { projectRoot: root };
    const file = init.workspace.stateFile;
    const input = createEmptyState();
    input.tasks["T-001"] = { status: "in_progress", openFeedbackCount: 0 };
    input.currentRefs = ["T-001#B-001"];
    input.blocks["T-001#B-001"] = {
      status: "in_progress",
      remoteOwnership: {
        phase: "preparing",
        operationId: "op-1",
        sourceRevision: "rev-1",
        graphFingerprint: "fp-1"
      }
    };
    await writeState(file, input);
    const before = await snapshot(file);
    const message = "Remote-owned block 'T-001#B-001' no longer exists in the manifest.";
    await expect(loadRuntimeReadonly(options)).rejects.toThrow(message);
    await expect(loadRuntime(options)).rejects.toThrow(message);
    expect(await snapshot(file)).toEqual(before);

    input.blocks["T-001#B-001"] = { status: "completed" };
    await writeState(file, input);
    expect((await loadRuntimeReadonly(options)).state).toEqual(createEmptyState());
    expect(await readState(file)).toEqual(input);
    expect((await loadRuntime(options)).state).toEqual(createEmptyState());
    expect(await readState(file)).toEqual(createEmptyState());
  });
});
