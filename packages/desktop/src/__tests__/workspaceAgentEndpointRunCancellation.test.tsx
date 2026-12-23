/* @vitest-environment jsdom */

import { act, renderHook } from "@testing-library/react";
import { useDesktopErrorState } from "../renderer/hooks/useDesktopErrorState";
import { desktopWorkspaceExecutionCancellationRecoverySchema } from "../shared/workspaceExecution";
import type { RemoteOperationObservation } from "@planweave-ai/collaboration-protocol/remote-run";
import { describe, expect, it, vi } from "vitest";
import { deferred } from "./helpers/desktopProjectFixtures";
import { useWorkspaceAgentEndpointRun } from "../renderer/hooks/useWorkspaceAgentEndpointRun";
import type {
  DesktopWorkspaceExecutionCancellationRecovery as Recovery,
  PlanWeaveWorkspaceExecutionApi
} from "../shared/workspaceExecution";
import { graph, project, operation, renderRun } from "./workspaceAgentEndpointRunTestFixture";

describe("workspace Agent Endpoint cancellation", () => {
  const message = "owner_recovery_pending:offline:T-001#B-001";
  it.each([
    { mode: "settled", pending: false, expected: null },
    {
      mode: "another pending",
      pending: true,
      expected: "owner_recovery_pending:unavailable:T-002#B-001"
    },
    { mode: "new error", pending: true, expected: "new error" },
    { mode: "same text republished", pending: false, expected: message }
  ])("retires only the owned recovery notice on $mode", async ({ mode, pending, expected }) => {
    const errors = renderHook(useDesktopErrorState);
    const first = { blockRef: "T-001#B-001", error: "offline" };
    const second = { blockRef: "T-002#B-001", error: "unavailable" };
    const recovered = (pendingOwnerRetries: (typeof first)[]) => ({
      version: "planweave.workspace-cancellation-recovery/v1",
      starts: [],
      sessions: [],
      pendingOwnerRetries
    });
    const recover = vi
      .fn(async () => recovered(pending ? [second] : []))
      .mockResolvedValueOnce(recovered(pending ? [first, second] : [first]));
    const h = renderRun({
      errors: errors.result.current,
      recoverWorkspaceExecutionCancellations: recover
    });
    try {
      await act(async () => {});
      expect(errors.result.current.error).toBe(message);
      if (mode === "new error") act(() => errors.result.current.setError("new error"));
      if (mode === "same text republished") act(() => errors.result.current.setError(message));
      await act(async () =>
        vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2), { timeout: 3000 })
      );
      expect(errors.result.current.error).toBe(expected);
    } finally {
      h.unmount();
      errors.unmount();
    }
  });
  it("keeps an unresolved retry scoped to its original block and reports the same failure once", async () => {
    const recover = vi.fn(async () => ({
      version: "planweave.workspace-cancellation-recovery/v1",
      starts: [],
      sessions: [],
      pendingOwnerRetries: [{ blockRef: "T-002#B-001", error: "remote_observation_unavailable" }]
    }));
    const h = renderRun({ recoverWorkspaceExecutionCancellations: recover });
    try {
      await act(async () =>
        vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2), { timeout: 3000 })
      );
      expect(h.setError).toHaveBeenCalledExactlyOnceWith(
        "owner_recovery_pending:remote_observation_unavailable:T-002#B-001"
      );
      await act(() => h.result.current({ kind: "block", blockRef: "T-001#B-001" }));
      expect(h.startWorkspaceExecution).toHaveBeenCalledOnce();
    } finally {
      h.unmount();
    }
  });
  it("tracks a recovered owner without redispatching or cancelling it", async () => {
    const blockRef = "T-001#B-001";
    const recover = vi
      .fn(async () => ({
        version: "planweave.workspace-cancellation-recovery/v1",
        starts: [],
        sessions: [],
        pendingOwnerRetries: [] as { blockRef: string; error: string | null }[]
      }))
      .mockResolvedValueOnce({
        version: "planweave.workspace-cancellation-recovery/v1",
        starts: [],
        sessions: [],
        pendingOwnerRetries: [{ blockRef, error: null }]
      });
    const h = renderRun({ recoverWorkspaceExecutionCancellations: recover });
    try {
      await act(() => h.result.current({ kind: "block", blockRef }));
      expect(h.startWorkspaceExecution).not.toHaveBeenCalled();
      expect(h.cancelWorkspaceExecution).not.toHaveBeenCalled();
      await act(async () =>
        vi.waitFor(() => expect(recover).toHaveBeenCalledTimes(2), { timeout: 3000 })
      );
      await act(() => h.result.current({ kind: "block", blockRef }));
      expect(h.startWorkspaceExecution).toHaveBeenCalledOnce();
    } finally {
      h.unmount();
    }
  });
  it.each([
    "Stop",
    "scope switch"
  ] as const)("retains the same Stop request after an accepted start rejects on %s", async (source) => {
    let rejectStart!: (error: Error) => void;
    const start = vi.fn(
      () =>
        new Promise<never>((_resolve, reject) => {
          rejectStart = reject;
        })
    );
    let confirmed = false;
    const cancelStart = vi.fn(async () => ({
      version: "planweave.workspace-start-cancellation/v1",
      confirmed
    }));
    const h = renderRun({
      startWorkspaceExecution: start,
      cancelWorkspaceExecutionStart: cancelStart
    });
    let run!: Promise<void>;
    act(() => {
      run = h.result.current({ kind: "block", blockRef: "T-001#B-001" });
    });
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    let stopped: Promise<unknown> | undefined;
    if (source === "Stop") stopped = h.result.current.stop().catch(() => undefined);
    else act(() => h.rerender({ authorityKey: "workspace-authority-2" }));
    await act(async () => {
      rejectStart(new Error("accepted response lost"));
      await run;
      await stopped;
    });
    expect(h.lifecycle.onCancelled).not.toHaveBeenCalled();
    if (source === "scope switch") {
      expect(h.result.current.cancellation).toBeNull();
      act(() => h.rerender({ authorityKey: "workspace-authority-1" }));
    }
    expect(h.result.current.cancellation).toMatchObject({
      phase: "failed",
      sessions: [{ blockRef: "T-001#B-001", status: "failed" }]
    });
    expect(cancelStart).toHaveBeenCalled();
    confirmed = true;
    await act(() => h.result.current.stop());
    expect(cancelStart.mock.calls.at(-1)).toEqual(cancelStart.mock.calls[0]);
    expect(h.result.current.cancellation).toBeNull();
    expect(start).toHaveBeenCalledOnce();
  });
  it.each([
    "follow failure",
    "scope switch",
    "unmount"
  ] as const)("requests remote cancellation after returned start on %s", async (source) => {
    let rejectFollow!: (error: Error) => void;
    const follow = vi.fn(
      () =>
        new Promise<never>((_, reject) => {
          rejectFollow = reject;
        })
    );
    const h = renderRun({ followWorkspaceExecution: follow });
    const confirmed = await h.cancelWorkspaceExecution();
    h.cancelWorkspaceExecution.mockClear();
    h.cancelWorkspaceExecution.mockRejectedValueOnce(new Error("cancel response lost"));
    h.cancelWorkspaceExecution.mockResolvedValue(confirmed);
    let run!: Promise<void>;
    act(() => {
      run = h.result.current({ kind: "block", blockRef: "T-001#B-001" });
    });
    await vi.waitFor(() => expect(follow).toHaveBeenCalledOnce(), { timeout: 5000 });
    if (source === "scope switch") act(() => h.rerender({ authorityKey: "workspace-authority-2" }));
    if (source === "unmount") h.unmount();
    await act(async () => {
      rejectFollow(new Error("follow unavailable"));
      await run;
    });
    expect(h.cancelWorkspaceExecution).toHaveBeenCalledOnce();
    if (source === "unmount") return;
    if (source === "scope switch") {
      expect(h.result.current.cancellation).toBeNull();
      expect(h.setError).not.toHaveBeenCalled();
      h.rerender({ authorityKey: "workspace-authority-1" });
    }
    expect(h.result.current.cancellation).toMatchObject({
      phase: "failed",
      sessions: [{ status: "failed", error: "cancel response lost" }]
    });
    await act(() => h.result.current.stop());
    expect(h.cancelWorkspaceExecution.mock.calls[1]).toEqual(
      h.cancelWorkspaceExecution.mock.calls[0]
    );
    expect(h.result.current.cancellation).toBeNull();
  });

  it("settles a cancellation reported by the execution composer without a failure banner", async () => {
    const { result, lifecycle, setError } = renderRun({
      remoteTerminal: operation("cancelled")
    });
    await act(() => result.current({ kind: "block", blockRef: "T-001#B-001" }));
    expect(lifecycle.onCancelled).toHaveBeenCalledOnce();
    expect(lifecycle.onCompleted).not.toHaveBeenCalled();
    expect(lifecycle.onFailed).not.toHaveBeenCalled();
    expect(setError).not.toHaveBeenCalled();
  });

  it("retains pre-dispatch cancellation failure and retries with the same session and action", async () => {
    const { result, startWorkspaceExecution, cancelWorkspaceExecution, lifecycle } = renderRun();
    const confirmed = await cancelWorkspaceExecution();
    cancelWorkspaceExecution.mockClear();
    cancelWorkspaceExecution.mockRejectedValueOnce(new Error("observe unavailable"));
    cancelWorkspaceExecution.mockResolvedValue(confirmed);
    let run: Promise<void> | undefined;
    act(() => {
      run = result.current({ kind: "block", blockRef: "T-001#B-001" });
    });
    await vi.waitFor(() => expect(startWorkspaceExecution).toHaveBeenCalledOnce());
    await act(async () => {
      await expect(result.current.stop()).rejects.toThrow("workspace_remote_scope_cancel_failed");
    });
    await act(() => run);
    expect(lifecycle.onCancelled).not.toHaveBeenCalled();
    await act(() => result.current.stop());
    expect(cancelWorkspaceExecution).toHaveBeenCalledTimes(2);
    expect(cancelWorkspaceExecution.mock.calls[1]).toEqual(cancelWorkspaceExecution.mock.calls[0]);
    expect(lifecycle.onCancelled).toHaveBeenCalledOnce();
  });

  it("shares only the in-flight cancellation and waits for remote confirmation", async () => {
    const { result, startWorkspaceExecution, cancelWorkspaceExecution, lifecycle } = renderRun();
    const confirmed = await cancelWorkspaceExecution();
    cancelWorkspaceExecution.mockClear();
    let release = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    cancelWorkspaceExecution.mockImplementation(async () => {
      await gate;
      return confirmed;
    });
    let run: Promise<void> | undefined;
    act(() => {
      run = result.current({ kind: "block", blockRef: "T-001#B-001" });
    });
    await vi.waitFor(() => expect(startWorkspaceExecution).toHaveBeenCalledOnce());
    const first = result.current.stop();
    const second = result.current.stop();
    await act(() => run);
    expect(lifecycle.onCancelled).not.toHaveBeenCalled();
    expect(cancelWorkspaceExecution).toHaveBeenCalledOnce();
    release();
    await act(async () => {
      await Promise.all([first, second]);
    });
    expect(lifecycle.onCancelled).toHaveBeenCalledOnce();
  });

  it("retains a late-start session when its first cancellation is unconfirmed", async () => {
    let releaseStart = () => undefined;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const { result, startWorkspaceExecution, cancelWorkspaceExecution, lifecycle } = renderRun({
      startGate
    });
    const confirmed = await cancelWorkspaceExecution();
    cancelWorkspaceExecution.mockClear();
    cancelWorkspaceExecution.mockRejectedValueOnce(new Error("response lost"));
    cancelWorkspaceExecution.mockResolvedValue(confirmed);
    let run: Promise<void> | undefined;
    act(() => {
      run = result.current({ kind: "block", blockRef: "T-001#B-001" });
    });
    await vi.waitFor(() => expect(startWorkspaceExecution).toHaveBeenCalledOnce());
    const stop = result.current.stop();
    const failedStop = expect(stop).rejects.toThrow("workspace_remote_scope_cancel_failed");
    releaseStart();
    await act(async () => {
      await failedStop;
      await run;
    });
    expect(lifecycle.onCancelled).not.toHaveBeenCalled();
    await act(() => result.current.stop());
    expect(cancelWorkspaceExecution).toHaveBeenCalledTimes(2);
    expect(cancelWorkspaceExecution.mock.calls[1]).toEqual(cancelWorkspaceExecution.mock.calls[0]);
    expect(lifecycle.onCancelled).toHaveBeenCalledOnce();
  });

  it("waits for a pending Workspace start before stop cancels the exact returned session once", async () => {
    let releaseStart = () => undefined;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const { result, startWorkspaceExecution, cancelWorkspaceExecution, lifecycle } = renderRun({
      startGate
    });

    let run: Promise<void> | undefined;
    act(() => {
      run = result.current({ kind: "block", blockRef: "T-001#B-001" });
    });
    await vi.waitFor(() => expect(startWorkspaceExecution).toHaveBeenCalledOnce());

    let stopSettled = false;
    const stop = result.current.stop().then(() => {
      stopSettled = true;
    });
    await Promise.resolve();
    expect(stopSettled).toBe(false);

    releaseStart();
    await act(() => stop);
    await act(() => run);

    expect(cancelWorkspaceExecution).toHaveBeenCalledTimes(1);
    expect(cancelWorkspaceExecution).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "SESSION-0001", blockRef: "T-001#B-001" })
    );
    expect(lifecycle.onCancelled).toHaveBeenCalledOnce();
  });

  it("cancels a pending Workspace start once when its authority scope changes", async () => {
    let releaseStart = () => undefined;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const { result, rerender, startWorkspaceExecution, cancelWorkspaceExecution, lifecycle } =
      renderRun({ startGate });

    let run: Promise<void> | undefined;
    act(() => {
      run = result.current({ kind: "block", blockRef: "T-001#B-001" });
    });
    await vi.waitFor(() => expect(startWorkspaceExecution).toHaveBeenCalledOnce());

    rerender({ authorityKey: "workspace-authority-2" });
    releaseStart();
    await act(() => run);

    expect(cancelWorkspaceExecution).toHaveBeenCalledTimes(1);
    expect(cancelWorkspaceExecution).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "SESSION-0001", blockRef: "T-001#B-001" })
    );
    expect(lifecycle.onCancelled).toHaveBeenCalledOnce();
  });

  it("durably cancels an active collaboration remote operation when endpoint scope stops", async () => {
    const waitForTerminal = vi.fn(
      async (input: { signal?: AbortSignal }) =>
        new Promise<RemoteOperationObservation>((_resolve, reject) => {
          input.signal?.addEventListener(
            "abort",
            () => reject(new Error("remote_task_run_cancelled")),
            { once: true }
          );
        })
    );
    const { result, dispatch, cancelWorkspaceExecution, lifecycle, setError } = renderRun({
      waitForTerminal
    });

    let run: Promise<void> | undefined;
    act(() => {
      run = result.current({ kind: "block", blockRef: "T-001#B-001" });
    });
    await vi.waitFor(() => expect(dispatch).toHaveBeenCalledOnce());

    await act(() => result.current.stop());
    await act(() => run);

    expect(cancelWorkspaceExecution).toHaveBeenCalledWith(
      expect.objectContaining({
        blockRef: "T-001#B-001",
        sessionId: "SESSION-0001",
        reason: "Desktop Auto Run stop requested."
      })
    );
    expect(lifecycle.onCancelled).toHaveBeenCalledOnce();
    expect(setError).not.toHaveBeenCalled();
  });
});

