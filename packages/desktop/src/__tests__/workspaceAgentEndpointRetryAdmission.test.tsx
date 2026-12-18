import { readState, writeState } from "../../../runtime/src/state";
import { writePersistedAutoRunState } from "../../../runtime/src/desktop/runStateRepository";
import { join } from "node:path";
import { autoRunRoot } from "../../../runtime/src/desktop/runStateStore";
import {
  getAutoRunRetrospective,
  getLatestAutoRunRetrospective
} from "../../../runtime/src/desktop/autoRunRetrospectiveApi";
import {
  bridge,
  target,
  sibling,
  task,
  project,
  reason,
  canvasId,
  renderRetry,
  resolveOnDisk
} from "./workspaceAgentEndpointBlockRetryFixture";
import { act } from "@testing-library/react";
import { resolveTaskCanvasWorkspace, type DesktopAutoRunState } from "@planweave-ai/runtime";
import { expect, it } from "vitest";
import {
  releaseRemoteAutoRunRetry,
  getDesktopRuntimeRefresh,
  getAutoRunState,
  initializeAutoRunUnderCanvasLock,
  stopAutoRun
} from "../../../runtime/src/desktop/runApi";
import { captureAutoRunRetry } from "../../../runtime/src/desktop/autoRunRetry";
import {
  markBlockBlocked,
  unblockBlock
} from "../../../runtime/src/taskManager/blockStatusMutations";
import { withCurrentRunSessionStorage } from "../../../runtime/src/runSessions/storageMutation";
import {
  cancelRetryAdmission,
  retrySignal,
  withRetryAdmission,
  retryAdmissionId
} from "../main/autoRunRetryAdmission";
import { deferred } from "./helpers/desktopProjectFixtures";

for (const scope of [task, project]) {
  it.each([
    reason,
    "NEW dependency missing"
  ])(`preserves a replacement block before the ${scope.kind} retry writes (%s)`, async (nextReason) => {
    const h = await renderRetry("local", "target");
    const entered = deferred<void>();
    const release = deferred<void>();
    const write = bridge.preflightAutoRunRetry.getMockImplementation();
    if (!write) throw new Error("Missing Runtime unblock");
    bridge.preflightAutoRunRetry.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return write(...args);
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = h.run(scope);
      await entered.promise;
    });
    await resolveOnDisk(h.ref.projectRoot, false);
    await markBlockBlocked({
      projectRoot: h.ref.projectRoot,
      ref: target.blockRef,
      reason: nextReason
    });
    const raw = await h.disk();
    await act(async () => {
      release.resolve();
      await pending;
    });
    expect(await h.disk()).toBe(raw);
    expect(await h.read()).toMatchObject({ status: "blocked", exceptionReason: nextReason });
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(bridge.stopAutoRun).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  });

  it(`does not release a ${scope.kind} block after another run takes over a pending read`, async () => {
    const h = await renderRetry("local", "target");
    const root = h.ref.projectRoot;
    const workspace = await resolveTaskCanvasWorkspace(root, canvasId);
    const detail = await h.read();
    const entered = deferred<void>();
    const gate = deferred<typeof detail>();
    bridge.getBlockDetail.mockImplementationOnce(() => {
      entered.resolve();
      return gate.promise;
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = h.run(scope);
      await entered.promise;
    });
    let owner!: DesktopAutoRunState;
    await act(async () => {
      owner = await withCurrentRunSessionStorage(workspace, () =>
        initializeAutoRunUnderCanvasLock(workspace, root, canvasId, sibling, 1, {
          executorOverride: "manual",
          tmuxEnabled: false
        })
      );
    });
    try {
      expect(h.current().autoRunState).toMatchObject({
        runId: owner.runId,
        runSessionId: owner.runSessionId,
        phase: "running"
      });
      const raw = await h.disk();
      await act(async () => {
        gate.resolve(detail);
        await pending;
      });
      expect(await h.disk()).toBe(raw);
      expect(await h.read()).toEqual(detail);
      expect(bridge.unblockBlock).not.toHaveBeenCalled();
      expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
      expect(bridge.startAutoRun).not.toHaveBeenCalled();
      expect(bridge.stopAutoRun).not.toHaveBeenCalled();
      expect(h.current().autoRunState?.runId).toBe(owner.runId);
    } finally {
      await act(async () => {
        await stopAutoRun(owner.runId, owner.statePath);
      });
    }
  });
}

