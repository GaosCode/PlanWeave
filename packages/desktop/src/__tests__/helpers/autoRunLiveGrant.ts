import { act } from "@testing-library/react";
import type { DesktopAutoRunState, DesktopLatestAutoRunSummary } from "@planweave-ai/runtime";
import { expect, it } from "vitest";
import { markBlockBlocked } from "../../../../runtime/src/taskManager/blockStatusMutations";
import { getLatestAutoRunRetrospective } from "../../../../runtime/src/desktop/autoRunRetrospectiveApi";
import {
  getDesktopRuntimeRefresh,
  resetDesktopRuntimeState
} from "../../../../runtime/src/desktop/runApi";
import { createAutoRunCoordinator } from "../../renderer/run/autoRunCoordinator";
import {
  bridge,
  canvasId,
  renderRetry,
  replaceBlockedRecord,
  sibling,
  target
} from "../workspaceAgentEndpointBlockRetryFixture";
import { deferred } from "./desktopProjectFixtures";
import { autoRunEvent, autoRunState } from "./autoRunControlHarness";

export type HistoryStage = "capture" | "admission" | "preview";

export function holdHistoryReceipt(
  h: Awaited<ReturnType<typeof renderRetry>>,
  endpoint: "online" | "local",
  stage: HistoryStage,
  failure?: Error
) {
  const entered = deferred<void>();
  const release = deferred<void>();
  let claim: Awaited<ReturnType<typeof h.previewClaimNext>> | undefined;
  async function hold<T>(receipt: Promise<T>) {
    const value = await receipt;
    entered.resolve();
    await release.promise;
    if (failure) throw failure;
    return value;
  }
  if (stage === "capture") {
    const capture = bridge.captureAutoRunRetry.getMockImplementation();
    if (!capture) throw new Error("missing Runtime capture");
    bridge.captureAutoRunRetry.mockImplementationOnce((...args) => hold(capture(...args)));
  } else if (stage === "preview") {
    const preview = h.previewClaimNext.getMockImplementation();
    if (!preview) throw new Error("missing Runtime claim preview");
    h.previewClaimNext.mockImplementationOnce(async (...args) => {
      claim = await preview(...args);
      return hold(Promise.resolve(claim));
    });
  } else if (endpoint === "local") {
    const preflight = bridge.preflightAutoRunRetry.getMockImplementation();
    if (!preflight) throw new Error("missing Runtime preflight");
    bridge.preflightAutoRunRetry.mockImplementationOnce((...args) => hold(preflight(...args)));
  } else {
    const unblock = bridge.unblockBlock.getMockImplementation();
    if (!unblock) throw new Error("missing Runtime release");
    bridge.unblockBlock.mockImplementationOnce((...args) => hold(unblock(...args)));
  }
  return { entered: entered.promise, release: release.resolve, claim: () => claim };
}

export function registerDirectGrantChecks(endpoint: "online" | "local") {
  it.each([
    "confirmed",
    "wrong-action",
    "wrong-block",
    "denied",
    "unknown",
    "unknown-confirmed",
    "unknown-stop"
  ] as const)(`checks the ${endpoint} retry on a direct same-version summary (%s)`, (mode) =>
    verifyDirectGrant(endpoint, mode));
}

async function openLiveRetry(endpoint: "online" | "local", historical = false) {
  const viewer = createAutoRunCoordinator();
  const history = bridge.getLatestAutoRunRetrospective.mockReset().mockResolvedValue(null);
  const h = await renderRetry(
    endpoint,
    "sibling",
    false,
    historical ? "canvas" : undefined,
    viewer
  );
  const root = h.ref.projectRoot;
  const first = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  if (!first) throw new Error("missing V1");
  const { retryBlock: _block, ...sparse } = first;
  await replaceBlockedRecord(root, sibling.blockRef, "V2");
  const second = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  if (!second) throw new Error("missing V2");
  expect(second.retryBlockVersion).not.toBe(first.retryBlockVersion);
  const showLive = () => {
    expect(
      viewer.publish({
        kind: "summary",
        current: viewer.captureSummaryRead(() => true),
        summary: { state: second, diagnostics: [] }
      })
    ).toBe("published");
    h.current().setAutoRunState(second);
  };
  if (historical) {
    const record = await getLatestAutoRunRetrospective(root, canvasId);
    expect(record?.retryBlockVersion).toBe(second.retryBlockVersion);
    history.mockResolvedValueOnce(record);
    await act(async () => h.rerender({ activeCanvas: canvasId }));
    expect(h.current().autoRunState).toBeNull();
    expect(h.current().autoRunRetrospective).toEqual(record);
  } else {
    await act(async () => showLive());
    expect(viewer.canRetry(second)).toBe(true);
  }
  expect(h.current().autoRunNextAction).toMatchObject({
    command: "retry_ref",
    ref: sibling.blockRef,
    enabled: true
  });
  return { h, root, viewer, history, sparse, second, showLive };
}

