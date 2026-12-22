import "./helpers/autoRunMixedRetry";
import {
  bridge,
  target,
  sibling,
  review,
  reviewPeer,
  task,
  project,
  reason,
  canvasId,
  renderRetry,
  replaceBlockedRecord,
  resolveOnDisk
} from "./workspaceAgentEndpointBlockRetryFixture";
import {
  verifyRetryRefresh,
  verifyEndpointAfterRefresh,
  registerNoWorkHistoryRefresh,
  verifyRetryDuringLookup
} from "./helpers/autoRunRetryRefresh";
import { readFile } from "node:fs/promises";
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  claimNext,
  getProjectOverview,
  previewClaimNext as previewRuntime,
  resolveTaskCanvasWorkspace,
  submitFeedback,
  type DesktopAutoRunRetrospectiveSummary,
  type DesktopAutoRunState
} from "@planweave-ai/runtime";
import { useState, useSyncExternalStore } from "react";
import { autoRunCommand, projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { expect, it, vi } from "vitest";
import { createTestWorkspace, writeReport } from "../../../runtime/src/__tests__/promptTestHelpers";
import {
  getDesktopRuntimeRefresh,
  resetDesktopRuntimeState,
  getAutoRunState,
  getLatestAutoRunSummary,
  pauseAutoRun,
  shutdownDesktopAutoRuns,
  initializeAutoRunUnderCanvasLock,
  stopAutoRun
} from "../../../runtime/src/desktop/runApi";
import { withCurrentRunSessionStorage } from "../../../runtime/src/runSessions/storageMutation";
import { useAutoRunControl } from "../renderer/hooks/useAutoRunControl";
import { createAutoRunCoordinator } from "../renderer/run/autoRunCoordinator";
import { getLatestAutoRunRetrospective } from "../../../runtime/src/desktop/autoRunRetrospectiveApi";
import {
  autoRunEvent,
  autoRunState,
  defaultAutoRunControlArgs
} from "./helpers/autoRunControlHarness";
import { deferred } from "./helpers/desktopProjectFixtures";

it("ignores a retrospective for the same run id from a different session", async () => {
  const gate = deferred<DesktopAutoRunRetrospectiveSummary>();
  bridge.getAutoRunRetrospective.mockReturnValueOnce(gate.promise);
  const h = await renderRetry("local", "sibling");
  expect(bridge.getAutoRunRetrospective).toHaveBeenCalledOnce();
  await act(async () => gate.resolve({ ...h.summary, runSessionId: "old-session" }));
  expect(h.current().autoRunRetrospective).toBeNull();
  await act(h.retry);
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
  h.expectStarted(sibling);
});

it.each([
  ["offline", "host_offline"],
  ["unknown", "agent_endpoint_unknown"],
  ["incompatible", "agent_endpoint_incompatible"]
] as const)("preflights a newly loaded %s historical retry", async (endpoint, code) => {
  const h = await renderRetry(endpoint, "sibling", false, "canvas");
  const disk = await h.disk();
  bridge.getLatestAutoRunRetrospective.mockResolvedValueOnce(h.summary);
  h.rerender({ activeCanvas: canvasId });
  await act(async () => undefined);
  await act(h.retry);
  expect(h.setError).toHaveBeenCalledWith(expect.stringContaining(code));
  expect(await h.disk()).toBe(disk);
  expect(bridge.unblockBlock).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
});

for (const endpoint of ["local", "online"] as const) {
  it.each([
    "canvas",
    "project",
    "instance"
  ] as const)(`retires ${endpoint} history while loading a new %s with the same ref`, async (origin) => {
    const h = await renderRetry(endpoint, "sibling", false, origin);
    const disk = await h.disk();
    const old = h.current();
    const action = old.autoRunNextAction!;
    expect(action.command).toBe("retry_ref");
    const gate = deferred<DesktopAutoRunRetrospectiveSummary>();
    bridge.getLatestAutoRunRetrospective.mockReturnValueOnce(gate.promise);
    h.rerender({ activeCanvas: canvasId });
    const stale = h.current().autoRunNextAction;
    if (stale) await act(() => h.current().handleAutoRunNextAction(stale));
    await act(() => old.handleAutoRunNextAction(action));
    await act(() => h.current().handleAutoRunNextAction(action));
    expect(await h.disk()).toBe(disk);
    expect(await h.read()).toMatchObject({ status: "blocked", exceptionReason: reason });
    expect(stale).toBeNull();
    expect(h.current().autoRunRetrospective).toBeNull();
    await act(async () => gate.resolve(h.summary));
    await act(() => h.current().handleAutoRunNextAction(action));
    expect(bridge.unblockBlock).not.toHaveBeenCalled();
    expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    if (endpoint === "online")
      h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
    await act(h.retry);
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
  });
}

it.each(["resolve", "reject"])("ignores a late history %s on re-entry", async (reply) => {
  const h = await renderRetry("local", "sibling", false, "canvas");
  const disk = await h.disk();
  const old = h.current();
  const action = old.autoRunNextAction!;
  const gate = deferred<DesktopAutoRunRetrospectiveSummary>();
  const back = deferred<DesktopAutoRunRetrospectiveSummary>();
  bridge.getLatestAutoRunRetrospective
    .mockReturnValueOnce(gate.promise)
    .mockReturnValueOnce(back.promise);
  h.rerender({ activeCanvas: canvasId });
  h.rerender({ activeCanvas: "other" });
  expect(h.current().autoRunNextAction).toBeNull();
  await act(async () => back.resolve({ ...h.summary, canvasId: "other", runId: "new" }));
  await act(async () => {
    if (reply === "resolve") gate.resolve(h.summary);
    else gate.reject(new Error("Late failure"));
  });
  expect(h.current().autoRunRetrospective?.runId).toBe("new");
  await act(() => old.handleAutoRunNextAction(action));
  await act(() => h.current().handleAutoRunNextAction(action));
  expect(bridge.unblockBlock).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  expect(h.setError).not.toHaveBeenCalled();
  expect(await h.disk()).toBe(disk);
});

for (const endpoint of ["online", "offline", "local"] as const) {
  it.each([
    true,
    false
  ])(`starts B1 without unblocking ${endpoint} B2, stale summary=%s`, async (stale) => {
    const h = await renderRetry(endpoint, "sibling", stale);
    const before = await h.read();
    expect(before).toMatchObject({
      ref: sibling.blockRef,
      status: stale ? "ready" : "blocked",
      exceptionReason: stale ? null : reason
    });
    await act(() => h.run(target));
    expect(bridge.unblockBlock).not.toHaveBeenCalled();
    expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
    expect(await h.read()).toEqual(before);
    h.expectStarted(target);
  });
}

it.each([
  "other-task",
  "other-project",
  "other-canvas"
] as const)("ignores a blocked summary with a matching block id from %s", async (history) => {
  const h = await renderRetry("local", history);
  const before = await h.read();
  await act(() => h.run(target));
  expect(bridge.unblockBlock).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(await h.read()).toEqual(before);
  h.expectStarted(target);
});

it.each([
  target,
  task,
  project
])("unblocks the current block once before retrying $kind", async (scope) => {
  const h = await renderRetry(
    scope.kind === "block" ? "offline" : "local",
    scope.kind === "block" ? "target" : "sibling"
  );
  const before = await h.read();
  expect(before).toMatchObject({ status: "blocked", exceptionReason: reason });
  await act(() => h.run(scope));
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledExactlyOnceWith(h.ref, h.captured());
  expect(h.captured()?.blockRef).toBe(before.ref);
  expect(bridge.unblockBlock).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledBefore(bridge.startAutoRun);
  expect(await h.read()).toMatchObject({ status: "ready", exceptionReason: null });
  h.expectStarted(scope);
});

it.each([task, project])("keeps $kind preflight ahead of any unblock", async (scope) => {
  const h = await renderRetry("offline", "sibling");
  const before = await h.read();
  await act(() => h.run(scope));
  expect(h.setError).toHaveBeenCalledExactlyOnceWith(
    "agent_endpoint_unavailable:T-001#B-002:Codex:host_offline"
  );
  expect(bridge.unblockBlock).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(await h.read()).toEqual(before);
});

it("surfaces a failed same-block unblock and does not start", async () => {
  const h = await renderRetry("online", "target", true);
  await act(() => h.run(target));
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
  expect(h.setError).toHaveBeenCalledExactlyOnceWith("Block 'T-001#B-001' is not blocked.");
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
});

it.each([
  "resolve",
  "reject"
])("ignores a late unblock %s after a canvas round trip", async (reply) => {
  const h = await renderRetry("online", "target");
  const gate = deferred<undefined>();
  const waiting = deferred<void>();
  bridge.preflightAutoRunRetry.mockImplementationOnce(() => {
    waiting.resolve();
    return gate.promise;
  });
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.run(target);
    await waiting.promise;
  });
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
  h.rerender({ activeCanvas: "other" });
  h.rerender({ activeCanvas: canvasId });
  await act(async () => {
    if (reply === "resolve") gate.resolve(undefined);
    else gate.reject(new Error("Old unblock failed"));
    await pending;
  });
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.setError).not.toHaveBeenCalled();
});

