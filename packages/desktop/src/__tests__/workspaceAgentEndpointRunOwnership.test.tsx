import { act, cleanup, renderHook } from "@testing-library/react";
import type {
  DesktopAutoRunState,
  DesktopBridgeApi,
  DesktopGraphViewModel
} from "@planweave-ai/runtime";
import { useState } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import { workspaceIdSchema } from "@planweave-ai/collaboration-protocol/core/primitives";
import {
  agentEndpointPreferenceKey,
  remoteAgentEndpointPreferenceKey
} from "../renderer/collaboration/agentEndpointPreferences";
import type { AvailableAgentEndpoint } from "../renderer/collaboration/agentEndpointViewModel";
import { useAutoRunControl } from "../renderer/hooks/useAutoRunControl";
import { useWorkspaceAgentEndpointRun } from "../renderer/hooks/useWorkspaceAgentEndpointRun";
import type { AutoRunNextActionDescriptor } from "../renderer/run/autoRunNextActions";
import type {
  DesktopWorkspaceExecutionCancellationRecovery,
  PlanWeaveWorkspaceExecutionApi
} from "../shared/workspaceExecution";
import { autoRunState, defaultAutoRunControlArgs } from "./helpers/autoRunControlHarness";
import { deferred, project } from "./helpers/desktopProjectFixtures";
import { graph } from "./helpers/graphFixtures";
import { coordinatorView } from "./helpers/workspaceExecutionConversationFixture";

