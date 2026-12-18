import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  claimBlock,
  claimNext,
  getBlockDetail,
  getGraphViewModel,
  getProjectOverview,
  previewClaimNext as previewRuntime,
  resolveTaskCanvasWorkspace,
  submitBlockResult,
  submitFeedback,
  submitReviewResult,
  type DesktopAutoRunRetrospectiveSummary,
  type DesktopAutoRunScope,
  type DesktopAutoRunState,
  type DesktopBridgeApi
} from "@planweave-ai/runtime";
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { useState } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import {
  basicManifest,
  createTestWorkspace,
  writeReport,
  writeReviewResult
} from "../../../runtime/src/__tests__/promptTestHelpers";
import {
  authorizeAutoRunRetry,
  getDesktopRuntimeRefresh,
  getAutoRunState,
  pauseAutoRun,
  shutdownDesktopAutoRuns,
  initializeAutoRunUnderCanvasLock,
  stopAutoRun,
  subscribeAutoRunEvents
} from "../../../runtime/src/desktop/runApi";
import { writePersistedAutoRunState } from "../../../runtime/src/desktop/runStateRepository";
import { autoRunRoot } from "../../../runtime/src/desktop/runStateStore";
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
import { agentEndpointPreferenceKey } from "../renderer/collaboration/agentEndpointPreferences";
import { useAutoRunControl } from "../renderer/hooks/useAutoRunControl";
import { useWorkspaceAgentEndpointRun } from "../renderer/hooks/useWorkspaceAgentEndpointRun";
import type { PlanWeaveWorkspaceExecutionApi } from "../shared/workspaceExecution";
import { autoRunState, defaultAutoRunControlArgs } from "./helpers/autoRunControlHarness";
import { deferred } from "./helpers/desktopProjectFixtures";

const bridge = vi.hoisted(() => ({
  getLatestAutoRunRetrospective: vi.fn<DesktopBridgeApi["getLatestAutoRunRetrospective"]>(
    async () => null
  ),
  getAutoRunRetrospective: vi.fn<DesktopBridgeApi["getAutoRunRetrospective"]>(async () => null),
  onAutoRunChanged: vi.fn<DesktopBridgeApi["onAutoRunChanged"]>((listener) =>
    subscribeAutoRunEvents(listener)
  ),
  cancelPendingAutoRunRetry: vi.fn<DesktopBridgeApi["cancelPendingAutoRunRetry"]>(
    async () => undefined
  ),
  captureAutoRunRetry: vi.fn<DesktopBridgeApi["captureAutoRunRetry"]>(),
  getBlockDetail: vi.fn<DesktopBridgeApi["getBlockDetail"]>(),
  unblockBlock: vi.fn<DesktopBridgeApi["unblockBlock"]>(),
  startAutoRun: vi.fn<DesktopBridgeApi["startAutoRun"]>(),
  getAutoRunState: vi.fn<DesktopBridgeApi["getAutoRunState"]>(),
  pauseAutoRun: vi.fn<DesktopBridgeApi["pauseAutoRun"]>(),
  stopAutoRun: vi.fn<DesktopBridgeApi["stopAutoRun"]>()
}));
vi.mock("../renderer/bridge", async (original) => ({
  ...(await original<typeof import("../renderer/bridge")>()),
  bridge
}));

