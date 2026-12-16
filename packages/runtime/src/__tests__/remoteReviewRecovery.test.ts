import { appendFile, readFile, stat } from "node:fs/promises";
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
  submitFeedback
} from "../taskManager/index.js";
import { resumeRemoteBlockOwnership } from "../taskManager/remoteOwnershipTransitions.js";
import { createTestWorkspace, writeReport } from "./promptTestHelpers.js";
import {
  activeIdentity,
  addProjectBlocker,
  claimIdentity,
  remoteManifest,
  reportInput,
  reviewReportInput
} from "./remoteBlockTestHelpers.js";
import { snapshotDirectory } from "./support/snapshotDirectory.js";

const implementation = "T-001#B-001";
const review = "T-001#R-001";
const peer = "T-002#B-001";
const statusConflict = { code: "remote_ownership_status_conflict" };
const resultConflict = { code: "remote_block_result_conflict" };
const notDispatchable = { code: "remote_block_not_dispatchable" };

async function start(
  ref: string,
  { maxConcurrent = 1, snapshotSource = false, owner = false } = {}
) {
  const manifest = remoteManifest({ parallel: true, upstreamTask: true });
  manifest.edges = [];
  manifest.execution.parallel.maxConcurrent = maxConcurrent;
  const {
    root: projectRoot,
    init: { workspace }
  } = await createTestWorkspace(manifest);
  const { stateFile, resultsDir } = workspace;
  if (ref === review) {
    await claimBlock({ projectRoot, ref: implementation });
    await submitBlockResult({
      projectRoot,
      ref: implementation,
      reportPath: await writeReport(projectRoot, "done.md")
    });
  }
  const port = createRemoteBlockRuntimePort({ projectRoot });
  const peerOwner = activeIdentity(await port.inspect({ ref: peer }));
  const candidate = await port.inspect({ ref });
  const identity = activeIdentity(
    snapshotSource ? { ...candidate, sourceRevision: `snapshot:${"c".repeat(64)}` } : candidate
  );
  if (owner) identity.controlPlane = "owner";
  await port.claim({ ref, ...claimIdentity(identity) });
  await port.activate({ ref, ...identity });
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
  return { workspace, projectRoot, port, identity, peerOwner, snapshot, stateFile };
}

async function historicalReview(
  phase: "replay" | "resume" | "retry",
  occupancy: "free" | "full" | "peer" | "conflict" | "project" = "free"
) {
  const test = await start(review, {
    maxConcurrent: occupancy === "peer" || occupancy === "conflict" ? 2 : 1,
    snapshotSource: occupancy === "project"
  });
  const { port, identity, projectRoot, stateFile, peerOwner } = test;
  await port.markInterrupted({
    ref: review,
    ...identity,
    interruption: { reason: "transport_lost", resumable: phase !== "retry" }
  });
  if (occupancy === "conflict") {
    const other = remoteBlockActiveIdentitySchema.required().parse({
      ...peerOwner,
      operationId: "peer",
      dispatchId: "peer-dispatch",
      executionAttemptId: "peer-attempt"
    });
    await port.claim({ ref: peer, ...claimIdentity(other) });
    await port.activate({ ref: peer, ...other });
  } else if (occupancy === "peer" || occupancy === "full") {
    await claimBlock({ projectRoot, ref: peer, dispatch: true });
  }
  const state = await readState(stateFile);
  if (occupancy === "conflict") state.currentRefs = [];
  if (phase === "resume") {
    state.blocks[review] = resumeRemoteBlockOwnership({
      blockType: "review",
      blockState: state.blocks[review],
      ownership: identity
    });
  } else {
    state.currentRefs.push(review);
    state.currentReviewBlockRef = review;
  }
  await writeState(stateFile, state);
  return { ...test, before: state };
}

