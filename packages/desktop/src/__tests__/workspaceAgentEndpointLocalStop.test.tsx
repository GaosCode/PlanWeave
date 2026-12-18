import { act, cleanup, render, renderHook } from "@testing-library/react";
import type {
  DesktopAutoRunScope,
  DesktopAutoRunState,
  DesktopBridgeApi,
  DesktopGraphViewModel
} from "@planweave-ai/runtime";
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { useState } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import { agentEndpointPreferenceKey } from "../renderer/collaboration/agentEndpointPreferences";
import { useAutoRunControl } from "../renderer/hooks/useAutoRunControl";
import { useWorkspaceAgentEndpointRun } from "../renderer/hooks/useWorkspaceAgentEndpointRun";
import type { PlanWeaveWorkspaceExecutionApi } from "../shared/workspaceExecution";
import {
  autoRunEvent,
  autoRunState,
  createTranslator,
  defaultAutoRunControlArgs,
  project
} from "./helpers/autoRunControlHarness";
import { deferred } from "./helpers/desktopProjectFixtures";
import { graph } from "./helpers/graphFixtures";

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
  getLatestAutoRunRetrospective: vi.fn(async () => null),
  getAutoRunRetrospective: vi.fn(async () => null),
  onAutoRunChanged: vi.fn<DesktopBridgeApi["onAutoRunChanged"]>(() => () => undefined),
  getAutoRunState: vi.fn<DesktopBridgeApi["getAutoRunState"]>(),
  unblockBlock: vi.fn<DesktopBridgeApi["unblockBlock"]>(),
  startAutoRun: vi.fn<DesktopBridgeApi["startAutoRun"]>(),
  pauseAutoRun: vi.fn<DesktopBridgeApi["pauseAutoRun"]>(),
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
  vi.clearAllMocks();
});

const target = { kind: "block", blockRef: "T-001#B-001" } as const;
const sibling = { kind: "block", blockRef: "T-001#B-002" } as const;
const task = { kind: "task", taskId: "T-001" } as const;
const context = { canvasId: "canvas-main", selectedProject: project };
const identity = projectInstanceIdentity(project);
const canvas = {
  projectRoot: project.rootPath,
  canvasId: context.canvasId,
  expectedIdentity: identity
};
function cancelledStart(state: DesktopAutoRunState) {
  return {
    ...identity,
    cancelledStart: {
      canvasId: state.canvasId,
      runSessionId: state.runSessionId,
      scope: state.scope,
      statePath: state.statePath,
      eventLogPath: state.eventLogPath
    }
  };
}
const agent = {
  executorName: "qa-local",
  displayName: "QA",
  locationName: "",
  capabilities: ["acp.qa-local"]
};
const local = { kind: "local", executorName: agent.executorName } as const;

