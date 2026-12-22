import { resetDesktopRuntimeState } from "../../../../runtime/src/desktop/runApi";
import { createRemoteBlockRuntimePort } from "@planweave-ai/runtime";
import {
  markBlockBlocked,
  unblockBlock
} from "../../../../runtime/src/taskManager/blockStatusMutations";
import { deferred } from "./desktopProjectFixtures";

import { act } from "@testing-library/react";
import { expect, it } from "vitest";
import {
  bridge,
  task,
  project,
  renderRetry,
  sibling,
  target
} from "../workspaceAgentEndpointBlockRetryFixture";
for (const scope of [task, project]) {
  it("drops the " + scope.kind + " authorization before a mixed ready continuation", async () => {
    const h = await renderRetry("online", "sibling", true);
    const preview = h.previewClaimNext.getMockImplementation()!;
    h.previewClaimNext
      .mockImplementationOnce(preview)
      .mockResolvedValue({ kind: "none", reason: "no_claimable_blocks" });
    await act(() => h.run(scope));
    expect(bridge.preflightAutoRunRetry).toHaveBeenCalledTimes(2);
    expect(bridge.startAutoRun).toHaveBeenCalledExactlyOnceWith(h.ref, target, 1, {
      tmuxEnabled: false
    });
    expect(h.previewClaimNext.mock.calls.length).toBeGreaterThan(1);
    expect(bridge.unblockBlock).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  });
  it.each(["target", "sibling"] as const)(
    "refuses mixed " + scope.kind + " retry of %s before scheduling",
    async (source) => {
      const h = await renderRetry("online", source);
      const before = await h.disk();
      await act(() => h.run(scope));
      expect(h.previewClaimNext).not.toHaveBeenCalled();
      expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
      expect(bridge.startAutoRun).not.toHaveBeenCalled();
      expect(await h.disk()).toEqual(before);
      expect(h.setError).toHaveBeenCalledWith(expect.stringMatching(/retry.*block|单独重试/i));
      expect(bridge.unblockBlock).not.toHaveBeenCalled();
      if (source === "sibling") {
        const previous = h.captured()?.requestId;
        const port = createRemoteBlockRuntimePort({ projectRoot: h.ref.projectRoot });
        const ref = sibling.blockRef;
        h.api.startWorkspaceExecution.mockImplementationOnce(async (input) => {
          if (!("retry" in input) || !input.retry || input.blockRef !== ref)
            throw Error("Missing explicit retry");
          const candidate = await port.inspect({ ref });
          await port.claim({
            ref,
            retry: input.retry,
            operationId: "explicit-retry",
            controlPlane: "owner",
            sourceRevision: candidate.sourceRevision,
            graphFingerprint: candidate.graphFingerprint
          });
          throw Error("Controlled interruption after explicit claim");
        });
        await act(h.retry);
        expect(h.captured()?.requestId).not.toBe(previous);
        expect(bridge.unblockBlock).toHaveBeenCalledOnce();
        expect(h.api.startWorkspaceExecution).toHaveBeenCalledOnce();
        expect(bridge.startAutoRun).not.toHaveBeenCalled();
        expect(await port.query({ ref, operationId: "explicit-retry" })).toMatchObject({
          ownership: { phase: "preparing" }
        });
      }
    }
  );
}

for (const scope of [task, project]) {
  for (const source of ["target", "sibling"] as const) {
    it.each([
      "admission",
      "preview",
      "cancel",
      "reset",
      "preview-reset",
      "preview-cancel"
    ] as const)("guards mixed " + scope.kind + " " + source + " at %s", async (stage) => {
      const h = await renderRetry("online", source);
      const projectRoot = h.ref.projectRoot;
      const ref = (source === "target" ? target : sibling).blockRef;
      const gate = deferred<void>();
      const entered = deferred<void>();
      if (stage.startsWith("preview")) {
        await unblockBlock({ projectRoot, ref, reason: "released" });
        const preview = h.previewClaimNext.getMockImplementation()!;
        h.previewClaimNext.mockImplementationOnce(async (...args) => {
          const result = await preview(...args);
          entered.resolve();
          await gate.promise;
          return result;
        });
      } else {
        const preflight = bridge.preflightAutoRunRetry.getMockImplementation()!;
        bridge.preflightAutoRunRetry.mockImplementationOnce(async (...args) => {
          entered.resolve();
          await gate.promise;
          return preflight(...args);
        });
      }
      h.previewClaimNext.mockRejectedValue(new Error("unexpected preview"));
      let pending!: Promise<void>;
      await act(async () => {
        pending = h.run(scope);
        await entered.promise;
      });
      try {
        if (stage.endsWith("cancel")) await act(h.stop);
        else if (stage.endsWith("reset"))
          await resetDesktopRuntimeState(projectRoot, h.ref.canvasId, {
            force: true,
            reason: "external reset"
          });
        else await markBlockBlocked({ projectRoot, ref, reason: "same record, new generation" });
        const disk = await h.disk();
        await act(async () => {
          gate.resolve();
          await pending;
        });
        expect(await h.disk()).toBe(disk);
        expect(h.previewClaimNext).toHaveBeenCalledTimes(stage.startsWith("preview") ? 1 : 0);
        expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
        expect(bridge.startAutoRun).not.toHaveBeenCalled();
        expect(bridge.unblockBlock).not.toHaveBeenCalled();
      } finally {
        gate.resolve();
      }
    });
  }
}