async function verifyDirectGrant(
  endpoint: "online" | "local",
  mode:
    | "confirmed"
    | "wrong-action"
    | "wrong-block"
    | "denied"
    | "unknown"
    | "unknown-confirmed"
    | "unknown-stop"
) {
  const { h, viewer, second } = await openLiveRetry(endpoint);
  const remote = endpoint === "online";
  const held = holdHistoryReceipt(h, endpoint, remote ? "preview" : "admission");
  const check = deferred<DesktopLatestAutoRunSummary>();
  const read = bridge.getLatestAutoRunSummaryWithDiagnostics
    .mockReset()
    .mockReturnValue(check.promise);
  const recheck = mode === "unknown-confirmed" || mode === "unknown-stop";
  const allowed = mode === "confirmed" || mode === "unknown-confirmed";
  h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
  let pending!: Promise<void>;
  let settled = false;
  let disk: string;
  try {
    await act(async () => {
      pending = h.retry().then(() => {
        settled = true;
      });
      await Promise.race([
        held.entered,
        pending.then(() => {
          throw new Error("missing direct retry gate");
        })
      ]);
    });
    if (remote) expect(held.claim()).toMatchObject({ kind: "block", ref: sibling.blockRef });
    disk = await h.disk();
    expect(await h.read()).toMatchObject({ status: remote ? "ready" : "blocked" });
    const current = viewer.captureSummaryRead(() => true);
    const { latestAutoRun, diagnostics } = await getDesktopRuntimeRefresh(h.ref);
    const state = structuredClone(latestAutoRun);
    if (!state?.retryBlock) throw new Error("missing direct projection");
    expect(state.runId).toBe(second.runId);
    expect(state.runSessionId).toBe(second.runSessionId);
    expect(state.statePath).toBe(second.statePath);
    expect(state.retryBlockVersion).toBe(second.retryBlockVersion);
    expect(state.currentRef).toBe(sibling.blockRef);
    expect(state.explanation.nextAction.ref).toBe(sibling.blockRef);
    expect(state.retryBlock).toMatchObject({
      ref: sibling.blockRef,
      eligible: !remote,
      reason: remote ? null : "V2"
    });
    if (mode === "wrong-action") state.explanation.nextAction.ref = target.blockRef;
    if (mode === "wrong-block") state.retryBlock.ref = target.blockRef;
    if (mode === "denied")
      state.retryBlock = { ...state.retryBlock, eligible: false, reason: "denied" };
    if (mode === "unknown" || recheck) delete state.retryBlock;
    await act(async () => {
      viewer.publish({ kind: "summary", current, summary: { state, diagnostics } });
      h.current().setAutoRunState(viewer.current);
    });
    if (!allowed || recheck) {
      await act(async () => {
        held.release();
        await h.disk();
      });
      expect(bridge.startAutoRun).not.toHaveBeenCalled();
      expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    }
    if (recheck) {
      expect(read).toHaveBeenCalledExactlyOnceWith(h.ref);
      expect(viewer.canRetry()).toBe(false);
      expect(h.current().autoRunNextAction?.enabled).toBe(false);
      expect(settled).toBe(false);
      if (mode === "unknown-stop") {
        await act(async () => {
          await h.stop();
          expect(await h.disk()).toBe(disk);
        });
        expect(settled).toBe(true);
        expect(bridge.cancelPendingAutoRunRetry).toHaveBeenCalledExactlyOnceWith(
          h.captured()?.requestId
        );
      }
      const latest = await getDesktopRuntimeRefresh(h.ref);
      expect(latest.latestAutoRun).toEqual(latestAutoRun);
      expect(latest.diagnostics).toEqual([]);
      expect(bridge.startAutoRun).not.toHaveBeenCalled();
      expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
      await act(async () =>
        check.resolve({ state: latest.latestAutoRun, diagnostics: latest.diagnostics })
      );
      expect(read).toHaveBeenCalledOnce();
    } else await act(async () => check.resolve({ state, diagnostics }));
    expect(read.mock.calls.length).toBeLessThanOrEqual(2);
  } finally {
    await act(async () => {
      held.release();
      check.resolve({ state: null, diagnostics: [] });
      await pending;
    });
    read.mockReset();
  }
  expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledTimes(remote ? 0 : 1);
  expect(bridge.unblockBlock).toHaveBeenCalledTimes(remote ? 1 : 0);
  if (recheck) {
    expect(h.previewClaimNext).toHaveBeenCalledTimes(remote ? 1 : 0);
    expect(h.api.cancelWorkspaceExecution).not.toHaveBeenCalled();
    if (allowed && !remote)
      expect(bridge.startAutoRun).toHaveBeenCalledExactlyOnceWith(
        h.ref,
        sibling,
        20,
        { tmuxEnabled: false },
        h.captured()
      );
  }
  expect(bridge.startAutoRun).toHaveBeenCalledTimes(allowed && !remote ? 1 : 0);
  expect(h.api.startWorkspaceExecution).toHaveBeenCalledTimes(allowed && remote ? 1 : 0);
  expect(h.api.cancelWorkspaceExecutionStart).toHaveBeenCalledTimes(allowed && remote ? 1 : 0);
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  if (remote || !allowed) expect(await h.disk()).toBe(disk);
  else expect(await h.read()).toMatchObject({ status: "ready", exceptionReason: null });
  if (allowed && remote) {
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
    );
    expect(h.setError).toHaveBeenCalledWith(expect.stringContaining("Test remote refused"));
  } else expect(h.setError).not.toHaveBeenCalled();
}

