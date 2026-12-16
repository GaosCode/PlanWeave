import { EventEmitter, once } from "node:events";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readState } from "../state.js";
import * as boundary from "../taskManager/executionStateBoundary.js";
import {
  claimBlock,
  claimNext,
  claimTask,
  createRemoteBlockRuntimePort,
  explainBlock,
  getCurrentWork,
  getExecutionStatus,
  submitBlockResult,
  submitFeedback,
  submitReviewResult
} from "../taskManager/index.js";
import { runContractAutoRunStep } from "./autoRunTestBuilders.js";
import { createTestWorkspace, writeReport, writeReviewResult } from "./promptTestHelpers.js";
import {
  activeIdentity,
  claimIdentity,
  remoteManifest,
  reportInput
} from "./remoteBlockTestHelpers.js";
import { snapshotDirectory } from "./support/snapshotDirectory.js";

const implementation = "T-001#B-001";
const review = "T-001#R-001";
const peer = "T-002#B-001";
const next = "T-003#B-001";

async function occupy(ref: string, maxConcurrent: number, phase: "preparing" | "active") {
  const manifest = remoteManifest({ parallel: true, upstreamTask: true });
  manifest.edges = [];
  manifest.execution.parallel.maxConcurrent = maxConcurrent;
  const task = manifest.nodes[1];
  if (task.type !== "task") throw new Error("Expected a task fixture.");
  manifest.nodes.push({
    ...task,
    id: "T-003",
    prompt: "nodes/T-003/prompt.md",
    blocks: [{ ...task.blocks[0], prompt: "nodes/T-003/blocks/B-001.prompt.md" }]
  });
  const { root: projectRoot, init } = await createTestWorkspace(manifest);
  if (ref === review) {
    await claimBlock({ projectRoot, ref: implementation });
    await submitBlockResult({
      projectRoot,
      ref: implementation,
      reportPath: await writeReport(projectRoot, "implementation.md")
    });
  }
  const port = createRemoteBlockRuntimePort({ projectRoot });
  const identity = activeIdentity(await port.inspect({ ref }));
  await port.claim({ ref, ...claimIdentity(identity) });
  if (phase === "active") await port.activate({ ref, ...identity });
  const complete = (verdict: "passed" | "needs_changes" = "passed") =>
    port.complete({
      ref,
      ...identity,
      ...reportInput(
        Buffer.from(
          ref === review
            ? JSON.stringify({ reviewBlockRef: ref, taskId: "T-001", verdict, content: "Checked" })
            : "Implementation complete\n"
        )
      )
    });
  return { projectRoot, port, identity, complete, ...init.workspace };
}