describe("local owner recovery identity", () => {
  const initial = { canvasId: "canvas-main", operatorProfileId: "op1", humanPrincipalId: "human" };
  const blockRef = "T-001#B-001";
  const empty: Recovery = {
    version: "planweave.workspace-cancellation-recovery/v1",
    starts: [],
    sessions: [],
    pendingOwnerRetries: []
  };
  const pending = {
    ...empty,
    pendingOwnerRetries: [{ blockRef, error: "remote_observation_unavailable" }]
  };
  const message = "owner_recovery_pending:remote_observation_unavailable:T-001#B-001";

  function setup() {
    vi.useFakeTimers();
    const first = deferred<Recovery>();
    const next = deferred<Recovery>();
    const recover = vi
      .fn<PlanWeaveWorkspaceExecutionApi["recoverWorkspaceExecutionCancellations"]>()
      .mockResolvedValue(empty)
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(next.promise);
    const workspaceExecutionApi = {
      recoverWorkspaceExecutionCancellations: recover,
      cancelWorkspaceExecutionStart: vi.fn(),
      startWorkspaceExecution: vi.fn(),
      followWorkspaceExecution: vi.fn(),
      respondWorkspaceExecution: vi.fn(),
      cancelWorkspaceExecution: vi.fn(),
      remoteAcpConversation: vi.fn()
    };
    const start = vi.fn(async () => null);
    const published = vi.fn();
    const hook = renderHook(
      ({ canvasId, operatorProfileId, humanPrincipalId }) => {
        const errors = useDesktopErrorState();
        const run = useWorkspaceAgentEndpointRun({
          activeProjectId: graph.projectId,
          canvasBinding: null,
          canvasLocator: { kind: "local", projectId: graph.projectId, canvasId },
          selectedProject: { ...project, activeCanvasId: canvasId },
          selectedCanvasId: canvasId,
          graph,
          operatorProfileId,
          humanPrincipalId,
          workspaceExecutionApi,
          agentEndpoints: [
            {
              id: "local:codex",
              source: "local",
              executorName: "codex",
              displayName: "Codex",
              locationName: "",
              available: true,
              unavailableReason: null,
              capabilities: ["acp.codex"],
              localExecutorName: "codex"
            }
          ],
          preferences: {},
          collaborationController: null,
          runtimeAvailability: { kind: "available" },
          captureErrorClear: errors.captureErrorClear,
          setError(value) {
            published(value);
            errors.setError(value);
          }
        });
        return { ...errors, run };
      },
      { initialProps: initial }
    );
    return {
      ...hook,
      cancel: workspaceExecutionApi.cancelWorkspaceExecutionStart,
      first,
      next,
      recover,
      published,
      start,
      launch: () => hook.result.current.run({ kind: "block", blockRef }, start),
      close() {
        hook.unmount();
        vi.useRealTimers();
      }
    };
  }
  function recoveredStart(h: ReturnType<typeof setup>) {
    return {
      input: {
        locator: h.recover.mock.calls[0][0].locator,
        blockRef,
        startRequestId: "request-1",
        agentEndpointId: "endpoint-windows",
        effectiveExecutor: { name: "codex", agentId: "codex" }
      },
      startRequestId: "request-1",
      actionId: "action-1",
      reason: "Desktop Auto Run stop requested."
    };
  }
  const poll = () =>
    act(async () => {
      await vi.advanceTimersToNextTimerAsync();
    });
  it("retains a late start cancellation for its original owner only", async () => {
    const h = setup();
    try {
      await act(async () => {});
      const original = recoveredStart(h);
      h.rerender({ ...initial, operatorProfileId: "op2" });
      await act(async () => h.next.resolve(empty));
      await act(async () =>
        h.first.resolve(
          desktopWorkspaceExecutionCancellationRecoverySchema.parse({
            ...empty,
            starts: [original]
          })
        )
      );
      expect(h.result.current.run.cancellation).toBeNull();
      await act(h.result.current.run.stop);
      expect(h.cancel).not.toHaveBeenCalled();
      h.rerender(initial);
      expect(h.result.current.run.cancellation).toMatchObject({
        phase: "failed",
        sessions: [{ sessionId: original.startRequestId }]
      });
      h.cancel.mockResolvedValue({
        version: "planweave.workspace-start-cancellation/v1",
        confirmed: true
      });
      await act(h.result.current.run.stop);
      expect(h.cancel).toHaveBeenCalledExactlyOnceWith(original);
      expect(h.result.current.run.cancellation).toBeNull();
    } finally {
      h.close();
    }
  });
  it.each([
    true,
    false
  ])("checks the next owner on release after initial confirmation %s", async (confirmed) => {
    const h = setup();
    try {
      await act(async () => {});
      const original = recoveredStart(h);
      await act(async () =>
        h.first.resolve(
          desktopWorkspaceExecutionCancellationRecoverySchema.parse({
            ...empty,
            starts: [original]
          })
        )
      );
      expect(h.result.current.run.cancellation?.phase).toBe("failed");
      const receipt = { version: "planweave.workspace-start-cancellation/v1", confirmed: true };
      h.cancel.mockResolvedValue(receipt);
      h.rerender({ ...initial, operatorProfileId: "op2" });
      if (!confirmed) {
        h.cancel.mockResolvedValueOnce({ ...receipt, confirmed: false });
        await act(async () => {
          await expect(h.result.current.run.stop()).rejects.toThrow(
            "workspace_remote_scope_cancel_failed"
          );
        });
        await act(h.launch);
        expect(h.start).not.toHaveBeenCalled();
        expect(h.recover).toHaveBeenCalledOnce();
        act(() => h.result.current.setError(null));
      }
      let launch!: Promise<void>;
      await act(async () => {
        await h.result.current.run.stop();
        launch = h.launch();
      });
      expect(h.cancel.mock.calls).toEqual(confirmed ? [[original]] : [[original], [original]]);
      expect(h.recover.mock.calls.map(([{ locator }]) => locator)).toMatchObject([
        initial,
        { ...initial, operatorProfileId: "op2" }
      ]);
      expect(h.start).not.toHaveBeenCalled();
      await act(async () => {
        h.next.resolve(pending);
        await launch;
      });
      expect(h.start).not.toHaveBeenCalled();
      expect(h.result.current.error).toBe(message);
      await poll();
      expect(h.result.current.error).toBeNull();
      await act(h.launch);
      expect(h.start).toHaveBeenCalledOnce();
    } finally {
      h.close();
    }
  });

  it.each([
    false,
    true
  ])("restores only the requested notice on launch after dismissal, additional block %s", async (multiple) => {
    const h = setup();
    try {
      const result = multiple
        ? {
            ...empty,
            pendingOwnerRetries: [
              { blockRef: "T-002#B-001", error: "offline" },
              ...pending.pendingOwnerRetries
            ]
          }
        : pending;
      await act(async () => h.first.resolve(result));
      expect(h.result.current.error).toBe(
        multiple ? "owner_recovery_pending:offline:T-002#B-001" : message
      );
      act(() => h.result.current.setError("foreground"));
      await act(h.launch);
      expect(h.result.current.error).toBe("foreground");
      act(() => h.result.current.setError(null));
      h.next.resolve(result);
      await poll();
      expect(h.result.current.error).toBeNull();
      await act(h.launch);
      expect(h.start).not.toHaveBeenCalled();
      expect(h.result.current.error).toBe(message);
      await act(h.launch);
      expect(h.published).toHaveBeenCalledTimes(2);
      h.recover.mockResolvedValueOnce(result);
      await poll();
      expect(h.result.current.error).toBe(message);
      expect(h.start).not.toHaveBeenCalled();
      if (multiple) {
        const other = result.pendingOwnerRetries[0];
        h.recover.mockResolvedValueOnce({
          ...empty,
          pendingOwnerRetries: [...result.pendingOwnerRetries].reverse()
        });
        await poll();
        expect(h.result.current.error).toBe(message);
        h.recover.mockResolvedValueOnce({
          ...empty,
          pendingOwnerRetries: [other, { blockRef, error: "unavailable" }]
        });
        await poll();
        expect(h.result.current.error).toBe("owner_recovery_pending:unavailable:T-001#B-001");
        h.recover.mockResolvedValueOnce({ ...empty, pendingOwnerRetries: [other] });
        await poll();
        expect(h.result.current.error).toBe("owner_recovery_pending:offline:T-002#B-001");
        expect(h.published).toHaveBeenCalledTimes(2);
        expect(h.start).not.toHaveBeenCalled();
      }
      await poll();
      expect(h.result.current.error).toBeNull();
      await act(h.launch);
      expect(h.start).toHaveBeenCalledOnce();
    } finally {
      h.close();
    }
  });
  for (const field of ["operatorProfileId", "humanPrincipalId"] as const) {
    it.each(["empty", "pending", "reject"])(`rechecks ${field} despite late %s`, async (mode) => {
      const h = setup();
      try {
        await act(async () => {});
        const changed = { ...initial, [field]: "second" };
        h.rerender(changed);
        await act(async () => {});
        expect(h.recover.mock.calls.map(([{ locator }]) => locator)).toMatchObject([
          initial,
          changed
        ]);
        let launch!: Promise<void>;
        await act(async () => {
          launch = h.launch();
        });
        expect(h.start).not.toHaveBeenCalled();
        await act(async () => {
          if (mode === "reject") h.first.reject(Error("old"));
          else h.first.resolve(mode === "empty" ? empty : pending);
        });
        expect(h.result.current.error).toBeNull();
        expect(h.result.current.run.cancellation?.phase).toBe("recovering");
        await act(async () => {
          h.next.resolve(pending);
          await launch;
        });
        expect(h.start).not.toHaveBeenCalled();
        expect(h.result.current.error).toBe(message);
        await poll();
        expect(h.result.current.error).toBeNull();
        await act(h.launch);
        expect(h.start).toHaveBeenCalledOnce();
      } finally {
        h.close();
      }
    });
  }
  it.each([
    "empty",
    "pending",
    "reject"
  ])("keeps the new result after the old request settles: %s", async (mode) => {
    const h = setup();
    try {
      await act(async () => {});
      h.rerender({ ...initial, operatorProfileId: "op2" });
      await act(async () => {
        h.next.resolve(pending);
      });
      expect(h.result.current.error).toBe(message);
      await act(async () => {
        if (mode === "reject") h.first.reject(Error("stale"));
        else h.first.resolve(mode === "empty" ? empty : pending);
      });
      expect(h.result.current.error).toBe(message);
      expect(h.result.current.run.cancellation).toBeNull();
      await act(h.launch);
      expect(h.start).not.toHaveBeenCalled();
      await poll();
      expect(h.result.current.error).toBeNull();
      await act(h.launch);
      expect(h.start).toHaveBeenCalledOnce();
    } finally {
      h.close();
    }
  });
  it("shares one pending lookup for the same owner and ignores a launch from the prior owner", async () => {
    const h = setup();
    try {
      await act(async () => {});
      const stale = h.launch();
      const stop = h.result.current.run.stop();
      h.rerender({ ...initial });
      expect(h.recover).toHaveBeenCalledOnce();
      h.rerender({ ...initial, humanPrincipalId: "another" });
      await act(async () => {
        h.first.resolve(empty);
        await Promise.all([stop, stale]);
      });
      expect(h.start).not.toHaveBeenCalled();
      expect(h.result.current.run.cancellation?.phase).toBe("recovering");
      await act(async () => {
        h.next.resolve(empty);
      });
      await act(h.launch);
      expect(h.start).toHaveBeenCalledOnce();
    } finally {
      h.close();
    }
  });
  it("drops an old launch when returning to the same in-flight owner", async () => {
    const h = setup();
    try {
      await act(async () => {});
      const stale = h.launch();
      h.rerender({ ...initial, operatorProfileId: "op2" });
      await act(async () => h.next.resolve(empty));
      h.rerender(initial);
      await act(async () => {
        h.first.resolve(empty);
        await stale;
      });
      expect(h.recover).toHaveBeenCalledTimes(2);
      expect(h.start).not.toHaveBeenCalled();
      await act(h.launch);
      expect(h.start).toHaveBeenCalledOnce();
    } finally {
      h.close();
    }
  });
  it.each([
    message,
    "foreground"
  ])("keeps a newer error across canvas changes: %s", async (error) => {
    const h = setup();
    try {
      await act(async () => {
        h.first.resolve(pending);
      });
      expect(h.result.current.error).toBe(message);
      act(() => h.result.current.setError(error));
      h.rerender({ ...initial, canvasId: "other" });
      await act(async () => {
        h.next.resolve(empty);
      });
      h.recover.mockResolvedValueOnce(pending);
      h.rerender(initial);
      await act(async () => {});
      await act(h.launch);
      expect(h.start).not.toHaveBeenCalled();
      await poll();
      expect(h.result.current.error).toBe(error);
      expect(h.published).toHaveBeenCalledOnce();
    } finally {
      h.close();
    }
  });
  it.each([
    "stay",
    "return"
  ])("publishes a pending failure once per visible canvas: %s", async (mode) => {
    const h = setup();
    try {
      await act(async () => {});
      if (mode === "return") {
        h.rerender({ ...initial, canvasId: "other" });
        await act(async () => {
          h.next.resolve(empty);
        });
      } else h.next.resolve(pending);
      await act(async () => {
        h.first.resolve(pending);
      });
      if (mode === "return") {
        expect(h.result.current.error).toBeNull();
        h.recover.mockResolvedValueOnce(pending).mockResolvedValueOnce(pending);
        h.rerender(initial);
        await act(async () => {});
      }
      await poll();
      expect(h.recover.mock.calls.map(([{ locator }]) => locator.canvasId)).toEqual(
        mode === "return"
          ? ["canvas-main", "other", "canvas-main", "canvas-main"]
          : ["canvas-main", "canvas-main"]
      );
      expect(h.result.current.error).toBe(message);
      expect(h.published).toHaveBeenCalledExactlyOnceWith(message);
      await act(h.launch);
      expect(h.start).not.toHaveBeenCalled();
      await poll();
      expect(h.result.current.error).toBeNull();
      await act(h.launch);
      expect(h.start).toHaveBeenCalledOnce();
    } finally {
      h.close();
    }
  });
});