async function verifyLiveGate(mode: "reblocked" | "reset" | "reset-recheck" | "confirmed") {
  const { h, root, viewer, sparse, second } = await openLiveRetry("online");
  const { entered, release, claim } = holdHistoryReceipt(h, "online", "preview");
  const lookup = deferred<DesktopLatestAutoRunSummary>();
  const again = deferred<DesktopLatestAutoRunSummary>();
  const read = bridge.getLatestAutoRunSummaryWithDiagnostics
    .mockReset()
    .mockReturnValueOnce(lookup.promise);
  const reset = mode === "reset" || mode === "reset-recheck";
  if (reset) read.mockReturnValueOnce(again.promise);
  h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
  let pending!: Promise<void>;
  let result: DesktopLatestAutoRunSummary = { state: null, diagnostics: [] };
  try {
    await act(async () => {
      pending = h.retry();
      await Promise.race([
        entered,
        pending.then(() => {
          expect(h.setError).not.toHaveBeenCalled();
          throw new Error("missing remote preview");
        })
      ]);
    });
    expect(claim()).toMatchObject({ kind: "block", ref: sibling.blockRef });
    expect(h.previewClaimNext).toHaveBeenCalledExactlyOnceWith(h.ref, sibling);
    expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
    expect(bridge.unblockBlock).toHaveBeenCalledOnce();
    expect(await h.read()).toMatchObject({ status: "ready" });
    const listener = bridge.onAutoRunChanged.mock.calls.at(-1)?.[0];
    if (!listener) throw new Error("missing subscription");
    act(() =>
      listener(
        autoRunEvent(sparse, {
          workspaceRoot: h.ref.expectedIdentity.workspaceRoot,
          eventType: "step_finish"
        })
      )
    );
    expect(read).toHaveBeenCalledExactlyOnceWith(h.ref);
    expect(viewer.canRetry()).toBe(false);
    if (reset)
      await resetDesktopRuntimeState(root, canvasId, { force: true, reason: "external reset" });
    else if (mode === "reblocked")
      await markBlockBlocked({ projectRoot: root, ref: sibling.blockRef, reason: "V3" });
    const latest = await getDesktopRuntimeRefresh(h.ref);
    result = { state: latest.latestAutoRun, diagnostics: latest.diagnostics };
    if (reset) expect(result).toEqual({ state: null, diagnostics: [] });
    else if (mode === "reblocked") {
      expect(result.state?.retryBlockVersion).not.toBe(second.retryBlockVersion);
      expect(result.state?.retryBlock).toMatchObject({ reason: "V3", eligible: true });
    } else {
      expect(result.state?.retryBlockVersion).toBe(second.retryBlockVersion);
      expect(result.state?.retryBlock).toMatchObject({ reason: null, eligible: false });
      await act(async () => lookup.resolve(result));
    }
    if (mode === "reset-recheck") {
      await act(async () => lookup.resolve(result));
      expect(read).toHaveBeenCalledTimes(2);
      expect(viewer.canRetry()).toBe(false);
    }
    const disk = await h.disk();
    await act(async () => {
      release();
      expect(await h.disk()).toBe(disk);
    });
    if (mode !== "confirmed") expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  } finally {
    await act(async () => {
      release();
      lookup.resolve(result);
      again.resolve(result);
      await pending;
    });
  }
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  if (mode === "confirmed") {
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
    );
    expect(h.setError).toHaveBeenCalledWith(expect.stringContaining("Test remote refused"));
    return;
  }
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  expect(h.setError).not.toHaveBeenCalled();
}

