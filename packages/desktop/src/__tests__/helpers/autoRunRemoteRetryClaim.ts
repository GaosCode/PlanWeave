import { randomUUID } from "node:crypto";
import { readState } from "../../../../runtime/src/state";
import { withCurrentRunSessionStorage } from "../../../../runtime/src/runSessions/storageMutation";
import { deferred } from "./desktopProjectFixtures";
import { act } from "@testing-library/react";
import {
  createRemoteBlockRuntimePort,
  remoteBlockClaimInputSchema,
  resolveTaskCanvasWorkspace,
  assertRemoteBlockDispatchableInWorkspace
} from "@planweave-ai/runtime";
import { expect, it } from "vitest";
import {
  getDesktopRuntimeRefresh,
  resetDesktopRuntimeState
} from "../../../../runtime/src/desktop/runApi";
import {
  markBlockBlocked,
  unblockBlock
} from "../../../../runtime/src/taskManager/blockStatusMutations";
import { createAutoRunCoordinator } from "../../renderer/run/autoRunCoordinator";
import { desktopWorkspaceExecutionStartInputSchema } from "../../shared/workspaceExecution";
import { bridge, canvasId, renderRetry, sibling } from "../workspaceAgentEndpointBlockRetryFixture";
import { openHistoricalRetry } from "./autoRunHistoryGate";
import { holdHistoryReceipt } from "./autoRunLiveGrant";

async function liveClaim() {
  const viewer = createAutoRunCoordinator();
  const h = await renderRetry("online", "sibling", false, undefined, viewer);
  const { latestAutoRun: state, diagnostics } = await getDesktopRuntimeRefresh(h.ref);
  if (!state?.retryBlock?.eligible) throw new Error("Expected an eligible live retry");
  await act(async () => {
    viewer.publish({
      kind: "summary",
      current: viewer.captureSummaryRead(() => true),
      summary: { state, diagnostics }
    });
    h.current().setAutoRunState(state);
  });
  return { h, root: h.ref.projectRoot };
}