async function prepare(
  stage: "unblock" | "start",
  peer: "online" | "offline" | "local" = "offline",
  scope: DesktopAutoRunScope = target
) {
  const gate = deferred<void>();
  const running = autoRunState({ scope, runSessionId: "session-1" });
  const stopped = { ...running, phase: "stopped" as const };
  const initial =
    stage === "unblock"
      ? autoRunState({ phase: "blocked", runId: "previous", scope, currentRef: target.blockRef })
      : null;
  const graphView: DesktopGraphViewModel = {
    ...graph,
    tasks: [
      {
        ...graph.tasks[0],
        taskId: task.taskId,
        executor: agent.executorName,
        executorLabel: agent.executorName,
        blocks: [target, sibling].map(({ blockRef }, i) => ({
          ref: blockRef,
          blockId: blockRef.split("#")[1],
          title: blockRef,
          type: "implementation",
          status: i ? "completed" : initial ? "blocked" : "ready",
          executor: null,
          requiredCapabilities: agent.capabilities,
          promptMissing: false,
          exceptionReason: null,
          dispatchable: true,
          remoteExecution: null
        }))
      }
    ]
  };
  const api = {
    recoverWorkspaceExecutionCancellations: vi
      .fn<PlanWeaveWorkspaceExecutionApi["recoverWorkspaceExecutionCancellations"]>()
      .mockResolvedValue({
        version: "planweave.workspace-cancellation-recovery/v1",
        starts: [],
        sessions: []
      }),
    startWorkspaceExecution: vi.fn(),
    followWorkspaceExecution: vi.fn(),
    cancelWorkspaceExecution: vi.fn(),
    cancelWorkspaceExecutionStart: vi.fn(),
    respondWorkspaceExecution: vi.fn(),
    remoteAcpConversation: vi.fn()
  };
  const setError = vi.fn();
  const publish = vi.fn();
  bridge.unblockBlock.mockImplementation(async () => {
    if (stage === "unblock") await gate.promise;
    return undefined;
  });
  bridge.startAutoRun.mockImplementation(async () => {
    if (stage === "start") await gate.promise;
    return running;
  });
  bridge.getAutoRunState.mockResolvedValue(running);
  bridge.stopAutoRun.mockResolvedValue(stopped);
  const hook = renderHook(
    ({ canvasId, selectedProject }) => {
      const [state, setState] = useState<DesktopAutoRunState | null>(initial);
      const canvasLocator = {
        kind: "local",
        projectId: selectedProject.projectId,
        canvasId
      } as const;
      const key = (block: typeof target | typeof sibling) =>
        agentEndpointPreferenceKey({
          projectRoot: selectedProject.rootPath,
          canvasId,
          scope: block
        });
      const start = useWorkspaceAgentEndpointRun({
        activeProjectId: null,
        canvasLocator,
        agentEndpoints: [
          {
            ...agent,
            id: "local:qa-local",
            source: "local",
            localExecutorName: agent.executorName,
            available: true,
            unavailableReason: null
          },
          {
            ...agent,
            id: "remote:peer",
            source: "remote",
            remoteEndpointId: "peer",
            agentId: agent.executorName,
            available: peer !== "offline",
            unavailableReason: peer === "offline" ? "host_offline" : null
          }
        ],
        collaborationController: null,
        graph: graphView,
        preferences: {
          [key(target)]: local,
          [key(sibling)]: peer === "local" ? local : { kind: "remote", remoteEndpointId: "peer" }
        },
        selectedProject,
        selectedCanvasId: canvasId,
        operatorProfileId: "qa",
        humanPrincipalId: "qa-human",
        runtimeAvailability: { kind: "not_applicable" },
        setError,
        api: null,
        workspaceExecutionApi: api
      });
      return useAutoRunControl(
        defaultAutoRunControlArgs({
          selectedProject,
          selectedCanvasId: canvasId,
          canvasLocator,
          autoRunState: state,
          setAutoRunState: (next) => {
            publish(next);
            setState(next);
          },
          setError,
          startAutoRunScope: start,
          stopAutoRunScope: start.stop,
          endpointScopeCancellation: start.cancellation
        })
      );
    },
    { initialProps: context }
  );
  await act(async () => undefined);
  let pending!: Promise<void>;
  await act(async () => {
    pending = hook.result.current.startAutoRunWithScope(scope);
  });
  expect(hook.result.current.endpointScopeRunPhase).toBe("preparing");
  expect(setError).not.toHaveBeenCalled();
  if (stage === "unblock") {
    expect(bridge.unblockBlock).toHaveBeenCalledExactlyOnceWith(
      canvas,
      target.blockRef,
      "Retry requested from Auto Run.",
      {
        retry: expect.objectContaining({
          scope: target,
          blockRef: target.blockRef,
          version: "test",
          runVersion: "test"
        }),
        remote: false
      }
    );
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
  } else {
    expect(bridge.unblockBlock).not.toHaveBeenCalled();
    expect(bridge.startAutoRun).toHaveBeenCalledExactlyOnceWith(canvas, scope, 20, {
      tmuxEnabled: false
    });
  }
  const stop = () => act(() => hook.result.current.stopAutoRunClick());
  const release = (failure?: string) =>
    act(async () => {
      if (failure) gate.reject(new Error(failure));
      else gate.resolve();
      await pending;
    });
  const emit = (state: DesktopAutoRunState, eventType = "step_started") =>
    act(() => {
      const listener = bridge.onAutoRunChanged.mock.calls.at(-1)?.[0];
      if (!listener) throw new Error("Missing Auto Run event listener");
      listener(autoRunEvent(state, { eventType }));
    });
  return { ...hook, api, publish, setError, stop, release, running, stopped, emit, gate, pending };
}

for (const peer of ["offline", "online", "local"] as const) {
  it.each([
    "unblock",
    "start"
  ] as const)(`cancels a local block during %s with a sibling marked ${peer}`, async (stage) => {
    const h = await prepare(stage, peer);
    await h.stop();
    await h.stop();
    expect(h.result.current.endpointScopeRunPhase).toBe("cancelling");
    expect(bridge.stopAutoRun).not.toHaveBeenCalled();
    await h.release();
    expect(h.result.current.endpointScopeRunPhase).toBeNull();
    expect(h.api.recoverWorkspaceExecutionCancellations).toHaveBeenCalledOnce();
    expect(h.api.startWorkspaceExecution).not.toHaveBeenCalled();
    expect(h.api.cancelWorkspaceExecutionStart).not.toHaveBeenCalled();
    expect(h.api.cancelWorkspaceExecution).not.toHaveBeenCalled();
    expect(h.setError).not.toHaveBeenCalled();
    if (stage === "unblock") {
      expect(bridge.unblockBlock).toHaveBeenCalledOnce();
      expect(bridge.startAutoRun).not.toHaveBeenCalled();
      expect(bridge.getAutoRunState).not.toHaveBeenCalled();
      expect(bridge.stopAutoRun).not.toHaveBeenCalled();
      expect(h.publish).not.toHaveBeenCalled();
    } else {
      expect(bridge.getAutoRunState).toHaveBeenCalledExactlyOnceWith(
        h.running.runId,
        cancelledStart(h.running)
      );
      expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(
        h.running.runId,
        h.running.statePath,
        cancelledStart(h.running)
      );
      expect(h.publish).toHaveBeenCalledExactlyOnceWith(h.stopped);
    }
  });

  it.each([
    "unblock",
    "start"
  ] as const)(`preserves an unstopped local block during %s with a sibling marked ${peer}`, async (stage) => {
    const h = await prepare(stage, peer);
    await h.release();
    expect(bridge.startAutoRun).toHaveBeenCalledExactlyOnceWith(
      canvas,
      target,
      20,
      {
        tmuxEnabled: false
      },
      ...(stage === "unblock"
        ? [
            expect.objectContaining({
              scope: target,
              blockRef: target.blockRef,
              version: "test",
              runVersion: "test"
            })
          ]
        : [])
    );
    expect(bridge.stopAutoRun).not.toHaveBeenCalled();
    expect(h.publish).toHaveBeenCalledExactlyOnceWith(h.running);
    expect(h.result.current.endpointScopeRunPhase).toBeNull();
    expect(h.setError).not.toHaveBeenCalled();
  });
}