beforeAll(async () => {
  const environment = await builtinEnvironments.jsdom.setup(globalThis, {});
  return () => environment.teardown(globalThis);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

const target = { kind: "block", blockRef: "T-001#B-001" } as const;
const sibling = { kind: "block", blockRef: "T-001#B-002" } as const;
const review = { kind: "block", blockRef: "T-001#R-001" } as const;
const reviewPeer = { kind: "block", blockRef: "T-001#R-002" } as const;
const task = { kind: "task", taskId: "T-001" } as const;
const project = { kind: "project" } as const;
const reason = "Awaiting input";
const canvasId = "default";

async function renderRetry(
  endpoint: "local" | "online" | "offline" | "unknown" | "incompatible",
  history:
    | "single"
    | "review"
    | "sibling"
    | "target"
    | "other-task"
    | "other-project"
    | "other-canvas",
  stale = false,
  origin?: "canvas" | "project" | "instance"
) {
  vi.stubEnv("PLANWEAVE_HOME", undefined);
  vi.stubEnv("PLANWEAVE_DESKTOP_SETTINGS_FILE", undefined);
  const manifest = basicManifest({ includeSecondTask: history === "other-task" });
  const first = manifest.nodes[0];
  if (first.type !== "task") throw new Error("Expected a task");
  first.executor = "codex";
  const withFeedback = history === "review";
  if (withFeedback) {
    first.blocks.push({
      ...first.blocks[1],
      id: "R-002",
      prompt: "nodes/T-001/blocks/R-002.prompt.md"
    });
  } else if (history === "single") {
    first.blocks = [first.blocks[0]];
  } else {
    first.blocks = [
      first.blocks[0],
      { ...first.blocks[0], id: "B-002", prompt: "nodes/T-001/blocks/B-002.prompt.md" }
    ];
  }
  const { root, init } = await createTestWorkspace(manifest, { trustPackageExecutors: false });
  if (withFeedback) {
    await claimBlock({ projectRoot: root, ref: target.blockRef });
    await submitBlockResult({
      projectRoot: root,
      ref: target.blockRef,
      reportPath: await writeReport(root, "b.md")
    });
    await claimBlock({ projectRoot: root, ref: review.blockRef });
    await submitReviewResult({
      projectRoot: root,
      ref: review.blockRef,
      resultPath: await writeReviewResult(root, "needs_changes", "Update tests.")
    });
  }
  const currentRef = withFeedback
    ? reviewPeer.blockRef
    : history === "sibling"
      ? sibling.blockRef
      : history === "other-task"
        ? "T-002#B-001"
        : target.blockRef;
  const earlyGraph = history === "single" ? await getGraphViewModel(root) : null;
  if (history !== "other-project" && history !== "other-canvas") {
    await markBlockBlocked({ projectRoot: root, ref: currentRef, reason });
    if (stale)
      await unblockBlock({ projectRoot: root, ref: currentRef, reason: "Resolved elsewhere" });
  }
  const selectedProject = await getProjectOverview(root);
  let graph = earlyGraph ?? (await getGraphViewModel(root));
  const previousRoot = autoRunRoot(init.workspace, "DESKTOP-RUN-0000");
  const previous = autoRunState({
    statePath: join(previousRoot, "state.json"),
    eventLogPath: join(previousRoot, "events.ndjson"),
    stepCount: 1,
    runId: "DESKTOP-RUN-0000",
    projectRoot: history === "other-project" ? `${root}-other` : root,
    canvasId: history === "other-canvas" ? "other" : canvasId,
    phase: "blocked",
    currentRef,
    scope: { kind: "block", blockRef: currentRef },
    error: reason
  });
  previous.explanation.nextAction = {
    kind: "resolve_error",
    message: reason,
    command: null,
    targetPath: null,
    ref: currentRef
  };
  if (history !== "other-project" && history !== "other-canvas")
    await writePersistedAutoRunState(previous);
  if (endpoint === "incompatible") {
    const peer = graph.tasks[0].blocks.find((block) => block.ref === sibling.blockRef);
    if (!peer) throw new Error("Missing sibling");
    peer.requiredCapabilities = ["acp.codex"];
  }
  const local = { kind: "local", executorName: "codex" } as const;
  const common = {
    executorName: "codex",
    capabilities: ["acp.codex"],
    displayName: "Codex",
    locationName: ""
  };
  const setError = vi.fn();
  const previewClaimNext = vi.fn<DesktopBridgeApi["previewClaimNext"]>((ref, scope) =>
    previewRuntime(ref.projectRoot, ref.canvasId, scope)
  );
  bridge.getBlockDetail.mockImplementation((ref, blockRef) =>
    getBlockDetail(ref.projectRoot, blockRef)
  );
  const api = {
    startWorkspaceExecution: vi.fn<PlanWeaveWorkspaceExecutionApi["startWorkspaceExecution"]>(),
    followWorkspaceExecution: vi.fn(),
    cancelWorkspaceExecution: vi.fn(),
    recoverWorkspaceExecutionCancellations: vi
      .fn<PlanWeaveWorkspaceExecutionApi["recoverWorkspaceExecutionCancellations"]>()
      .mockResolvedValue({
        version: "planweave.workspace-cancellation-recovery/v1",
        starts: [],
        sessions: []
      }),
    cancelWorkspaceExecutionStart: vi.fn(),
    respondWorkspaceExecution: vi.fn(),
    remoteAcpConversation: vi.fn()
  };
  let captured: Awaited<ReturnType<DesktopBridgeApi["captureAutoRunRetry"]>> | undefined;
  bridge.captureAutoRunRetry.mockImplementation(async (ref, scope, blockRef, owner) => {
    captured = await captureAutoRunRetry(
      await resolveTaskCanvasWorkspace(ref.projectRoot, ref.canvasId),
      scope,
      blockRef,
      owner
    );
    return captured;
  });
  bridge.unblockBlock.mockImplementation(async (ref, blockRef, reason, condition) => {
    if (
      !condition ||
      blockRef !== condition.retry.blockRef ||
      reason !== "Retry requested from Auto Run."
    )
      throw new Error("Missing retry authorization");
    await authorizeAutoRunRetry(
      await resolveTaskCanvasWorkspace(ref.projectRoot, ref.canvasId),
      condition.retry,
      condition.remote
    );
    return undefined;
  });
  bridge.startAutoRun.mockImplementation(async (ref, scope, stepLimit, options, retry) => {
    if (retry) {
      const workspace = await resolveTaskCanvasWorkspace(ref.projectRoot, ref.canvasId);
      const run = await withCurrentRunSessionStorage(workspace, () =>
        initializeAutoRunUnderCanvasLock(
          workspace,
          ref.projectRoot,
          ref.canvasId,
          scope,
          stepLimit,
          { ...options, executorOverride: "manual" },
          retry
        )
      );
      return stopAutoRun(run.runId, run.statePath);
    }
    return autoRunState({
      projectRoot: ref.projectRoot,
      canvasId: ref.canvasId ?? null,
      scope,
      phase: "completed"
    });
  });
  const currentProject = selectedProject;
  const oldProject =
    origin === "project"
      ? { ...selectedProject, rootPath: `${root}-old`, projectId: "old-project" }
      : origin === "instance"
        ? { ...selectedProject, createdAt: "2001-01-01T00:00:00.000Z" }
        : selectedProject;
  const oldCanvas = origin === "canvas" ? "other" : canvasId;
  const summary: DesktopAutoRunRetrospectiveSummary = {
    ...previous,
    runSessionId: null,
    completedBlockRefs: [],
    blockedRef: currentRef,
    failedReason: reason,
    reviewVerdicts: [],
    latestReportPath: null,
    nextAction: previous.explanation.nextAction,
    diagnostics: []
  };
  if (origin) {
    bridge.getLatestAutoRunRetrospective.mockResolvedValueOnce({
      ...summary,
      projectRoot: oldProject.rootPath,
      canvasId: oldCanvas
    });
  }
  const hook = renderHook(
    ({
      activeCanvas,
      selectedProject = currentProject
    }: {
      activeCanvas: string;
      selectedProject?: typeof oldProject;
    }) => {
      const [state, setAutoRunState] = useState<DesktopAutoRunState | null>(
        origin ? null : previous
      );
      const key = (scope: Extract<DesktopAutoRunScope, { kind: "block" }>) =>
        agentEndpointPreferenceKey({ projectRoot: root, canvasId: activeCanvas, scope });
      const start = useWorkspaceAgentEndpointRun({
        activeProjectId: null,
        operatorProfileId: withFeedback ? undefined : "qa",
        humanPrincipalId: withFeedback ? undefined : "qa-human",
        agentEndpoints: [
          {
            ...common,
            id: "local:codex",
            source: "local",
            localExecutorName: "codex",
            available: true,
            unavailableReason: null
          },
          {
            ...common,
            id: "remote:peer",
            capabilities: endpoint === "incompatible" ? [] : common.capabilities,
            source: "remote",
            remoteEndpointId: "peer",
            agentId: "codex",
            available: endpoint !== "offline",
            unavailableReason: endpoint === "offline" ? "host_offline" : null
          }
        ],
        collaborationController: null,
        graph,
        preferences: {
          [key(target)]: local,
          [key(review)]: { kind: "remote", remoteEndpointId: "peer" },
          [key(withFeedback ? reviewPeer : sibling)]:
            endpoint === "local"
              ? local
              : { kind: "remote", remoteEndpointId: endpoint === "unknown" ? "missing" : "peer" }
        },
        selectedCanvasId: activeCanvas,
        selectedProject,
        runtimeAvailability: { kind: "not_applicable" },
        setError,
        api: null,
        workspaceExecutionApi: api,
        canvasLocator: {
          kind: "local",
          projectId: selectedProject.projectId,
          canvasId: activeCanvas
        },
        previewClaimNext
      });
      return useAutoRunControl(
        defaultAutoRunControlArgs({
          autoRunState: state,
          setAutoRunState,
          setError,
          selectedProject,
          selectedCanvasId: activeCanvas,
          startAutoRunScope: start,
          stopAutoRunScope: start.stop,
          endpointScopeCancellation: start.cancellation
        })
      );
    },
    { initialProps: { activeCanvas: oldCanvas, selectedProject: oldProject } }
  );
  await act(async () => undefined);
  const ref = {
    projectRoot: root,
    canvasId,
    expectedIdentity: projectInstanceIdentity(selectedProject)
  };
  const read = () => getBlockDetail(root, currentRef);
  const run = (scope: DesktopAutoRunScope) => hook.result.current.startAutoRunWithScope(scope);
  const expectStarted = (scope: DesktopAutoRunScope) => {
    expect(bridge.startAutoRun).toHaveBeenCalledExactlyOnceWith(
      ref,
      scope,
      20,
      {
        tmuxEnabled: false
      },
      ...(captured ? [captured] : [])
    );
    expect(bridge.stopAutoRun).not.toHaveBeenCalled();
    expect(previewClaimNext).not.toHaveBeenCalled();
    expect(api.startWorkspaceExecution).not.toHaveBeenCalled();
    expect(api.cancelWorkspaceExecution).not.toHaveBeenCalled();
    expect(setError).not.toHaveBeenCalled();
    expect(hook.result.current.autoRunState?.scope).toEqual(scope);
  };
  return {
    read,
    captured: () => captured,
    removeCurrentFromGraph: () => {
      graph = {
        ...graph,
        tasks: graph.tasks.map((node) => ({
          ...node,
          blocks: node.blocks.filter((block) => block.ref !== currentRef)
        }))
      };
      hook.rerender({ activeCanvas: canvasId, selectedProject });
    },
    disk: () => readFile(init.workspace.stateFile, "utf8"),
    run,
    retry: () => {
      const action = hook.result.current.autoRunNextAction;
      if (action?.command !== "retry_ref" || action.ref !== currentRef)
        throw new Error("Missing blocked retry");
      return hook.result.current.handleAutoRunNextAction(action);
    },
    ref,
    setError,
    expectStarted,
    summary,
    current: () => hook.result.current,
    rerender: ({ activeCanvas }: { activeCanvas: string }) =>
      hook.rerender({ activeCanvas, selectedProject }),
    previewClaimNext,
    api,
    stop: () => hook.result.current.stopAutoRunClick()
  };
}

it("ignores a retrospective for the same run id from a different session", async () => {
  const gate = deferred<DesktopAutoRunRetrospectiveSummary>();
  bridge.getAutoRunRetrospective.mockReturnValueOnce(gate.promise);
  const h = await renderRetry("local", "sibling");
  expect(bridge.getAutoRunRetrospective).toHaveBeenCalledOnce();
  await act(async () => gate.resolve({ ...h.summary, runSessionId: "old-session" }));
  expect(h.current().autoRunRetrospective).toBeNull();
  await act(h.retry);
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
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
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    if (endpoint === "online")
      h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
    await act(h.retry);
    expect(bridge.unblockBlock).toHaveBeenCalledOnce();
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
  expect(bridge.unblockBlock).toHaveBeenCalledExactlyOnceWith(
    h.ref,
    before.ref,
    "Retry requested from Auto Run.",
    { retry: h.captured(), remote: false }
  );
  expect(bridge.unblockBlock).toHaveBeenCalledBefore(bridge.startAutoRun);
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
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(await h.read()).toEqual(before);
});

it("surfaces a failed same-block unblock and does not start", async () => {
  const h = await renderRetry("online", "target", true);
  await act(() => h.run(target));
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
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
  bridge.unblockBlock.mockImplementationOnce(() => {
    waiting.resolve();
    return gate.promise;
  });
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.run(target);
    await waiting.promise;
  });
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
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
  expect(await h.read()).toEqual(before);
  expect(bridge.startAutoRun).toHaveBeenCalledExactlyOnceWith(h.ref, review, 1, {
    tmuxEnabled: false
  });
  expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(
    paused.runId,
    paused.statePath,
    h.ref.expectedIdentity
  );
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
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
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
  bridge.unblockBlock.mockImplementationOnce(() => {
    waiting.resolve();
    return gate.promise;
  });
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.retry();
    await waiting.promise;
  });
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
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
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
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
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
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
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
  expect(bridge.unblockBlock).toHaveBeenCalledBefore(bridge.startAutoRun);
  expect(await h.disk()).not.toBe(before);
  expect(await h.read()).toMatchObject({ status: "ready", exceptionReason: null });
  await expect(previewRuntime(h.ref.projectRoot, canvasId, scope)).resolves.toMatchObject({
    kind: "block",
    ref: target.blockRef
  });
  h.expectStarted(scope);
});