const bridge = vi.hoisted(() => ({
  cancelPendingAutoRunRetry: vi.fn(async () => undefined),
  captureAutoRunRetry: vi.fn<DesktopBridgeApi["captureAutoRunRetry"]>(
    async (_ref, scope, blockRef, owner) => ({
      scope,
      blockRef,
      owner,
      requestId: "test",
      version: "test",
      runVersion: "test"
    })
  ),
  getBlockDetail: vi.fn(async () => ({ status: "ready" })),
  getLatestAutoRunRetrospective: vi.fn(async () => null),
  getAutoRunRetrospective: vi.fn(async () => null),
  onAutoRunChanged: vi.fn(() => () => undefined),
  getAutoRunState: vi.fn<DesktopBridgeApi["getAutoRunState"]>(),
  preflightAutoRunRetry: vi
    .fn<DesktopBridgeApi["preflightAutoRunRetry"]>()
    .mockResolvedValue(undefined),
  startAutoRun: vi.fn<DesktopBridgeApi["startAutoRun"]>(),
  resumeAutoRun: vi.fn<DesktopBridgeApi["resumeAutoRun"]>(),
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
  vi.useRealTimers();
  vi.clearAllMocks();
});

const local = { kind: "block", blockRef: "T-001#B-001" } as const;
const remote = { kind: "block", blockRef: "T-001#B-002" } as const;
const canvas = "canvas-main";
const taskGraph: DesktopGraphViewModel = {
  ...graph,
  tasks: [
    {
      ...graph.tasks[0],
      taskId: "T-001",
      executor: "codex",
      executorLabel: "codex",
      blocks: [local, remote].map(({ blockRef }) => ({
        ref: blockRef,
        blockId: blockRef.split("#")[1],
        type: "implementation",
        title: blockRef,
        status: "ready",
        executor: null,
        requiredCapabilities: ["acp.codex"],
        promptMissing: false,
        exceptionReason: null,
        dispatchable: true,
        remoteExecution: null
      }))
    }
  ]
};
const endpoint = {
  executorName: "codex",
  displayName: "Codex",
  locationName: "",
  available: true,
  unavailableReason: null,
  capabilities: ["acp.codex"]
};
const agentEndpoints: AvailableAgentEndpoint[] = [
  { ...endpoint, source: "local", id: "local:codex", localExecutorName: "codex" },
  {
    ...endpoint,
    source: "remote",
    id: "remote:endpoint-1",
    remoteEndpointId: "endpoint-1",
    agentId: "codex"
  }
];
const view = coordinatorView("operation-1", remote.blockRef);
const stopped = { ...view, session: { ...view.session, phase: "stopped" as const } };
const noRecovery: DesktopWorkspaceExecutionCancellationRecovery = {
  version: "planweave.workspace-cancellation-recovery/v1",
  starts: [],
  sessions: []
};
const retry: AutoRunNextActionDescriptor = {
  command: "retry_ref",
  enabled: true,
  disabledReason: null,
  ref: local.blockRef,
  nextActionKind: "resolve_error",
  label: "Retry",
  message: "Retry",
  recordId: null,
  targetPath: null,
  manualCommand: null
};

async function renderControls(
  options: {
    recovery?: Promise<DesktopWorkspaceExecutionCancellationRecovery>;
    initial?: DesktopAutoRunState;
  } = {}
) {
  vi.useFakeTimers();
  const follow = deferred<typeof view>();
  const setError = vi.fn();
  const api = {
    startWorkspaceExecution: vi
      .fn<PlanWeaveWorkspaceExecutionApi["startWorkspaceExecution"]>()
      .mockResolvedValue(view),
    followWorkspaceExecution: vi
      .fn<PlanWeaveWorkspaceExecutionApi["followWorkspaceExecution"]>()
      .mockReturnValue(follow.promise),
    cancelWorkspaceExecution: vi
      .fn<PlanWeaveWorkspaceExecutionApi["cancelWorkspaceExecution"]>()
      .mockResolvedValue(stopped),
    recoverWorkspaceExecutionCancellations: vi
      .fn<PlanWeaveWorkspaceExecutionApi["recoverWorkspaceExecutionCancellations"]>()
      .mockReturnValueOnce(options.recovery ?? Promise.resolve(noRecovery))
      .mockResolvedValue(noRecovery),
    cancelWorkspaceExecutionStart: vi.fn(),
    respondWorkspaceExecution: vi.fn(),
    remoteAcpConversation: vi.fn()
  };
  const localState = autoRunState({ scope: local, currentRef: local.blockRef });
  bridge.startAutoRun.mockImplementation(async (ref) => ({
    ...localState,
    canvasId: ref.canvasId ?? null
  }));
  bridge.getAutoRunState.mockResolvedValue(options.initial ?? localState);
  bridge.resumeAutoRun.mockResolvedValue(localState);
  bridge.stopAutoRun.mockResolvedValue({ ...localState, phase: "stopped" });
  const initialProps: { canvasId: string; authority?: string } = { canvasId: canvas };
  const hook = renderHook(
    ({ canvasId, authority }) => {
      const [state, setAutoRunState] = useState<DesktopAutoRunState | null>(
        options.initial ?? null
      );
      const workspace = authority
        ? {
            kind: "workspace" as const,
            workspaceId: workspaceIdSchema.parse("workspace-1"),
            projectId: "project-server",
            connectionProfileId: "profile-1",
            canvasId
          }
        : null;
      const canvasLocator =
        workspace ?? ({ kind: "local", projectId: project.projectId, canvasId } as const);
      const selectedProject = workspace ? null : project;
      const remoteKey = workspace
        ? remoteAgentEndpointPreferenceKey({ ...workspace, scope: remote })
        : agentEndpointPreferenceKey({ projectRoot: project.rootPath, canvasId, scope: remote });
      const start = useWorkspaceAgentEndpointRun({
        activeProjectId: workspace?.projectId ?? null,
        canvasBinding: workspace
          ? {
              kind: "remote",
              workspaceId: workspace.workspaceId,
              projectId: workspace.projectId,
              canvasId
            }
          : null,
        workspaceRuntimeAuthorityKey: authority,
        agentEndpoints,
        canvasLocator,
        collaborationController: null,
        graph: taskGraph,
        preferences: {
          [remoteKey]: { kind: "remote", remoteEndpointId: "endpoint-1" },
          [agentEndpointPreferenceKey({ projectRoot: project.rootPath, canvasId, scope: local })]: {
            kind: "local",
            executorName: "codex"
          }
        },
        selectedCanvasId: canvasId,
        selectedProject,
        operatorProfileId: "profile-1",
        humanPrincipalId: "human-1",
        runtimeAvailability: { kind: "not_applicable" },
        setError,
        api: null,
        workspaceExecutionApi: api,
        previewClaimNext: async () => ({
          kind: "block",
          ref: remote.blockRef,
          taskId: "T-001",
          blockId: "B-002",
          blockType: "implementation",
          effectiveExecutor: "codex",
          reason: "claimed"
        })
      });
      const control = useAutoRunControl(
        defaultAutoRunControlArgs({
          selectedProject,
          selectedCanvasId: canvasId,
          canvasLocator,
          autoRunState: state,
          setAutoRunState,
          setError,
          startAutoRunScope: start,
          stopAutoRunScope: start.stop,
          endpointScopeCancellation: start.cancellation
        })
      );
      return { ...control, start };
    },
    { initialProps }
  );
  await act(async () => undefined);
  const startRemote = async (sameTurn?: () => Promise<void>) => {
    let pending!: Promise<void>;
    await act(async () => {
      pending = hook.result.current.startAutoRunWithScope(remote);
      await sameTurn?.();
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(api.startWorkspaceExecution).toHaveBeenCalledOnce();
    expect(api.startWorkspaceExecution.mock.calls[0][0]).toMatchObject({
      blockRef: remote.blockRef,
      agentEndpointId: "endpoint-1"
    });
    expect(api.followWorkspaceExecution).toHaveBeenCalledOnce();
    return { pending };
  };
  return { ...hook, api, follow, setError, startRemote };
}

it.each([
  "none",
  "local",
  "remote"
])("keeps Stop on B2 after a second graph action: %s", async (second) => {
  const h = await renderControls();
  const { pending } = await h.startRemote();
  expect(h.result.current.endpointScopeRunPhase).toBe("preparing");
  if (second !== "none")
    await act(() => h.result.current.startAutoRunWithScope(second === "local" ? local : remote));
  expect.soft(h.result.current.endpointScopeRunPhase).toBe("preparing");
  if (second !== "none")
    expect(h.setError).toHaveBeenCalledExactlyOnceWith("agent_endpoint_scope_run_already_active");
  await act(() => h.result.current.stopAutoRunClick());
  expect.soft(bridge.startAutoRun).not.toHaveBeenCalled();
  expect.soft(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect.soft(h.api.cancelWorkspaceExecution).toHaveBeenCalledOnce();
  expect.soft(h.api.cancelWorkspaceExecution.mock.calls[0]?.[0]).toMatchObject({
    sessionId: view.session.sessionId,
    blockRef: remote.blockRef,
    expectedRemoteHandle: view.handle
  });
  await act(async () => {
    if (second === "remote") h.follow.reject(new Error("late follow"));
    else if (second === "local") h.follow.resolve(stopped);
    else h.follow.resolve({ ...view, session: { ...view.session, phase: "completed" } });
    await pending;
  });
  expect(h.result.current.endpointScopeRunPhase).toBeNull();
  expect(h.result.current.autoRunState).toBeNull();
  expect(h.api.startWorkspaceExecution).toHaveBeenCalledOnce();
  expect(h.api.cancelWorkspaceExecution).toHaveBeenCalledOnce();
  await act(() => h.result.current.startAutoRunWithScope(local));
  expect(bridge.startAutoRun).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ canvasId: canvas }),
    local,
    20,
    { tmuxEnabled: false }
  );
  expect(h.result.current.autoRunState?.scope).toEqual(local);
});

it("keeps the same-turn owner through direct scope, retry and cancellation attempts", async () => {
  const h = await renderControls();
  const { pending } = await h.startRemote(() => h.result.current.startAutoRunWithScope(local));
  const direct = vi.fn();
  await act(() => h.result.current.start(local, direct));
  expect.soft(direct).not.toHaveBeenCalled();
  expect.soft(h.setError).toHaveBeenCalledWith("agent_endpoint_scope_run_already_active");
  await act(() => h.result.current.handleAutoRunNextAction(retry));
  await act(() => h.result.current.stopAutoRunClick());
  await act(() => h.result.current.startAutoRunWithScope(local));
  await act(async () => {
    h.follow.resolve(stopped);
    await pending;
  });
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(h.api.cancelWorkspaceExecution).toHaveBeenCalledOnce();
  expect(h.result.current.endpointScopeRunPhase).toBeNull();
});

it("blocks direct local dispatch and local actions until recovery succeeds", async () => {
  const recovery = deferred<DesktopWorkspaceExecutionCancellationRecovery>();
  const h = await renderControls({
    recovery: recovery.promise,
    initial: autoRunState({ phase: "paused" })
  });
  expect(h.result.current.start.cancellation?.phase).toBe("recovering");
  await act(() => h.result.current.handleAutoRunNextAction({ ...retry, command: "resume" }));
  await act(() => h.result.current.handleAutoRunNextAction(retry));
  await act(async () => recovery.reject(new Error("recovery unavailable")));
  expect(h.result.current.endpointScopeRunPhase).toBe("cancel_failed");
  const direct = vi.fn();
  await act(() => h.result.current.start(local, direct));
  await act(() => h.result.current.startAutoRunWithScope(local));
  expect(direct).not.toHaveBeenCalled();
  expect(bridge.resumeAutoRun).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  await act(() => h.result.current.stopAutoRunClick());
  expect(h.result.current.endpointScopeRunPhase).toBeNull();
  await act(() => h.result.current.startAutoRunWithScope(local));
  expect(bridge.startAutoRun).toHaveBeenCalledOnce();
});

it("does not let late follow move Stop back to a previous canvas", async () => {
  const h = await renderControls();
  const { pending } = await h.startRemote();
  const stale = h.result.current;
  h.rerender({ canvasId: "other" });
  await act(async () => undefined);
  await act(() => stale.startAutoRunWithScope(local));
  await act(() => h.result.current.startAutoRunWithScope(local));
  await act(async () => {
    h.follow.resolve(stopped);
    await pending;
  });
  expect(h.api.cancelWorkspaceExecution).toHaveBeenCalledOnce();
  expect(bridge.startAutoRun).toHaveBeenCalledOnce();
  expect(h.result.current.autoRunState?.canvasId).toBe("other");
  expect(h.result.current.endpointScopeRunPhase).toBeNull();
});

it("does not admit a pending start after leaving and returning during recovery", async () => {
  const recovery = deferred<DesktopWorkspaceExecutionCancellationRecovery>();
  const h = await renderControls({ recovery: recovery.promise });
  const localStart = vi.fn();
  const pending = h.result.current.start(local, localStart);
  h.rerender({ canvasId: "other" });
  await act(async () => undefined);
  h.rerender({ canvasId: canvas });
  await act(async () => {
    recovery.resolve(noRecovery);
    await pending;
  });
  expect(localStart).not.toHaveBeenCalled();
  await act(() => h.result.current.startAutoRunWithScope(local));
  expect(bridge.startAutoRun).toHaveBeenCalledOnce();
});

it("retains the original session through a failed cancel, a late reply and a retry", async () => {
  const h = await renderControls();
  const prior = h.result.current;
  const { pending } = await h.startRemote();
  h.api.cancelWorkspaceExecution.mockRejectedValueOnce(new Error("cancel lost"));
  await act(() => h.result.current.stopAutoRunClick());
  await act(async () => {
    h.follow.reject(new Error("disconnected"));
    await pending;
  });
  expect(h.result.current.endpointScopeRunPhase).toBe("cancel_failed");
  expect(h.setError).toHaveBeenCalledWith("workspace_remote_scope_cancel_failed");
  await act(() => h.result.current.startAutoRunWithScope(local));
  await act(() => prior.handleAutoRunNextAction(retry));
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  await act(() => h.result.current.stopAutoRunClick());
  expect(h.api.cancelWorkspaceExecution).toHaveBeenCalledTimes(2);
  expect(h.api.cancelWorkspaceExecution.mock.calls[1]).toEqual(
    h.api.cancelWorkspaceExecution.mock.calls[0]
  );
  expect(h.result.current.endpointScopeRunPhase).toBeNull();
  await act(() => h.result.current.startAutoRunWithScope(local));
  expect(bridge.startAutoRun).toHaveBeenCalledOnce();
});

it("keeps a recovered owner until the original cancellation is confirmed", async () => {
  if (view.handle.target !== "remote") throw new Error("remote session required");
  const intent = {
    actionId: "original-stop",
    reason: "Original stop",
    expectedRemoteHandle: view.handle,
    effectiveExecutor: { name: "codex", agentId: "codex" }
  };
  const session = { blockRef: remote.blockRef, sessionId: view.session.sessionId, intent };
  const h = await renderControls({
    recovery: Promise.resolve({ ...noRecovery, sessions: [session] })
  });
  expect(h.result.current.endpointScopeRunPhase).toBe("cancel_failed");
  const localStart = vi.fn();
  await act(() => h.result.current.start(local, localStart));
  await act(() => h.result.current.handleAutoRunClick());
  await act(() => h.result.current.handleAutoRunNextAction({ ...retry, command: "start" }));
  await act(() => h.result.current.startAutoRunWithScope(local));
  const cancel = deferred<typeof view>();
  h.api.cancelWorkspaceExecution.mockReturnValueOnce(cancel.promise);
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.result.current.stopAutoRunClick();
  });
  expect(h.result.current.endpointScopeRunPhase).toBe("cancelling");
  await act(() => h.result.current.stopAutoRunClick());
  await act(() => h.result.current.handleAutoRunNextAction(retry));
  expect(localStart).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  expect(bridge.preflightAutoRunRetry).not.toHaveBeenCalled();
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  expect(h.api.cancelWorkspaceExecution).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      blockRef: session.blockRef,
      sessionId: session.sessionId,
      ...intent
    })
  );
  await act(async () => {
    cancel.resolve(stopped);
    await pending;
  });
  expect(h.result.current.endpointScopeRunPhase).toBeNull();
  await act(() => h.result.current.startAutoRunWithScope(local));
  expect(bridge.startAutoRun).toHaveBeenCalledOnce();
});