describe("remote slot admission across execution entry points", () => {
  it.each([
    [implementation, "preparing"],
    [implementation, "active"],
    [review, "preparing"],
    [review, "active"]
  ] as const)("never hands off work locally while %s is %s in the only slot", async (ref, phase) => {
    const { projectRoot, stateFile, resultsDir, port, identity } = await occupy(ref, 1, phase);
    const state = await readFile(stateFile);
    const results = await snapshotDirectory(resultsDir);
    const none = { kind: "none", reason: "no_claimable_blocks" };
    const full = { kind: "batch", reason: "at_capacity", refs: [ref] };
    const scope = { kind: "task" as const, taskId: "T-002" };
    expect(await getCurrentWork({ projectRoot })).toMatchObject({ currentRefs: [ref], items: [] });
    expect(await explainBlock({ projectRoot, ref: peer })).toMatchObject({
      ready: false,
      dispatchable: false,
      statusReason: "All execution slots are occupied.",
      recommendedCommand: null,
      dispatchCommand: null
    });
    expect(await claimNext({ projectRoot, dryRun: true, scope })).toEqual(none);
    expect(await claimNext({ projectRoot, dryRun: true, parallel: true, scope })).toMatchObject(
      full
    );
    expect(await readFile(stateFile)).toEqual(state);
    expect(await snapshotDirectory(resultsDir)).toEqual(results);
    expect(await claimNext({ projectRoot })).toEqual(none);
    expect(await claimTask({ projectRoot, taskId: scope.taskId })).toEqual(none);
    expect(await claimBlock({ projectRoot, ref: peer })).toEqual(none);
    expect(await claimBlock({ projectRoot, ref: peer, dispatch: true })).toMatchObject({
      kind: "blocked",
      ref: peer
    });
    await expect(port.inspect({ ref: peer })).rejects.toMatchObject({
      code: "remote_block_not_dispatchable"
    });
    const forbidden = vi.fn(async () => {
      throw new Error("A full canvas must not dispatch local work.");
    });
    const executor = { runBlock: forbidden, runFeedback: forbidden };
    expect(await runContractAutoRunStep({ projectRoot, executor })).toEqual({
      kind: "idle",
      claim: none
    });
    expect(
      await runContractAutoRunStep({ projectRoot, executor, parallel: true, scope })
    ).toMatchObject({
      kind: "idle",
      claim: full
    });
    expect(forbidden).not.toHaveBeenCalled();
    expect(await port.claim({ ref, ...claimIdentity(identity) })).toMatchObject({
      status: "in_progress",
      ownership: { phase, operationId: identity.operationId }
    });
    await expect(
      port.claim({ ref, ...claimIdentity(identity), operationId: "other" })
    ).rejects.toMatchObject({
      code: "remote_ownership_operation_conflict"
    });
    expect(await readFile(stateFile)).toEqual(state);
    expect(await snapshotDirectory(resultsDir)).toEqual(results);
  });

  it.each([
    [implementation, "remote"],
    [implementation, "local"],
    [review, "remote"],
    [review, "local"]
  ] as const)("keeps both owners until %s and its peer finish, %s first", async (ref, first) => {
    const { projectRoot, stateFile, resultsDir, port, identity, complete } = await occupy(
      ref,
      2,
      "active"
    );
    const inspected = activeIdentity(await port.inspect({ ref: next }));
    expect(await claimNext({ projectRoot, parallel: true, dryRun: true })).toMatchObject({
      kind: "batch",
      refs: [peer]
    });
    const claim = await claimNext({ projectRoot });
    if (claim.kind !== "block" || !claim.submissionAttemptId)
      throw new Error("Missing local claim identity.");
    expect(claim).toMatchObject({ ref: peer, reason: "claimed" });
    const submissionAttemptId = claim.submissionAttemptId;
    const pointer = ref === review ? review : null;
    const before = await readFile(stateFile);
    const results = await snapshotDirectory(resultsDir);
    expect(await claimNext({ projectRoot })).toEqual({ ...claim, reason: "current" });
    expect(await claimNext({ projectRoot, parallel: true, dryRun: true })).toMatchObject({
      kind: "batch",
      refs: [ref, peer],
      reason: "at_capacity"
    });
    expect(await claimBlock({ projectRoot, ref: peer, dispatch: true })).toMatchObject({
      kind: "blocked"
    });
    await expect(
      port.claim({ ref: next, ...claimIdentity(inspected), operationId: "next" })
    ).rejects.toMatchObject({
      code: "remote_block_not_dispatchable"
    });
    const reportPath = await writeReport(projectRoot, "peer.md");
    await expect(
      submitBlockResult({ projectRoot, ref: peer, reportPath, submissionAttemptId: "wrong" })
    ).rejects.toThrow("attempt conflicts");
    expect(await readFile(stateFile)).toEqual(before);
    expect(await snapshotDirectory(resultsDir)).toEqual(results);
    expect(await readState(stateFile)).toMatchObject({
      currentRefs: [ref, peer],
      currentReviewBlockRef: pointer,
      blocks: { [ref]: { remoteOwnership: identity }, [peer]: { submissionAttemptId } }
    });
    const finishLocal = () =>
      submitBlockResult({ projectRoot, ref: peer, reportPath, submissionAttemptId });
    const remaining = first === "remote" ? peer : ref;
    if (first === "remote") await complete();
    else await finishLocal();
    expect(await readState(stateFile)).toMatchObject({
      currentRefs: [remaining],
      currentReviewBlockRef: first === "remote" ? null : pointer,
      blocks: {
        [ref]:
          first === "remote"
            ? {
                remoteOperationReceipt: { operationId: identity.operationId, outcome: "completed" }
              }
            : { remoteOwnership: identity },
        [peer]: { submissionAttemptId, status: first === "remote" ? "in_progress" : "completed" }
      }
    });
    expect(await claimBlock({ projectRoot, ref: next, dispatch: true })).toMatchObject({
      kind: "block",
      ref: next,
      reason: "dispatched"
    });
    expect((await readState(stateFile)).currentRefs).toEqual([remaining, next]);
    if (first === "remote") await finishLocal();
    else await complete();
    expect(await readState(stateFile)).toMatchObject({
      currentRefs: [next],
      currentReviewBlockRef: null,
      blocks: {
        [ref]: {
          status: "completed",
          remoteOperationReceipt: { operationId: identity.operationId, outcome: "completed" }
        },
        [peer]: { status: "completed", submissionAttemptId }
      }
    });
  });

  it("retains the review slot through feedback and resumption alongside a local implementation", async () => {
    const { projectRoot, stateFile, complete } = await occupy(review, 2, "active");
    const local = await claimBlock({ projectRoot, ref: peer });
    expect(local).toMatchObject({
      kind: "block",
      ref: peer,
      submissionAttemptId: expect.any(String)
    });
    await complete("needs_changes");
    const feedback = await claimNext({ projectRoot });
    expect(feedback).toMatchObject({ kind: "feedback", sourceReviewBlockRef: review });
    expect(await readState(stateFile)).toMatchObject({
      currentRefs: [peer],
      currentReviewBlockRef: review
    });
    expect(await claimBlock({ projectRoot, ref: next, dispatch: true })).toMatchObject({
      kind: "blocked"
    });
    expect((await getExecutionStatus({ projectRoot })).nextParallelDispatchable).toEqual([]);
    await submitFeedback({
      projectRoot,
      reportPath: await writeReport(projectRoot, "feedback.md")
    });
    expect(await claimNext({ projectRoot })).toMatchObject({
      kind: "block",
      ref: review,
      reason: "feedback_resolved"
    });
    expect(await readState(stateFile)).toMatchObject({
      currentRefs: [peer, review],
      currentReviewBlockRef: review
    });
    await submitReviewResult({
      projectRoot,
      ref: review,
      resultPath: await writeReviewResult(projectRoot, "passed", "Accepted")
    });
    expect(await claimNext({ projectRoot })).toEqual({ ...local, reason: "current" });
    expect(await readState(stateFile)).toMatchObject({
      currentRefs: [peer],
      currentReviewBlockRef: null
    });
  });

  it("admits one executor when two parallel steps compete for the last slot", async () => {
    const { projectRoot, stateFile, resultsDir } = await occupy(implementation, 2, "active");
    const gate = new EventEmitter();
    const queued = once(gate, "queued", { signal: AbortSignal.timeout(5000) });
    const claimed = once(gate, "claimed", { signal: AbortSignal.timeout(5000) });
    const reads: string[][] = [];
    const writes: string[][] = [];
    let arrivals = 0;
    const lock = boundary.withExecutionStateLock;
    const observe = vi
      .spyOn(boundary, "withExecutionStateLock")
      .mockImplementation((options, workspace, action) => {
        if (++arrivals > 2) return lock(options, workspace, action);
        const contender = lock(options, workspace, async () => {
          await queued;
          reads.push((await readState(stateFile)).currentRefs);
          const result = await action();
          writes.push((await readState(stateFile)).currentRefs);
          if (writes.length === 2) gate.emit("claimed");
          return result;
        });
        if (arrivals === 2) gate.emit("queued");
        return contender;
      });
    const calls: string[] = [];
    const step = () =>
      runContractAutoRunStep({
        projectRoot,
        parallel: true,
        executor: {
          async runBlock({ claim }) {
            calls.push(claim.ref);
            await claimed;
            return { kind: "block", reportPath: await writeReport(projectRoot, "winner.md") };
          },
          async runFeedback() {
            throw new Error("Unexpected feedback");
          }
        }
      });
    try {
      const steps = await Promise.all([step(), step()]);
      expect(reads).toEqual([[implementation], [implementation, peer]]);
      expect(writes).toEqual([
        [implementation, peer],
        [implementation, peer]
      ]);
      expect(steps).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "idle",
            claim: expect.objectContaining({ reason: "at_capacity", refs: [implementation, peer] })
          }),
          expect.objectContaining({
            kind: "batch_submitted",
            claim: expect.objectContaining({ refs: [peer] })
          })
        ])
      );
      expect(calls).toEqual([peer]);
      const state = await readState(stateFile);
      expect(state.currentRefs).toEqual([implementation]);
      expect(state.blocks[peer]).toMatchObject({
        status: "completed",
        submissionAttemptId: expect.any(String)
      });
      expect(state.blocks[next].submissionAttemptId).toBeUndefined();
      expect(
        await readFile(
          join(resultsDir, "T-002", "blocks", "B-001", "runs", "RUN-001", "report.md"),
          "utf8"
        )
      ).toBe("report\n");
    } finally {
      observe.mockRestore();
    }
  });
});