it.each([
  false,
  true
])("keeps a single review feedback step inside its block, stale sibling=%s", async (stale) => {
  const h = await renderRetry("online", "review", stale);
  const before = await h.read();
  const paused = autoRunState({
    projectRoot: h.ref.projectRoot,
    canvasId,
    scope: review,
    currentRef: review.blockRef,
    phase: "paused",
    stepLimit: 1,
    stepCount: 1,
    error: "Step limit reached."
  });
  bridge.startAutoRun.mockImplementationOnce(async ({ projectRoot }, scope) => {
    const claim = await claimNext({ projectRoot, scope });
    expect(claim).toMatchObject({
      kind: "feedback",
      feedbackId: "FE-001",
      sourceReviewBlockRef: review.blockRef
    });
    await submitFeedback({
      projectRoot,
      reportPath: await writeReport(projectRoot, "feedback.md")
    });
    return paused;
  });
  bridge.stopAutoRun.mockResolvedValueOnce({ ...paused, phase: "stopped" });
  await act(() => h.run(review));
  expect(bridge.unblockBlock).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(await h.read()).toEqual(before);
  expect(bridge.startAutoRun).toHaveBeenCalledExactlyOnceWith(h.ref, review, 1, {
    tmuxEnabled: false
  });
  expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(paused.runId, paused.statePath, {
    ...h.ref.expectedIdentity,
    command: autoRunCommand(paused, "unit")
  });
  expect(h.previewClaimNext.mock.calls).toEqual([
    [h.ref, review],
    [h.ref, review]
  ]);
  await expect(h.previewClaimNext.mock.results[1].value).resolves.toMatchObject({
    kind: "block",
    ref: review.blockRef,
    reason: "feedback_resolved"
  });
  expect(h.setError).toHaveBeenCalledExactlyOnceWith(
    "owner_canvas_execution_authority_unavailable"
  );
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
});