for (const remote of [false, true]) {
  it.each([
    "replace",
    "stop",
    "owner"
  ] as const)(`fences ${remote ? "remote" : "local"} retry on %s while admission waits for the canvas`, async (mode) => {
    const h = await renderRetry("local", "target");
    const root = h.ref.projectRoot;
    const workspace = await resolveTaskCanvasWorkspace(root, canvasId);
    const retry = await captureAutoRunRetry(workspace, target, target.blockRef, {
      retryBlockVersion: h.summary.retryBlockVersion,
      runId: h.summary.runId,
      runSessionId: h.summary.runSessionId,
      scope: h.summary.scope
    });
    const sender = {};
    const id = retry.requestId;
    const entered = deferred<void>();
    const release = deferred<void>();
    let owner: DesktopAutoRunState | undefined;
    const blocker = withCurrentRunSessionStorage(workspace, async () => {
      entered.resolve();
      await release.promise;
      if (mode === "replace") {
        await unblockBlock({
          projectRoot: workspace,
          ref: target.blockRef,
          reason: "Resolved elsewhere"
        });
        await markBlockBlocked({ projectRoot: workspace, ref: target.blockRef, reason });
      }
      if (mode === "owner") {
        owner = await initializeAutoRunUnderCanvasLock(workspace, root, canvasId, sibling, 1, {
          tmuxEnabled: false,
          executorOverride: "manual"
        });
      }
      return h.disk();
    });
    await entered.promise;
    const key = remote
      ? retryAdmissionId("unblockBlock", [h.ref, target.blockRef, reason, { retry, remote }])
      : retryAdmissionId("startAutoRun", [h.ref, target, 1, {}, retry]);
    expect(key).toBe(id);
    const pending = withRetryAdmission(sender, id, async () => {
      const signal = retrySignal(sender, id);
      return remote
        ? releaseRemoteAutoRunRetry(workspace, retry, signal)
        : withCurrentRunSessionStorage(workspace, () =>
            initializeAutoRunUnderCanvasLock(
              workspace,
              root,
              canvasId,
              target,
              1,
              { tmuxEnabled: false, executorOverride: "manual" },
              retry,
              signal
            )
          );
    });
    const rejected = expect(pending).rejects.toThrow(
      mode === "replace"
        ? "auto_run_retry_stale"
        : mode === "owner"
          ? remote
            ? "auto_run_retry_stale"
            : "another Auto Run is active"
          : /abort/i
    );
    cancelRetryAdmission({}, id);
    expect(retrySignal(sender, id)?.aborted).toBe(false);
    if (mode === "stop") cancelRetryAdmission(sender, id);
    let raw!: string;
    try {
      await act(async () => {
        release.resolve();
        raw = await blocker;
        await rejected;
      });
      expect(retrySignal(sender, id)).toBeUndefined();
      expect(await h.disk()).toBe(raw);
      expect(await h.read()).toMatchObject({ status: "blocked", exceptionReason: reason });
      if (owner) {
        expect(await getAutoRunState(owner.runId)).toMatchObject({
          runSessionId: owner.runSessionId,
          phase: "running"
        });
      }
      expect(bridge.stopAutoRun).not.toHaveBeenCalled();
    } finally {
      if (owner) {
        const run = owner;
        await act(async () => {
          await stopAutoRun(run.runId, run.statePath);
        });
      }
    }
  });
}

it.each(["switch", "stop"])("cancels a pending retry admission on %s", async (mode) => {
  const h = await renderRetry("local", "target");
  const raw = await h.disk();
  const sender = {};
  const entered = deferred<void>();
  const gate = deferred<void>();
  bridge.cancelPendingAutoRunRetry.mockImplementationOnce(async (id) =>
    cancelRetryAdmission(sender, id)
  );
  bridge.startAutoRun.mockImplementationOnce(async (ref, scope, limit, options, retry) => {
    if (!retry) throw new Error("Missing retry");
    return withRetryAdmission(sender, retry.requestId, async () => {
      const workspace = await resolveTaskCanvasWorkspace(ref.projectRoot, ref.canvasId);
      entered.resolve();
      await gate.promise;
      return withCurrentRunSessionStorage(workspace, () =>
        initializeAutoRunUnderCanvasLock(
          workspace,
          ref.projectRoot,
          ref.canvasId,
          scope,
          limit,
          { ...options, executorOverride: "manual" },
          retry,
          retrySignal(sender, retry.requestId)
        )
      );
    });
  });
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.run(task);
    await entered.promise;
  });
  if (mode === "stop") await act(h.stop);
  else h.rerender({ activeCanvas: "other" });
  await act(async () => {
    gate.resolve();
    await pending;
  });
  expect(bridge.cancelPendingAutoRunRetry).toHaveBeenCalledExactlyOnceWith(h.captured()?.requestId);
  expect(await h.disk()).toBe(raw);
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(h.current().endpointScopeRunPhase).toBeNull();
  expect(h.setError).not.toHaveBeenCalled();
});