it.each([
  target,
  task,
  { kind: "project" } as const
])("cancels an admitted local $kind start and allows a fresh run after settlement", async (scope) => {
  const h = await prepare("start", "local", scope);
  await h.stop();
  await act(() => h.result.current.startAutoRunWithScope(target));
  expect(bridge.startAutoRun).toHaveBeenCalledOnce();
  await h.release();
  expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(
    h.running.runId,
    h.running.statePath,
    cancelledStart(h.running)
  );
  const next = autoRunState({ scope: target, runId: "next", statePath: "/next/state.json" });
  bridge.startAutoRun.mockResolvedValue(next);
  await act(() => h.result.current.startAutoRunWithScope(target));
  expect(bridge.startAutoRun).toHaveBeenCalledTimes(2);
  expect(h.result.current.autoRunState).toEqual(next);
  expect(bridge.stopAutoRun).toHaveBeenCalledOnce();
});

it.each([
  "unblock",
  "start"
] as const)("reports a current %s rejection after Stop without inventing a run", async (stage) => {
  const h = await prepare(stage);
  await h.stop();
  await h.release("request failed");
  expect(h.setError).toHaveBeenCalledExactlyOnceWith("request failed");
  expect(h.result.current.endpointScopeRunPhase).toBeNull();
  expect(bridge.startAutoRun).toHaveBeenCalledTimes(stage === "unblock" ? 0 : 1);
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(h.publish).not.toHaveBeenCalled();
});

it.each([
  "unblock",
  "start"
] as const)("does not publish a superseded %s error after leaving and returning", async (stage) => {
  const h = await prepare(stage);
  await h.stop();
  h.rerender({ ...context, canvasId: "other" });
  h.rerender(context);
  await h.release("old error");
  expect(h.setError).not.toHaveBeenCalled();
  expect(h.publish).not.toHaveBeenCalled();
  expect(bridge.startAutoRun).toHaveBeenCalledTimes(stage === "unblock" ? 0 : 1);
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
});

it.each([
  "project",
  "canvas",
  "return"
] as const)("uses the original identity when a late receipt follows a %s switch", async (change) => {
  const h = await prepare("start");
  await h.stop();
  h.rerender(
    change === "project"
      ? { ...context, selectedProject: { ...project, projectId: "P-002", rootPath: "/other" } }
      : { ...context, canvasId: "other" }
  );
  if (change === "return") h.rerender(context);
  const next = autoRunState({
    scope: target,
    projectRoot: change === "project" ? "/other" : project.rootPath,
    canvasId: change === "canvas" ? "other" : context.canvasId,
    runId: "next",
    statePath: "/next/state.json",
    eventLogPath: "/next/events.ndjson"
  });
  bridge.startAutoRun.mockResolvedValue(next);
  await act(() => h.result.current.startAutoRunWithScope(target));
  expect(h.result.current.autoRunState).toEqual(next);
  await h.release();
  expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(
    h.running.runId,
    h.running.statePath,
    cancelledStart(h.running)
  );
  expect(h.publish).toHaveBeenCalledExactlyOnceWith(next);
  expect(h.setError).not.toHaveBeenCalled();
});

it.each([
  { projectRoot: "/other" },
  { canvasId: "other" },
  { scope: sibling },
  { runId: "other" },
  { statePath: "/other/state.json" },
  { eventLogPath: "/other/events.ndjson" },
  { runSessionId: "session-2" }
])("rejects a changed run owner %j before sending Stop", async (patch) => {
  const h = await prepare("start");
  await h.stop();
  bridge.getAutoRunState.mockResolvedValue({ ...h.running, ...patch });
  await h.release();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(h.publish).not.toHaveBeenCalled();
  expect(h.setError).toHaveBeenCalledExactlyOnceWith("auto_run_scope_mismatch");
});

it.each([
  { projectRoot: "/other" },
  { canvasId: "other" },
  { scope: sibling },
  { runId: "" },
  { statePath: "" }
])("does not adopt another start receipt %j as the cancelled request", async (patch) => {
  const h = await prepare("start");
  await h.stop();
  Object.assign(h.running, patch);
  await h.release();
  expect(bridge.getAutoRunState).not.toHaveBeenCalled();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(h.publish).not.toHaveBeenCalled();
  expect(h.setError).toHaveBeenCalledExactlyOnceWith("auto_run_scope_mismatch");
});

it.each([
  "completed",
  "blocked",
  "failed",
  "stopped"
] as const)("preserves %s before the start receipt", async (phase) => {
  const h = await prepare("start");
  await h.stop();
  const completed = { ...h.running, phase };
  bridge.getAutoRunState.mockResolvedValue(completed);
  await h.release();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(h.publish).toHaveBeenCalledExactlyOnceWith(completed);
});