it.each([
  "wrong review",
  "stopped"
])("does not execute a feedback preview for a %s request", async (mode) => {
  const h = await renderRetry("online", "review");
  const before = await h.read();
  const preview = await previewRuntime(h.ref.projectRoot, canvasId, review);
  if (preview.kind !== "feedback") throw Error("Expected feedback");
  const entered = deferred<void>(),
    gate = deferred<typeof preview>();
  h.previewClaimNext.mockImplementationOnce(() => {
    entered.resolve();
    return gate.promise;
  });
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.run(review);
    await entered.promise;
  });
  if (mode === "stopped") await act(() => h.stop());
  await act(async () => {
    gate.resolve(
      mode === "stopped" ? preview : { ...preview, sourceReviewBlockRef: reviewPeer.blockRef }
    );
    await pending;
  });
  expect(bridge.unblockBlock).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  expect(await h.read()).toEqual(before);
  if (mode === "wrong review")
    expect(h.setError).toHaveBeenCalledExactlyOnceWith(
      `agent_endpoint_selection_missing:${reviewPeer.blockRef}`
    );
  else expect(h.setError).not.toHaveBeenCalled();
});

it.each([
  ["offline", "host_offline"],
  ["unknown", "agent_endpoint_unknown"],
  ["incompatible", "agent_endpoint_incompatible"]
] as const)("rejects the %s remote mini-panel retry before mutation", async (endpoint, code) => {
  const h = await renderRetry(endpoint, "sibling");
  const before = await h.read();
  await act(h.retry);
  expect(await h.read()).toEqual(before);
  expect(bridge.unblockBlock).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  expect(h.setError).toHaveBeenCalledWith(expect.stringContaining(code));
});

it("dispatches only the selected remote retry after unblocking once", async () => {
  const h = await renderRetry("online", "sibling");
  h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
  await act(h.retry);
  expect(bridge.unblockBlock).toHaveBeenCalledExactlyOnceWith(
    h.ref,
    sibling.blockRef,
    "Retry requested from Auto Run.",
    { retry: h.captured(), remote: true }
  );
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
  );
  expect(h.setError).toHaveBeenCalledWith("Test remote refused");
});

it("retries a local mini-panel target once", async () => {
  const h = await renderRetry("local", "sibling");
  await act(h.retry);
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
  h.expectStarted(sibling);
});

it.each([
  "stop",
  "switch",
  "repeat"
] as const)("owns a pending mini-panel retry through %s", async (mode) => {
  const h = await renderRetry("local", "sibling");
  const gate = deferred<undefined>();
  const waiting = deferred<void>();
  bridge.preflightAutoRunRetry.mockImplementationOnce(() => {
    waiting.resolve();
    return gate.promise;
  });
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.retry();
    await waiting.promise;
  });
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
  if (mode === "stop") await act(h.stop);
  if (mode === "switch") {
    h.rerender({ activeCanvas: "other" });
    h.rerender({ activeCanvas: canvasId });
  }
  if (mode === "repeat") await act(h.retry);
  await act(async () => {
    gate.resolve(undefined);
    await pending;
  });
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
  if (mode === "repeat") h.expectStarted(sibling);
  else expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
});

