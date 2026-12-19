import { act } from "@testing-library/react";
import { claimBlock, submitBlockResult } from "@planweave-ai/runtime";
import { expect, it } from "vitest";
import { writeReport } from "../../../../runtime/src/__tests__/promptTestHelpers";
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

export function registerHistoryGateChecks() {
  it.each(["current", "revoked"] as const)(
    "reports a remote scope already completed on disk only while its grant is %s",
    verifySatisfiedScope
  );
  for (const endpoint of ["online", "local"] as const) {
    it.each([
      "denied",
      "unknown",
      "mismatch",
      "confirmed"
    ] as const)(`checks a ${endpoint} historical capture against a %s same-version live upgrade`, (projection) =>
      verifyLiveUpgrade(endpoint, "capture", projection));
    it.each([
      "reset",
      "same"
    ] as const)(`guards a ${endpoint} admission returned in the same turn as a %s history refresh`, (mode) =>
      verifyHistoryGate(endpoint, "admission", mode, "same-turn"));
    for (const stage of ["capture", "admission", "preview"] as const) {
      if (stage === "preview" && endpoint === "local") continue;
      it(`reports a current ${endpoint} ${stage} rejection with no intervening read`, () =>
        verifyUninterruptedFailure(endpoint, stage));
      it.each([
        "same",
        "reject",
        "reset",
        "reblocked",
        "stop",
        "leave"
      ] as const)(`checks a late ${endpoint} ${stage} rejection across a pending %s read`, (mode) =>
        verifyHistoryGate(endpoint, stage, mode, "reject"));
      it.each([
        "reset",
        "reject",
        "reblocked",
        "same",
        "owner",
        "stop",
        "leave",
        "superseded"
      ] as const)(`checks ${endpoint} historical ${stage} across a pending %s read`, (mode) =>
        verifyHistoryGate(endpoint, stage, mode));
    }
  }
  it.each([
    "admission",
    "preview"
  ] as const)("continues the authorized remote %s after a real live release supersedes the history read", (stage) =>
    verifyLiveUpgrade("online", stage, "confirmed"));
}

export async function openHistoricalRetry(endpoint: "online" | "local") {
  const viewer = createAutoRunCoordinator();
  const history = bridge.getLatestAutoRunRetrospective.mockReset().mockResolvedValue(null);
  const h = await renderRetry(endpoint, "sibling", false, "canvas", viewer);
  const root = h.ref.projectRoot;
  const before = await getLatestAutoRunRetrospective(root, canvasId);
  if (!before?.retryBlock?.eligible || !before.retryBlockVersion)
    throw new Error("missing historical retry");
  history.mockResolvedValueOnce(before);
  await act(async () => h.rerender({ activeCanvas: canvasId }));
  expect(h.current().autoRunState).toBeNull();
  expect(h.current().autoRunRetrospective).toEqual(before);
  return { viewer, history, h, root, before };
}

type HistoryStage = "capture" | "admission" | "preview";

async function verifySatisfiedScope(mode: "current" | "revoked") {
  const { viewer, history, h, root } = await openHistoricalRetry("online");
  const entered = deferred<void>();
  const release = deferred<void>();
  const lookup = bridge.getBlockDetail.getMockImplementation();
  if (!lookup) throw new Error("missing block lookup");
  bridge.getBlockDetail.mockImplementationOnce(async (...args) => {
    const block = { projectRoot: root, ref: sibling.blockRef };
    await claimBlock(block);
    await submitBlockResult({ ...block, reportPath: await writeReport(root, "completed.md") });
    const detail = await lookup(...args);
    if (detail.status !== "completed") throw new Error("missing completion on disk");
    entered.resolve();
    await release.promise;
    return detail;
  });
  let pending!: Promise<void>;
  let disk: string;
  try {
    await act(async () => {
      pending = h.retry();
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error("missing scope completion lookup");
        })
      ]);
    });
    expect(h.current().endpointScopeRunPhase).toBe("preparing");
    expect(bridge.unblockBlock).toHaveBeenCalledOnce();
    expect(await h.read()).toMatchObject({ status: "completed" });
    disk = await h.disk();
    if (mode === "revoked") {
      history.mockClear().mockResolvedValueOnce(null);
      await act(async () => {
        expect(
          viewer.publish({
            kind: "summary",
            current: viewer.captureSummaryRead(() => true),
            summary: { state: null, diagnostics: [] }
          })
        ).toBe("published");
      });
      expect(history).toHaveBeenCalledExactlyOnceWith(h.ref);
      expect(h.current().autoRunRetrospective).toBeNull();
      expect(h.current().autoRunNextAction).toBeNull();
    }
  } finally {
    await act(async () => {
      release.resolve();
      await pending;
    });
    history.mockReset().mockResolvedValue(null);
  }
  expect(h.current().endpointScopeRunPhase).toBe(mode === "current" ? "completed" : null);
  expect(bridge.getBlockDetail).toHaveBeenCalledExactlyOnceWith(h.ref, sibling.blockRef);
  expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
  expect(h.previewClaimNext).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  expect(h.api.cancelWorkspaceExecutionStart).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.setError).not.toHaveBeenCalled();
  expect(await h.disk()).toBe(disk);
}