it("does not stop twice when the running event precedes the start receipt", async () => {
  const h = await prepare("start");
  h.emit(h.running);
  await h.stop();
  await h.stop();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  await h.release();
  expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(
    h.running.runId,
    h.running.statePath,
    cancelledStart(h.running)
  );
  expect(h.result.current.autoRunState).toEqual(h.stopped);
});

it("reports a failed Stop and leaves the confirmed owner available for retry", async () => {
  const h = await prepare("start");
  await h.stop();
  bridge.stopAutoRun.mockRejectedValueOnce(new Error("stop failed"));
  await h.release();
  expect(h.setError).toHaveBeenCalledExactlyOnceWith("stop failed");
  expect(h.result.current.autoRunState).toEqual(h.running);
  await h.stop();
  expect(bridge.stopAutoRun).toHaveBeenCalledTimes(2);
  expect(h.result.current.autoRunState).toEqual(h.stopped);
});

it.each([
  ["zh-CN", "正在停止…"],
  ["en", "Stopping…"]
] as const)("keeps both %s controls local while Stop awaits the start receipt", async (language, label) => {
  const h = await prepare("start");
  await h.stop();
  const { FloatingAutoRunControl } = await import("../renderer/run/FloatingAutoRunControl");
  const t = createTranslator(language);
  const view = render(
    <FloatingAutoRunControl
      {...h.result.current}
      affectedTasks={[]}
      diagnostics={[]}
      projectDiagnostics={[]}
      dirtyPromptCount={0}
      dirtyPromptRefs={[]}
      refreshedPromptCount={0}
      refreshConcurrency={null}
      autoRunPreflightExecutorHint={null}
      handleRevealPathInFinder={vi.fn()}
      refreshPackageFiles={vi.fn()}
      onOpenFileSyncRef={vi.fn()}
      selectedBlockPresent={false}
      selectedProject={project}
      selectedTaskPanelId={null}
      selectedCanvasId={context.canvasId}
      controlRef={null}
      style={{}}
      t={t}
    />
  );
  expect(view.getByTestId("auto-run-control-phase").textContent).toBe(label);
  expect(view.getByTestId("auto-run-mini-status").textContent).toBe(label);
  for (const button of view.getAllByRole("button", { name: t("stop") }))
    expect(button.hasAttribute("disabled")).toBe(true);
  view.unmount();
  await h.release();
  expect(bridge.stopAutoRun).toHaveBeenCalledOnce();
});

it("does not let late Stop failure replace a newer terminal event with the old running state", async () => {
  const h = await prepare("start");
  await h.stop();
  const receipt = deferred<DesktopAutoRunState>();
  bridge.stopAutoRun.mockReturnValueOnce(receipt.promise);
  await act(async () => h.gate.resolve());
  await h.stop();
  expect(bridge.stopAutoRun).toHaveBeenCalledOnce();
  h.emit(h.stopped);
  await act(async () => {
    receipt.reject(new Error("late stop failure"));
    await h.pending;
  });
  expect(h.result.current.autoRunState).toEqual(h.stopped);
  expect(h.setError).toHaveBeenCalledExactlyOnceWith("late stop failure");
});

it.each(["pausing", "paused", "manual"] as const)("stops a retained %s owner", async (phase) => {
  const h = await prepare("start");
  await h.stop();
  bridge.getAutoRunState.mockResolvedValue({ ...h.running, phase });
  await h.release();
  expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(
    h.running.runId,
    h.running.statePath,
    cancelledStart(h.running)
  );
  expect(h.result.current.autoRunState).toEqual(h.stopped);
});

it("reports a failed lookup without sending an unverified Stop", async () => {
  const h = await prepare("start");
  await h.stop();
  bridge.getAutoRunState.mockRejectedValueOnce(new Error("lookup failed"));
  await h.release();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(h.setError).toHaveBeenCalledExactlyOnceWith("lookup failed");
  expect(h.publish).not.toHaveBeenCalled();
});

it("does not publish another run's Stop receipt", async () => {
  const h = await prepare("start");
  await h.stop();
  bridge.stopAutoRun.mockResolvedValueOnce({ ...h.stopped, statePath: "/other/state.json" });
  await h.release();
  expect(bridge.stopAutoRun).toHaveBeenCalledOnce();
  expect(h.setError).toHaveBeenCalledExactlyOnceWith("auto_run_scope_mismatch");
  expect(h.publish).not.toHaveBeenCalled();
});

it.each([true, false])("matches a terminal event to the original session (%s)", async (matches) => {
  const h = await prepare("start");
  await h.stop();
  h.emit({ ...h.stopped, runSessionId: matches ? h.running.runSessionId : "other" });
  await h.release();
  expect(bridge.stopAutoRun).toHaveBeenCalledTimes(matches ? 0 : 1);
  expect(h.result.current.autoRunState).toEqual(h.stopped);
  expect(h.setError).not.toHaveBeenCalled();
});