it.each([
  "local",
  "online"
] as const)("keeps a failed %s mini-panel unblock visible without starting", async (endpoint) => {
  const h = await renderRetry(endpoint, "sibling", true);
  const before = await h.read();
  await act(h.retry);
  expect(
    endpoint === "local" ? bridge.preflightAutoRunRetry : bridge.unblockBlock
  ).toHaveBeenCalledOnce();
  expect(await h.read()).toEqual(before);
  expect(h.setError).toHaveBeenCalledWith(expect.stringContaining("not blocked"));
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
});

it.each([
  "stop",
  "switch"
] as const)("does not dispatch a remote retry after %s during unblock", async (mode) => {
  const h = await renderRetry("online", "sibling");
  const gate = deferred<undefined>();
  const waiting = deferred<void>();
  bridge.unblockBlock.mockImplementationOnce(() => {
    waiting.resolve();
    return gate.promise;
  });
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.retry();
    await waiting.promise;
  });
  await act(h.retry);
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
  if (mode === "stop") await act(h.stop);
  else {
    h.rerender({ activeCanvas: "other" });
    h.rerender({ activeCanvas: canvasId });
  }
  await act(async () => {
    gate.resolve(undefined);
    await pending;
  });
  expect(h.previewClaimNext).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
});

it.each([
  "other-project",
  "other-canvas"
] as const)("rejects a stale mini-panel action from %s", async (history) => {
  const h = await renderRetry("local", history);
  await act(h.retry);
  expect(bridge.unblockBlock).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  expect(h.setError).toHaveBeenCalledOnce();
});

it.each([
  "other-task",
  "other-canvas",
  "other-project"
] as const)("keeps an unrelated blocked summary from %s untouched when starting a task", async (history) => {
  const h = await renderRetry("local", history);
  const before = await h.read();
  if (history === "other-task")
    expect(before).toMatchObject({
      ref: "T-002#B-001",
      status: "blocked",
      exceptionReason: reason
    });
  const raw = await h.disk();
  await act(() => h.run(task));
  expect(await h.disk()).toBe(raw);
  expect(await h.read()).toEqual(before);
  expect(bridge.unblockBlock).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  h.expectStarted(task);
});

it.each([
  task,
  project
])("does not unblock an already resolved summary for $kind", async (scope) => {
  const h = await renderRetry("local", "sibling", true);
  const raw = await h.disk();
  await act(() => h.run(scope));
  expect(bridge.unblockBlock).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(await h.disk()).toBe(raw);
  h.expectStarted(scope);
});

it.each([
  target,
  task,
  project
])("retries $kind after disk blocks ahead of graph refresh", async (scope) => {
  const h = await renderRetry("local", "single");
  const before = await h.disk();
  expect(await h.read()).toMatchObject({ status: "blocked", exceptionReason: reason });
  await expect(previewRuntime(h.ref.projectRoot, canvasId, scope)).resolves.toMatchObject({
    kind: "blocked"
  });
  await act(() => h.run(scope));
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledBefore(bridge.startAutoRun);
  expect(await h.disk()).not.toBe(before);
  expect(await h.read()).toMatchObject({ status: "ready", exceptionReason: null });
  await expect(previewRuntime(h.ref.projectRoot, canvasId, scope)).resolves.toMatchObject({
    kind: "block",
    ref: target.blockRef
  });
  h.expectStarted(scope);
});

for (const scope of [task, project]) {
  it.each([
    "ready",
    "completed"
  ])(`skips a %s block despite an old blocked graph for ${scope.kind}`, async (status) => {
    const h = await renderRetry("local", "target");
    await resolveOnDisk(h.ref.projectRoot, status === "completed");
    const raw = await h.disk();
    await act(() => h.run(scope));
    expect(bridge.unblockBlock).not.toHaveBeenCalled();
    expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
    expect(await h.disk()).toBe(raw);
    expect(await h.read()).toMatchObject({ status, exceptionReason: null });
    h.expectStarted(scope);
  });
}

