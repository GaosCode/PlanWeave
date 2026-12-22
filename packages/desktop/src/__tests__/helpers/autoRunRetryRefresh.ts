import { registerRemoteRetryClaims } from "./autoRunRemoteRetryClaim";
import {
  bridge,
  canvasId,
  renderRetry,
  replaceBlockedRecord,
  sibling
} from "../workspaceAgentEndpointBlockRetryFixture";
import {
  resolveTaskCanvasWorkspace,
  type DesktopLatestAutoRunSummary,
  type DesktopAutoRunState
} from "@planweave-ai/runtime";
import { join } from "node:path";
import { act, renderHook } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { expect, it } from "vitest";
import {
  markBlockBlocked,
  unblockBlock
} from "../../../../runtime/src/taskManager/blockStatusMutations";
import { getLatestAutoRunRetrospective } from "../../../../runtime/src/desktop/autoRunRetrospectiveApi";
import { writePersistedAutoRunState } from "../../../../runtime/src/desktop/runStateRepository";
import { autoRunRoot } from "../../../../runtime/src/desktop/runStateStore";
import {
  getDesktopRuntimeRefresh,
  resetDesktopRuntimeState
} from "../../../../runtime/src/desktop/runApi";
import { useAutoRunControl } from "../../renderer/hooks/useAutoRunControl";
import { createAutoRunCoordinator } from "../../renderer/run/autoRunCoordinator";
import { autoRunEvent, autoRunState, defaultAutoRunControlArgs } from "./autoRunControlHarness";
import { deferred } from "./desktopProjectFixtures";
import { openHistoricalRetry, registerHistoryGateChecks } from "./autoRunHistoryGate";

export function registerNoWorkHistoryRefresh() {
  registerRemoteRetryClaims();
  registerHistoryGateChecks();
  it("freezes a released remote retry while the external reset history read is pending", () =>
    verifyHistoricalRelease("reset", "during"));
  it.each([
    "reset",
    "same-history",
    "initial-empty"
  ] as const)("checks an authorized historical remote release after an empty summary (%s)", (mode) =>
    verifyHistoricalRelease(mode));
  it.each([
    "released",
    "replaced",
    "equivalent"
  ] as const)("holds an admitted retry while reloading %s history behind no-work completion", (mode) =>
    verifyNoWorkHistoryRefresh(mode, true, true));
  for (const admitted of [true, false]) {
    it.each([
      "released",
      "replaced",
      "equivalent"
    ] as const)(`reloads the effective block behind no-work completion for %s with admitted=${admitted}`, (mode) =>
      verifyNoWorkHistoryRefresh(mode, admitted));
  }
}