it.each([
  "completed",
  "stopped",
  "failed",
  "blocked"
] as const)("keeps %s received before the normal start reply", async (phase) => {
  const h = await prepare("start", "local");
  const terminal = { ...h.running, phase };
  h.emit(terminal);
  expect(h.result.current.autoRunState).toEqual(terminal);
  const publications = h.publish.mock.calls.length;
  await h.release();
  expect(h.result.current.autoRunState).toEqual(terminal);
  expect(h.publish).toHaveBeenCalledTimes(publications);
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
});

it.each([
  { runId: "other" },
  { runSessionId: "other" },
  { scope: sibling },
  { statePath: "other" },
  { eventLogPath: "other" }
])("does not suppress a start for another owner %o", async (patch) => {
  const h = await prepare("start", "local");
  h.emit({ ...h.stopped, ...patch });
  await h.release();
  expect(h.result.current.autoRunState).toEqual(h.running);
});

it("publishes an ordinary start followed by a stop event", async () => {
  const h = await prepare("start", "local");
  await h.release();
  expect(h.result.current.autoRunState).toEqual(h.running);
  h.emit(h.stopped);
  expect(h.result.current.autoRunState).toEqual(h.stopped);
});

it("discards an ordinary start after leaving and returning", async () => {
  const h = await prepare("start", "local");
  h.rerender({ ...context, canvasId: "other" });
  h.rerender(context);
  h.publish.mockClear();
  await h.release();
  expect(h.publish).not.toHaveBeenCalled();
});

it("retains the matching terminal event across an unrelated session event", async () => {
  const h = await prepare("start", "local");
  h.emit(h.stopped);
  h.emit({ ...h.running, phase: "failed", runSessionId: "unrelated" });
  await h.release();
  expect(h.result.current.autoRunState).toEqual(h.stopped);
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
});

it.each([
  "manual",
  "paused",
  "pausing"
] as const)("keeps a %s event ahead of the start receipt and accepts subsequent progress", async (phase) => {
  const h = await prepare("start", "local");
  const retained = { ...h.running, phase, updatedAt: "2026-05-23T00:00:01.000Z" };
  h.emit(retained);
  await h.release();
  expect(h.publish.mock.calls).toEqual([[retained]]);
  const resumed = { ...h.running, updatedAt: "2026-05-23T00:00:02.000Z" };
  h.emit(resumed);
  h.emit(retained);
  expect(h.publish.mock.calls).toEqual([[retained], [resumed]]);
  expect(h.result.current.autoRunState).toEqual(resumed);
});

it("does not replay the previous owner when a new run takes over before the reply", async () => {
  const h = await prepare("start", "local");
  const next = autoRunState({
    runId: "next",
    runSessionId: "session-next",
    scope: sibling,
    statePath: "/next/state.json",
    eventLogPath: "/next/events.ndjson"
  });
  h.emit(h.stopped);
  h.emit(next);
  expect(h.result.current.autoRunState).toEqual(next);
  await h.release();
  h.emit(h.stopped);
  expect(h.publish.mock.calls).toEqual([[h.stopped], [next]]);
  bridge.getAutoRunState.mockResolvedValue(next);
  bridge.stopAutoRun.mockResolvedValue({ ...next, phase: "stopped" });
  await h.stop();
  expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(next.runId, next.statePath, identity);
});

it.each([
  { runSessionId: "other" },
  { scope: sibling },
  { statePath: "other" },
  { eventLogPath: "other" }
])("ignores conflicting owner events %o after an accepted run update", async (patch) => {
  const h = await prepare("start", "local");
  const paused = { ...h.running, phase: "paused" as const };
  h.emit(paused);
  h.emit({ ...h.running, ...patch });
  await h.release();
  expect(h.publish.mock.calls).toEqual([[paused]]);
});

it("keeps resumed progress when an earlier pause arrives before the reply", async () => {
  const h = await prepare("start", "local");
  const paused = { ...h.running, phase: "paused" as const };
  const resumed = { ...h.running, stepCount: 1, updatedAt: "2026-05-23T00:00:01.000Z" };
  h.emit(paused);
  h.emit(resumed);
  h.emit(paused);
  await h.release();
  expect(h.publish.mock.calls).toEqual([[paused], [resumed]]);
});

it("stops the successor while the previous start reply is still pending", async () => {
  const h = await prepare("start", "local");
  const next = autoRunState({
    runId: "next",
    runSessionId: "session-next",
    scope: sibling,
    statePath: "/next/state.json",
    eventLogPath: "/next/events.ndjson"
  });
  const stopped = { ...next, phase: "stopped" as const };
  h.emit(h.stopped);
  h.emit(next);
  bridge.getAutoRunState.mockResolvedValue(next);
  bridge.stopAutoRun.mockResolvedValue(stopped);
  await h.stop();
  expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(next.runId, next.statePath, identity);
  await h.release();
  expect(bridge.stopAutoRun).toHaveBeenCalledOnce();
  expect(h.publish.mock.calls).toEqual([[h.stopped], [next], [stopped]]);
});

it("accepts a later explicit stop of a completed owner without reviving it", async () => {
  const h = await prepare("start", "local");
  const completed = { ...h.running, phase: "completed" as const };
  const stopped = { ...h.stopped, updatedAt: "2026-05-23T00:00:01.000Z" };
  h.emit(completed);
  h.emit(stopped, "run_stopped");
  await h.release();
  h.emit(h.running, "run_started");
  expect(h.publish.mock.calls).toEqual([[completed], [stopped]]);
});