it.each([
  "retry",
  "resume"
])("drops a late local %s preflight after a remote start", async (kind) => {
  const initial =
    kind === "retry"
      ? autoRunState({
          phase: "blocked",
          currentRef: local.blockRef,
          retryBlockVersion: "test",
          retryBlock: { ref: local.blockRef, reason: "blocked", eligible: true }
        })
      : autoRunState({ phase: "paused" });
  const h = await renderControls({ initial });
  const gate = deferred<undefined>();
  if (kind === "retry") bridge.preflightAutoRunRetry.mockReturnValueOnce(gate.promise);
  else
    bridge.getAutoRunState.mockImplementationOnce(async () => {
      await gate.promise;
      return initial;
    });
  let prior!: Promise<void>;
  await act(async () => {
    prior = h.result.current.handleAutoRunNextAction(
      kind === "retry" ? retry : { ...retry, command: "resume" }
    );
  });
  if (kind === "retry") expect(bridge.preflightAutoRunRetry).toHaveBeenCalledOnce();
  const { pending } = await h.startRemote();
  await act(async () => {
    gate.resolve(undefined);
    await prior;
  });
  expect(bridge.resumeAutoRun).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).not.toHaveBeenCalled();
  await act(() => h.result.current.stopAutoRunClick());
  await act(async () => {
    h.follow.resolve(stopped);
    await pending;
  });
  expect(h.api.cancelWorkspaceExecution).toHaveBeenCalledOnce();
  expect(h.result.current.endpointScopeRunPhase).toBeNull();
});