async function verifyHistoricalRelease(
  mode: "reset" | "same-history" | "initial-empty",
  receipt: "after" | "during" = "after"
) {
  const { viewer, history, h, root, before } = await openHistoricalRetry("online");
  const release = deferred<void>();
  const refresh = async (after: typeof before | null) => {
    const current = viewer.captureSummaryRead(() => true);
    const summary: DesktopLatestAutoRunSummary = { state: null, diagnostics: [] };
    if (mode === "reset") {
      const snapshot = await getDesktopRuntimeRefresh(h.ref);
      expect(snapshot.latestAutoRun).toBeNull();
      expect(snapshot.diagnostics).toEqual([]);
      summary.state = snapshot.latestAutoRun;
      summary.diagnostics = snapshot.diagnostics;
    }
    const reread = receipt === "during" ? deferred<typeof before | null>() : null;
    if (reread) history.mockClear().mockReturnValueOnce(reread.promise);
    else history.mockClear().mockResolvedValueOnce(after);
    await act(async () => {
      viewer.publish({ kind: "summary", current, summary });
    });
    if (reread) {
      try {
        expect(history).toHaveBeenCalledExactlyOnceWith(h.ref);
        expect(h.current().autoRunState).toBeNull();
        expect(h.current().autoRunRetrospective).toBeNull();
        expect(h.current().autoRunNextAction).toBeNull();
        await act(async () => {
          release.resolve();
          expect((await getDesktopRuntimeRefresh(h.ref)).latestAutoRun).toBeNull();
        });
        expect(bridge.getBlockDetail).not.toHaveBeenCalled();
        expect(h.previewClaimNext).not.toHaveBeenCalled();
        expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
      } finally {
        await act(async () => reread.resolve(after));
      }
    }
    expect(history).toHaveBeenCalledExactlyOnceWith(h.ref);
    expect(h.current().autoRunState).toBeNull();
    expect(h.current().autoRunRetrospective).toEqual(after);
  };
  if (mode === "initial-empty") await refresh(structuredClone(before));
  const old = h.current().autoRunNextAction;
  if (!old?.enabled || old.command !== "retry_ref") throw new Error("missing eligible action");
  const entered = deferred<void>();
  const unblock = bridge.unblockBlock.getMockImplementation();
  if (!unblock) throw new Error("missing Runtime release");
  bridge.unblockBlock.mockImplementationOnce(async (...args) => {
    const result = await unblock(...args);
    entered.resolve();
    await release.promise;
    return result;
  });
  h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
  let pending!: Promise<void>;
  let disk: string;
  try {
    await act(async () => {
      pending = h.retry();
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error("missing historical remote release");
        })
      ]);
    });
    expect(await h.read()).toMatchObject({ status: "ready" });
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    if (mode === "reset") {
      await resetDesktopRuntimeState(root, canvasId, { force: true, reason: "external reset" });
      const after = await getLatestAutoRunRetrospective(root, canvasId);
      expect(after).toBeNull();
      await refresh(after);
      expect(h.current().autoRunNextAction).toBeNull();
    } else if (mode === "same-history") {
      const after = await getLatestAutoRunRetrospective(root, canvasId);
      expect(after?.runId).toBe(before.runId);
      expect(after?.failedReason).toBe(before.failedReason);
      expect(after?.retryBlockVersion).toBe(before.retryBlockVersion);
      await refresh(after);
    }
    disk = await h.disk();
  } finally {
    await act(async () => {
      release.resolve();
      await pending;
    });
    history.mockReset().mockResolvedValue(null);
  }
  if (mode === "reset") {
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    await act(async () => h.current().handleAutoRunNextAction(old));
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    expect(h.setError).not.toHaveBeenCalled();
  } else {
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
    );
    expect(h.setError).toHaveBeenCalledWith(expect.stringContaining("Test remote refused"));
  }
  expect(await h.disk()).toBe(disk);
  expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(h.api.cancelWorkspaceExecution).not.toHaveBeenCalled();
  if (mode === "reset") expect(h.api.cancelWorkspaceExecutionStart).not.toHaveBeenCalled();
  else {
    const input = h.api.startWorkspaceExecution.mock.calls[0]?.[0];
    if (!input?.startRequestId) throw new Error("missing remote start identity");
    expect(h.api.cancelWorkspaceExecutionStart).toHaveBeenCalledExactlyOnceWith({
      input,
      startRequestId: input.startRequestId,
      actionId: expect.stringMatching(/\S/),
      reason: "Desktop Auto Run stop requested."
    });
  }
}