async function replaceBlockedRecord(root: string, ref: string, nextReason: string) {
  await unblockBlock({ projectRoot: root, ref, reason: "Resolved elsewhere" });
  await markBlockBlocked({ projectRoot: root, ref, reason: nextReason });
}

for (const nextReason of [reason, "NEW dependency missing"]) {
  it.each([
    "local",
    "online"
  ] as const)(`rejects the displayed %s action when the block is replaced before click (${nextReason})`, async (endpoint) => {
    const h = await renderRetry(endpoint, "sibling");
    const old = h.current().autoRunNextAction;
    if (old?.command !== "retry_ref") throw new Error("Missing blocked retry");
    h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Unexpected dispatch"));
    await replaceBlockedRecord(h.ref.projectRoot, sibling.blockRef, nextReason);
    const raw = await h.disk();
    await act(async () => h.current().handleAutoRunNextAction(old));
    expect(await h.disk()).toBe(raw);
    expect(await h.read()).toMatchObject({ status: "blocked", exceptionReason: nextReason });
    expect(bridge.unblockBlock).not.toHaveBeenCalled();
    expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  });

  it.each([
    target,
    task,
    project
  ])(`rejects a replacement before $kind capture enters Runtime (${nextReason})`, async (scope) => {
    const h = await renderRetry("local", "target");
    const capture = bridge.captureAutoRunRetry.getMockImplementation();
    if (!capture) throw new Error("Missing Runtime capture");
    const entered = deferred<void>();
    const release = deferred<void>();
    bridge.captureAutoRunRetry.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return capture(...args);
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = h.run(scope);
      await entered.promise;
    });
    await replaceBlockedRecord(h.ref.projectRoot, target.blockRef, nextReason);
    const raw = await h.disk();
    await act(async () => {
      release.resolve();
      await pending;
    });
    expect(await h.disk()).toBe(raw);
    expect(await h.read()).toMatchObject({ status: "blocked", exceptionReason: nextReason });
    expect(bridge.unblockBlock).not.toHaveBeenCalled();
    expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  });
}

it.each([
  task,
  project
])("continues $kind after an equivalent run refresh during detail lookup", async (scope) => {
  const h = await renderRetry("local", "target");
  const detail = await h.read();
  const entered = deferred<void>();
  const release = deferred<typeof detail>();
  bridge.getBlockDetail.mockImplementationOnce(() => {
    entered.resolve();
    return release.promise;
  });
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.run(scope);
    await entered.promise;
  });
  await act(async () => h.current().setAutoRunState(structuredClone(h.current().autoRunState)));
  await act(async () => {
    release.resolve(detail);
    await pending;
  });
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
  h.expectStarted(scope);
  expect(await h.read()).toMatchObject({ status: "ready" });
});

it.each([
  "local",
  "online"
] as const)("continues %s retry after a Runtime refresh before the unblock reply", async (endpoint) => {
  const h = await renderRetry(endpoint, "sibling");
  h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
  const entered = deferred<void>();
  const release = deferred<void>();
  const hold = async () => {
    entered.resolve();
    await release.promise;
  };
  if (endpoint === "local") {
    const check = bridge.preflightAutoRunRetry.getMockImplementation();
    if (!check) throw new Error("Missing Runtime preflight");
    bridge.preflightAutoRunRetry.mockImplementationOnce(async (...args) => {
      await check(...args);
      await hold();
    });
  } else {
    const unblock = bridge.unblockBlock.getMockImplementation();
    if (!unblock) throw new Error("Missing Runtime unblock");
    bridge.unblockBlock.mockImplementationOnce(async (...args) => {
      const result = await unblock(...args);
      await hold();
      return result;
    });
  }
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.retry();
    await entered.promise;
  });
  const latest = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  expect(latest?.runId).toBe(h.current().autoRunState?.runId);
  await act(async () => h.current().setAutoRunState(latest));
  await act(async () => {
    release.resolve();
    await pending;
  });
  expect(
    endpoint === "local" ? bridge.preflightAutoRunRetry : bridge.unblockBlock
  ).toHaveBeenCalledOnce();
  if (endpoint === "local") h.expectStarted(sibling);
  else {
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
    );
  }
  expect(await h.read()).toMatchObject({ status: "ready" });
});