function holdHistoryReceipt(
  h: Awaited<ReturnType<typeof renderRetry>>,
  endpoint: "online" | "local",
  stage: HistoryStage,
  failure?: Error
) {
  const entered = deferred<void>();
  const release = deferred<void>();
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
    h.previewClaimNext.mockImplementationOnce((...args) => hold(preview(...args)));
  } else if (endpoint === "local") {
    const preflight = bridge.preflightAutoRunRetry.getMockImplementation();
    if (!preflight) throw new Error("missing Runtime preflight");
    bridge.preflightAutoRunRetry.mockImplementationOnce((...args) => hold(preflight(...args)));
  } else {
    const unblock = bridge.unblockBlock.getMockImplementation();
    if (!unblock) throw new Error("missing Runtime release");
    bridge.unblockBlock.mockImplementationOnce((...args) => hold(unblock(...args)));
  }
  return { entered: entered.promise, release: release.resolve };
}

async function verifyUninterruptedFailure(endpoint: "local" | "online", stage: HistoryStage) {
  const { h, history } = await openHistoricalRetry(endpoint);
  const failure = new Error(`current ${stage} failed`);
  const { release } = holdHistoryReceipt(h, endpoint, stage, failure);
  release();
  try {
    await act(h.retry);
    expect(h.setError).toHaveBeenCalledExactlyOnceWith(failure.message);
    expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    expect(h.api.cancelWorkspaceExecutionStart).not.toHaveBeenCalled();
    expect(bridge.stopAutoRun).not.toHaveBeenCalled();
    const released = endpoint === "online" && stage !== "capture";
    expect(bridge.unblockBlock).toHaveBeenCalledTimes(released ? 1 : 0);
    expect(await h.read()).toMatchObject({ status: released ? "ready" : "blocked" });
  } finally {
    history.mockReset().mockResolvedValue(null);
  }
}