it.each([
  "stop",
  "switch",
  "remove",
  "ready",
  "completed"
])("rechecks implicit retry after %s during the live read", async (mode) => {
  const h = await renderRetry("local", "target");
  const detail = await h.read();
  const gate = deferred<typeof detail>();
  const waiting = deferred<void>();
  bridge.getBlockDetail.mockImplementationOnce(() => {
    waiting.resolve();
    return gate.promise;
  });
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.run(task);
    await waiting.promise;
  });
  expect(bridge.getBlockDetail).toHaveBeenCalledOnce();
  if (mode === "stop") await act(h.stop);
  else if (mode === "switch") {
    h.rerender({ activeCanvas: "other" });
    h.rerender({ activeCanvas: canvasId });
  } else if (mode === "remove") h.removeCurrentFromGraph();
  else await resolveOnDisk(h.ref.projectRoot, mode === "completed");
  const raw = await h.disk();
  await act(async () => {
    gate.resolve(detail);
    await pending;
  });
  expect(await h.disk()).toBe(raw);
  if (mode === "ready" || mode === "completed") {
    expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
    expect(await h.read()).toMatchObject({ status: mode, exceptionReason: null });
    h.expectStarted(task);
  } else {
    expect(bridge.unblockBlock).not.toHaveBeenCalled();
    expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    expect(await h.read()).toEqual(detail);
  }
});

it.each([
  "ready",
  "completed"
])("preserves precise block retry semantics when disk is %s", async (status) => {
  const h = await renderRetry("local", "target");
  await resolveOnDisk(h.ref.projectRoot, status === "completed");
  const raw = await h.disk();
  await act(() => h.run(target));
  expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
  expect(await h.disk()).toBe(raw);
  if (status === "completed") h.expectStarted(target);
  else {
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(h.setError).toHaveBeenCalledExactlyOnceWith("Block 'T-001#B-001' is not blocked.");
  }
});

it("surfaces unrelated errors during implicit unblock", async () => {
  const h = await renderRetry("local", "target");
  const raw = await h.disk();
  bridge.preflightAutoRunRetry.mockRejectedValueOnce(new Error("disk write failed"));
  await act(() => h.run(project));
  expect(await h.disk()).toBe(raw);
  expect(h.setError).toHaveBeenCalledExactlyOnceWith("disk write failed");
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
});

it.each([
  "pause",
  "stop",
  "stop-during-pause"
] as const)("keeps real Runtime state and UI aligned after the %s reply is delayed", async (command) => {
  vi.stubEnv("PLANWEAVE_HOME", undefined);
  vi.stubEnv("PLANWEAVE_DESKTOP_SETTINGS_FILE", undefined);
  const { root } = await createTestWorkspace(undefined, { trustPackageExecutors: false });
  const selectedProject = await getProjectOverview(root);
  const workspace = await resolveTaskCanvasWorkspace(root, "default");
  const start = () =>
    withCurrentRunSessionStorage(workspace, () =>
      initializeAutoRunUnderCanvasLock(workspace, root, "default", target, 1, {
        tmuxEnabled: false
      })
    );
  const running = await start();
  const held = deferred<DesktopAutoRunState>();
  const release = deferred<void>();
  const read = async (state: DesktopAutoRunState) =>
    JSON.parse(await readFile(state.statePath, "utf8"));
  const hold = async (state: DesktopAutoRunState) => {
    held.resolve(state);
    await release.promise;
    return state;
  };
  bridge.getAutoRunState.mockImplementation(getAutoRunState);
  if (command === "stop-during-pause")
    bridge.getAutoRunState.mockImplementationOnce(async (...args) =>
      hold(await getAutoRunState(...args))
    );
  bridge.pauseAutoRun.mockImplementation(async (id, path) => hold(await pauseAutoRun(id, path)));
  bridge.stopAutoRun.mockImplementation(async (id, path) => {
    const state = await stopAutoRun(id, path);
    return command === "stop" && id === running.runId ? hold(state) : state;
  });
  const publish = vi.fn();
  const setError = vi.fn();
  const h = renderHook(() => {
    const [state, setState] = useState<DesktopAutoRunState | null>(running);
    return useAutoRunControl(
      defaultAutoRunControlArgs({
        selectedProject,
        selectedCanvasId: "default",
        autoRunState: state,
        setAutoRunState: (next) => {
          publish(next);
          setState(next);
        },
        setError
      })
    );
  });
  let pending!: Promise<void>;
  try {
    await act(async () => {
      pending =
        command === "pause"
          ? h.result.current.handleAutoRunClick()
          : h.result.current.stopAutoRunClick();
      await Promise.race([
        held.promise,
        pending.then(() => {
          throw new Error("control did not reach the response gate");
        })
      ]);
    });
    if (command === "stop-during-pause") {
      await act(async () => {
        await pauseAutoRun(running.runId, running.statePath);
      });
      expect(await read(running)).toMatchObject({ phase: "pausing" });
      expect(h.result.current.autoRunState?.phase).toBe("pausing");
      await act(async () => {
        release.resolve();
        await pending;
      });
      expect(bridge.stopAutoRun.mock.calls.map(([id, path]) => [id, path])).toEqual([
        [running.runId, running.statePath]
      ]);
      const stopped = {
        runId: running.runId,
        runSessionId: running.runSessionId,
        phase: "stopped"
      };
      expect(await read(running)).toMatchObject(stopped);
      expect(h.result.current.autoRunState).toMatchObject(stopped);
      expect(setError).not.toHaveBeenCalled();
      return;
    }
    const phase = command === "pause" ? "pausing" : "stopped";
    expect(await read(running)).toMatchObject({ phase });
    expect(h.result.current.autoRunState?.phase).toBe(phase);
    let next!: DesktopAutoRunState;
    if (command === "pause") {
      await act(() => h.result.current.stopAutoRunClick());
    } else {
      await act(async () => {
        next = await start();
      });
    }
    const expected =
      command === "pause"
        ? { runId: running.runId, phase: "stopped" }
        : { runId: next.runId, phase: "running" };
    expect(h.result.current.autoRunState).toMatchObject(expected);
    const count = publish.mock.calls.length;
    await act(async () => {
      release.resolve();
      await pending;
    });
    expect(await read(running)).toMatchObject({ runId: running.runId, phase: "stopped" });
    expect(h.result.current.autoRunState).toMatchObject(expected);
    expect(publish).toHaveBeenCalledTimes(count);
    if (command === "stop") {
      expect(await read(next)).toMatchObject(expected);
      await act(() => h.result.current.stopAutoRunClick());
      expect(bridge.stopAutoRun.mock.calls.map(([id]) => id)).toEqual([running.runId, next.runId]);
      expect(await read(next)).toMatchObject({ phase: "stopped" });
    }
    expect(setError).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    h.unmount();
    await shutdownDesktopAutoRuns();
    vi.unstubAllEnvs();
  }
});