async function handoffFixture() {
  const viewer = createAutoRunCoordinator();
  const h = await renderRetry("online", "sibling", false, undefined, viewer);
  const root = h.ref.projectRoot;
  const first = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  if (!first) throw new Error("missing V1");
  const { retryBlock: _projection, ...sparse } = first;
  await replaceBlockedRecord(root, sibling.blockRef, "V2");
  const second = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  if (!second?.retryBlock?.eligible) throw new Error("missing V2");
  expect(second.retryBlockVersion).not.toBe(first.retryBlockVersion);
  const running = autoRunState({
    projectRoot: root,
    canvasId,
    runId: second.runId,
    runSessionId: second.runSessionId,
    startedAt: second.startedAt,
    updatedAt: second.startedAt,
    eventLogPath: second.eventLogPath,
    statePath: second.statePath,
    scope: second.scope,
    currentRef: second.currentRef
  });
  const successor = autoRunState({
    projectRoot: root,
    canvasId,
    runId: "DESKTOP-RUN-0001",
    runSessionId: "successor",
    startedAt: second.startedAt,
    updatedAt: second.updatedAt,
    eventLogPath: second.eventLogPath.replace(second.runId, "DESKTOP-RUN-0001"),
    statePath: second.statePath.replace(second.runId, "DESKTOP-RUN-0001")
  });
  const emit = (state: DesktopAutoRunState, eventType: string) => {
    const listener = bridge.onAutoRunChanged.mock.calls.at(-1)?.[0];
    if (!listener) throw new Error("missing subscription");
    listener(
      autoRunEvent(state, { workspaceRoot: h.ref.expectedIdentity.workspaceRoot, eventType })
    );
  };
  const handoff = deferred<DesktopLatestAutoRunSummary>();
  const later = deferred<DesktopLatestAutoRunSummary>();
  const read = bridge.getLatestAutoRunSummaryWithDiagnostics
    .mockReset()
    .mockReturnValueOnce(handoff.promise)
    .mockReturnValue(later.promise);
  const empty: DesktopLatestAutoRunSummary = { state: null, diagnostics: [] };
  const capture = () => viewer.captureSummaryRead(() => true);
  const show = (state: DesktopAutoRunState) => {
    viewer.publish({ kind: "summary", current: capture(), summary: { state, diagnostics: [] } });
    h.current().setAutoRunState(viewer.current);
  };
  return {
    viewer,
    h,
    root,
    second,
    running,
    successor,
    sparse,
    emit,
    read,
    handoff,
    later,
    capture,
    show,
    empty
  };
}

async function verifyHandoffGrant(
  stage: HistoryStage,
  mode: "reblocked" | "reset" | "fresh-empty" | "confirmed" | "same" | "successor"
) {
  const {
    viewer,
    h,
    root,
    second,
    running,
    successor,
    sparse,
    emit,
    read,
    handoff,
    later,
    capture,
    show,
    empty
  } = await handoffFixture();
  const allowed = mode === "same" || mode === "confirmed";
  const signal = mode === "reblocked" || mode === "reset" || mode === "confirmed";
  h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
  let held: ReturnType<typeof holdHistoryReceipt> | undefined;
  let pending: Promise<void> | undefined;
  let disk: string;
  try {
    await act(async () => show(running));
    const early = capture();
    act(() => emit(successor, "run_started"));
    expect(read).toHaveBeenCalledExactlyOnceWith(h.ref);
    await act(async () => show(second));
    for (const current of [early, () => true] as const) {
      act(() => {
        viewer.publish({ kind: "summary", current, summary: empty });
      });
      expect(viewer.current).toEqual(second);
    }
    if (h.current().autoRunNextAction?.enabled) {
      const gate = holdHistoryReceipt(h, "online", stage);
      held = gate;
      await act(async () => {
        pending = h.retry();
        await Promise.race([
          gate.entered,
          pending.then(() => {
            throw new Error(`missing handoff ${stage} receipt`);
          })
        ]);
      });
      if (stage === "preview")
        expect(gate.claim()).toMatchObject({ kind: "block", ref: sibling.blockRef });
    }
    const released = !!held && stage !== "capture";
    expect(await h.read()).toMatchObject({ status: released ? "ready" : "blocked" });
    if (signal) act(() => emit(sparse, "step_finish"));
    if (mode === "reset" || mode === "fresh-empty")
      await resetDesktopRuntimeState(root, canvasId, { force: true, reason: "external reset" });
    if (mode === "reblocked") {
      if (released)
        await markBlockBlocked({ projectRoot: root, ref: sibling.blockRef, reason: "V3" });
      else await replaceBlockedRecord(root, sibling.blockRef, "V3");
    }
    const fresh = capture();
    const latest = await getDesktopRuntimeRefresh(h.ref);
    const result = { state: latest.latestAutoRun, diagnostics: latest.diagnostics };
    if (mode === "reset" || mode === "fresh-empty") expect(result).toEqual(empty);
    if (mode === "reblocked") {
      expect(result.state?.retryBlockVersion).not.toBe(second.retryBlockVersion);
      expect(result.state?.retryBlock).toMatchObject({ reason: "V3", eligible: true });
    }
    disk = await h.disk();
    if (mode === "fresh-empty") {
      act(() => {
        viewer.publish({ kind: "summary", current: fresh, summary: result });
      });
      expect(viewer.current).toBeNull();
    }
    if (signal || mode === "fresh-empty") {
      await act(async () => {
        held?.release();
        await h.disk();
      });
      expect(bridge.unblockBlock).toHaveBeenCalledTimes(released ? 1 : 0);
      expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
      expect(h.setError).not.toHaveBeenCalled();
    }
    await act(async () => {
      handoff.resolve(
        mode === "successor" || mode === "fresh-empty"
          ? { state: successor, diagnostics: [] }
          : result
      );
      later.resolve(result);
    });
    if (mode === "successor") expect(viewer.current).toEqual(successor);
    if (mode === "fresh-empty") expect(viewer.current).toBeNull();
    await act(async () => {
      held?.release();
      if (!held && allowed) {
        h.current().setAutoRunState(viewer.current);
      }
      await pending;
    });
    if (!held && allowed) {
      expect(h.current().autoRunNextAction?.enabled).toBe(true);
      await act(h.retry);
    }
    expect(bridge.unblockBlock).toHaveBeenCalledTimes(released || allowed ? 1 : 0);
  } finally {
    await act(async () => {
      handoff.resolve(empty);
      later.resolve(empty);
      held?.release();
      await pending;
    });
    read.mockReset();
  }
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  if (allowed) {
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ agentEndpointId: "peer", blockRef: sibling.blockRef })
    );
    expect(h.setError).toHaveBeenCalledWith(expect.stringContaining("Test remote refused"));
  } else {
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    expect(h.setError).not.toHaveBeenCalled();
    expect(await h.disk()).toBe(disk);
  }
}