it("does not let a same-tick run_started replay erase a pause or prevent resume", async () => {
  const h = await prepare("start", "local");
  const paused = { ...h.running, phase: "paused" as const };
  h.emit(paused);
  h.emit(h.running, "run_started");
  await h.release();
  h.emit(h.running, "run_resumed");
  expect(h.publish.mock.calls).toEqual([[paused], [h.running]]);
});

it("ignores the previous owner's late terminal event after its successor pauses", async () => {
  const h = await prepare("start", "local");
  const next = autoRunState({
    runId: "next",
    runSessionId: "session-next",
    statePath: "/next/state.json",
    eventLogPath: "/next/events.ndjson",
    phase: "paused"
  });
  h.emit(h.stopped);
  h.emit(next);
  await h.release();
  h.emit(h.stopped);
  expect(h.publish.mock.calls).toEqual([[h.stopped], [next]]);
});

it.each([
  { runSessionId: "other" },
  { scope: sibling },
  { statePath: "/other/state.json" },
  { eventLogPath: "/other/events.ndjson" },
  { canvasId: "other" }
])("retains the confirmed terminal owner behind a conflicting first event %o", async (patch) => {
  const h = await prepare("start", "local");
  h.emit({ ...h.stopped, phase: "failed", ...patch }, "run_failed");
  h.emit(h.stopped, "run_stopped");
  h.emit(h.stopped, "run_stopped");
  await h.release();
  expect(h.result.current.autoRunState).toEqual(h.stopped);
  expect(h.publish.mock.calls.filter(([state]) => state.phase === "stopped")).toEqual([
    [h.stopped]
  ]);
  expect(h.publish).not.toHaveBeenCalledWith(h.running);
});

it.each([
  "manual",
  "paused",
  "pausing"
] as const)("keeps a matching %s update even if another session emits first", async (phase) => {
  const h = await prepare("start", "local");
  const update = { ...h.running, phase };
  h.emit({ ...h.stopped, phase: "failed", runSessionId: "other" }, "run_failed");
  h.emit(update);
  await h.release();
  expect(h.result.current.autoRunState).toEqual(update);
  expect(h.publish).not.toHaveBeenCalledWith(h.running);
});

it("does not stop an owner whose terminal event followed a conflicting event", async () => {
  const h = await prepare("start", "local");
  h.emit({ ...h.stopped, phase: "failed", runSessionId: "other" }, "run_failed");
  h.emit(h.stopped, "run_stopped");
  await h.stop();
  await h.release();
  expect(h.result.current.autoRunState).toEqual(h.stopped);
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
});

it("does not replay a newly confirmed candidate over a successor", async () => {
  const h = await prepare("start", "local");
  const next = autoRunState({
    runId: "successor",
    runSessionId: "session-next",
    statePath: "/next/state.json",
    eventLogPath: "/next/events.ndjson"
  });
  h.emit({ ...h.stopped, phase: "failed", runSessionId: "other" }, "run_failed");
  h.emit(h.stopped, "run_stopped");
  h.emit(next, "run_started");
  const publications = h.publish.mock.calls.length;
  await h.release();
  expect(h.result.current.autoRunState).toEqual(next);
  expect(h.publish).toHaveBeenCalledTimes(publications);
});

it("clears provisional events after a rejected start", async () => {
  const h = await prepare("start", "local");
  h.emit({ ...h.stopped, phase: "failed", runSessionId: "other" }, "run_failed");
  h.emit(h.stopped, "run_stopped");
  await h.release("start failed");
  expect(h.setError).toHaveBeenCalledExactlyOnceWith("start failed");
  bridge.startAutoRun.mockResolvedValue(h.running);
  await act(() => h.result.current.startAutoRunWithScope(target));
  expect(h.result.current.autoRunState).toEqual(h.running);
});

it.each([
  "pause",
  "resume",
  "stop"
] as const)("ignores a superseded %s lookup when another run takes over", async (command) => {
  const h = await prepare("start", "local");
  await h.release();
  const current = command === "resume" ? { ...h.running, phase: "paused" as const } : h.running;
  if (command === "resume") h.emit(current);
  const lookup = deferred<DesktopAutoRunState>();
  bridge.getAutoRunState.mockReturnValueOnce(lookup.promise);
  let pending!: Promise<void>;
  await act(async () => {
    pending =
      command === "stop"
        ? h.result.current.stopAutoRunClick()
        : h.result.current.handleAutoRunClick();
  });
  h.emit(h.stopped);
  const next = autoRunState({ runId: "next", runSessionId: "next", statePath: "/next/state.json" });
  h.emit(next, "run_started");
  await act(async () => {
    lookup.resolve(current);
    await pending;
  });
  expect(bridge.pauseAutoRun).not.toHaveBeenCalled();
  expect(bridge.resumeAutoRun).not.toHaveBeenCalled();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(h.result.current.autoRunState).toEqual(next);
  expect(h.setError).not.toHaveBeenCalled();
});