it("does not replace an active local run with a remote graph start", async () => {
  const h = await renderControls();
  await act(() => h.result.current.startAutoRunWithScope(local));
  expect(h.result.current.autoRunState?.scope).toEqual(local);
  await act(() => h.result.current.startAutoRunWithScope(remote));
  await act(() => h.result.current.stopAutoRunClick());
  expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
  expect(bridge.stopAutoRun).toHaveBeenCalledOnce();
  expect(h.result.current.autoRunState?.phase).toBe("stopped");
});

it("allows the new workspace authority to own Stop while the old follow is pending", async () => {
  const h = await renderControls();
  h.rerender({ canvasId: canvas, authority: "package-1" });
  await act(async () => undefined);
  const { pending } = await h.startRemote();
  h.rerender({ canvasId: canvas, authority: "package-2" });
  await act(async () => undefined);
  expect(h.api.cancelWorkspaceExecution.mock.calls[0][0].sessionId).toBe("SESSION-0001");
  const next = coordinatorView("operation-2", remote.blockRef);
  next.session.sessionId = "SESSION-0002";
  next.handle.runSessionId = next.session.sessionId;
  const follow = deferred<typeof view>();
  h.api.startWorkspaceExecution.mockResolvedValueOnce(next);
  h.api.followWorkspaceExecution.mockReturnValueOnce(follow.promise);
  h.api.cancelWorkspaceExecution.mockResolvedValueOnce({
    ...next,
    session: { ...next.session, phase: "stopped" }
  });
  let current!: Promise<void>;
  await act(async () => {
    current = h.result.current.startAutoRunWithScope(remote);
    await vi.advanceTimersByTimeAsync(1500);
  });
  await act(async () => {
    h.follow.resolve(stopped);
    await pending;
  });
  expect(h.api.startWorkspaceExecution).toHaveBeenCalledTimes(2);
  expect(h.result.current.endpointScopeRunPhase).toBe("preparing");
  await act(() => h.result.current.stopAutoRunClick());
  await act(async () => {
    follow.resolve(next);
    await current;
  });
  expect(h.api.cancelWorkspaceExecution.mock.calls.map(([request]) => request.sessionId)).toEqual([
    "SESSION-0001",
    "SESSION-0002"
  ]);
  expect(h.result.current.endpointScopeRunPhase).toBeNull();
});