async function verifyFreshHandoff(
  mode:
    | "refresh"
    | "confirm"
    | "replace"
    | "empty"
    | "successor"
    | "fail"
    | "unknown"
    | "superseded"
) {
  const {
    viewer,
    h,
    root,
    second,
    running,
    successor,
    sparse,
    emit,
    read,
    handoff,
    later,
    capture,
    show,
    empty
  } = await handoffFixture();
  const held = holdHistoryReceipt(h, "online", "preview");
  const allowed = mode === "refresh" || mode === "confirm";
  h.api.startWorkspaceExecution.mockRejectedValue(new Error("Test remote refused"));
  let pending: Promise<void> | undefined;
  try {
    await act(async () => show(running));
    act(() => emit(successor, "run_started"));
    expect(read).toHaveBeenCalledExactlyOnceWith(h.ref);
    await act(async () => show(second));
    const current = await getDesktopRuntimeRefresh(h.ref);
    expect(current.latestAutoRun).toEqual(second);
    await act(async () => show(second));
    const old = h.current().autoRunNextAction;
    if (!old?.enabled || old.command !== "retry_ref")
      throw new Error("fresh projection did not restore retry");
    await act(async () => {
      pending = h.retry();
      await Promise.race([
        held.entered,
        pending.then(() => {
          throw new Error("missing remote claim");
        })
      ]);
    });
    expect(held.claim()).toMatchObject({ kind: "block", ref: sibling.blockRef });
    expect(await h.read()).toMatchObject({ status: "ready" });
    const beforeSignal = capture();
    const release = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
    expect(release?.retryBlockVersion).toBe(second.retryBlockVersion);
    expect(release?.retryBlock).toMatchObject({ eligible: false, reason: null });
    act(() => emit(sparse, "step_finish"));
    if (mode === "replace")
      await markBlockBlocked({ projectRoot: root, ref: sibling.blockRef, reason: "V3" });
    if (mode === "empty")
      await resetDesktopRuntimeState(root, canvasId, { force: true, reason: "external reset" });
    const fresh = capture();
    const { latestAutoRun, diagnostics } = await getDesktopRuntimeRefresh(h.ref);
    const result = { state: latestAutoRun, diagnostics };
    const disk = await h.disk();
    await act(async () => {
      viewer.publish({
        kind: "summary",
        current: beforeSignal,
        summary: { state: release, diagnostics: [] }
      });
      held.release();
      await h.disk();
    });
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    expect(bridge.unblockBlock).toHaveBeenCalledOnce();
    if (mode === "refresh" || mode === "empty") {
      await act(async () => {
        viewer.publish({ kind: "summary", current: fresh, summary: result });
        await pending;
      });
      expect(h.api.startWorkspaceExecution).toHaveBeenCalledTimes(allowed ? 1 : 0);
      if (mode === "empty") expect(viewer.current).toBeNull();
    }
    const other = {
      ...successor,
      runId: "DESKTOP-RUN-0002",
      runSessionId: "latest",
      statePath: successor.statePath.replace(successor.runId, "DESKTOP-RUN-0002"),
      eventLogPath: successor.eventLogPath.replace(successor.runId, "DESKTOP-RUN-0002"),
      startedAt: "2099-01-01T00:00:00.000Z",
      updatedAt: "2099-01-01T00:00:00.000Z"
    };
    if (mode === "superseded") act(() => emit(other, "run_started"));
    await act(async () => {
      const reply = structuredClone(result);
      if (mode === "unknown" && reply.state) delete reply.state.retryBlock;
      if (mode === "fail") handoff.reject(new Error("handoff failed"));
      else
        handoff.resolve(
          ["successor", "empty"].includes(mode) ? { state: successor, diagnostics: [] } : reply
        );
      later.resolve(mode === "superseded" ? { state: other, diagnostics: [] } : reply);
      await pending;
    });
    if (mode === "successor") expect(viewer.current).toEqual(successor);
    if (mode === "superseded") expect(viewer.current).toEqual(other);
    if (mode === "empty") expect(viewer.current).toBeNull();
    expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
    expect(bridge.unblockBlock).toHaveBeenCalledOnce();
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(await h.disk()).toBe(disk);
    if (mode === "replace") {
      expect(viewer.current).toEqual(latestAutoRun);
      expect(viewer.current?.retryBlock?.reason).toBe("V3");
      await act(async () => h.current().setAutoRunState(viewer.current));
      await act(async () => h.current().handleAutoRunNextAction(old));
      expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
      await act(h.retry);
      expect(bridge.captureAutoRunRetry).toHaveBeenCalledTimes(2);
      expect(h.api.startWorkspaceExecution).toHaveBeenCalledOnce();
    }
  } finally {
    await act(async () => {
      handoff.resolve(empty);
      later.resolve(empty);
      held.release();
      await pending;
    });
    read.mockReset();
  }
}