it.each([
  "pause",
  "resume",
  "stop"
] as const)("does not publish a delayed %s rejection in the next run", async (command) => {
  const h = await prepare("start", "local");
  await h.release();
  if (command === "resume") {
    const paused = { ...h.running, phase: "paused" as const };
    h.emit(paused);
    bridge.getAutoRunState.mockResolvedValue(paused);
  }
  const reply = deferred<DesktopAutoRunState>();
  const control = bridge[`${command}AutoRun`];
  control.mockReturnValueOnce(reply.promise);
  let pending!: Promise<void>;
  await act(async () => {
    pending =
      command === "stop"
        ? h.result.current.stopAutoRunClick()
        : h.result.current.handleAutoRunClick();
  });
  expect(control).toHaveBeenCalledOnce();
  h.emit(h.stopped);
  const next = autoRunState({ runId: "next", runSessionId: "next", statePath: "/next/state.json" });
  h.emit(next, "run_started");
  await act(async () => {
    reply.reject(new Error("obsolete"));
    await pending;
  });
  expect(h.setError).not.toHaveBeenCalled();
  expect(h.result.current.autoRunState).toEqual(next);
});

it("does not replay a resume reply over same-tick progress and stop", async () => {
  const h = await prepare("start", "local");
  await h.release();
  const paused = { ...h.running, phase: "paused" as const };
  h.emit(paused);
  bridge.getAutoRunState.mockResolvedValue(paused);
  const reply = deferred<DesktopAutoRunState>();
  bridge.resumeAutoRun.mockReturnValueOnce(reply.promise);
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.result.current.handleAutoRunClick();
  });
  h.emit(h.running, "run_resumed");
  h.emit(h.stopped, "run_stopped");
  const count = h.publish.mock.calls.length;
  await act(async () => {
    reply.resolve(h.running);
    await pending;
  });
  expect(h.publish).toHaveBeenCalledTimes(count);
  expect(h.result.current.autoRunState).toEqual(h.stopped);
});

it.each([
  ["event", "reject"],
  ["summary", "reject"],
  ["summary", "resolve"]
] as const)("keeps the successor after a %s takeover and a delayed start %s", async (source, mode) => {
  const h = await prepare("start", "local");
  const next = autoRunState({
    runId: "next",
    runSessionId: "session-next",
    startedAt: "2026-05-23T00:00:02.000Z",
    updatedAt: "2026-05-23T00:00:02.000Z",
    statePath: "/next/state.json",
    eventLogPath: "/next/events.ndjson"
  });
  if (source === "event") {
    h.emit(h.stopped, "run_stopped");
    h.emit(next, "run_started");
  } else {
    act(() => h.result.current.setAutoRunState(next));
  }
  expect(h.result.current.autoRunState).toEqual(next);
  const before = h.publish.mock.calls.length;
  await h.release(mode === "reject" ? "obsolete startup" : undefined);
  expect(h.result.current.autoRunState).toEqual(next);
  expect(h.publish).toHaveBeenCalledTimes(before);
  expect(h.setError).not.toHaveBeenCalled();
  bridge.getAutoRunState.mockResolvedValue(next);
  bridge.stopAutoRun.mockResolvedValue({ ...next, phase: "stopped" });
  await h.stop();
  expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(next.runId, next.statePath, identity);
});

it.each([
  "pausing",
  "paused",
  "manual"
] as const)("keeps Stop valid while the same owner enters %s during lookup", async (phase) => {
  const h = await prepare("start", "local");
  await h.release();
  const gate = deferred<DesktopAutoRunState>();
  bridge.getAutoRunState.mockReturnValueOnce(gate.promise);
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.result.current.stopAutoRunClick();
  });
  const retained = { ...h.running, phase };
  h.emit(retained);
  await act(async () => {
    gate.resolve(retained);
    await pending;
  });
  expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(
    h.running.runId,
    h.running.statePath,
    identity
  );
  expect(h.result.current.autoRunState).toEqual(h.stopped);
  expect(h.setError).not.toHaveBeenCalled();
});

it.each([
  "lookup",
  "dispatch"
] as const)("reports a current Stop %s rejection after pausing", async (stage) => {
  const h = await prepare("start", "local");
  await h.release();
  const gate = deferred<DesktopAutoRunState>();
  const method = stage === "lookup" ? bridge.getAutoRunState : bridge.stopAutoRun;
  method.mockReturnValueOnce(gate.promise);
  let pending!: Promise<void>;
  await act(async () => {
    pending = h.result.current.stopAutoRunClick();
  });
  h.emit({ ...h.running, phase: "paused" });
  await act(async () => {
    gate.reject(new Error("still active"));
    await pending;
  });
  expect(h.setError).toHaveBeenCalledExactlyOnceWith("still active");
  expect(h.result.current.autoRunState?.phase).toBe("paused");
  await h.stop();
  expect(h.result.current.autoRunState).toEqual(h.stopped);
});