async function verifyNoWorkHistoryRefresh(
  mode: "released" | "replaced" | "equivalent",
  admitted: boolean,
  pendingRead = false
) {
  const h = await renderRetry("local", "sibling");
  const root = h.ref.projectRoot;
  const workspace = await resolveTaskCanvasWorkspace(root, canvasId);
  const runId = "DESKTOP-RUN-0001";
  const dir = autoRunRoot(workspace, runId);
  await writePersistedAutoRunState(
    autoRunState({
      runId,
      projectRoot: root,
      canvasId,
      phase: "completed",
      stepCount: 0,
      statePath: join(dir, "state.json"),
      eventLogPath: join(dir, "events.ndjson"),
      startedAt: "2026-05-24T00:00:00.000Z",
      updatedAt: "2026-05-24T00:00:00.000Z"
    })
  );
  const viewer = createAutoRunCoordinator();
  const first = await getDesktopRuntimeRefresh(h.ref);
  expect(first.latestAutoRun).toMatchObject({ runId, phase: "completed", stepCount: 0 });
  viewer.publish({
    kind: "summary",
    summary: { state: first.latestAutoRun, diagnostics: first.diagnostics }
  });
  const before = await getLatestAutoRunRetrospective(root, canvasId);
  if (!before?.retryBlock?.eligible || !before.retryBlockVersion)
    throw new Error("missing eligible fallback");
  expect(before.runId).not.toBe(runId);
  bridge.getLatestAutoRunRetrospective.mockReset().mockResolvedValueOnce(before);
  const control = renderHook(() => {
    const snapshot = useSyncExternalStore(viewer.subscribe, viewer.snapshot);
    return useAutoRunControl(
      defaultAutoRunControlArgs({
        selectedProject: h.selectedProject,
        selectedCanvasId: canvasId,
        autoRunState: snapshot.state,
        autoRunCoordinator: viewer,
        setError: h.setError
      })
    );
  });
  await act(async () => undefined);
  const old = control.result.current.autoRunNextAction;
  if (!old?.enabled || old.command !== "retry_ref")
    throw new Error("missing first historical action");
  const entered = deferred<void>();
  const release = deferred<void>();
  let inFlight: Promise<void> | undefined;
  if (admitted) {
    const preflight = bridge.preflightAutoRunRetry.getMockImplementation();
    if (!preflight) throw new Error("missing Runtime preflight");
    bridge.preflightAutoRunRetry.mockImplementationOnce(async (...args) => {
      await preflight(...args);
      entered.resolve();
      await release.promise;
    });
    await act(async () => {
      inFlight = control.result.current.handleAutoRunNextAction(old);
      await Promise.race([
        entered.promise,
        inFlight.then(() => {
          throw new Error("missing preflight");
        })
      ]);
    });
    expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
    expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
  }
  try {
    if (mode === "released")
      await unblockBlock({ projectRoot: root, ref: sibling.blockRef, reason: "handled elsewhere" });
    if (mode === "replaced") await replaceBlockedRecord(root, sibling.blockRef, "new block");
    const after = await getLatestAutoRunRetrospective(root, canvasId);
    expect(after?.runId).toBe(before.runId);
    expect(after?.failedReason).toBe(before.failedReason);
    expect(after?.retryBlock?.eligible).toBe(mode !== "released");
    if (mode === "equivalent") expect(after?.retryBlockVersion).toBe(before.retryBlockVersion);
    else expect(after?.retryBlockVersion).not.toBe(before.retryBlockVersion);
    const disk = await h.disk();
    const current = viewer.captureSummaryRead(() => true);
    const refreshed = await getDesktopRuntimeRefresh(h.ref);
    expect(refreshed.latestAutoRun).toEqual(first.latestAutoRun);
    const reload = deferred<typeof after>();
    if (pendingRead)
      bridge.getLatestAutoRunRetrospective.mockClear().mockReturnValueOnce(reload.promise);
    else bridge.getLatestAutoRunRetrospective.mockResolvedValue(after);
    await act(async () => {
      viewer.publish({
        kind: "summary",
        current,
        summary: { state: refreshed.latestAutoRun, diagnostics: refreshed.diagnostics }
      });
    });
    if (pendingRead) {
      try {
        expect(bridge.getLatestAutoRunRetrospective).toHaveBeenCalledExactlyOnceWith(h.ref);
        expect(control.result.current.autoRunNextAction?.enabled).toBe(false);
        await act(async () => {
          release.resolve();
          expect(await h.disk()).toBe(disk);
        });
        expect(bridge.startAutoRun).not.toHaveBeenCalled();
      } finally {
        await act(async () => reload.resolve(after));
      }
      if (mode === "equivalent") {
        await act(async () => {
          await inFlight;
        });
        expect(bridge.startAutoRun).toHaveBeenCalledOnce();
        expect(bridge.startAutoRun.mock.calls[0]?.[1]).toEqual(sibling);
        expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
        expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
        expect(await h.read()).toMatchObject({ status: "ready" });
        expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
        expect(h.setError).not.toHaveBeenCalled();
        return;
      }
    }
    const displayed = control.result.current.autoRunRetrospective;
    expect(displayed?.failedReason).toBe(before.failedReason);
    expect(displayed?.retryBlockVersion).toBe(after?.retryBlockVersion);
    expect(displayed?.retryBlock).toEqual(after?.retryBlock);
    expect(control.result.current.autoRunNextAction).toMatchObject({
      command: "retry_ref",
      enabled: mode !== "released"
    });
    expect(await h.disk()).toBe(disk);
    if (mode !== "equivalent") {
      await act(async () => control.result.current.handleAutoRunNextAction(old));
      expect(bridge.captureAutoRunRetry).toHaveBeenCalledTimes(admitted ? 1 : 0);
      expect(bridge.startAutoRun).not.toHaveBeenCalled();
      expect(await h.disk()).toBe(disk);
    }
  } finally {
    bridge.getLatestAutoRunRetrospective.mockReset().mockResolvedValue(null);
    await act(async () => {
      release.resolve();
      await inFlight;
    });
  }
  expect(bridge.startAutoRun).toHaveBeenCalledTimes(admitted && mode === "equivalent" ? 1 : 0);
  if (admitted && mode !== "equivalent") expect(bridge.unblockBlock).not.toHaveBeenCalled();
  if (mode !== "released") {
    if (!admitted || mode === "replaced") {
      const action = control.result.current.autoRunNextAction;
      if (!action) throw new Error("missing current action");
      await act(async () => control.result.current.handleAutoRunNextAction(action));
    }
    const admissions = admitted && mode === "replaced" ? 2 : 1;
    expect(bridge.captureAutoRunRetry).toHaveBeenCalledTimes(admissions);
    expect(bridge.preflightAutoRunRetry).toHaveBeenCalledTimes(admissions);
    expect(bridge.startAutoRun).toHaveBeenCalledOnce();
    expect(bridge.startAutoRun.mock.calls[0]?.[1]).toEqual(sibling);
  }
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  expect(h.setError).not.toHaveBeenCalled();
}