export function registerLiveRetryChecks() {
  it.each([
    "refresh",
    "confirm",
    "replace",
    "empty",
    "successor",
    "fail",
    "unknown",
    "superseded"
  ] as const)("checks a granted preview against a pending successor (%s)", verifyFreshHandoff);
  for (const stage of ["capture", "admission", "preview"] as const) {
    it.each([
      "reblocked",
      "reset",
      "fresh-empty",
      "confirmed",
      "same",
      "successor"
    ] as const)(`isolates the remote ${stage} during pending handoff (%s)`, (mode) =>
      verifyHandoffGrant(stage, mode));
  }
  for (const endpoint of ["local", "online"] as const) {
    for (const stage of ["capture", "admission", "preview"] as const) {
      if (endpoint === "local" && stage === "preview") continue;
      it.each([
        "resume",
        "replacement",
        "reset",
        "rejected",
        "unknown",
        "denied",
        "wrong-ref",
        "wrong-action",
        "wrong-owner",
        "stop",
        "leave",
        "same-turn",
        "conflict",
        "exhausted",
        "superseded"
      ] as const)(`checks live ${endpoint} ${stage} while eligibility is pending (%s)`, (mode) =>
        verifyLiveContinuation(endpoint, stage, mode));
      it.each([
        "resume",
        "replacement",
        "wrong-action",
        "rejected"
      ] as const)(`checks ${endpoint} ${stage} across a historical-to-live handoff (%s)`, (mode) =>
        verifyLiveContinuation(endpoint, stage, mode, true));
      it.each([
        "resume",
        "replacement"
      ] as const)(`isolates a late ${endpoint} ${stage} error while eligibility resolves (%s)`, (mode) =>
        verifyLiveContinuation(endpoint, stage, mode, false, new Error(`late ${stage} failed`)));
    }
  }
  it.each(["reblocked", "reset", "reset-recheck", "confirmed"] as const)(
    "holds a remote preview through a %s live verification",
    verifyLiveGate
  );
}

type LiveContinuation =
  | "resume"
  | "replacement"
  | "reset"
  | "rejected"
  | "unknown"
  | "denied"
  | "wrong-ref"
  | "wrong-action"
  | "wrong-owner"
  | "stop"
  | "leave"
  | "same-turn"
  | "conflict"
  | "exhausted"
  | "superseded";