it("coalesces repeated ordinary Stop while the same owner is stopping", async () => {
  const h = await prepare("start", "local");
  await h.release();
  const gate = deferred<DesktopAutoRunState>();
  bridge.stopAutoRun.mockReturnValueOnce(gate.promise);
  let first!: Promise<void>;
  let second!: Promise<void>;
  await act(async () => {
    first = h.result.current.stopAutoRunClick();
  });
  await act(async () => {
    second = h.result.current.stopAutoRunClick();
  });
  await act(async () => {
    gate.resolve(h.stopped);
    await Promise.all([first, second]);
  });
  expect(bridge.stopAutoRun).toHaveBeenCalledOnce();
  expect(h.result.current.autoRunState).toEqual(h.stopped);
});

it("permits an explicit Stop for a completed owner", async () => {
  const h = await prepare("start", "local");
  await h.release();
  const completed = { ...h.running, phase: "completed" as const };
  h.emit(completed);
  bridge.getAutoRunState.mockResolvedValue(completed);
  await h.stop();
  expect(bridge.stopAutoRun).toHaveBeenCalledOnce();
  expect(h.result.current.autoRunState).toEqual(h.stopped);
});

function successorRun(tied = false) {
  return autoRunState({
    runId: "next",
    runSessionId: "session-next",
    ...(tied
      ? {}
      : { startedAt: "2026-05-23T00:00:02.000Z", updatedAt: "2026-05-23T00:00:02.000Z" }),
    statePath: "/next/state.json",
    eventLogPath: "/next/events.ndjson"
  });
}

const conflictingOwners = [
  { runSessionId: "other" },
  { scope: sibling },
  { statePath: "/other/state.json" },
  { eventLogPath: "/other/events.ndjson" }
];
it.each(
  conflictingOwners.flatMap((patch) => [
    { patch, reverse: false, tied: false },
    { patch, reverse: true, tied: false },
    { patch, reverse: false, tied: true },
    { patch, reverse: true, tied: true }
  ])
)("keeps a new run after a conflicting provisional start %o", async ({ patch, reverse, tied }) => {
  const h = await prepare("start", "local");
  if (reverse) h.emit(h.stopped, "run_stopped");
  h.emit({ ...h.running, ...patch }, "run_started");
  if (!reverse) h.emit(h.stopped, "run_stopped");
  const next = successorRun(tied);
  h.emit(next, "run_started");
  expect(h.result.current.autoRunState).toEqual(next);
  const count = h.publish.mock.calls.length;
  await h.release();
  expect(h.publish).toHaveBeenCalledTimes(count);
  expect(h.result.current.autoRunState).toEqual(next);
});

it.each(
  conflictingOwners
)("reconciles a terminal candidate after an equivalent summary refresh %o", async (patch) => {
  const h = await prepare("start", "local");
  h.emit({ ...h.stopped, phase: "failed", ...patch }, "run_failed");
  h.emit(h.stopped, "run_stopped");
  const current = h.result.current.autoRunState;
  if (!current) throw new Error("Missing provisional owner");
  act(() => h.result.current.setAutoRunState(structuredClone(current)));
  await h.release();
  expect(h.result.current.autoRunState).toEqual(h.stopped);
  expect(h.publish).not.toHaveBeenCalledWith(h.running);
});

it.each([
  "resolve",
  "reject"
] as const)("retires the pending start on summary takeover before Stop and %s", async (mode) => {
  const h = await prepare("start", "local");
  h.emit(h.stopped, "run_stopped");
  const next = successorRun();
  act(() => h.result.current.setAutoRunState(next));
  bridge.getAutoRunState.mockResolvedValue(next);
  const stopped = { ...next, phase: "stopped" as const };
  bridge.stopAutoRun.mockResolvedValue(stopped);
  await h.stop();
  expect(bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(next.runId, next.statePath, identity);
  await h.release(mode === "reject" ? "superseded" : undefined);
  expect(bridge.stopAutoRun).toHaveBeenCalledOnce();
  expect(h.result.current.autoRunState).toEqual(stopped);
  expect(h.setError).not.toHaveBeenCalled();
});

it("does not treat a conflicting terminal as proof of handoff after a live candidate", async () => {
  const h = await prepare("start", "local");
  h.emit({ ...h.stopped, phase: "failed", runSessionId: "other" }, "run_failed");
  h.emit(h.running, "run_started");
  const unrelated = {
    ...successorRun(),
    startedAt: h.running.startedAt,
    updatedAt: h.running.updatedAt
  };
  h.emit(unrelated);
  await h.release();
  expect(h.publish).not.toHaveBeenCalledWith(unrelated);
  expect(h.result.current.autoRunState).toEqual(h.running);
});

it("ignores a retired same-tick start after pause and accepts a third owner", async () => {
  const h = await prepare("start", "local");
  h.emit(h.stopped, "run_stopped");
  const next = successorRun(true);
  h.emit(next, "run_started");
  await h.release();
  const paused = { ...next, phase: "paused" as const };
  h.emit(paused);
  const count = h.publish.mock.calls.length;
  h.emit(h.running, "run_started");
  expect(h.result.current.autoRunState).toEqual(paused);
  expect(h.publish).toHaveBeenCalledTimes(count);
  h.emit({ ...next, phase: "stopped" }, "run_stopped");
  const third = autoRunState({
    runId: "third",
    runSessionId: "session-third",
    statePath: "/third/state.json",
    eventLogPath: "/third/events.ndjson"
  });
  h.emit(third, "run_started");
  expect(h.result.current.autoRunState).toEqual(third);
});
