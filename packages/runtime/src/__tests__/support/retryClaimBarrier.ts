import * as executors from "../../autoRun/executors.js";
import { stopAutoRun } from "../../desktop/runApi.js";
import { expect, vi } from "vitest";
import * as steps from "../../taskManager/autoRunStep.js";
import { resetRuntimeState } from "../../runSessions/reset.js";
import { getRunSession } from "../../runSessions/index.js";
import { markBlockBlocked } from "../../taskManager/blockStatusMutations.js";
import { claimBlock } from "../../taskManager/claimScheduler.js";
import { readState } from "../../state.js";
import { readRawPersistedAutoRunState } from "../../desktop/runStateRepository.js";
import type { ProjectWorkspace } from "../../types.js";

export const races = ["reset", "reblock", "claim", "stop"] as const;

export async function verifyClaimBarrier(
  projectRoot: ProjectWorkspace,
  mode: (typeof races)[number],
  start: () => Promise<{ runId: string }>
) {
  const ref = "T-001#B-001";
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const original = steps.runAutoRunStep;
  const stepped = Promise.withResolvers<void>();
  const executed = vi.fn();
  const adapter = vi.spyOn(executors, "createExecutorAdapter");
  const barrier = vi.spyOn(steps, "runAutoRunStep").mockImplementationOnce(async (input) => {
    reached.resolve();
    await release.promise;
    return original({ ...input, onClaimActivity: executed }).finally(stepped.resolve);
  });
  try {
    const { runId } = await start();
    await reached.promise;
    const before = await readState(projectRoot.stateFile);
    expect(before.blocks[ref].status).toBe("ready");
    expect(before.currentRefs).toEqual([]);
    if (mode === "stop") {
      expect((await stopAutoRun(runId)).phase).toBe("stopped");
      release.resolve();
      await stepped.promise;
      expect(adapter).not.toHaveBeenCalled();
      expect(executed).not.toHaveBeenCalled();
      expect(await readState(projectRoot.stateFile)).toEqual(before);
      return;
    }
    if (mode === "reset") await resetRuntimeState({ projectRoot });
    if (mode === "reblock") await markBlockBlocked({ projectRoot, ref, reason: "replaced" });
    if (mode === "claim") await claimBlock({ projectRoot, ref });
    const external = await readState(projectRoot.stateFile);
    expect(external.blocks[ref].status).toBe(
      mode === "reset" ? "ready" : mode === "claim" ? "in_progress" : "blocked"
    );
    release.resolve();
    await vi.waitFor(async () =>
      expect(await readRawPersistedAutoRunState(projectRoot, runId)).toMatchObject({
        phase: "failed"
      })
    );
    const result = await readRawPersistedAutoRunState(projectRoot, runId);
    if (!result?.runSessionId) throw new Error("Missing retry Session");
    expect(result).toMatchObject({ phase: "failed", error: "auto_run_retry_stale", stepCount: 0 });
    expect(adapter).not.toHaveBeenCalled();
    expect(executed).not.toHaveBeenCalled();
    expect(await readState(projectRoot.stateFile)).toEqual(external);
    const sessionId = result.runSessionId;
    await vi.waitFor(async () =>
      expect((await getRunSession(projectRoot, sessionId)).session?.phase).toBe("failed")
    );
    const session = await getRunSession(projectRoot, sessionId);
    expect(session.session?.phase).toBe("failed");
  } finally {
    release.resolve();
    barrier.mockRestore();
    adapter.mockRestore();
  }
}