for (const nextReason of [reason, "NEW dependency missing"]) {
  it.each([
    "local",
    "online"
  ] as const)(`uses a new %s action only after reading the replacement record (${nextReason})`, async (endpoint) => {
    const h = await renderRetry(endpoint, "sibling");
    const old = h.current().autoRunNextAction;
    const first = h.current().autoRunState;
    if (!first || old?.command !== "retry_ref") throw new Error("Missing initial retry");
    await replaceBlockedRecord(h.ref.projectRoot, sibling.blockRef, nextReason);
    const raw = await h.disk();
    const refreshed = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
    expect(refreshed?.retryBlockVersion).toBeTruthy();
    expect(refreshed?.retryBlockVersion).not.toEqual(first.retryBlockVersion);
    expect(refreshed).toMatchObject({
      error: first.error,
      latestOutputSummary: first.latestOutputSummary,
      explanation: first.explanation,
      retryBlock: { ref: sibling.blockRef, reason: nextReason, eligible: true }
    });
    const history = await getLatestAutoRunRetrospective(h.ref.projectRoot, canvasId);
    expect(history).toMatchObject({
      blockedRef: sibling.blockRef,
      failedReason: first.error,
      retryBlock: { ref: sibling.blockRef, reason: nextReason, eligible: true },
      retryBlockVersion: refreshed?.retryBlockVersion
    });
    await act(async () => h.current().setAutoRunState(refreshed));
    await act(async () => h.current().handleAutoRunNextAction(old));
    expect(bridge.captureAutoRunRetry).not.toHaveBeenCalled();
    expect(await h.disk()).toBe(raw);
    h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
    await act(h.retry);
    if (endpoint === "local") h.expectStarted(sibling);
    else {
      expect(bridge.startAutoRun).not.toHaveBeenCalled();
      expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
      );
    }
    expect(await h.read()).toMatchObject({ status: "ready", exceptionReason: null });
  });
}

it("binds a legacy block and run to the loaded snapshot without writing during refresh", async () => {
  const h = await renderRetry("local", "target");
  const workspace = await resolveTaskCanvasWorkspace(h.ref.projectRoot, canvasId);
  const state = await readState(workspace.stateFile);
  delete state.blocks[target.blockRef].blockedRecordId;
  await writeState(workspace.stateFile, state);
  const old = h.current().autoRunState;
  if (!old) throw new Error("Missing run");
  const { retryBlockVersion: _version, ...legacy } = old;
  await writePersistedAutoRunState(legacy);
  const raw = await h.disk();
  await act(async () => h.current().setAutoRunState(legacy));
  await act(h.retry);
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(await h.disk()).toBe(raw);
  const refreshed = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  expect(refreshed?.retryBlockVersion).toBeTruthy();
  expect(
    (await getLatestAutoRunRetrospective(h.ref.projectRoot, canvasId))?.retryBlockVersion
  ).toBe(refreshed?.retryBlockVersion);
  expect(await h.disk()).toBe(raw);
  await act(async () => h.current().setAutoRunState(refreshed));
  h.setError.mockClear();
  await act(h.retry);
  h.expectStarted(target);
  expect(await h.read()).toMatchObject({ status: "ready", exceptionReason: null });
});

it("keeps the viewed block identity when a different block changes", async () => {
  const h = await renderRetry("local", "target");
  const initial = h.current().autoRunState?.retryBlockVersion;
  await markBlockBlocked({
    projectRoot: h.ref.projectRoot,
    ref: sibling.blockRef,
    reason: "Other block"
  });
  expect((await getDesktopRuntimeRefresh(h.ref)).latestAutoRun?.retryBlockVersion).toBe(initial);
  await act(h.retry);
  h.expectStarted(target);
  expect(await h.read()).toMatchObject({ status: "ready" });
  const workspace = await resolveTaskCanvasWorkspace(h.ref.projectRoot, canvasId);
  expect((await readState(workspace.stateFile)).blocks[sibling.blockRef]).toMatchObject({
    status: "blocked",
    blockedReason: "Other block"
  });
});