export async function verifyRetryRefresh(
  mode:
    | "resolve"
    | "reject"
    | "supersede"
    | {
        reset: "before" | "during" | "after";
        late: "resolve" | "reject";
      }
) {
  const h = await renderRetry("local", "sibling");
  const v1 = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  if (!v1) throw new Error("missing V1");
  await replaceBlockedRecord(h.ref.projectRoot, sibling.blockRef, "replacement");
  const v2 = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  if (!v2) throw new Error("missing V2");
  expect(v2.retryBlockVersion).not.toBe(v1.retryBlockVersion);
  const viewer = createAutoRunCoordinator();
  viewer.publish({ kind: "summary", summary: { state: v2, diagnostics: [] } });
  const control = renderHook(() => {
    const snapshot = useSyncExternalStore(viewer.subscribe, viewer.snapshot);
    return useAutoRunControl(
      defaultAutoRunControlArgs({
        selectedProject: h.selectedProject,
        selectedCanvasId: canvasId,
        autoRunState: snapshot.state,
        autoRunCoordinator: viewer,
        setError: h.setError
      })
    );
  });
  await act(async () => undefined);
  const old = control.result.current.autoRunNextAction;
  if (!old?.enabled || old.command !== "retry_ref") throw new Error("missing V2 retry");
  const listener = bridge.onAutoRunChanged.mock.calls.at(-1)?.[0];
  if (!listener) throw new Error("missing subscription");
  const lookup = deferred<DesktopLatestAutoRunSummary>();
  const read = bridge.getLatestAutoRunSummaryWithDiagnostics.mockReset();
  read.mockReturnValueOnce(lookup.promise);
  const emit = ({ retryBlock: _retry, ...sparse }: DesktopAutoRunState) =>
    act(() =>
      listener(
        autoRunEvent(sparse, {
          workspaceRoot: h.ref.expectedIdentity.workspaceRoot,
          eventType: "step_finish"
        })
      )
    );
  const trace: (DesktopAutoRunState | null)[] = [];
  viewer.subscribe(() => trace.push(viewer.current));
  const authority = typeof mode === "object" ? viewer.retryAuthority(v2, null) : null;
  if (authority) expect(authority.current(null)).toBe(true);
  emit(v1);
  expect(read).toHaveBeenCalledExactlyOnceWith(h.ref);
  expect(viewer.current).toEqual(v2);
  let expected: DesktopAutoRunState | null = null;
  if (typeof mode === "object") {
    const history = viewer.historyEpoch();
    await replaceBlockedRecord(h.ref.projectRoot, sibling.blockRef, "late event");
    const v3 = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
    if (!v3) throw new Error("missing V3");
    expect(new Set([v1.retryBlockVersion, v2.retryBlockVersion, v3.retryBlockVersion]).size).toBe(
      3
    );
    await resetDesktopRuntimeState(h.ref.projectRoot, canvasId, {
      force: true,
      reason: "external reset"
    });
    const current = viewer.captureSummaryRead(() => true);
    const reset = await getDesktopRuntimeRefresh(h.ref);
    expect(reset.latestAutoRun).toBeNull();
    expect(reset.diagnostics).toEqual([]);
    const empty = { state: reset.latestAutoRun, diagnostics: reset.diagnostics };
    const release = async () => {
      await act(async () => {
        viewer.publish({ kind: "summary", current, summary: empty });
      });
    };
    if (mode.reset === "before") await release();
    const newer = deferred<DesktopLatestAutoRunSummary>();
    read.mockReturnValueOnce(newer.promise).mockResolvedValue(empty);
    emit(v3);
    if (mode.reset === "before") expect(read).toHaveBeenCalledOnce();
    else expect(read).toHaveBeenCalledTimes(2);
    if (mode.reset === "during") await release();
    await act(async () => newer.resolve(empty));
    if (mode.reset === "after") {
      expect(read).toHaveBeenCalledTimes(3);
      await release();
    }
    expect(read.mock.calls.length).toBeLessThanOrEqual(3);
    expect(viewer.current).toBeNull();
    expect(viewer.historyEpoch()).toBeGreaterThan(history);
    expect(authority?.current(null)).toBe(false);
    expect(control.result.current.autoRunRetrospective).toBeNull();
    expect(control.result.current.autoRunNextAction).toBeNull();
  } else if (mode === "supersede") {
    await replaceBlockedRecord(h.ref.projectRoot, sibling.blockRef, "newest");
    const v3 = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
    if (!v3) throw new Error("missing V3");
    expect(v3.retryBlockVersion).not.toBe(v2.retryBlockVersion);
    const newer = deferred<DesktopLatestAutoRunSummary>();
    read.mockReturnValueOnce(newer.promise);
    emit(v3);
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => newer.resolve({ state: v3, diagnostics: [] }));
    expected = v3;
  } else {
    await resetDesktopRuntimeState(h.ref.projectRoot, canvasId, {
      force: true,
      reason: "test reset"
    });
    for (let i = 0; i < 2; i++) {
      const current = viewer.captureSummaryRead(() => true);
      const reset = await getDesktopRuntimeRefresh(h.ref);
      expect(reset.latestAutoRun).toBeNull();
      expect(reset.diagnostics).toEqual([]);
      await act(async () => {
        viewer.publish({
          kind: "summary",
          current,
          summary: { state: reset.latestAutoRun, diagnostics: reset.diagnostics }
        });
      });
      expect(viewer.current).toBeNull();
      expect(control.result.current.autoRunNextAction).toBeNull();
    }
  }
  expect(viewer.current).toEqual(expected);
  const disk = await h.disk();
  await act(async () => {
    if (mode === "reject" || (typeof mode === "object" && mode.late === "reject"))
      lookup.reject(new Error("obsolete V2"));
    else lookup.resolve({ state: v2, diagnostics: [] });
  });
  expect(trace.length).toBeGreaterThan(0);
  for (const state of trace) expect(state).toEqual(expected);
  expect(viewer.current).toEqual(expected);
  expect(viewer.snapshot().diagnostics).toEqual([]);
  if (!expected) expect(control.result.current.autoRunNextAction).toBeNull();
  await act(async () => control.result.current.handleAutoRunNextAction(old));
  expect(await h.disk()).toBe(disk);
  expect(bridge.captureAutoRunRetry).not.toHaveBeenCalled();
  expect(bridge.unblockBlock).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  expect(h.setError).not.toHaveBeenCalled();
}