async function resolveOnDisk(projectRoot: string, complete: boolean) {
  const options = { projectRoot, ref: target.blockRef };
  await unblockBlock({ ...options, reason: "Resolved elsewhere" });
  if (complete) {
    await claimBlock(options);
    await submitBlockResult({ ...options, reportPath: await writeReport(projectRoot, "done.md") });
  }
}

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
    expect(bridge.unblockBlock).toHaveBeenCalledOnce();
    expect(await h.read()).toMatchObject({ status: mode, exceptionReason: null });
    h.expectStarted(task);
  } else {
    expect(bridge.unblockBlock).not.toHaveBeenCalled();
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
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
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
  bridge.unblockBlock.mockRejectedValueOnce(new Error("disk write failed"));
  await act(() => h.run(project));
  expect(await h.disk()).toBe(raw);
  expect(h.setError).toHaveBeenCalledExactlyOnceWith("disk write failed");
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
});

for (const scope of [task, project]) {
  it.each([
    reason,
    "NEW dependency missing"
  ])(`preserves a replacement block before the ${scope.kind} retry writes (%s)`, async (nextReason) => {
    const h = await renderRetry("local", "target");
    const entered = deferred<void>();
    const release = deferred<void>();
    const write = bridge.unblockBlock.getMockImplementation();
    if (!write) throw new Error("Missing Runtime unblock");
    bridge.unblockBlock.mockImplementationOnce(async (...args) => {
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
        ? authorizeAutoRunRetry(workspace, retry, true, signal)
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
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
  h.expectStarted(scope);
  expect(await h.read()).toMatchObject({ status: "ready" });
});

it.each([
  "local",
  "online"
] as const)("continues %s retry after a Runtime refresh before the unblock reply", async (endpoint) => {
  const h = await renderRetry(endpoint, "sibling");
  const unblock = bridge.unblockBlock.getMockImplementation();
  if (!unblock) throw new Error("Missing Runtime unblock");
  h.api.startWorkspaceExecution.mockRejectedValueOnce(new Error("Test remote refused"));
  const entered = deferred<void>();
  const release = deferred<void>();
  bridge.unblockBlock.mockImplementationOnce(async (...args) => {
    const result = await unblock(...args);
    entered.resolve();
    await release.promise;
    return result;
  });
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
  expect(bridge.unblockBlock).toHaveBeenCalledOnce();
  if (endpoint === "local") h.expectStarted(sibling);
  else {
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(h.api.startWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ blockRef: sibling.blockRef, agentEndpointId: "peer" })
    );
  }
  expect(await h.read()).toMatchObject({ status: "ready" });
});
