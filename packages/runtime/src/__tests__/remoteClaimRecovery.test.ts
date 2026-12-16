import { EventEmitter, once } from "node:events";
import { appendFile, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  getBlockDetail,
  getGraphViewModel,
  getTaskWorkspace,
  taskWorkspaceInputSchema
} from "../desktop/index.js";
import { readState, writeState } from "../state.js";
import {
  claimBlock,
  claimNext,
  createRemoteBlockRuntimePort,
  getExecutionStatus,
  markBlockDiverged,
  releaseInProgressBlock,
  remoteBlockActiveIdentitySchema,
  runDoctor,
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

async function fixture(ref: string, maxConcurrent = 1) {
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
  const { stateFile, resultsDir } = init.workspace;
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
  const start = async () => {
    await port.claim({ ref, ...claimIdentity(identity) });
    await port.activate({ ref, ...identity });
  };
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
  const snapshot = async () => {
    const { ino, mtimeMs } = await stat(stateFile);
    return {
      ino,
      mtimeMs,
      state: await readFile(stateFile),
      results: await snapshotDirectory(resultsDir)
    };
  };
  return { projectRoot, port, identity, start, complete, snapshot, ...init.workspace };
}

async function claimedFeedback() {
  const test = await fixture(review);
  await test.start();
  await test.complete("needs_changes");
  const { projectRoot } = test;
  expect(await claimNext({ projectRoot })).toMatchObject({
    kind: "feedback",
    sourceReviewBlockRef: review
  });
  const reportPath = await writeReport(projectRoot, "feedback.md");
  return { ...test, submit: () => submitFeedback({ projectRoot, reportPath }) };
}

describe("remote claim recovery boundaries", () => {
  it.each([
    "interrupted",
    "running"
  ])("keeps a historical %s operation readable without admitting work", async (phase) => {
    const ref = implementation;
    const { projectRoot, stateFile, port, identity, start, complete, snapshot } = await fixture(
      ref,
      2
    );
    await start();
    const candidate = activeIdentity(await port.inspect({ ref: peer }));
    if (phase === "interrupted") {
      await port.markInterrupted({
        ref,
        ...identity,
        interruption: { reason: "transport_lost", resumable: true }
      });
    }
    await writeState(stateFile, {
      ...(await readState(stateFile)),
      currentRefs: phase === "interrupted" ? [ref] : []
    });
    const before = await snapshot();
    const conflict = { code: "remote_ownership_status_conflict" };
    const status = await getExecutionStatus({ projectRoot });
    expect(status.warnings).toContainEqual(expect.objectContaining(conflict));
    expect(status.nextClaimable).toEqual([]);
    expect(status.nextParallelDispatchable).toEqual([]);
    expect(status.claimHints.some((hint) => hint.dispatchable || hint.ready)).toBe(false);
    expect((await runDoctor({ projectRoot })).issues).toContainEqual(
      expect.objectContaining(conflict)
    );
    const graph = await getGraphViewModel(projectRoot);
    expect(graph.tasks.map((task) => task.taskId)).toContain("T-001");
    expect((await getBlockDetail(projectRoot, peer)).remoteDispatchable).toBe(false);
    expect((await getBlockDetail(projectRoot, ref)).exceptionReason).toContain(
      "inconsistent current work references"
    );
    const workspace = await getTaskWorkspace(
      taskWorkspaceInputSchema.parse({ projectRoot, canvasId: "default", taskId: "T-001" })
    );
    expect(workspace.blocks[0].remoteExecution).toBeTruthy();
    await port.reconcile({ ref, operationId: identity.operationId });
    for (const dryRun of [true, false]) {
      await expect(claimNext({ projectRoot, dryRun })).rejects.toMatchObject(conflict);
    }
    await expect(claimBlock({ projectRoot, ref: peer, dispatch: true })).rejects.toMatchObject(
      conflict
    );
    await expect(port.inspect({ ref: peer })).rejects.toMatchObject(conflict);
    await expect(
      port.claim({ ref: peer, ...claimIdentity(candidate), operationId: "peer" })
    ).rejects.toMatchObject(conflict);
    const wrong = remoteBlockActiveIdentitySchema
      .required()
      .parse({ ...identity, executionAttemptId: "wrong" });
    await expect(
      port.complete({ ref, ...wrong, ...reportInput(Buffer.from("wrong")) })
    ).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
    await complete();
    expect((await readState(stateFile)).blocks[ref]).toMatchObject({
      status: "completed",
      remoteOperationReceipt: { operationId: identity.operationId, outcome: "completed" }
    });
    expect((await getExecutionStatus({ projectRoot })).nextParallelDispatchable).toContain(peer);
  });

  it.each([
    [implementation, "passed"],
    [review, "passed"],
    [review, "needs_changes"]
  ] as const)("rechecks the source before direct completion of %s with %s", async (ref, verdict) => {
    const { projectRoot, stateFile, resultsDir, packageDir, start, complete, identity } =
      await fixture(ref, 2);
    await start();
    await claimBlock({ projectRoot, ref: peer, dispatch: true });
    const before = await readState(stateFile);
    expect(before.blocks[peer].submissionAttemptId).toEqual(expect.any(String));
    const results = await snapshotDirectory(resultsDir);
    await appendFile(
      join(packageDir, "nodes/T-001/blocks", `${ref.split("#")[1]}.prompt.md`),
      "\nChanged\n"
    );
    await expect(complete(verdict)).rejects.toMatchObject({ code: "remote_block_source_changed" });
    const after = await readState(stateFile);
    expect(after.currentRefs).toEqual([peer]);
    expect(after.currentReviewBlockRef).toBeNull();
    expect(after.blocks[ref]).toMatchObject({ status: "diverged", remoteOwnership: identity });
    expect(after.blocks[peer]).toEqual(before.blocks[peer]);
    expect(after.feedback).toEqual(before.feedback);
    expect(await snapshotDirectory(resultsDir)).toEqual(results);
    expect(await claimBlock({ projectRoot, ref: next, dispatch: true })).toMatchObject({
      kind: "block",
      ref: next
    });
    expect((await readState(stateFile)).currentRefs).toEqual([peer, next]);
  });

  it("honors the completed remote review receipt after a later prompt change", async () => {
    const { start, complete, stateFile, resultsDir, packageDir } = await fixture(review);
    await start();
    const accepted = await complete();
    const state = await readState(stateFile);
    const results = await snapshotDirectory(resultsDir);
    await appendFile(join(packageDir, "nodes/T-001/blocks/R-001.prompt.md"), "\nChanged later\n");
    expect(await complete()).toEqual(accepted);
    expect(await readState(stateFile)).toEqual(state);
    expect(await snapshotDirectory(resultsDir)).toEqual(results);
  });

  it.each([
    "initial",
    "resumed"
  ])("protects a local %s review from fresh and stale remote requests", async (phase) => {
    const test =
      phase === "initial"
        ? await fixture(review)
        : await claimedFeedback().then(async (feedback) => {
            await feedback.submit();
            return feedback;
          });
    const { projectRoot, port, snapshot, stateFile } = test;
    const pending = activeIdentity(await port.inspect({ ref: review }));
    const gate = new EventEmitter();
    const entered = once(gate, "entered", { signal: AbortSignal.timeout(5000) });
    const proceed = once(gate, "proceed");
    const step = runContractAutoRunStep({
      projectRoot,
      executor: {
        async runBlock({ claim }) {
          gate.emit("entered", claim.ref);
          await proceed;
          return {
            kind: "review",
            resultPath: await writeReviewResult(projectRoot, "passed", "Local review")
          };
        },
        async runFeedback() {
          throw new Error("Unexpected feedback");
        }
      }
    });
    try {
      expect(await entered).toEqual([review]);
      const before = await snapshot();
      const blocked = { code: "remote_block_not_dispatchable" };
      await expect(port.inspect({ ref: review })).rejects.toMatchObject(blocked);
      await expect(
        port.claim({ ref: review, ...claimIdentity(pending), operationId: "new-review" })
      ).rejects.toMatchObject(blocked);
      expect(await claimNext({ projectRoot, dryRun: true })).toMatchObject({
        kind: "block",
        ref: review,
        reason: "current"
      });
      expect(await snapshot()).toEqual(before);
    } finally {
      gate.emit("proceed");
      expect(await step).toMatchObject({
        kind: "submitted",
        submitResult: { ref: review, status: "completed" }
      });
    }
    expect((await readState(stateFile)).blocks[review].remoteOwnership).toBeUndefined();
  });

  it.each([
    "diverge",
    "submit",
    "release"
  ])("keeps active feedback attached on %s", async (action) => {
    const { projectRoot, port, snapshot, submit } = await claimedFeedback();
    const before = await snapshot();
    const ref = review;
    const attempt =
      action === "diverge"
        ? markBlockDiverged({ projectRoot, ref, reason: "changed" })
        : action === "release"
          ? releaseInProgressBlock({ projectRoot, ref })
          : submitReviewResult({
              projectRoot,
              ref,
              resultPath: await writeReviewResult(projectRoot, "passed", "Second review")
            });
    await expect(attempt).rejects.toThrow(/feedback/i);
    await expect(port.inspect({ ref: peer })).rejects.toMatchObject({
      code: "remote_block_not_dispatchable"
    });
    expect(await snapshot()).toEqual(before);
    expect(await submit()).toMatchObject({ status: "accepted", submissionId: "FS-001" });
    expect(await claimNext({ projectRoot, dryRun: true })).toMatchObject({
      kind: "block",
      ref,
      reason: "feedback_resolved"
    });
  });

  it.each([
    "diverged",
    "completed"
  ] as const)("refuses stale feedback for a %s review without displacing a new owner", async (status) => {
    const { stateFile, port, snapshot, submit } = await claimedFeedback();
    const state = await readState(stateFile);
    state.blocks[review] = { ...state.blocks[review], status, activeFeedbackId: null };
    state.currentReviewBlockRef = null;
    await writeState(stateFile, state);
    const owner = { ...activeIdentity(await port.inspect({ ref: peer })), operationId: "peer" };
    await port.claim({ ref: peer, ...claimIdentity(owner) });
    await port.activate({ ref: peer, ...owner });
    const before = await snapshot();
    await expect(submit()).rejects.toThrow(/feedback/i);
    expect(await snapshot()).toEqual(before);
    expect((await readState(stateFile)).blocks[peer].remoteOwnership).toMatchObject(owner);
  });

  it("reuses a persisted feedback submission only for the original report", async () => {
    const { projectRoot, stateFile, submit, snapshot } = await claimedFeedback();
    const pending = await readState(stateFile);
    const accepted = await submit();
    await writeState(stateFile, pending);
    const before = await snapshot();
    await expect(
      submitFeedback({
        projectRoot,
        reportPath: await writeReport(projectRoot, "other.md", "Different repair")
      })
    ).rejects.toThrow(/feedback/i);
    expect(await snapshot()).toEqual(before);
    expect(await submit()).toEqual(accepted);
    expect((await readState(stateFile)).currentRefs).toEqual([review]);
  });

  it("rejects feedback when another block already uses the reserved slot", async () => {
    const { stateFile, projectRoot, submit, snapshot } = await claimedFeedback();
    const state = await readState(stateFile);
    state.blocks[peer] = {
      ...state.blocks[peer],
      status: "in_progress",
      submissionAttemptId: "peer-attempt"
    };
    state.currentRefs = [peer];
    await writeState(stateFile, state);
    const before = await snapshot();
    expect(await claimNext({ projectRoot })).toMatchObject({ kind: "blocked" });
    await expect(submit()).rejects.toThrow(/feedback/i);
    expect(await snapshot()).toEqual(before);
  });

  it("checks the source review attempt before allocating a feedback submission", async () => {
    const { stateFile, submit, snapshot } = await claimedFeedback();
    const state = await readState(stateFile);
    state.blocks[review].latestReviewAttemptId = "REV-009";
    await writeState(stateFile, state);
    const before = await snapshot();
    await expect(submit()).rejects.toThrow(/feedback/i);
    expect(await snapshot()).toEqual(before);
  });
});