export function registerRemoteRetryClaims() {
  for (const source of ["history", "live"] as const) {
    it(`retains the ${source} cancellation identity after dispatch loses its grant`, async () => {
      const { h, root } =
        source === "history" ? await openHistoricalRetry("online") : await liveClaim();
      const started = deferred<void>();
      const release = deferred<void>();
      h.api.startWorkspaceExecution.mockImplementationOnce(async () => {
        started.resolve();
        await release.promise;
        throw Error("response lost after reset");
      });
      h.api.cancelWorkspaceExecutionStart.mockResolvedValue({
        version: "planweave.workspace-start-cancellation/v1",
        confirmed: true
      });
      let pending!: Promise<void>;
      await act(async () => {
        pending = h.retry();
        await Promise.race([
          started.promise,
          pending.then(() => {
            throw Error("missing start");
          })
        ]);
      });
      const input = h.api.startWorkspaceExecution.mock.calls[0][0];
      try {
        await resetDesktopRuntimeState(root, canvasId, { force: true, reason: "External reset" });
        h.rerender({ activeCanvas: "other" });
      } finally {
        await act(async () => {
          release.resolve();
          await pending;
        });
      }
      expect(h.api.cancelWorkspaceExecutionStart).toHaveBeenCalledWith(
        expect.objectContaining({
          input,
          startRequestId: input.startRequestId,
          actionId: expect.any(String)
        })
      );
      expect(
        new Set(h.api.cancelWorkspaceExecutionStart.mock.calls.map(([command]) => command.actionId))
          .size
      ).toBe(1);
      expect(h.api.startWorkspaceExecution).toHaveBeenCalledOnce();
      expect(h.setError).not.toHaveBeenCalledWith("response lost after reset");
    });
    it.each([
      "reset",
      "reblock",
      "aba",
      "ready",
      "wrong-attempt",
      "wrong-owner",
      "wrong-version",
      "wrong-run",
      "ordinary",
      "race"
    ] as const)(`guards ${source} released retry through owner write admission (%s)`, async (change) => {
      const { h, root } =
        source === "history" ? await openHistoricalRetry("online") : await liveClaim();
      const ref = sibling.blockRef;
      h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Controlled owner intercept"));
      await act(h.retry);
      expect(h.api.startWorkspaceExecution).toHaveBeenCalledOnce();
      const input = desktopWorkspaceExecutionStartInputSchema.parse(
        h.api.startWorkspaceExecution.mock.calls[0][0]
      );
      if (!("retry" in input) || !input.retry) throw new Error("Missing retry proof");
      const retry = input.retry;
      expect(retry).toMatchObject({
        runId: h.captured()?.owner?.runId,
        requestId: h.captured()?.requestId,
        runVersion: h.captured()?.runVersion,
        version: h.captured()?.version
      });
      const workspace = await resolveTaskCanvasWorkspace(root, canvasId);
      const port = createRemoteBlockRuntimePort({ projectRoot: workspace });
      const candidate = await port.inspect({ ref });
      const rawClaim = {
        ref,
        operationId: "retry-a",
        controlPlane: "owner" as const,
        sourceRevision: candidate.sourceRevision,
        graphFingerprint: candidate.graphFingerprint
      };
      const claim = { ...rawClaim, retry };
      const read = async () => (await readState(workspace.stateFile)).blocks[ref];
      await assertRemoteBlockDispatchableInWorkspace(workspace, ref, retry);
      expect(await read()).toMatchObject({ retryRelease: { version: retry.version } });
      if (change === "race") {
        const results = await Promise.allSettled([
          port.claim(claim),
          port.claim({ ...claim, operationId: "retry-b" })
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const block = await read();
        expect(block.status).toBe("in_progress");
        expect(block.retryRelease).toBeUndefined();
        expect(block.retryClaim).toMatch(/^[0-9a-f]{64}$/);
        const operationId = block.remoteOwnership?.operationId;
        if (!operationId) throw new Error("Missing winning operation");
        const before = await h.disk();
        await expect(port.claim({ ...claim, operationId })).resolves.toMatchObject({
          ownership: { operationId }
        });
        await expect(
          port.claim({ ...claim, operationId, retry: { ...retry, requestId: randomUUID() } })
        ).rejects.toThrow("auto_run_retry_stale");
        expect(await h.disk()).toBe(before);
        return;
      }
      if (change === "ordinary") {
        await port.claim(rawClaim);
        expect((await read()).retryRelease).toBeUndefined();
        await expect(port.claim(claim)).rejects.toThrow("auto_run_retry_stale");
        return;
      }
      if (change === "reset") {
        await resetDesktopRuntimeState(root, canvasId, { force: true, reason: "External reset" });
      } else if (change === "reblock" || change === "aba" || change === "ready") {
        await markBlockBlocked({ projectRoot: root, ref, reason: "Fresh blocker" });
        if (change === "ready")
          await unblockBlock({ projectRoot: root, ref, reason: "Manual release" });
        if (change === "aba") {
          const { latestAutoRun: fresh } = await getDesktopRuntimeRefresh(h.ref);
          const owner = h.captured()?.owner;
          if (!fresh?.retryBlockVersion || !owner) throw new Error("Missing replacement");
          const next = await bridge.captureAutoRunRetry(h.ref, sibling, ref, {
            ...owner,
            retryBlockVersion: fresh.retryBlockVersion
          });
          await bridge.unblockBlock(h.ref, ref, "Retry requested from Auto Run.", {
            retry: next,
            remote: true
          });
          expect((await read()).retryRelease?.version).not.toBe(retry.version);
        }
      } else if (change === "wrong-owner") retry.runVersion = "a".repeat(64);
      else if (change === "wrong-version") retry.version = randomUUID();
      else if (change === "wrong-run") retry.runId = "DESKTOP-RUN-4444";
      else retry.requestId = randomUUID();
      const before = await h.disk();
      await expect(port.claim(claim)).rejects.toThrow("auto_run_retry_stale");
      expect(await h.disk()).toBe(before);
      expect(bridge.startAutoRun).not.toHaveBeenCalled();
    });
    it(`checks the ${source} retry after waiting for another lock owner`, async () => {
      const { h, root } =
        source === "history" ? await openHistoricalRetry("online") : await liveClaim();
      const ref = sibling.blockRef;
      h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Controlled owner intercept"));
      await act(h.retry);
      const input = desktopWorkspaceExecutionStartInputSchema.parse(
        h.api.startWorkspaceExecution.mock.calls[0][0]
      );
      if (!("retry" in input) || !input.retry) throw new Error("Missing retry proof");
      const workspace = await resolveTaskCanvasWorkspace(root, canvasId);
      const port = createRemoteBlockRuntimePort({ projectRoot: workspace });
      const candidate = await port.inspect({ ref });
      const hold = deferred<void>();
      const locked = deferred<void>();
      const writer = withCurrentRunSessionStorage(workspace, async () => {
        locked.resolve();
        await hold.promise;
        await markBlockBlocked({ projectRoot: workspace, ref, reason: "Fresh blocker" });
        await unblockBlock({ projectRoot: workspace, ref, reason: "Manual release" });
        return h.disk();
      });
      await locked.promise;
      const pending = port.claim({
        ref,
        retry: input.retry,
        operationId: "retry-claim",
        controlPlane: "owner",
        sourceRevision: candidate.sourceRevision,
        graphFingerprint: candidate.graphFingerprint
      });
      hold.resolve();
      const [before] = await Promise.all([
        writer,
        expect(pending).rejects.toThrow("auto_run_retry_stale")
      ]);
      expect(await h.disk()).toBe(before);
      expect(await h.read()).toMatchObject({ status: "ready" });
    });
    it.each([
      "reset",
      "reblock",
      "unchanged"
    ] as const)(`checks ${source} retry at the real owner claim after an unannounced %s`, async (change) => {
      const { h, root } =
        source === "history" ? await openHistoricalRetry("online") : await liveClaim();
      const port = createRemoteBlockRuntimePort({ projectRoot: root });
      const held = holdHistoryReceipt(h, "online", "preview");
      const ref = sibling.blockRef;
      const claims: string[] = [];
      h.api.startWorkspaceExecution.mockImplementationOnce(async (raw) => {
        const input = desktopWorkspaceExecutionStartInputSchema.parse(structuredClone(raw));
        if (input.locator.kind !== "owner_canvas" || input.blockRef !== ref)
          throw new Error("Unexpected owner target");
        const candidate = await port.inspect({ ref });
        const claim = remoteBlockClaimInputSchema.parse({
          ref,
          operationId: "retry-operation",
          controlPlane: "owner",
          sourceRevision: candidate.sourceRevision,
          graphFingerprint: candidate.graphFingerprint,
          ...("retry" in input ? { retry: input.retry } : {})
        });
        await port.claim(claim);
        claims.push(claim.operationId);
        throw new Error("Controlled owner stops after claim");
      });
      let pending!: Promise<void>;
      let before: string;
      try {
        await act(async () => {
          pending = h.retry();
          await Promise.race([
            held.entered,
            pending.then(() => {
              throw new Error("Retry did not preview the released block");
            })
          ]);
        });
        expect(held.claim()).toMatchObject({ kind: "block", ref });
        expect(await h.read()).toMatchObject({ status: "ready" });
        expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
        if (change === "reset")
          await resetDesktopRuntimeState(root, canvasId, { force: true, reason: "External reset" });
        if (change === "reblock")
          await markBlockBlocked({ projectRoot: root, ref, reason: "New blocker" });
        before = await h.disk();
      } finally {
        await act(async () => {
          held.release();
          await pending;
        });
      }
      expect(bridge.startAutoRun).not.toHaveBeenCalled();
      expect(bridge.unblockBlock).toHaveBeenCalledOnce();
      expect(h.api.startWorkspaceExecution).toHaveBeenCalledOnce();
      if (change === "unchanged") {
        expect(claims).toEqual(["retry-operation"]);
        expect(await h.read()).toMatchObject({ status: "in_progress" });
      } else {
        expect.soft(claims).toEqual([]);
        expect.soft(await h.read()).toMatchObject({
          status: change === "reset" ? "ready" : "blocked"
        });
        expect(await h.disk()).toEqual(before);
      }
    });
  }
}
