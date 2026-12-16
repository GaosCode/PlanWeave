import { readFile, stat } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { readState, writeState } from "../state.js";
import {
  claimBlock,
  claimNext,
  createRemoteBlockRuntimePort,
  getCurrentWork,
  getExecutionStatus,
  releaseInProgressBlock,
  remoteBlockRetryAttemptInputSchema,
  submitBlockResult
} from "../taskManager/index.js";
import { createTestWorkspace, writeReport } from "./promptTestHelpers.js";
import {
  activeIdentity,
  claimIdentity,
  remoteManifest,
  reportInput
} from "./remoteBlockTestHelpers.js";
import { snapshotDirectory } from "./support/snapshotDirectory.js";

const first = "T-001#B-001";
const second = "T-002#B-001";
const third = "T-003#B-001";
const review = "T-001#R-001";

async function prepareFirst(maxConcurrent: number) {
  const manifest = remoteManifest({ parallel: true });
  manifest.execution.parallel.maxConcurrent = maxConcurrent;
  const task = manifest.nodes[0];
  if (task.type !== "task") throw new Error("Expected a task fixture.");
  for (const id of ["T-002", "T-003"]) {
    manifest.nodes.push({
      ...task,
      id,
      prompt: `nodes/${id}/prompt.md`,
      blocks: task.blocks.map((block) => ({
        ...block,
        prompt: `nodes/${id}/blocks/${block.id}.prompt.md`
      }))
    });
  }
  const { root: projectRoot, init } = await createTestWorkspace(manifest);
  const port = createRemoteBlockRuntimePort({ projectRoot });
  const identity = activeIdentity(await port.inspect({ ref: first }));
  await port.claim({ ref: first, ...claimIdentity(identity) });
  return { projectRoot, port, identity, ...init.workspace };
}

