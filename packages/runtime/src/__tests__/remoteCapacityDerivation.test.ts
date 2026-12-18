import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { readState } from "../state.js";
import {
  claimBlock,
  claimNext,
  createRemoteBlockRuntimePort,
  getExecutionStatus,
  submitBlockResult,
  submitFeedback,
  submitReviewResult
} from "../taskManager/index.js";
import { loadRuntime } from "../taskManager/runtimeContext.js";
import { createTestWorkspace, writeReport, writeReviewResult } from "./promptTestHelpers.js";
import { activeIdentity, claimIdentity } from "./remoteBlockTestHelpers.js";
import { completedPrefixChain } from "./stateDerivationFixture.js";

const remote = "T-004#B-001";
const first = "T-003#B-001";
const second = "T-002#B-001";

async function prepareBranches(maxConcurrent: number) {
  const { manifest } = completedPrefixChain(4, "reverse");
  manifest.edges = [
    { from: "T-002", to: "T-001", type: "depends_on" },
    { from: "T-003", to: "T-001", type: "depends_on" }
  ];
  manifest.execution.parallel.maxConcurrent = maxConcurrent;
  manifest.executors = {
    remoteFixture: {
      adapter: "agent",
      agent: "test-agent",
      runner: { transport: "acp", profileId: "test-acp" }
    }
  };
  manifest.nodes[0].blocks[0].executor = "remoteFixture";
  const { root: projectRoot, init } = await createTestWorkspace(manifest, {
    trustPackageExecutors: false
  });
  const ref = "T-001#B-001";
  await claimBlock({ projectRoot, ref });
  await submitBlockResult({
    projectRoot,
    ref,
    reportPath: await writeReport(projectRoot, "implementation.md")
  });
  const review = "T-001#R-001";
  await claimBlock({ projectRoot, ref: review });
  await submitReviewResult({
    projectRoot,
    ref: review,
    resultPath: await writeReviewResult(projectRoot, "needs_changes", "Revise")
  });
  expect(await claimNext({ projectRoot })).toMatchObject({
    kind: "feedback",
    feedbackId: "FE-001"
  });
  await submitFeedback({ projectRoot, reportPath: await writeReport(projectRoot, "feedback.md") });
  expect(await claimNext({ projectRoot })).toMatchObject({
    ref: review,
    reason: "feedback_resolved"
  });
  await submitReviewResult({
    projectRoot,
    ref: review,
    resultPath: await writeReviewResult(projectRoot, "passed", "Verified")
  });
  const port = createRemoteBlockRuntimePort({ projectRoot });
  const identity = activeIdentity(await port.inspect({ ref: remote }));
  await port.claim({ ref: remote, ...claimIdentity(identity) });
  await port.activate({ ref: remote, ...identity });
  return { projectRoot, stateFile: init.workspace.stateFile, port, identity };
}

describe("remote capacity after dependency and feedback reconciliation", () => {
  it.each([1, 2])("retains branch order and ownership with %i slots", async (slots) => {
    const { projectRoot, stateFile, port, identity } = await prepareBranches(slots);
    const batch = { projectRoot, parallel: true };
    const available = slots === 2 ? [first, second] : [];
    expect((await getExecutionStatus({ projectRoot })).nextClaimable).toEqual(available);
    if (slots === 2) {
      expect(await claimNext({ ...batch, dryRun: true })).toMatchObject({ refs: [first] });
      expect(await claimNext(batch)).toMatchObject({ refs: [first] });
    }

    const before = await readFile(stateFile);
    const occupied = slots === 2 ? [remote, first] : [remote];
    const { state, rawState } = await loadRuntime({ projectRoot });
    expect(state).toEqual(rawState);
    expect(state.currentRefs).toEqual(occupied);
    expect(state.tasks["T-001"]).toEqual({ status: "implemented", openFeedbackCount: 0 });
    expect(state.feedback["FE-001"]).toMatchObject({
      status: "resolved",
      latestSubmissionId: "FS-001"
    });
    expect(state.blocks[remote].remoteOwnership).toMatchObject({ phase: "active", ...identity });
    expect(state.blocks[second].status).toBe("ready");
    if (slots === 2) expect(state.blocks[first].submissionAttemptId).toBeTruthy();
    const full = { kind: "batch", reason: "at_capacity", refs: occupied };
    expect(await claimNext({ ...batch, dryRun: true })).toMatchObject(full);
    expect(await claimNext(batch)).toMatchObject(full);
    expect(await claimBlock({ projectRoot, ref: second })).toEqual(
      slots === 2
        ? {
            kind: "blocked",
            ref: first,
            reason: "A block is in progress outside the selected Auto Run scope."
          }
        : { kind: "none", reason: "no_claimable_blocks" }
    );
    expect(await claimBlock({ projectRoot, ref: second, dispatch: true })).toMatchObject({
      kind: "blocked",
      ref: second
    });
    expect(await readFile(stateFile)).toEqual(before);

    await port.fail({
      ref: remote,
      ...identity,
      failure: { code: "execution_cancelled", message: "Cancelled", retryable: false }
    });
    const next = slots === 2 ? second : first;
    expect(await claimNext(batch)).toMatchObject({ refs: [next] });
    const released = await readState(stateFile);
    expect(released.currentRefs).toEqual(slots === 2 ? [first, second] : [first]);
    expect(released.blocks[remote].remoteOperationReceipt).toMatchObject({
      outcome: "failed",
      ...identity
    });
    expect(released.blocks[next].submissionAttemptId).toBeTruthy();
    if (slots === 2) expect(released.blocks[first]).toEqual(state.blocks[first]);
  });
});
