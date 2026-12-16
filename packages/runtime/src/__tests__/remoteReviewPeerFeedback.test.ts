import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readState, writeState } from "../state.js";
import {
  claimBlock,
  claimNext,
  createRemoteBlockRuntimePort,
  getExecutionStatus,
  remoteBlockActiveIdentitySchema,
  remoteBlockRetryAttemptInputSchema,
  submitBlockResult,
  submitFeedback,
  submitReviewResult
} from "../taskManager/index.js";
import {
  clearRemoteBlockOperationState,
  resumeRemoteBlockOwnership
} from "../taskManager/remoteOwnershipTransitions.js";
import { runContractAutoRunStep } from "./autoRunTestBuilders.js";
import { createTestWorkspace, writeReport, writeReviewResult } from "./promptTestHelpers.js";
import {
  activeIdentity,
  claimIdentity,
  remoteManifest,
  reportInput
} from "./remoteBlockTestHelpers.js";
import { snapshotDirectory } from "./support/snapshotDirectory.js";

const other = "T-003#B-001";
const conflict = { code: "remote_ownership_status_conflict" };
const blocked = { code: "remote_block_not_dispatchable" };
const combinations = [
  [1, "open"],
  [1, "in_progress"],
  [2, "open"],
  [2, "in_progress"]
] as const;

function result(ref: string, verdict: "needs_changes" | "passed") {
  return reportInput(
    Buffer.from(
      JSON.stringify({
        reviewBlockRef: ref,
        taskId: ref.split("#")[0],
        verdict,
        content: "Review complete"
      })
    )
  );
}

async function setup(
  slots: number,
  phase: "open" | "in_progress" | "resolved" | "active",
  { reverse = false, resumable = true, replay = true } = {}
) {
  const manifest = remoteManifest({ parallel: true, upstreamTask: true });
  manifest.edges = [];
  manifest.execution.parallel.maxConcurrent = slots;
  const task = manifest.nodes[1];
  if (task.type !== "task") throw new Error("Expected a second task.");
  manifest.nodes.push({
    ...task,
    id: "T-003",
    prompt: "nodes/T-003/prompt.md",
    blocks: [{ ...task.blocks[0], prompt: "nodes/T-003/blocks/B-001.prompt.md" }]
  });
  const {
    root: projectRoot,
    init: {
      workspace: { stateFile, resultsDir }
    }
  } = await createTestWorkspace(manifest);
  const port = createRemoteBlockRuntimePort({ projectRoot });
  for (const ref of ["T-001#B-001", "T-002#B-001"]) {
    await claimBlock({ projectRoot, ref });
    await submitBlockResult({
      projectRoot,
      ref,
      reportPath: await writeReport(projectRoot, `${ref}.md`)
    });
  }
  const review = reverse ? "T-002#R-001" : "T-001#R-001";
  const peer = reverse ? "T-001#R-001" : "T-002#R-001";
  const owner = async (ref: string, id: string) =>
    remoteBlockActiveIdentitySchema.required().parse({
      ...activeIdentity(await port.inspect({ ref })),
      operationId: id,
      dispatchId: `${id}-dispatch`,
      executionAttemptId: `${id}-attempt`
    });
  const original = await owner(review, "original");
  const peerOwner = await owner(peer, "peer");
  const thirdOwner = await owner(other, "third");
  const start = async (ref: string, identity: typeof original) => {
    await port.claim({ ref, ...claimIdentity(identity) });
    await port.activate({ ref, ...identity });
  };
  const submit = async () =>
    submitFeedback({ projectRoot, reportPath: await writeReport(projectRoot, "feedback.md") });
  const request = { ref: review, ...original };
  await start(review, original);
  await port.markInterrupted({ ...request, interruption: { reason: "transport_lost", resumable } });
  await start(peer, peerOwner);
  const feedback = { kind: "feedback", feedbackId: "FE-001", sourceReviewBlockRef: peer };
  if (phase !== "active") {
    await port.complete({ ref: peer, ...peerOwner, ...result(peer, "needs_changes") });
    if (phase !== "open") expect(await claimNext({ projectRoot })).toMatchObject(feedback);
    if (phase === "resolved") expect(await submit()).toMatchObject({ submissionId: "FS-001" });
  }
  const before = await readState(stateFile);
  expect(before.currentReviewBlockRef).toBe(peer);
  if (replay)
    await writeState(stateFile, {
      ...before,
      currentRefs: [...before.currentRefs, review],
      currentReviewBlockRef: review
    });
  const snapshot = async () => {
    const results = await snapshotDirectory(resultsDir);
    const files = [
      stateFile,
      ...results.filter(([, type]) => type === "file").map(([path]) => join(resultsDir, path))
    ];
    const timestamps = await Promise.all(
      files.map(async (path) => {
        const { ino, mtimeNs } = await stat(path, { bigint: true });
        return [ino, mtimeNs];
      })
    );
    return { state: await readFile(stateFile), results, timestamps };
  };
  const pass = () => port.complete({ ...request, ...result(review, "passed") });
  const dispatch = () => claimBlock({ projectRoot, ref: other, dispatch: true });
  const claimThird = () => port.claim({ ref: other, ...claimIdentity(thirdOwner) });
  return {
    projectRoot,
    port,
    stateFile,
    review,
    request,
    peer,
    original,
    thirdOwner,
    start,
    owner,
    pass,
    feedback,
    submit,
    before,
    snapshot,
    dispatch,
    claimThird
  };
}