async function verifyLiveUpgrade(
  endpoint: "online" | "local",
  stage: HistoryStage,
  projection: "denied" | "unknown" | "mismatch" | "confirmed"
) {
  const { viewer, history, h, before } = await openHistoricalRetry(endpoint);
  const { entered, release } = holdHistoryReceipt(h, endpoint, stage);
  const read = deferred<typeof before | null>();
  const remote = endpoint === "online";
  const authorized = projection === "confirmed";
  h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
  let pending!: Promise<void>;
  let disk: string;
  try {
    await act(async () => {
      pending = h.retry();
      await Promise.race([
        entered,
        pending.then(() => {
          throw new Error(`missing ${stage} receipt`);
        })
      ]);
    });
    disk = await h.disk();
    history.mockClear().mockReturnValueOnce(read.promise);
    await act(async () => {
      viewer.publish({
        kind: "summary",
        current: viewer.captureSummaryRead(() => true),
        summary: { state: null, diagnostics: [] }
      });
    });
    expect(history).toHaveBeenCalledExactlyOnceWith(h.ref);
    expect(h.current().autoRunNextAction).toBeNull();
    await act(async () => {
      release();
      expect(await h.disk()).toBe(disk);
    });
    expect(bridge.unblockBlock).toHaveBeenCalledTimes(stage === "capture" ? 0 : 1);
    expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    const current = viewer.captureSummaryRead(() => true);
    const { latestAutoRun: live, diagnostics } = await getDesktopRuntimeRefresh(h.ref);
    if (!live?.retryBlock) throw new Error("missing live retry projection");
    expect(live.retryBlockVersion).toBe(before.retryBlockVersion);
    expect(live.runId).toBe(before.runId);
    expect(live.retryBlock.eligible).toBe(stage === "capture");
    if (stage !== "capture") expect(live.retryBlock.reason).toBeNull();
    if (projection === "denied") live.retryBlock.eligible = false;
    if (projection === "mismatch") live.retryBlock.ref = target.blockRef;
    if (projection === "unknown") delete live.retryBlock;
    await act(async () => {
      expect(
        viewer.publish({ kind: "summary", current, summary: { state: live, diagnostics } })
      ).toBe("published");
      h.current().setAutoRunState(live);
    });
    if (!authorized) {
      expect(h.current().autoRunNextAction).toMatchObject({ command: "retry_ref", enabled: false });
      expect(bridge.unblockBlock).not.toHaveBeenCalled();
      expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
    }
  } finally {
    await act(async () => {
      release();
      read.resolve(before);
      await pending;
    });
    history.mockReset().mockResolvedValue(null);
  }
  expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledTimes(authorized && !remote ? 1 : 0);
  expect(bridge.startAutoRun).toHaveBeenCalledTimes(authorized && !remote ? 1 : 0);
  expect(bridge.unblockBlock).toHaveBeenCalledTimes(authorized && remote ? 1 : 0);
  expect(h.api.startWorkspaceExecution).toHaveBeenCalledTimes(authorized && remote ? 1 : 0);
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  if (!authorized) {
    expect(await h.disk()).toBe(disk);
    expect(await h.read()).toMatchObject({
      status: "blocked",
      exceptionReason: before.failedReason
    });
  } else expect(await h.read()).toMatchObject({ status: "ready" });
  if (authorized && remote) {
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
    );
    expect(h.setError).toHaveBeenCalledWith(expect.stringContaining("Test remote refused"));
  } else expect(h.setError).not.toHaveBeenCalled();
}