describe("historical review recovery", () => {
  it.each([
    "passed",
    "needs_changes"
  ] as const)("clears the recovered interruption when %s is submitted directly", async (verdict) => {
    const { port, identity, stateFile, projectRoot } = await historicalReview("replay");
    expect((await readState(stateFile)).blocks[review].divergenceReason).toContain(
      "transport_lost"
    );
    await port.complete({ ref: review, ...identity, ...reviewReportInput(verdict) });
    const recovered = (await readState(stateFile)).blocks[review];
    expect(recovered.divergenceReason).toBeUndefined();
    expect(recovered.remoteInterruption).toBeUndefined();
    const status = await getExecutionStatus({ projectRoot });
    expect(status.blocks.find((item) => item.ref === review)?.reason).toBeNull();
  });

  it.each([
    "resume",
    "replay"
  ] as const)("allows only the original %s owner to create feedback beside a peer", async (phase) => {
    const { projectRoot, port, stateFile, identity, peerOwner, snapshot, before } =
      await historicalReview(phase, "peer");
    const original = await snapshot();
    const status = await getExecutionStatus({ projectRoot });
    expect(status.warnings).toContainEqual(
      expect.objectContaining({ ...statusConflict, path: review })
    );
    expect(status.nextClaimable).toEqual([]);
    await expect(claimNext({ projectRoot, dryRun: true })).rejects.toMatchObject(statusConflict);
    await expect(claimNext({ projectRoot })).rejects.toMatchObject(statusConflict);
    await expect(port.claim({ ref: peer, ...claimIdentity(peerOwner) })).rejects.toMatchObject(
      statusConflict
    );
    await expect(port.claim({ ref: review, ...claimIdentity(identity) })).rejects.toMatchObject(
      statusConflict
    );
    const input = { ref: review, ...identity, ...reviewReportInput("needs_changes") };
    const wrong = remoteBlockActiveIdentitySchema
      .required()
      .parse({ ...identity, executionAttemptId: "wrong-attempt" });
    await expect(port.complete({ ...input, ...wrong })).rejects.toMatchObject({
      code: "remote_ownership_activation_conflict"
    });
    await expect(port.resumeAttempt({ ref: review, ...wrong })).rejects.toMatchObject({
      code: "remote_ownership_activation_conflict"
    });
    await expect(port.complete({ ...input, controlPlane: "owner" })).rejects.toMatchObject({
      code: "remote_ownership_source_conflict"
    });
    expect(await snapshot()).toEqual(original);
    await expect(port.complete(input)).resolves.toMatchObject({ runId: "REV-001" });
    const after = await readState(stateFile);
    expect(after.currentRefs).toEqual([peer]);
    expect(after.currentReviewBlockRef).toBe(review);
    expect(after.currentFeedbackId).toBe("FE-001");
    expect(after.blocks[peer]).toEqual(before.blocks[peer]);
    expect(after.blocks[review]).toMatchObject({
      status: "in_progress",
      activeFeedbackId: "FE-001",
      latestReviewAttemptId: "REV-001"
    });
    expect(after.blocks[review].remoteOwnership).toBeUndefined();
    expect(after.feedback["FE-001"]).toMatchObject({
      status: "open",
      sourceReviewBlockRef: review
    });
    expect((await getExecutionStatus({ projectRoot })).warnings).not.toContainEqual(
      expect.objectContaining(statusConflict)
    );
  });

  it.each([
    "resume",
    "replay"
  ] as const)("resumes an exact %s identity once and never charges it twice", async (phase) => {
    const { port, stateFile, identity, snapshot } = await historicalReview(phase);
    const request = { ref: review, ...identity };
    const first = await port.resumeAttempt(request);
    expect(first).toMatchObject({ status: "in_progress", ownership: identity });
    expect(await readState(stateFile)).toMatchObject({
      currentRefs: [review],
      currentReviewBlockRef: review
    });
    const restored = await snapshot();
    expect(await port.resumeAttempt(request)).toEqual(first);
    expect(await snapshot()).toEqual(restored);
    await expect(
      port.complete({ ...request, ...reviewReportInput("needs_changes") })
    ).resolves.toMatchObject({ runId: "REV-001" });
  });

  it.each([
    "resume",
    "replay"
  ] as const)("preserves source drift when the project changes after %s", async (phase) => {
    const { port, identity, workspace, snapshot, stateFile } = await historicalReview(
      phase,
      "peer"
    );
    await addProjectBlocker(workspace);
    const before = await snapshot();
    const peerState = (await readState(stateFile)).blocks[peer];
    await expect(
      port.complete({ ref: review, ...identity, ...reviewReportInput("needs_changes") })
    ).rejects.toMatchObject({ code: "remote_block_source_changed" });
    const after = await readState(stateFile);
    expect(after.currentRefs).toEqual([peer]);
    expect(after.currentReviewBlockRef).toBeNull();
    expect(after.blocks[review]).toMatchObject({ status: "diverged", remoteOwnership: identity });
    expect(after.blocks[review].remoteInterruption).toBeUndefined();
    expect(after.blocks[peer]).toEqual(peerState);
    expect((await snapshot()).results).toEqual(before.results);
  });

  it.each([
    ["replay", "full"],
    ["resume", "full"],
    ["replay", "conflict"],
    ["resume", "conflict"],
    ["replay", "project"],
    ["resume", "project"]
  ] as const)("keeps a %s review and all files unchanged when blocked by %s", async (phase, blocker) => {
    const { port, workspace, identity, snapshot } = await historicalReview(phase, blocker);
    if (blocker === "project") await addProjectBlocker(workspace);
    const original = await snapshot();
    const request = { ref: review, ...identity };
    const rejection =
      blocker === "conflict"
        ? { ...statusConflict, message: expect.stringContaining(peer) }
        : {
            ...notDispatchable,
            message: expect.stringContaining(
              blocker === "project" ? "upstream:T-001" : "slots are occupied"
            )
          };
    await expect(
      port.complete({ ...request, ...reviewReportInput("needs_changes") })
    ).rejects.toMatchObject(rejection);
    expect(await snapshot()).toEqual(original);
    await expect(port.resumeAttempt(request)).rejects.toMatchObject(rejection);
    expect(await snapshot()).toEqual(original);
  });

  it("does not repair missing review references through an unrecorded replacement", async () => {
    const { port, identity, snapshot } = await historicalReview("resume");
    const before = await snapshot();
    const request = remoteBlockRetryAttemptInputSchema.parse({
      ref: review,
      ...identity,
      dispatchId: "unrecorded",
      executionAttemptId: "unrecorded-attempt",
      newDispatchId: identity.dispatchId,
      newExecutionAttemptId: identity.executionAttemptId
    });
    await expect(port.retryAttempt(request)).rejects.toMatchObject(statusConflict);
    expect(await snapshot()).toEqual(before);
    await expect(port.resumeAttempt({ ref: review, ...identity })).resolves.toMatchObject({
      ownership: identity
    });
  });

  it.each([
    "free",
    "full"
  ] as const)("keeps retry identity bound to the historical interrupted review when %s", async (occupancy) => {
    const { port, stateFile, identity, snapshot } = await historicalReview("retry", occupancy);
    const input = remoteBlockRetryAttemptInputSchema.parse({
      ref: review,
      ...identity,
      newDispatchId: "next-dispatch",
      newExecutionAttemptId: "next-attempt"
    });
    const original = await snapshot();
    if (occupancy === "full") {
      await expect(port.retryAttempt(input)).rejects.toMatchObject(notDispatchable);
      expect(await snapshot()).toEqual(original);
      return;
    }
    const first = await port.retryAttempt(input);
    expect(first).toMatchObject({
      status: "in_progress",
      ownership: {
        ...identity,
        dispatchId: input.newDispatchId,
        executionAttemptId: input.newExecutionAttemptId
      }
    });
    expect(await readState(stateFile)).toMatchObject({
      currentRefs: [review],
      currentReviewBlockRef: review
    });
    const restored = await snapshot();
    expect(await port.retryAttempt(input)).toEqual(first);
    expect(await snapshot()).toEqual(restored);
    const state = await readState(stateFile);
    await writeState(stateFile, { ...state, currentRefs: [], currentReviewBlockRef: null });
    const missing = await snapshot();
    const wrong = remoteBlockRetryAttemptInputSchema.parse({ ...input, dispatchId: "foreign" });
    await expect(port.retryAttempt(wrong)).rejects.toMatchObject({
      code: "remote_ownership_activation_conflict"
    });
    expect(await snapshot()).toEqual(missing);
    expect(await port.retryAttempt(input)).toEqual(first);
    expect(await readState(stateFile)).toEqual(state);
    const rebound = await snapshot();
    await expect(
      port.complete({ ref: review, ...identity, ...reviewReportInput("passed") })
    ).rejects.toMatchObject({ code: "remote_ownership_activation_conflict" });
    expect(await snapshot()).toEqual(rebound);
  });
});