it("stops only the persisted successor after eventless Runtime summaries overtake a pending start", async () => {
  vi.stubEnv("PLANWEAVE_HOME", undefined);
  vi.stubEnv("PLANWEAVE_DESKTOP_SETTINGS_FILE", undefined);
  const { root } = await createTestWorkspace(undefined, { trustPackageExecutors: false });
  const selectedProject = await getProjectOverview(root);
  const workspace = await resolveTaskCanvasWorkspace(root, canvasId);
  const start = () =>
    withCurrentRunSessionStorage(workspace, () =>
      initializeAutoRunUnderCanvasLock(workspace, root, canvasId, target, 1, { tmuxEnabled: false })
    );
  const read = async (state: DesktopAutoRunState) =>
    JSON.parse(await readFile(state.statePath, "utf8"));
  const held = deferred<DesktopAutoRunState>();
  const release = deferred<void>();
  const subscribe = bridge.onAutoRunChanged.getMockImplementation();
  if (!subscribe) throw new Error("missing subscription");
  bridge.onAutoRunChanged.mockImplementation(() => () => undefined);
  bridge.getAutoRunState.mockImplementation(getAutoRunState);
  bridge.stopAutoRun.mockImplementation((id, path) => stopAutoRun(id, path));
  bridge.startAutoRun.mockImplementationOnce(async () => {
    const run = await start();
    held.resolve(run);
    await release.promise;
    return run;
  });
  const setError = vi.fn();
  const h = renderHook(() => {
    const [state, setState] = useState<DesktopAutoRunState | null>(null);
    return useAutoRunControl(
      defaultAutoRunControlArgs({
        selectedProject,
        selectedCanvasId: canvasId,
        autoRunState: state,
        setAutoRunState: setState,
        setError,
        startAutoRunScope: async (scope, startLocal) => {
          await startLocal(scope);
        }
      })
    );
  });
  const refresh = () =>
    act(async () => {
      h.result.current.setAutoRunState(await getLatestAutoRunSummary(root, canvasId));
    });
  let pending!: Promise<void>;
  try {
    await act(async () => {
      pending = h.result.current.startAutoRunWithScope(target);
      await Promise.race([
        held.promise,
        pending.then(() => {
          throw new Error("start did not reach the gate");
        })
      ]);
    });
    const first = await held.promise;
    await stopAutoRun(first.runId, first.statePath);
    await refresh();
    expect(h.result.current.autoRunState).toMatchObject({ runId: first.runId, phase: "stopped" });
    const next = await start();
    await refresh();
    expect(h.result.current.autoRunState).toMatchObject({ runId: next.runId, phase: "running" });
    await act(() => h.result.current.stopAutoRunClick());
    await act(async () => {
      release.resolve();
      await pending;
    });
    expect(bridge.getAutoRunState).toHaveBeenCalledExactlyOnceWith(next.runId);
    expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(next.runId, next.statePath, {
      ...projectInstanceIdentity(selectedProject),
      command: autoRunCommand(next)
    });
    for (const run of [first, next])
      expect(await read(run)).toMatchObject({
        runId: run.runId,
        runSessionId: run.runSessionId,
        phase: "stopped"
      });
    expect(h.result.current.autoRunState).toMatchObject({ runId: next.runId, phase: "stopped" });
    expect(setError).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    h.unmount();
    bridge.onAutoRunChanged.mockImplementation(subscribe);
    await shutdownDesktopAutoRuns();
  }
});