async function verifyLiveContinuation(
  endpoint: "local" | "online",
  stage: HistoryStage,
  mode: LiveContinuation,
  historical = false,
  failure?: Error
) {
  const { h, viewer, root, history, showLive, sparse, second } = await openLiveRetry(
    endpoint,
    historical
  );
  const old = h.current().autoRunNextAction;
  if (!old?.enabled) throw new Error("missing original retry");
  const held = holdHistoryReceipt(h, endpoint, stage, failure);
  const remote = endpoint === "online";
  const released = remote && stage !== "capture";
  const preflighted = !remote && stage === "admission";
  const replacement = mode === "replacement" || mode === "superseded";
  const cancelled = mode === "stop" || mode === "leave";
  const conflict = mode === "conflict" || mode === "exhausted";
  const resume = mode === "resume" || mode === "same-turn" || mode === "conflict";
  const proceed = resume && !failure;
  const latest = deferred<DesktopLatestAutoRunSummary>();
  const recheck = deferred<DesktopLatestAutoRunSummary>();
  const staleHistory = deferred<Awaited<ReturnType<typeof getLatestAutoRunRetrospective>>>();
  const empty = { state: null, diagnostics: [] };
  const read = bridge.getLatestAutoRunSummaryWithDiagnostics
    .mockReset()
    .mockReturnValueOnce(latest.promise)
    .mockReturnValueOnce(recheck.promise)
    .mockResolvedValue(empty);
  h.api.startWorkspaceExecution.mockRejectedValue(new Error("Test remote refused"));
  const refresh = (state: DesktopAutoRunState | null) =>
    viewer.publish({
      kind: "summary",
      current: viewer.captureSummaryRead(() => true),
      summary: { state, diagnostics: [] }
    });
  const emit = ({ retryBlock: _projection, ...state }: DesktopAutoRunState) => {
    const listener = bridge.onAutoRunChanged.mock.calls.at(-1)?.[0];
    if (!listener) throw new Error("missing live subscription");
    listener(
      autoRunEvent(state, {
        workspaceRoot: h.ref.expectedIdentity.workspaceRoot,
        eventType: "step_finish"
      })
    );
  };
  const frozen = () => {
    expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
    expect(bridge.unblockBlock).toHaveBeenCalledTimes(released ? 1 : 0);
    expect(bridge.preflightAutoRunRetry).toHaveBeenCalledTimes(preflighted ? 1 : 0);
    expect(h.previewClaimNext).toHaveBeenCalledTimes(stage === "preview" ? 1 : 0);
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(h.setError).not.toHaveBeenCalled();
  };
  let disk: string;
  let pending!: Promise<void>;
  let settled = false;
  try {
    await act(async () => {
      pending = h.retry().then(() => {
        settled = true;
      });
      await Promise.race([
        held.entered,
        pending.then(() => {
          throw new Error(`missing Runtime ${stage}`);
        })
      ]);
    });
    if (stage === "preview")
      expect(held.claim()).toMatchObject({ kind: "block", ref: sibling.blockRef });
    expect(await h.read()).toMatchObject({ status: released ? "ready" : "blocked" });
    const before = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
    if (!before?.retryBlock) throw new Error("missing live projection");
    expect(before.retryBlockVersion).toBe(second.retryBlockVersion);
    expect(before.retryBlock.eligible).toBe(!released);
    if (released) expect(before.retryBlock.reason).toBeNull();
    if (historical) {
      history.mockClear().mockReturnValueOnce(staleHistory.promise);
      await act(async () => {
        expect(refresh(null)).toBe("published");
      });
      expect(history).toHaveBeenCalledExactlyOnceWith(h.ref);
      expect(h.current().autoRunNextAction).toBeNull();
    }
    await act(async () => {
      if (mode === "same-turn") held.release();
      if (historical) showLive();
      emit(sparse);
      emit(structuredClone(sparse));
    });
    expect(read).toHaveBeenCalledExactlyOnceWith(h.ref);
    expect(viewer.canRetry()).toBe(false);
    expect(h.current().autoRunNextAction?.enabled).toBe(false);
    if (historical) await act(async () => staleHistory.resolve(null));
    await act(async () => h.current().handleAutoRunNextAction(old));
    frozen();
    if (mode === "reset") {
      await resetDesktopRuntimeState(root, canvasId, { force: true, reason: "external reset" });
    } else if (replacement) {
      if (released)
        await markBlockBlocked({ projectRoot: root, ref: sibling.blockRef, reason: "V3" });
      else await replaceBlockedRecord(root, sibling.blockRef, "V3");
    }
    const snapshot = await getDesktopRuntimeRefresh(h.ref);
    const state = snapshot.latestAutoRun;
    if (mode === "reset") expect(state).toBeNull();
    else if (replacement) {
      expect(state?.retryBlockVersion).not.toBe(second.retryBlockVersion);
      expect(state?.retryBlock).toMatchObject({ reason: "V3", eligible: true });
    } else expect(state).toEqual(before);
    disk = await h.disk();
    const answer: DesktopLatestAutoRunSummary = { state, diagnostics: snapshot.diagnostics };
    if (mode === "unknown" && state) delete state.retryBlock;
    if (mode === "wrong-ref" && state?.retryBlock) state.retryBlock.ref = target.blockRef;
    if (mode === "wrong-action") {
      if (!state?.retryBlock) throw new Error("missing eligibility");
      expect(state.currentRef).toBe(sibling.blockRef);
      expect(state.retryBlock.ref).toBe(sibling.blockRef);
      expect(state.explanation.nextAction.ref).toBe(sibling.blockRef);
      state.explanation.nextAction.ref = target.blockRef;
    }
    if (mode === "wrong-owner" && state) state.runSessionId = "other";
    if (mode === "denied" && state?.retryBlock)
      state.retryBlock = { ...state.retryBlock, eligible: false, reason: "not permitted" };
    const competing = { ...before, retryBlock: { ...before.retryBlock, eligible: released } };
    if (conflict) {
      expect(refresh(competing)).toBe("ignored");
      await act(async () => latest.resolve(answer));
    } else if (mode === "superseded" && state) {
      await act(async () => {
        emit(state);
        latest.reject(new Error("obsolete lookup"));
      });
    } else if (mode === "wrong-owner" || mode === "reset") {
      await act(async () => latest.resolve(answer));
    }
    const twice = conflict || mode === "superseded" || mode === "wrong-owner" || mode === "reset";
    expect(read).toHaveBeenCalledTimes(twice ? 2 : 1);
    expect(viewer.canRetry()).toBe(false);
    if (mode === "exhausted") expect(refresh(competing)).toBe("ignored");
    await act(async () => {
      held.release();
      expect(await h.disk()).toBe(disk);
    });
    frozen();
    expect(settled).toBe(false);
    if (cancelled) {
      await act(async () => {
        if (mode === "stop") await h.stop();
        else h.rerender({ activeCanvas: "other" });
      });
      await act(async () => {
        expect(await h.disk()).toBe(disk);
      });
      expect(settled).toBe(true);
      expect(bridge.cancelPendingAutoRunRetry).toHaveBeenCalledExactlyOnceWith(
        h.captured()?.requestId
      );
      frozen();
    }
    await act(async () => {
      if (cancelled || mode === "rejected") latest.reject(new Error("eligibility read failed"));
      else if (twice) recheck.resolve(answer);
      else latest.resolve(answer);
    });
    expect(read).toHaveBeenCalledTimes(twice ? 2 : 1);
  } finally {
    await act(async () => {
      held.release();
      latest.resolve(empty);
      recheck.resolve(empty);
      staleHistory.resolve(null);
      await pending;
    });
    read.mockReset();
    history.mockReset().mockResolvedValue(null);
  }
  expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledTimes(
    preflighted || (!remote && proceed) ? 1 : 0
  );
  expect(bridge.unblockBlock).toHaveBeenCalledTimes(released || (remote && proceed) ? 1 : 0);
  expect(bridge.startAutoRun).toHaveBeenCalledTimes(!remote && proceed ? 1 : 0);
  expect(h.api.startWorkspaceExecution).toHaveBeenCalledTimes(remote && proceed ? 1 : 0);
  expect(h.api.cancelWorkspaceExecutionStart).toHaveBeenCalledTimes(remote && proceed ? 1 : 0);
  expect(h.api.cancelWorkspaceExecution).not.toHaveBeenCalled();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  if (!proceed) expect(await h.disk()).toBe(disk);
  else expect(await h.read()).toMatchObject({ status: "ready", exceptionReason: null });
  if (mode === "rejected")
    expect(h.setError).toHaveBeenCalledExactlyOnceWith("eligibility read failed");
  else if (resume && failure) expect(h.setError).toHaveBeenCalledExactlyOnceWith(failure.message);
  else if (proceed && remote) {
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
    );
    expect(h.setError).toHaveBeenCalledWith(expect.stringContaining("Test remote refused"));
  } else expect(h.setError).not.toHaveBeenCalled();
  if (replacement) {
    expect(await h.read()).toMatchObject({ status: "blocked", exceptionReason: "V3" });
    const active = viewer.current;
    if (!active?.retryBlock?.eligible) throw new Error("missing refreshed eligibility");
    expect(active.retryBlockVersion).not.toBe(second.retryBlockVersion);
    await act(async () => h.current().setAutoRunState(active));
    await act(async () => h.current().handleAutoRunNextAction(old));
    expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
    expect(h.current().autoRunNextAction).toMatchObject({ command: "retry_ref", enabled: true });
    await act(h.retry);
    expect(bridge.captureAutoRunRetry).toHaveBeenCalledTimes(2);
    expect(bridge.unblockBlock).toHaveBeenCalledTimes(remote ? (released ? 2 : 1) : 0);
    expect(bridge.startAutoRun).toHaveBeenCalledTimes(remote ? 0 : 1);
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledTimes(remote ? 1 : 0);
    expect(await h.read()).toMatchObject({ status: "ready" });
  }
}