describe("remote operation receipt integrity", () => {
  it.each([
    implementation,
    review
  ])("does not infer owner authority from a missing control plane on %s", async (ref) => {
    const { port, identity, snapshot } = await start(ref, { owner: true });
    const request = {
      ref,
      ...identity,
      ...(ref === review ? reviewReportInput("passed") : reportInput(Buffer.from("Done")))
    };
    const { controlPlane: _plane, ...legacy } = request;
    await expect(port.complete(legacy)).rejects.toMatchObject({
      code: "remote_ownership_source_conflict"
    });
    const first = await port.complete(request);
    const sealed = await snapshot();
    await expect(port.complete(legacy)).rejects.toMatchObject(resultConflict);
    expect(await port.complete(request)).toEqual(first);
    expect(await snapshot()).toEqual(sealed);
  });

  it("binds a max-cycle receipt only to its own attempt even if another attempt matches", async () => {
    const { port, identity, snapshot, projectRoot, stateFile } = await start(review);
    const earlier = reviewReportInput("needs_changes", "Earlier review");
    let resumed = identity;
    for (const [cycle, report] of [
      earlier,
      reviewReportInput("needs_changes", "Second review")
    ].entries()) {
      await port.complete({ ref: review, ...resumed, ...report });
      expect(await claimNext({ projectRoot })).toMatchObject({
        kind: "feedback",
        sourceReviewBlockRef: review
      });
      await submitFeedback({
        projectRoot,
        reportPath: await writeReport(projectRoot, `feedback-${cycle}.md`)
      });
      resumed = remoteBlockActiveIdentitySchema.required().parse({
        ...activeIdentity(await port.inspect({ ref: review })),
        operationId: `next-${cycle}`,
        dispatchId: `next-dispatch-${cycle}`,
        executionAttemptId: `next-attempt-${cycle}`
      });
      await port.claim({ ref: review, ...claimIdentity(resumed) });
      await port.activate({ ref: review, ...resumed });
    }
    const request = {
      ref: review,
      ...resumed,
      ...reviewReportInput("needs_changes", "Last review")
    };
    const last = await port.complete(request);
    expect(last.runId).toBe("REV-003");
    expect((await readState(stateFile)).blocks[review]).toMatchObject({
      status: "completed",
      completionReason: "max_cycles_reached"
    });
    const sealed = await snapshot();
    await expect(port.complete({ ...request, ...earlier })).rejects.toMatchObject(resultConflict);
    await expect(
      port.complete({ ...request, ...reviewReportInput("passed") })
    ).rejects.toMatchObject(resultConflict);
    expect(await port.complete(request)).toEqual(last);
    expect(await snapshot()).toEqual(sealed);
  });

  it.each([
    implementation,
    review
  ])("checks the control plane at activation and sealed replay for %s", async (ref) => {
    const { identity, port, snapshot, workspace } = await start(ref);
    const input = {
      ref,
      ...identity,
      ...(ref === review ? reviewReportInput("passed") : reportInput(Buffer.from("Done")))
    };
    const other = { ...input, controlPlane: "owner" as const };
    const active = await snapshot();
    await expect(port.complete(other)).rejects.toMatchObject({
      code: "remote_ownership_source_conflict"
    });
    expect(await snapshot()).toEqual(active);
    const first = await port.complete(input);
    const sealed = await snapshot();
    await expect(port.complete(other)).rejects.toMatchObject(resultConflict);
    expect(await snapshot()).toEqual(sealed);
    await appendFile(
      join(workspace.packageDir, "nodes/T-001/blocks", `${ref.split("#")[1]}.prompt.md`),
      "Updated\n"
    );
    expect(await port.complete(input)).toEqual(first);
    const { controlPlane: _plane, ...legacy } = input;
    expect(await port.complete(legacy)).toEqual(first);
    expect(await snapshot()).toEqual(sealed);
  });

  it.each([
    implementation,
    review
  ])("rejects a changed control plane on a failed %s receipt", async (ref) => {
    const { port, identity, snapshot } = await start(ref);
    const input = {
      ref,
      ...identity,
      failure: { code: "transport_failed" as const, message: "Interrupted", retryable: true }
    };
    const first = await port.fail(input);
    const sealed = await snapshot();
    await expect(port.fail({ ...input, controlPlane: "owner" })).rejects.toMatchObject({
      code: "remote_ownership_terminal_conflict"
    });
    expect(await port.fail(input)).toEqual(first);
    expect(await snapshot()).toEqual(sealed);
  });

  it.each([
    "passed",
    "needs_changes"
  ] as const)("rejects edited %s content before touching staging or the sealed review", async (verdict) => {
    const { port, identity, snapshot, workspace } = await start(review);
    const input = { ref: review, ...identity, ...reviewReportInput("passed") };
    const first = await port.complete(input);
    const sealed = await snapshot();
    const unrelated = reportInput(
      Buffer.from(
        JSON.stringify({
          taskId: "T-002",
          reviewBlockRef: "T-002#R-001",
          verdict,
          content: "Checked"
        })
      )
    );
    await expect(port.complete({ ...input, ...unrelated })).rejects.toMatchObject(resultConflict);
    expect(await snapshot()).toEqual(sealed);
    const canonical = join(
      workspace.resultsDir,
      "T-001",
      "reviews",
      "R-001",
      "attempts",
      first.runId,
      "review-result.json"
    );
    const staging = join(
      workspace.resultsDir,
      "T-001",
      "blocks",
      "remote-review-staging",
      `${identity.executionAttemptId}.json`
    );
    expect(JSON.parse(await readFile(canonical, "utf8"))).toEqual(
      JSON.parse(await readFile(staging, "utf8"))
    );
    await expect(
      port.complete({
        ...input,
        ...reviewReportInput(verdict, verdict === "passed" ? "Changed" : "Checked")
      })
    ).rejects.toMatchObject(resultConflict);
    expect(await snapshot()).toEqual(sealed);
    expect(await port.complete(input)).toEqual(first);
    expect(await snapshot()).toEqual(sealed);
  });
});