export async function verifyEndpointAfterRefresh(endpoint: "local" | "online") {
  const h = await renderRetry(endpoint, "sibling");
  const v1 = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  if (!v1) throw new Error("missing V1");
  const listener = bridge.onAutoRunChanged.mock.calls.at(-1)?.[0];
  if (!listener) throw new Error("missing subscription");
  const v2Query = deferred<DesktopLatestAutoRunSummary>();
  const v3Query = deferred<DesktopLatestAutoRunSummary>();
  const read = bridge.getLatestAutoRunSummaryWithDiagnostics.mockReset();
  read.mockReturnValueOnce(v2Query.promise).mockReturnValueOnce(v3Query.promise);
  const replace = async (reason: string) => {
    await replaceBlockedRecord(h.ref.projectRoot, sibling.blockRef, reason);
    const state = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
    if (!state) throw new Error("missing refreshed state");
    const { retryBlock: _projection, ...sparse } = state;
    act(() =>
      listener(
        autoRunEvent(sparse, {
          workspaceRoot: h.ref.expectedIdentity.workspaceRoot,
          eventType: "step_finish"
        })
      )
    );
    return state;
  };
  const old = h.current().autoRunNextAction;
  if (!old?.enabled) throw new Error("missing initial retry");
  const v2 = await replace("second");
  expect(read).toHaveBeenCalledOnce();
  const v3 = await replace("third");
  expect(read).toHaveBeenCalledTimes(2);
  expect(new Set([v1.retryBlockVersion, v2.retryBlockVersion, v3.retryBlockVersion]).size).toBe(3);
  await act(async () => v3Query.resolve({ state: v3, diagnostics: [] }));
  expect(h.current().autoRunState).toEqual(v3);
  await act(async () => v2Query.resolve({ state: v2, diagnostics: [] }));
  expect(h.current().autoRunState).toEqual(v3);
  const disk = await h.disk();
  await act(async () => h.current().handleAutoRunNextAction(old));
  expect(await h.disk()).toBe(disk);
  expect(bridge.captureAutoRunRetry).not.toHaveBeenCalled();
  h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
  await act(h.retry);
  expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
  if (endpoint === "local") h.expectStarted(sibling);
  else {
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(bridge.unblockBlock).toHaveBeenCalledOnce();
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
    );
    expect(h.setError).toHaveBeenCalledWith(expect.stringContaining("Test remote refused"));
  }
  expect(await h.read()).toMatchObject({ status: "ready" });
}