it("clears blocked state in a second viewer after an external runtime reset", async () => {
  const h = await renderRetry("local", "sibling");
  const viewer = createAutoRunCoordinator();
  const before = await getDesktopRuntimeRefresh(h.ref);
  expect(before.latestAutoRun?.phase).toBe("blocked");
  viewer.publish({
    kind: "summary",
    summary: { state: before.latestAutoRun, diagnostics: [{ code: "old", message: "old" }] }
  });
  const control = renderHook(() => {
    const snapshot = useSyncExternalStore(viewer.subscribe, viewer.snapshot);
    return useAutoRunControl(
      defaultAutoRunControlArgs({
        selectedProject: h.selectedProject,
        selectedCanvasId: canvasId,
        autoRunState: snapshot.state,
        autoRunCoordinator: viewer
      })
    );
  });
  await act(async () => undefined);
  const old = control.result.current.autoRunNextAction;
  if (old?.command !== "retry_ref" || !old.enabled) throw new Error("missing old action");
  await resetDesktopRuntimeState(h.ref.projectRoot, canvasId, {
    force: true,
    reason: "test reset"
  });
  const after = await getDesktopRuntimeRefresh(h.ref);
  expect(after.latestAutoRun).toBeNull();
  await act(async () => {
    viewer.publish({
      kind: "summary",
      current: () => true,
      summary: { state: after.latestAutoRun, diagnostics: after.diagnostics }
    });
  });
  expect(viewer.current).toBeNull();
  expect(viewer.snapshot().diagnostics).toEqual(after.diagnostics);
  expect(control.result.current.autoRunNextAction).toBeNull();
  const resetDisk = await h.disk();
  await act(async () => control.result.current.handleAutoRunNextAction(old));
  expect(await h.disk()).toBe(resetDisk);
  expect(bridge.captureAutoRunRetry).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
});

it.each([
  "old",
  "fresh",
  "recovery",
  "denied",
  "unknown"
] as const)("keeps the replacement retry projection across an %s step_finish", async (mode) => {
  const h = await renderRetry("local", "sibling");
  const initial = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  if (!initial?.retryBlockVersion) throw new Error("missing initial version");
  const oldAction = h.current().autoRunNextAction;
  if (!oldAction) throw new Error("old action missing");
  await replaceBlockedRecord(h.ref.projectRoot, sibling.blockRef, "replacement");
  const latest = (await getDesktopRuntimeRefresh(h.ref)).latestAutoRun;
  const history = await getLatestAutoRunRetrospective(h.ref.projectRoot, canvasId);
  expect(latest?.retryBlockVersion).not.toBe(initial.retryBlockVersion);
  if (!latest?.retryBlockVersion) throw new Error("missing latest");
  const fresh = mode === "fresh" || mode === "recovery";
  const { retryBlock: _old, ...sparse } = fresh ? latest : initial;
  const negative = mode === "denied" || mode === "unknown";
  function applyEligibility(source: Pick<DesktopAutoRunState, "retryBlock">) {
    if (mode === "unknown") delete source.retryBlock;
    if (mode === "denied" && source.retryBlock) source.retryBlock.eligible = false;
  }
  applyEligibility(latest);
  if (history) applyEligibility(history);
  const returned = deferred<void>();
  const read = vi.fn(async () => {
    const refreshed = await getDesktopRuntimeRefresh(h.ref);
    if (refreshed.latestAutoRun) applyEligibility(refreshed.latestAutoRun);
    returned.resolve();
    return { state: refreshed.latestAutoRun, diagnostics: refreshed.diagnostics };
  });
  bridge.getLatestAutoRunSummaryWithDiagnostics.mockImplementation(read);
  bridge.getAutoRunRetrospective.mockResolvedValueOnce(history);
  if (!fresh) {
    await act(async () => h.current().setAutoRunState(latest));
    expect(h.current().autoRunRetrospective?.retryBlockVersion).toBe(latest?.retryBlockVersion);
  }
  const listener = bridge.onAutoRunChanged.mock.calls.at(-1)?.[0];
  if (!listener) throw new Error("missing listener");
  const emit = () =>
    listener(
      autoRunEvent(sparse, {
        workspaceRoot: h.ref.expectedIdentity.workspaceRoot,
        eventType: "step_finish"
      })
    );
  if (mode === "recovery") {
    bridge.getLatestAutoRunSummaryWithDiagnostics.mockRejectedValueOnce(
      new Error("snapshot unavailable")
    );
    await act(async () => {
      emit();
    });
    expect(h.current().autoRunState?.retryBlockVersion).toBe(initial.retryBlockVersion);
    expect(h.setError).toHaveBeenCalledExactlyOnceWith("snapshot unavailable");
    expect(bridge.captureAutoRunRetry).not.toHaveBeenCalled();
    h.setError.mockClear();
  }
  await act(async () => {
    emit();
    expect(read).toHaveBeenCalledExactlyOnceWith(h.ref);
    if (!fresh) expect(h.current().autoRunState).toEqual(latest);
    await returned.promise;
  });
  await waitFor(() => expect(h.current().autoRunState).toEqual(latest));
  expect(h.current().autoRunRetrospective?.retryBlockVersion).toEqual(latest.retryBlockVersion);
  const before = await h.disk();
  await act(async () => h.current().handleAutoRunNextAction(oldAction));
  expect(await h.disk()).toBe(before);
  expect(bridge.captureAutoRunRetry).not.toHaveBeenCalled();
  if (negative) {
    expect(h.current().autoRunNextAction?.enabled).toBe(false);
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(bridge.unblockBlock).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    return;
  }
  expect(h.current().autoRunNextAction?.enabled).toBe(true);
  await act(h.retry);
  h.expectStarted(sibling);
});