describe("interrupted reviews beside another review's feedback", () => {
  it.each(
    combinations
  )("refuses a second review and new work with %i slots and %s feedback", async (slots, phase) => {
    const { projectRoot, port, review, request, snapshot, dispatch, claimThird, submit } =
      await setup(slots, phase);
    const initial = await snapshot();
    const status = await getExecutionStatus({ projectRoot });
    expect(status.warnings).toContainEqual(expect.objectContaining({ ...conflict, path: review }));
    expect(status.nextClaimable).toEqual([]);
    expect(status.nextParallelDispatchable).toEqual([]);
    await expect(claimNext({ projectRoot, dryRun: true })).rejects.toMatchObject(conflict);
    await expect(claimNext({ projectRoot })).rejects.toMatchObject(conflict);
    await expect(submit()).rejects.toMatchObject(conflict);
    await expect(dispatch()).rejects.toMatchObject(conflict);
    await expect(claimThird()).rejects.toMatchObject(conflict);
    await expect(port.inspect({ ref: other })).rejects.toMatchObject(conflict);
    expect(await snapshot()).toEqual(initial);
    await expect(port.resumeAttempt(request)).rejects.toMatchObject(blocked);
    expect(await snapshot()).toEqual(initial);
    await expect(
      port.complete({ ...request, ...result(review, "needs_changes") })
    ).rejects.toMatchObject(blocked);
    expect(await snapshot()).toEqual(initial);
  });

  it.each(
    combinations
  )("releases only the completed review with %i slots and %s feedback", async (slots, phase) => {
    const {
      projectRoot,
      port,
      stateFile,
      review,
      peer,
      thirdOwner,
      start,
      owner,
      pass,
      feedback,
      submit,
      before,
      snapshot,
      dispatch,
      claimThird
    } = await setup(slots, phase, { reverse: phase === "in_progress" });
    await expect(pass()).resolves.toMatchObject({ runId: "REV-001" });
    const released = await readState(stateFile);
    expect(released.currentReviewBlockRef).toBe(peer);
    expect(released.currentRefs).toEqual([]);
    expect(released.currentFeedbackId).toBe("FE-001");
    expect(released.blocks[review].status).toBe("completed");
    expect(released.blocks[peer]).toEqual(before.blocks[peer]);
    expect(released.feedback).toEqual(before.feedback);
    const intact = await snapshot();
    expect(await claimNext({ projectRoot, dryRun: true })).toMatchObject(feedback);
    await expect(pass()).resolves.toMatchObject({ runId: "REV-001" });
    expect(await snapshot()).toEqual(intact);
    if (slots === 1) {
      expect(await dispatch()).toMatchObject({ kind: "blocked" });
      await expect(claimThird()).rejects.toMatchObject(blocked);
      expect(await snapshot()).toEqual(intact);
    } else if (phase === "open") {
      const local = await dispatch();
      expect(local).toMatchObject({
        kind: "block",
        ref: other,
        submissionAttemptId: expect.any(String)
      });
      if (local.kind !== "block") throw new Error("Expected a dispatched implementation.");
      expect((await readState(stateFile)).blocks[other].submissionAttemptId).toEqual(
        local.submissionAttemptId
      );
    } else {
      await start(other, thirdOwner);
      expect((await readState(stateFile)).blocks[other].remoteOwnership).toMatchObject(thirdOwner);
    }
    expect(await claimNext({ projectRoot })).toMatchObject(feedback);
    expect(await submit()).toMatchObject({ submissionId: "FS-001", status: "accepted" });
    const resolved = await readState(stateFile);
    expect(resolved.feedback["FE-001"]).toMatchObject({
      status: "resolved",
      latestSubmissionId: "FS-001",
      sourceReviewBlockRef: peer
    });
    expect(resolved.blocks[peer].pendingFeedbackId).toBe("FE-001");
    expect(resolved.currentReviewBlockRef).toBe(peer);
    expect(await claimNext({ projectRoot, dryRun: true })).toMatchObject({
      kind: "block",
      ref: peer,
      reason: "feedback_resolved"
    });
    const next = await owner(peer, "next");
    await start(peer, next);
    await expect(
      port.complete({ ref: peer, ...next, ...result(peer, "passed") })
    ).resolves.toMatchObject({ runId: "REV-002" });
    const done = await readState(stateFile);
    expect(done.currentReviewBlockRef).toBeNull();
    expect(done.currentRefs).toEqual(slots === 1 ? [] : [other]);
    expect(done.blocks[peer].status).toBe("completed");
    expect(done.feedback).toEqual(resolved.feedback);
    if (slots === 1) await start(other, thirdOwner);
    else expect(done.blocks[other]).toEqual(resolved.blocks[other]);
  });

  it.each([
    "active",
    "resolved"
  ] as const)("preserves the %s peer already in current work", async (phase) => {
    const { port, request, peer, stateFile, projectRoot, pass, snapshot, before } = await setup(
      2,
      phase
    );
    const initial = await snapshot();
    await expect(port.resumeAttempt(request)).rejects.toMatchObject(blocked);
    expect(await snapshot()).toEqual(initial);
    await pass();
    const state = await readState(stateFile);
    expect(state.currentReviewBlockRef).toBe(peer);
    expect(state.currentRefs).toEqual([peer]);
    expect(state.blocks[peer]).toEqual(before.blocks[peer]);
    expect(state.feedback).toEqual(before.feedback);
    expect((await getExecutionStatus({ projectRoot })).warnings).not.toContainEqual(
      expect.objectContaining(conflict)
    );
    if (phase === "resolved")
      await expect(port.inspect({ ref: peer })).resolves.toMatchObject({ blockRef: peer });
  });

  it("denies replacement of a non-resumable attempt without losing the peer on failure", async () => {
    const { port, request, peer, stateFile, snapshot, projectRoot, feedback } = await setup(
      2,
      "open",
      { resumable: false }
    );
    const initial = await snapshot();
    await expect(
      port.retryAttempt(
        remoteBlockRetryAttemptInputSchema.parse({
          ...request,
          newDispatchId: "new",
          newExecutionAttemptId: "new-attempt"
        })
      )
    ).rejects.toMatchObject(blocked);
    expect(await snapshot()).toEqual(initial);
    await port.fail({
      ...request,
      failure: { code: "remote_execution_failed", message: "Failed", retryable: false }
    });
    expect((await readState(stateFile)).currentReviewBlockRef).toBe(peer);
    expect(await claimNext({ projectRoot })).toMatchObject(feedback);
  });

  it.each([
    "open",
    "in_progress"
  ] as const)("counts %s feedback left without a review pointer by older completion", async (phase) => {
    const { stateFile, peer, feedback, projectRoot, pass, dispatch, claimThird, snapshot } =
      await setup(1, phase);
    await pass();
    const released = await readState(stateFile);
    await writeState(stateFile, { ...released, currentReviewBlockRef: null });
    const intact = await snapshot();
    expect(await dispatch()).toMatchObject({ kind: "blocked" });
    await expect(claimThird()).rejects.toMatchObject(blocked);
    expect(await claimNext({ projectRoot, dryRun: true })).toMatchObject(feedback);
    expect(await snapshot()).toEqual(intact);
    expect(await claimNext({ projectRoot })).toMatchObject(feedback);
    expect((await readState(stateFile)).currentReviewBlockRef).toBe(peer);
  });

  it.each([
    "local",
    "remote"
  ] as const)("blocks new feedback after an old %s review already resumed", async (mode) => {
    const {
      projectRoot,
      port,
      stateFile,
      request,
      original,
      review,
      peer,
      snapshot,
      dispatch,
      claimThird,
      pass,
      feedback
    } = await setup(2, "in_progress");
    const state = await readState(stateFile);
    const active = resumeRemoteBlockOwnership({
      blockType: "review",
      blockState: state.blocks[review],
      ownership: original
    });
    state.blocks[review] = mode === "remote" ? active : clearRemoteBlockOperationState(active);
    await writeState(stateFile, state);
    const local = async (verdict: "passed" | "needs_changes") =>
      submitReviewResult({
        projectRoot,
        ref: review,
        resultPath: await writeReviewResult(projectRoot, verdict, "Review complete", review)
      });
    const initial = await snapshot();
    await expect(dispatch()).rejects.toMatchObject(conflict);
    await expect(claimThird()).rejects.toMatchObject(conflict);
    if (mode === "remote") {
      await expect(port.resumeAttempt(request)).rejects.toMatchObject(conflict);
      await expect(
        port.complete({ ...request, ...result(review, "needs_changes") })
      ).rejects.toMatchObject(conflict);
    } else {
      await expect(local("needs_changes")).rejects.toMatchObject(conflict);
    }
    expect(await snapshot()).toEqual(initial);
    if (mode === "remote") await pass();
    else await local("passed");
    const released = await readState(stateFile);
    expect(released.currentReviewBlockRef).toBe(peer);
    expect(released.feedback).toEqual(state.feedback);
    expect(await claimNext({ projectRoot, dryRun: true })).toMatchObject(feedback);
  });

  it("retains reopened feedback when its failed executor already cleared the feedback pointer", async () => {
    const { projectRoot, port, stateFile, request, review, peer, snapshot, pass, feedback } =
      await setup(1, "open", { replay: false });
    const calls: string[] = [];
    const step = await runContractAutoRunStep({
      projectRoot,
      executor: {
        async runBlock() {
          throw new Error("Unexpected block");
        },
        async runFeedback({ claim }) {
          calls.push(claim.feedbackId);
          throw new Error("Interrupted feedback");
        }
      }
    });
    expect(step).toMatchObject({ kind: "blocked" });
    expect(calls).toEqual(["FE-001"]);
    const reopened = await readState(stateFile);
    expect(reopened.currentFeedbackId).toBeNull();
    expect(reopened.feedback["FE-001"].status).toBe("open");
    await writeState(stateFile, {
      ...reopened,
      currentRefs: [review],
      currentReviewBlockRef: review
    });
    const intact = await snapshot();
    await expect(port.resumeAttempt(request)).rejects.toMatchObject(blocked);
    expect(await snapshot()).toEqual(intact);
    await pass();
    const released = await readState(stateFile);
    expect(released.currentReviewBlockRef).toBe(peer);
    expect(released.currentFeedbackId).toBeNull();
    expect(await claimNext({ projectRoot })).toMatchObject(feedback);
  });

  it.each([
    "missing",
    "missing_attempt",
    "pending",
    "orphan",
    "duplicate",
    "unbound",
    "wrong_source"
  ] as const)("rejects %s feedback ownership without guessing a new owner", async (damage) => {
    const {
      stateFile,
      review,
      peer,
      port,
      request,
      projectRoot,
      pass,
      dispatch,
      claimThird,
      snapshot
    } = await setup(2, "open");
    const state = await readState(stateFile);
    if (damage === "missing" || damage === "orphan") delete state.feedback["FE-001"];
    if (damage === "missing_attempt") state.blocks[peer].latestReviewAttemptId = null;
    if (damage === "pending") state.blocks[peer].pendingFeedbackId = "FE-001";
    if (damage === "orphan") state.blocks[peer].activeFeedbackId = null;
    if (damage === "duplicate") state.feedback["FE-002"] = { ...state.feedback["FE-001"] };
    if (damage === "unbound") state.blocks[peer].activeFeedbackId = null;
    if (damage === "wrong_source") state.feedback["FE-001"].sourceReviewBlockRef = review;
    await writeState(stateFile, state);
    const initial = await snapshot();
    await expect(port.resumeAttempt(request)).rejects.toMatchObject(conflict);
    const completion = port.complete({ ...request, ...result(review, "needs_changes") });
    if (damage === "wrong_source") {
      await expect(completion).rejects.toThrow(/feedback/i);
      await expect(pass()).rejects.toThrow(/feedback/i);
      expect(await snapshot()).toEqual(initial);
      return;
    }
    await expect(completion).rejects.toMatchObject(conflict);
    expect(await snapshot()).toEqual(initial);
    await pass();
    const intact = await snapshot();
    expect((await getExecutionStatus({ projectRoot })).warnings).toContainEqual(
      expect.objectContaining({ ...conflict, path: peer })
    );
    await expect(dispatch()).rejects.toMatchObject(conflict);
    await expect(claimThird()).rejects.toMatchObject(conflict);
    expect(await snapshot()).toEqual(intact);
  });
});