it.each([
  "legacy",
  "replaced",
  "reblocked"
] as const)("dispatches the refreshed %s retry only while its remote release stays current", async (mode) => {
  const h = await renderRetry("online", "sibling");
  const before = h.current().autoRunState;
  if (!before) throw new Error("Missing blocked run");
  if (mode === "legacy") {
    const { retryBlockVersion: _version, ...legacy } = before;
    await writePersistedAutoRunState(legacy);
    const workspace = await resolveTaskCanvasWorkspace(h.ref.projectRoot, canvasId);
    const state = await readState(workspace.stateFile);
    delete state.blocks[sibling.blockRef].blockedRecordId;
    await writeState(workspace.stateFile, state);
  } else {
    await replaceBlockedRecord(h.ref.projectRoot, sibling.blockRef, "NEW dependency missing");
  }
  const current = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  expect(current?.retryBlockVersion).toBeTruthy();
  expect(current?.retryBlockVersion).not.toBe(before.retryBlockVersion);
  await act(async () => h.current().setAutoRunState(current));
  const unblock = bridge.unblockBlock.getMockImplementation();
  if (!unblock) throw new Error("Missing remote unblock");
  const entered = deferred<void>();
  const gate = deferred<void>();
  bridge.unblockBlock.mockImplementationOnce(async (...args) => {
    const result = await unblock(...args);
    entered.resolve();
    await gate.promise;
    return result;
  });
  h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.retry();
    await Promise.race([
      entered.promise,
      pending.then(() => {
        throw new Error("Missing remote commit");
      })
    ]);
  });
  try {
    expect(await h.read()).toMatchObject({ status: "ready", exceptionReason: null });
    if (mode === "reblocked")
      await markBlockBlocked({
        projectRoot: h.ref.projectRoot,
        ref: sibling.blockRef,
        reason: "NEW dependency missing"
      });
    const updated = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
    expect(updated?.runId).toBe(current?.runId);
    if (mode === "reblocked")
      expect(updated?.retryBlockVersion).not.toBe(current?.retryBlockVersion);
    else expect(updated?.retryBlockVersion).toBe(current?.retryBlockVersion);
    await act(async () => h.current().setAutoRunState(updated));
  } finally {
    await act(async () => {
      gate.resolve();
      await pending;
    });
  }
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  if (mode === "reblocked") {
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    expect(await h.read()).toMatchObject({
      status: "blocked",
      exceptionReason: "NEW dependency missing"
    });
  } else
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
    );
});

it("keeps resolved historical errors readable while disabling the old retry", async () => {
  const h = await renderRetry("local", "sibling");
  await unblockBlock({ projectRoot: h.ref.projectRoot, ref: sibling.blockRef, reason: "Fixed" });
  const raw = await h.disk();
  const history = await getLatestAutoRunRetrospective(h.ref.projectRoot, canvasId);
  expect(history).toMatchObject({
    failedReason: reason,
    retryBlock: { ref: sibling.blockRef, reason: null, eligible: false }
  });
  expect(history?.retryBlockVersion).toBeUndefined();
  const state = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  expect(state).toMatchObject({ error: reason, retryBlock: history?.retryBlock });
  await act(async () => h.current().setAutoRunState(state));
  expect(h.current().autoRunNextAction).toMatchObject({ command: "retry_ref", enabled: false });
  expect(await h.disk()).toBe(raw);
});

it.each([
  false,
  true
])("preserves run A facts after a different block record with successor=%s", async (successor) => {
  const h = await renderRetry("local", "sibling");
  const first = h.current().autoRunState;
  if (!first) throw new Error("Missing A");
  const root = h.ref.projectRoot;
  const workspace = await resolveTaskCanvasWorkspace(root, canvasId);
  const replacement = "B only reason";
  await replaceBlockedRecord(root, sibling.blockRef, replacement);
  const block = (await readState(workspace.stateFile)).blocks[sibling.blockRef];
  if (successor) {
    const runId = "DESKTOP-RUN-0001";
    const dir = autoRunRoot(workspace, runId);
    await writePersistedAutoRunState({
      ...first,
      runId,
      retryBlockVersion: block.blockedRecordId,
      statePath: join(dir, "state.json"),
      eventLogPath: join(dir, "events.ndjson"),
      startedAt: "2026-05-24T00:00:00.000Z",
      updatedAt: "2026-05-24T00:00:00.000Z",
      error: replacement,
      latestOutputSummary: replacement,
      explanation: { ...first.explanation, error: replacement }
    });
  }
  const raw = await h.disk();
  const previous = await getAutoRunRetrospective(root, canvasId, first.runId);
  expect(previous).toMatchObject({
    runId: first.runId,
    failedReason: reason,
    blockedRef: sibling.blockRef
  });
  expect(previous).toMatchObject({
    retryBlock: { ref: sibling.blockRef, reason: replacement, eligible: !successor }
  });
  const latest = await getLatestAutoRunRetrospective(root, canvasId);
  expect(latest).toMatchObject({
    failedReason: successor ? replacement : reason,
    retryBlock: { ref: sibling.blockRef, reason: replacement, eligible: true }
  });
  const live = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  expect(live).toMatchObject({
    error: successor ? replacement : reason,
    latestOutputSummary: successor ? replacement : first.latestOutputSummary,
    retryBlockVersion: block.blockedRecordId,
    explanation: { error: successor ? replacement : reason }
  });
  expect(await h.disk()).toBe(raw);
});