async function verifyHistoryGate(
  endpoint: "local" | "online",
  stage: HistoryStage,
  mode: "reset" | "reject" | "reblocked" | "same" | "owner" | "stop" | "leave" | "superseded",
  receipt: "resolve" | "reject" | "same-turn" = "resolve"
) {
  const { viewer, history, h, root, before } = await openHistoricalRetry(endpoint);
  const old = h.current().autoRunNextAction;
  if (!old?.enabled || old.command !== "retry_ref") throw new Error("missing historical retry");
  const failure = receipt === "reject" ? new Error(`late ${stage} failed`) : undefined;
  const { entered, release } = holdHistoryReceipt(h, endpoint, stage, failure);
  const read = deferred<typeof before | null>();
  const remote = endpoint === "online";
  const released = remote && stage !== "capture";
  const admitted = stage !== "capture";
  h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
  const refresh = () =>
    viewer.publish({
      kind: "summary",
      current: viewer.captureSummaryRead(() => true),
      summary: { state: null, diagnostics: [] }
    });
  let pending!: Promise<void>;
  let settled = false;
  let disk: string;
  try {
    await act(async () => {
      pending = h.retry().then(() => {
        settled = true;
      });
      await Promise.race([
        entered,
        pending.then(() => {
          throw new Error(`missing ${stage} receipt`);
        })
      ]);
    });
    expect(await h.read()).toMatchObject({ status: released ? "ready" : "blocked" });
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    if (mode === "reset") {
      await resetDesktopRuntimeState(root, canvasId, { force: true, reason: "external reset" });
      const current = await getDesktopRuntimeRefresh(h.ref);
      expect(current.latestAutoRun).toBeNull();
      expect(current.diagnostics).toEqual([]);
    } else if (mode === "reblocked") {
      if (released)
        await markBlockBlocked({ projectRoot: root, ref: sibling.blockRef, reason: "replacement" });
      else await replaceBlockedRecord(root, sibling.blockRef, "replacement");
    }
    const latest = await getLatestAutoRunRetrospective(root, canvasId);
    if (mode === "reset") expect(latest).toBeNull();
    else {
      expect(latest?.runId).toBe(before.runId);
      expect(latest?.failedReason).toBe(before.failedReason);
      expect(latest?.retryBlock?.eligible).toBe(mode === "reblocked" || !released);
      if (mode === "reblocked")
        expect(latest?.retryBlockVersion).not.toBe(before.retryBlockVersion);
      else expect(latest?.retryBlockVersion).toBe(before.retryBlockVersion);
    }
    disk = await h.disk();
    history.mockClear().mockReturnValueOnce(read.promise);
    await act(async () => {
      if (receipt === "same-turn") release();
      expect(refresh()).toBe("published");
    });
    expect(history).toHaveBeenCalledExactlyOnceWith(h.ref);
    expect(h.current().autoRunNextAction).toBeNull();
    await act(async () => {
      if (receipt !== "same-turn") release();
      await h.current().handleAutoRunNextAction(old);
      expect(await h.disk()).toBe(disk);
    });
    expect(h.setError).not.toHaveBeenCalled();
    expect(settled).toBe(false);
    expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
    expect(bridge.preflightAutoRunRetry).toHaveBeenCalledTimes(!remote && admitted ? 1 : 0);
    expect(bridge.unblockBlock).toHaveBeenCalledTimes(released ? 1 : 0);
    if (stage !== "preview") expect(bridge.getBlockDetail).not.toHaveBeenCalled();
    expect(h.previewClaimNext).toHaveBeenCalledTimes(stage === "preview" ? 1 : 0);
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    if (mode === "leave" || mode === "stop" || mode === "superseded") {
      await act(async () => {
        if (mode === "stop") await h.stop();
        if (mode === "leave") h.rerender({ activeCanvas: "other" });
        if (mode === "superseded") {
          history.mockResolvedValueOnce(null);
          expect(refresh()).toBe("published");
        }
      });
      await act(async () => {
        expect(await h.disk()).toBe(disk);
      });
      expect(settled).toBe(true);
      if (mode !== "superseded" && failure && stage === "capture")
        expect(bridge.cancelPendingAutoRunRetry).not.toHaveBeenCalled();
      else if (mode !== "superseded")
        expect(bridge.cancelPendingAutoRunRetry).toHaveBeenCalledExactlyOnceWith(
          h.captured()?.requestId
        );
    }
    await act(async () => {
      if (mode === "reject") read.reject(new Error("history unavailable"));
      else if (mode === "owner" && latest) read.resolve({ ...latest, runSessionId: "other" });
      else read.resolve(latest);
    });
  } finally {
    await act(async () => {
      release();
      read.resolve(null);
      await pending;
    });
    history.mockReset().mockResolvedValue(null);
  }
  const proceed = mode === "same" && !failure;
  expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
  expect(bridge.startAutoRun).toHaveBeenCalledTimes(!remote && proceed ? 1 : 0);
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledTimes(
    !remote && (admitted || proceed) ? 1 : 0
  );
  expect(bridge.unblockBlock).toHaveBeenCalledTimes(remote && (admitted || proceed) ? 1 : 0);
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).toHaveBeenCalledTimes(remote && proceed ? 1 : 0);
  expect(h.api.cancelWorkspaceExecution).not.toHaveBeenCalled();
  expect(h.api.cancelWorkspaceExecutionStart).toHaveBeenCalledTimes(remote && proceed ? 1 : 0);
  if (!proceed) {
    expect(await h.disk()).toBe(disk);
    await act(() => h.current().handleAutoRunNextAction(old));
    expect(bridge.captureAutoRunRetry).toHaveBeenCalledOnce();
    if (mode === "reblocked")
      expect(await h.read()).toMatchObject({ status: "blocked", exceptionReason: "replacement" });
  } else {
    expect(await h.read()).toMatchObject({ status: "ready" });
    if (remote)
      expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
      );
    else expect(bridge.startAutoRun.mock.calls[0]?.[1]).toEqual(sibling);
  }
  if (mode === "reject") expect(h.setError).toHaveBeenCalledExactlyOnceWith("history unavailable");
  else if (mode === "same" && failure)
    expect(h.setError).toHaveBeenCalledExactlyOnceWith(failure.message);
  else if (remote && proceed)
    expect(h.setError).toHaveBeenCalledWith(expect.stringContaining("Test remote refused"));
  else expect(h.setError).not.toHaveBeenCalled();
}