describe("remote and local claim capacity", () => {
  it.each(["preparing", "active"])("keeps a single slot occupied while %s", async (phase) => {
    const { projectRoot, port, identity, stateFile, resultsDir } = await prepareFirst(1);
    if (phase === "active") await port.activate({ ref: first, ...identity });
    const state = await readFile(stateFile);
    const { ino, mtimeMs } = await stat(stateFile);
    const results = await snapshotDirectory(resultsDir);
    const status = await getExecutionStatus({ projectRoot });
    expect(status.nextClaimable).toEqual([]);
    expect(status.nextParallelDispatchable).toEqual([]);
    expect((await getCurrentWork({ projectRoot })).items).toEqual([]);
    expect(await claimNext({ projectRoot, parallel: true, dryRun: true })).toMatchObject({
      kind: "batch",
      reason: "at_capacity",
      refs: [first]
    });
    const none = { kind: "none", reason: "no_claimable_blocks" };
    expect(await claimNext({ projectRoot, dryRun: true })).toEqual(none);
    expect(await readFile(stateFile)).toEqual(state);
    expect(await snapshotDirectory(resultsDir)).toEqual(results);
    expect(await claimNext({ projectRoot })).toEqual(none);
    expect(await readFile(stateFile)).toEqual(state);
    expect(await stat(stateFile)).toMatchObject({ ino, mtimeMs });
  });

  it("offers an independent peer and retains both owners on sequential claim", async () => {
    const { projectRoot, port, identity, stateFile } = await prepareFirst(2);
    await port.activate({ ref: first, ...identity });
    const status = await getExecutionStatus({ projectRoot });
    expect(status.nextClaimable).toEqual([second, third]);
    expect(status.claimHints.find((hint) => hint.ref === second)).toMatchObject({
      ready: true,
      dispatchable: true,
      recommendedCommand: `planweave claim ${second}`
    });
    const claimed = await claimNext({ projectRoot });
    expect(claimed).toMatchObject({
      kind: "block",
      ref: second,
      reason: "claimed",
      submissionAttemptId: expect.any(String)
    });
    const state = await readState(stateFile);
    expect(state.currentRefs).toEqual([first, second]);
    expect(state.blocks[first].remoteOwnership).toMatchObject(identity);
    expect(await claimNext({ projectRoot })).toEqual({ ...claimed, reason: "current" });
    expect(await claimNext({ projectRoot, parallel: true })).toMatchObject({
      kind: "batch",
      reason: "at_capacity",
      refs: [first, second]
    });
  });

  it("rechecks remote review admission after inspection", async () => {
    const { projectRoot, port, identity, stateFile } = await prepareFirst(1);
    await port.activate({ ref: first, ...identity });
    await port.complete({ ref: first, ...identity, ...reportInput(Buffer.from("done\n")) });
    const candidate = await port.inspect({ ref: review });
    await claimBlock({ projectRoot, ref: second });
    const state = await readFile(stateFile);
    const rejected = { code: "remote_block_not_dispatchable" };
    await expect(port.inspect({ ref: review })).rejects.toMatchObject(rejected);
    await expect(
      port.claim({ ref: review, ...claimIdentity(activeIdentity(candidate)) })
    ).rejects.toMatchObject(rejected);
    expect(await readFile(stateFile)).toEqual(state);
  });

  it("excludes another review from ordinary, parallel fallback and remote admission", async () => {
    const { projectRoot, port, identity, stateFile } = await prepareFirst(2);
    await port.activate({ ref: first, ...identity });
    await port.complete({ ref: first, ...identity, ...reportInput(Buffer.from("done\n")) });
    await claimBlock({ projectRoot, ref: second });
    await submitBlockResult({
      projectRoot,
      ref: second,
      reportPath: await writeReport(projectRoot, "second.md")
    });
    const owner = activeIdentity(await port.inspect({ ref: review }));
    await port.claim({ ref: review, ...claimIdentity(owner) });
    const state = await readFile(stateFile);
    const other = "T-002#R-001";
    await expect(port.inspect({ ref: other })).rejects.toMatchObject({
      code: "remote_block_not_dispatchable"
    });
    expect(await claimNext({ projectRoot, blockType: "review", parallel: true })).toMatchObject({
      kind: "batch",
      reason: "at_capacity",
      refs: [review]
    });
    expect(await claimBlock({ projectRoot, ref: other })).toMatchObject({ kind: "none" });
    expect(await readFile(stateFile)).toEqual(state);
    expect(await claimNext({ projectRoot })).toMatchObject({ kind: "block", ref: third });
    expect(await readState(stateFile)).toMatchObject({
      currentRefs: [review, third],
      currentReviewBlockRef: review
    });
  });

  it("does not replace another active review with late feedback from an interrupted review", async () => {
    const { projectRoot, port, identity, stateFile, resultsDir } = await prepareFirst(2);
    await port.activate({ ref: first, ...identity });
    await port.complete({ ref: first, ...identity, ...reportInput(Buffer.from("done\n")) });
    await claimBlock({ projectRoot, ref: second });
    await submitBlockResult({
      projectRoot,
      ref: second,
      reportPath: await writeReport(projectRoot, "second.md")
    });
    const owner = activeIdentity(await port.inspect({ ref: review }));
    await port.claim({ ref: review, ...claimIdentity(owner) });
    await port.activate({ ref: review, ...owner });
    await port.markInterrupted({
      ref: review,
      ...owner,
      interruption: { reason: "transport_lost", resumable: true }
    });
    const other = "T-002#R-001";
    await claimBlock({ projectRoot, ref: other });
    const before = await readFile(stateFile);
    const results = await snapshotDirectory(resultsDir);
    const complete = (verdict: "passed" | "needs_changes") =>
      port.complete({
        ref: review,
        ...owner,
        ...reportInput(
          Buffer.from(
            JSON.stringify({
              reviewBlockRef: review,
              taskId: "T-001",
              verdict,
              content: "Review outcome"
            })
          )
        )
      });
    await expect(complete("needs_changes")).rejects.toMatchObject({
      code: "remote_block_not_dispatchable"
    });
    expect(await readFile(stateFile)).toEqual(before);
    expect(await snapshotDirectory(resultsDir)).toEqual(results);
    await expect(complete("passed")).resolves.toMatchObject({ status: "completed" });
    expect(await readState(stateFile)).toMatchObject({
      currentRefs: [other],
      currentReviewBlockRef: other
    });
  });

  it("releases only the local review pointers while retaining a remote peer", async () => {
    const { projectRoot, port, identity, stateFile } = await prepareFirst(2);
    await port.activate({ ref: first, ...identity });
    await claimBlock({ projectRoot, ref: second });
    await submitBlockResult({
      projectRoot,
      ref: second,
      reportPath: await writeReport(projectRoot, "second.md")
    });
    const other = "T-002#R-001";
    await claimBlock({ projectRoot, ref: other });
    expect((await readState(stateFile)).currentReviewBlockRef).toBe(other);
    await releaseInProgressBlock({ projectRoot, ref: other });
    expect(await readState(stateFile)).toMatchObject({
      currentRefs: [first],
      currentReviewBlockRef: null,
      blocks: { [first]: { remoteOwnership: identity } }
    });
  });

  it.each([
    true,
    false
  ])("reacquires a released slot exactly once (resumable=%s)", async (resumable) => {
    const { projectRoot, port, identity, stateFile } = await prepareFirst(1);
    await port.activate({ ref: first, ...identity });
    await port.markInterrupted({
      ref: first,
      ...identity,
      interruption: resumable
        ? { reason: "transport_lost", resumable: true }
        : { reason: "acp_session_lost", resumable: false }
    });
    await claimBlock({ projectRoot, ref: second });
    const recover = () =>
      resumable
        ? port.resumeAttempt({ ref: first, ...identity })
        : port.retryAttempt(
            remoteBlockRetryAttemptInputSchema.parse({
              ref: first,
              ...identity,
              newDispatchId: "dispatch-002",
              newExecutionAttemptId: "attempt-002"
            })
          );
    const state = await readFile(stateFile);
    await expect(recover()).rejects.toMatchObject({ code: "remote_block_not_dispatchable" });
    expect(await readFile(stateFile)).toEqual(state);
    await releaseInProgressBlock({ projectRoot, ref: second });
    const recovered = await recover();
    expect(recovered.status).toBe("in_progress");
    expect(await recover()).toEqual(recovered);
    expect((await readState(stateFile)).currentRefs).toEqual([first]);
    expect(await claimNext({ projectRoot })).toMatchObject({ kind: "none" });
  });

  it("keeps an interrupted claim released on replay and rejects a stale active pointer", async () => {
    const { projectRoot, port, identity, stateFile } = await prepareFirst(1);
    await port.activate({ ref: first, ...identity });
    await port.markInterrupted({
      ref: first,
      ...identity,
      interruption: { reason: "transport_lost", resumable: true }
    });
    const released = await readState(stateFile);
    expect(released.currentRefs).toEqual([]);
    await port.claim({ ref: first, ...claimIdentity(identity) });
    expect(await readState(stateFile)).toEqual(released);

    await writeState(stateFile, { ...released, currentRefs: [first] });
    const before = await readFile(stateFile);
    const conflict = { code: "remote_ownership_status_conflict" };
    await expect(claimNext({ projectRoot, dryRun: true })).rejects.toMatchObject(conflict);
    await expect(claimNext({ projectRoot })).rejects.toMatchObject(conflict);
    await expect(port.resumeAttempt({ ref: first, ...identity })).rejects.toMatchObject(conflict);
    expect(await readFile(stateFile)).toEqual(before);
  });

  it("rejects a lost remote reference without reconstructing it", async () => {
    const { projectRoot, port, identity, stateFile } = await prepareFirst(2);
    await port.activate({ ref: first, ...identity });
    await writeState(stateFile, { ...(await readState(stateFile)), currentRefs: [] });
    const before = await readFile(stateFile);
    const conflict = { code: "remote_ownership_status_conflict" };
    await expect(claimNext({ projectRoot, dryRun: true })).rejects.toMatchObject(conflict);
    await expect(claimNext({ projectRoot })).rejects.toMatchObject(conflict);
    await expect(claimBlock({ projectRoot, ref: second, dispatch: true })).rejects.toMatchObject(
      conflict
    );
    await expect(port.inspect({ ref: second })).rejects.toMatchObject(conflict);
    expect(await readFile(stateFile)).toEqual(before);
  });
});
