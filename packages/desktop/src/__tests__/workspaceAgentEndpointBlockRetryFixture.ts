import { readState } from "../../../runtime/src/state";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  claimBlock,
  getBlockDetail,
  getGraphViewModel,
  getProjectOverview,
  previewClaimNext as previewRuntime,
  resolveTaskCanvasWorkspace,
  submitBlockResult,
  submitReviewResult,
  type DesktopAutoRunRetrospectiveSummary,
  type DesktopAutoRunScope,
  type DesktopAutoRunState,
  type DesktopBridgeApi
} from "@planweave-ai/runtime";
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { useState } from "react";
import { afterEach, beforeAll, expect, vi } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import {
  basicManifest,
  createTestWorkspace,
  writeReport,
  writeReviewResult
} from "../../../runtime/src/__tests__/promptTestHelpers";
import {
  releaseRemoteAutoRunRetry,
  initializeAutoRunUnderCanvasLock,
  stopAutoRun,
  subscribeAutoRunEvents
} from "../../../runtime/src/desktop/runApi";
import { writePersistedAutoRunState } from "../../../runtime/src/desktop/runStateRepository";
import { autoRunRoot } from "../../../runtime/src/desktop/runStateStore";
import { captureAutoRunRetry, checkAutoRunRetry } from "../../../runtime/src/desktop/autoRunRetry";
import {
  markBlockBlocked,
  unblockBlock
} from "../../../runtime/src/taskManager/blockStatusMutations";
import { withCurrentRunSessionStorage } from "../../../runtime/src/runSessions/storageMutation";
import { agentEndpointPreferenceKey } from "../renderer/collaboration/agentEndpointPreferences";
import { useAutoRunControl } from "../renderer/hooks/useAutoRunControl";
import type { AutoRunCoordinator } from "../renderer/run/autoRunCoordinator";
import { useWorkspaceAgentEndpointRun } from "../renderer/hooks/useWorkspaceAgentEndpointRun";
import type { PlanWeaveWorkspaceExecutionApi } from "../shared/workspaceExecution";
import { autoRunState, defaultAutoRunControlArgs } from "./helpers/autoRunControlHarness";

const bridge = vi.hoisted(() => ({
  getLatestAutoRunSummaryWithDiagnostics:
    vi.fn<DesktopBridgeApi["getLatestAutoRunSummaryWithDiagnostics"]>(),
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
  preflightAutoRunRetry: vi.fn<DesktopBridgeApi["preflightAutoRunRetry"]>(),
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
  origin?: "canvas" | "project" | "instance",
  autoRunCoordinator?: AutoRunCoordinator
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
  let retryBlockVersion = "other-run";
  if (history !== "other-project" && history !== "other-canvas") {
    await markBlockBlocked({ projectRoot: root, ref: currentRef, reason });
    const blocked = (await readState(init.workspace.stateFile)).blocks[currentRef];
    if (!blocked.blockedRecordId) throw new Error("Missing blocked identity");
    retryBlockVersion = blocked.blockedRecordId;
    if (stale)
      await unblockBlock({ projectRoot: root, ref: currentRef, reason: "Resolved elsewhere" });
  }
  const selectedProject = await getProjectOverview(root);
  let graph = earlyGraph ?? (await getGraphViewModel(root));
  const previousRoot = autoRunRoot(init.workspace, "DESKTOP-RUN-0000");
  const previous = autoRunState({
    retryBlockVersion,
    retryBlock: { ref: currentRef, reason, eligible: true },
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
  bridge.preflightAutoRunRetry.mockImplementation(async (ref, retry, coordinatedScope) => {
    const needsRelease = await checkAutoRunRetry(
      await resolveTaskCanvasWorkspace(ref.projectRoot, ref.canvasId),
      retry.scope,
      retry
    );
    if (coordinatedScope && needsRelease) throw new Error("auto_run_retry_single_block_required");
  });
  bridge.unblockBlock.mockImplementation(async (ref, blockRef, reason, condition) => {
    if (
      !condition ||
      blockRef !== condition.retry.blockRef ||
      reason !== "Retry requested from Auto Run."
    )
      throw new Error("Missing retry authorization");
    await releaseRemoteAutoRunRetry(
      await resolveTaskCanvasWorkspace(ref.projectRoot, ref.canvasId),
      condition.retry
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
          autoRunCoordinator,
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
    selectedProject,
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

async function resolveOnDisk(projectRoot: string, complete: boolean) {
  const options = { projectRoot, ref: target.blockRef };
  await unblockBlock({ ...options, reason: "Resolved elsewhere" });
  if (complete) {
    await claimBlock(options);
    await submitBlockResult({ ...options, reportPath: await writeReport(projectRoot, "done.md") });
  }
}

export {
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
  resolveOnDisk
};

export async function replaceBlockedRecord(root: string, ref: string, nextReason: string) {
  await unblockBlock({ projectRoot: root, ref, reason: "Resolved elsewhere" });
  await markBlockBlocked({ projectRoot: root, ref, reason: nextReason });
}
