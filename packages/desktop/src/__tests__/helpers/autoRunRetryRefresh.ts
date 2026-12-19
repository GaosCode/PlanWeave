import {
  bridge,
  canvasId,
  renderRetry,
  replaceBlockedRecord,
  sibling
} from "../workspaceAgentEndpointBlockRetryFixture";
import type { DesktopLatestAutoRunSummary, DesktopAutoRunState } from "@planweave-ai/runtime";
import { act, renderHook } from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { expect } from "vitest";
import {
  getDesktopRuntimeRefresh,
  resetDesktopRuntimeState
} from "../../../../runtime/src/desktop/runApi";
import { useAutoRunControl } from "../../renderer/hooks/useAutoRunControl";
import { createAutoRunCoordinator } from "../../renderer/run/autoRunCoordinator";
import { autoRunEvent, defaultAutoRunControlArgs } from "./autoRunControlHarness";
import { deferred } from "./desktopProjectFixtures";

export async function verifyRetryRefresh(mode: "resolve" | "reject" | "supersede") {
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
  const read = bridge.getLatestAutoRunSummaryWithDiagnostics;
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
  emit(v1);
  expect(read).toHaveBeenCalledExactlyOnceWith(h.ref);
  expect(viewer.current).toEqual(v2);
  let expected: DesktopAutoRunState | null = null;
  if (mode === "supersede") {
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
    if (mode === "reject") lookup.reject(new Error("obsolete V2"));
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