export async function verifyRetryDuringLookup(mode: "local" | "online" | "released" | "reblocked") {
  const authorized = mode === "released" || mode === "reblocked";
  const h = await renderRetry(mode === "local" ? "local" : "online", "sibling");
  const v1 = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  if (!v1) throw new Error("missing V1");
  const { retryBlock: _retry, ...sparse } = v1;
  await replaceBlockedRecord(h.ref.projectRoot, sibling.blockRef, "replacement");
  const v2 = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  if (!v2) throw new Error("missing V2");
  expect(v2.retryBlockVersion).not.toBe(v1.retryBlockVersion);
  await act(async () => h.current().setAutoRunState(v2));
  const old = h.current().autoRunNextAction;
  if (!old?.enabled || old.command !== "retry_ref") throw new Error("missing V2 retry");
  h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
  const lookup = deferred<DesktopLatestAutoRunSummary>();
  const read = bridge.getLatestAutoRunSummaryWithDiagnostics
    .mockReset()
    .mockReturnValueOnce(lookup.promise);
  const entered = deferred<void>();
  const release = deferred<void>();
  let pending: Promise<void> | undefined;
  if (authorized) {
    const unblock = bridge.unblockBlock.getMockImplementation();
    if (!unblock) throw new Error("missing remote release");
    bridge.unblockBlock.mockImplementationOnce(async (...args) => {
      const result = await unblock(...args);
      entered.resolve();
      await release.promise;
      return result;
    });
    await act(async () => {
      pending = h.retry();
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error("missing release");
        })
      ]);
    });
  }
  try {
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
    const disk = await h.disk();
    await act(async () => h.current().handleAutoRunNextAction(old));
    expect(await h.disk()).toBe(disk);
    expect(bridge.captureAutoRunRetry).toHaveBeenCalledTimes(authorized ? 1 : 0);
    expect(bridge.unblockBlock).toHaveBeenCalledTimes(authorized ? 1 : 0);
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    if (mode === "reblocked")
      await markBlockBlocked({
        projectRoot: h.ref.projectRoot,
        ref: sibling.blockRef,
        reason: "third"
      });
    const latest = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
    if (!latest) throw new Error("missing current run");
    if (mode === "reblocked") expect(latest.retryBlockVersion).not.toBe(v2.retryBlockVersion);
    else expect(latest.retryBlockVersion).toBe(v2.retryBlockVersion);
    expect(latest.retryBlock?.eligible).toBe(mode !== "released");
    await act(async () => lookup.resolve({ state: latest, diagnostics: [] }));
    expect(h.current().autoRunState).toEqual(latest);
    expect(read).toHaveBeenCalledOnce();
  } finally {
    await act(async () => {
      release.resolve();
      await pending;
    });
  }
  if (!authorized) await act(h.retry);
  expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
  if (mode === "local") h.expectStarted(sibling);
  else {
    expect(bridge.unblockBlock).toHaveBeenCalledOnce();
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    if (mode === "reblocked") {
      expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
      expect(await h.read()).toMatchObject({ status: "blocked", exceptionReason: "third" });
      return;
    }
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
    );
    expect(h.setError).toHaveBeenCalledWith(expect.stringContaining("Test remote refused"));
  }
  expect(await h.read()).toMatchObject({ status: "ready" });
}