it.each([
  "retry",
  "reset"
] as const)("keeps pending history across an initial empty refresh before %s", async (mode) => {
  const h = await renderRetry("local", "sibling");
  const viewer = createAutoRunCoordinator();
  const history = deferred<DesktopAutoRunRetrospectiveSummary | null>();
  const recorded = await getLatestAutoRunRetrospective(h.ref.projectRoot, canvasId);
  if (!recorded) throw new Error("missing recorded history");
  bridge.getLatestAutoRunRetrospective.mockImplementation(() => history.promise);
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
  const refresh = async () => {
    await act(async () => {
      viewer.publish({
        kind: "summary",
        current: () => true,
        summary: { state: null, diagnostics: [] }
      });
    });
  };
  expect(bridge.getLatestAutoRunRetrospective).toHaveBeenCalledWith(h.ref);
  expect(viewer.current).toBeNull();
  await refresh();
  await act(async () => history.resolve(recorded));
  expect(control.result.current.autoRunRetrospective).toEqual(recorded);
  const old = control.result.current.autoRunNextAction;
  if (old?.command !== "retry_ref" || !old.enabled) throw new Error("missing retry");
  if (mode === "retry") {
    await act(async () => control.result.current.handleAutoRunNextAction(old));
    expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
    expect(bridge.startAutoRun).toHaveBeenCalledOnce();
    expect(bridge.startAutoRun.mock.calls[0]?.[1]).toEqual(sibling);
    expect(h.setError).not.toHaveBeenCalled();
    return;
  }
  await resetDesktopRuntimeState(h.ref.projectRoot, canvasId, {
    force: true,
    reason: "test reset"
  });
  const empty = await getLatestAutoRunRetrospective(h.ref.projectRoot, canvasId);
  expect(empty).toBeNull();
  bridge.getLatestAutoRunRetrospective.mockResolvedValue(empty);
  const disk = await h.disk();
  await refresh();
  expect(control.result.current.autoRunRetrospective).toBeNull();
  expect(control.result.current.autoRunNextAction).toBeNull();
  await act(async () => control.result.current.handleAutoRunNextAction(old));
  expect(await h.disk()).toBe(disk);
  expect(bridge.captureAutoRunRetry).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
});

it.each(["resolve", "reject", "supersede"] as const)(
  "retires an in-flight eligibility read on a newer refresh (%s)",
  verifyRetryRefresh
);

it.each(["local", "online"] as const)(
  "dispatches only the newest eligibility after reordered reads (%s)",
  verifyEndpointAfterRefresh
);

it.each(["local", "online", "released", "reblocked"] as const)(
  "separates new clicks from admitted retries during eligibility verification (%s)",
  verifyRetryDuringLookup
);

registerNoWorkHistoryRefresh();

for (const reset of ["before", "during", "after"] as const) {
  it.each([
    "resolve",
    "reject"
  ] as const)(`keeps a real external reset ${reset} replacement Q2 despite obsolete Q1 %s`, (late) =>
    verifyRetryRefresh({ reset, late }));
}
