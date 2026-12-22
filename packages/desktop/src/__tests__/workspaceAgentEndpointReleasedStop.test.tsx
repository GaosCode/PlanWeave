import { act, cleanup, renderHook } from "@testing-library/react";
import { readFile, writeFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";
import { useState } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { builtinEnvironments } from "vitest/runtime";
import type { IpcMainInvokeEvent } from "electron";
import {
  claimBlock,
  createRemoteBlockRuntimePort,
  getAutoRunState,
  getGraphViewModel,
  getProjectOverview,
  pauseAutoRun,
  previewClaimNext,
  resumeAutoRun,
  startAutoRun,
  stopAutoRun,
  submitBlockResult,
  subscribeAutoRunEvents,
  type DesktopAutoRunEvent,
  type DesktopAutoRunState,
  type DesktopBridgeApi
} from "@planweave-ai/runtime";
import { autoRunCommand, projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import {
  basicManifest,
  createTestWorkspace,
  writeReport
} from "../../../runtime/src/__tests__/promptTestHelpers";
import {
  activeIdentity,
  claimIdentity
} from "../../../runtime/src/__tests__/remoteBlockTestHelpers";
import { runtimeBridgeAutoRunHandlers as handlers } from "../main/runtimeBridgeAutoRunHandlers";
import { invokeWorkspaceCommand } from "../main/runtimeBridgeWorkspaceWrite";
import { agentEndpointPreferenceKey } from "../renderer/collaboration/agentEndpointPreferences";
import { useAutoRunControl } from "../renderer/hooks/useAutoRunControl";
import { useWorkspaceAgentEndpointRun } from "../renderer/hooks/useWorkspaceAgentEndpointRun";
import { defaultAutoRunControlArgs } from "./helpers/autoRunControlHarness";
import { deferred } from "./helpers/desktopProjectFixtures";

const bridge = vi.hoisted(() => ({
  getLatestAutoRunRetrospective: vi.fn(async () => null),
  getAutoRunRetrospective: vi.fn(async () => null),
  onAutoRunChanged: vi.fn<DesktopBridgeApi["onAutoRunChanged"]>(() => () => undefined),
  getAutoRunState: vi.fn<DesktopBridgeApi["getAutoRunState"]>(),
  startAutoRun: vi.fn<DesktopBridgeApi["startAutoRun"]>(),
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
const peer = { kind: "block", blockRef: "T-001#B-002" } as const;
const canvasId = "default";
const event = { sender: {} } as IpcMainInvokeEvent;

async function fullCanvas() {
  vi.stubEnv("PLANWEAVE_HOME", undefined);
  vi.stubEnv("PLANWEAVE_DESKTOP_SETTINGS_FILE", undefined);
  const manifest = basicManifest({ parallel: true, maxConcurrent: 1, includeSecondTask: true });
  manifest.executors = {
    "qa-local": { adapter: "manual" },
    occupant: {
      adapter: "agent",
      agent: "test-agent",
      runner: { transport: "acp", profileId: "test-acp" }
    }
  };
  manifest.execution.defaultExecutor = "qa-local";
  const [a, b] = manifest.nodes;
  if (a.type !== "task" || b.type !== "task") throw Error("Expected both test tasks");
  a.executor = "qa-local";
  a.blocks = [
    a.blocks[0],
    { ...a.blocks[0], id: "B-002", prompt: "nodes/T-001/blocks/B-002.prompt.md" }
  ];
  b.blocks = [{ ...b.blocks[0], executor: "occupant" }];
  const { root } = await createTestWorkspace(manifest, { trustPackageExecutors: false });
  await claimBlock({ projectRoot: root, ref: peer.blockRef });
  await submitBlockResult({
    projectRoot: root,
    ref: peer.blockRef,
    reportPath: await writeReport(root, "done.md")
  });
  const port = createRemoteBlockRuntimePort({ projectRoot: root });
  const ref = "T-002#B-001";
  const active = activeIdentity(await port.inspect({ ref }));
  await port.claim({ ref, ...claimIdentity(active) });
  await port.activate({ ref, ...active });
  expect(await previewClaimNext(root, canvasId, target, { parallel: true })).toMatchObject({
    reason: "at_capacity",
    refs: [ref]
  });
  const selectedProject = await getProjectOverview(root);
  const graph = await getGraphViewModel(root);
  expect(
    graph.tasks
      .find((item) => item.taskId === "T-001")
      ?.blocks.find((item) => item.ref === peer.blockRef)?.status
  ).toBe("completed");
  return { selectedProject, graph };
}

const agent = { executorName: "qa-local", displayName: "QA", capabilities: [], locationName: "" };
for (const timing of ["before-get", "before-write", "before-execute"] as const) {
  it.each([
    "early",
    "late",
    "missing"
  ] as const)(`preserves the zero-step result at ${timing} with a %s terminal event`, async (delivery) => {
    const { selectedProject, graph } = await fullCanvas();
    const history: string[] = [];
    const setError = vi.fn((message: string | null) => {
      history.push(`error:${message}`);
    });
    const receipt = deferred<DesktopAutoRunState>();
    const resume = deferred<void>();
    const result = deferred<DesktopAutoRunEvent>();
    const terminal = async () => {
      const done = await result.promise;
      await setImmediate();
      await expect(getAutoRunState(done.runId)).rejects.toThrow("does not exist");
      return done;
    };
    const publish = (update: DesktopAutoRunEvent) => {
      const listener = bridge.onAutoRunChanged.mock.calls.at(-1)?.[0];
      if (!listener) throw Error("No listener");
      history.push(`delivered:${update.phase}`);
      listener(update);
    };
    const unsubscribe = subscribeAutoRunEvents((update) => {
      if (update.projectRoot !== selectedProject.rootPath) return;
      history.push(`broadcast:${update.phase}`);
      if (update.phase === "completed") {
        result.resolve(update);
        if (delivery === "early") publish(update);
      }
    });
    const actualStop = vi.fn(handlers.stopAutoRun);
    bridge.startAutoRun.mockImplementation(async (...args) => {
      history.push("start");
      const state = await invokeWorkspaceCommand("startAutoRun", event, args, () =>
        handlers.startAutoRun(event, ...args)
      );
      receipt.resolve(state);
      await resume.promise;
      history.push("receipt");
      return state;
    });
    bridge.getAutoRunState.mockImplementation(async (...args) => {
      if (timing === "before-get") await terminal();
      history.push("get");
      const current = await invokeWorkspaceCommand("getAutoRunState", event, args, () =>
        handlers.getAutoRunState(event, ...args)
      );
      history.push(`read:${current.phase}`);
      return current;
    });
    bridge.stopAutoRun.mockImplementation(async (...args) => {
      if (timing === "before-write") await terminal();
      history.push("write");
      return invokeWorkspaceCommand("stopAutoRun", event, args, async () => {
        if (timing === "before-execute") await terminal();
        history.push("execute");
        return actualStop(event, ...args);
      });
    });
    const hook = renderHook(() => {
      const [state, setState] = useState<DesktopAutoRunState | null>(null);
      const key = (scope: typeof target | typeof peer) =>
        agentEndpointPreferenceKey({ projectRoot: selectedProject.rootPath, canvasId, scope });
      const canvasLocator = {
        kind: "local",
        projectId: selectedProject.projectId,
        canvasId
      } as const;
      const start = useWorkspaceAgentEndpointRun({
        activeProjectId: null,
        canvasLocator,
        agentEndpoints: [
          {
            ...agent,
            id: "local:qa-local",
            source: "local",
            localExecutorName: "qa-local",
            available: true,
            unavailableReason: null
          },
          {
            ...agent,
            id: "remote:peer",
            source: "remote",
            remoteEndpointId: "peer",
            agentId: "qa-local",
            available: false,
            unavailableReason: "host_offline"
          }
        ],
        collaborationController: null,
        graph,
        preferences: {
          [key(target)]: { kind: "local", executorName: "qa-local" },
          [key(peer)]: { kind: "remote", remoteEndpointId: "peer" }
        },
        selectedProject,
        selectedCanvasId: canvasId,
        runtimeAvailability: { kind: "not_applicable" },
        setError,
        api: null,
        workspaceExecutionApi: null
      });
      return useAutoRunControl(
        defaultAutoRunControlArgs({
          selectedProject,
          selectedCanvasId: canvasId,
          canvasLocator,
          autoRunState: state,
          setAutoRunState: setState,
          setError,
          startAutoRunScope: start,
          stopAutoRunScope: start.stop,
          endpointScopeCancellation: start.cancellation
        })
      );
    });
    try {
      await act(async () => undefined);
      await act(async () => {
        const pending = hook.result.current.startAutoRunWithScope(target);
        const started = await Promise.race([
          receipt.promise,
          pending.then(() => {
            throw Error(`Start not admitted: ${JSON.stringify(history)}`);
          })
        ]);
        expect(bridge.startAutoRun).toHaveBeenCalledOnce();
        expect(started.phase).toBe("running");
        history.push("clickStop");
        await hook.result.current.stopAutoRunClick();
        await hook.result.current.stopAutoRunClick();
        history.push("stopReturned");
        resume.resolve();
        await pending;
      });
      const done = await terminal();
      const observed = hook.result.current.autoRunState?.phase ?? null;
      if (delivery === "late") await act(async () => publish(done));
      const disk = JSON.parse(await readFile(done.state.statePath, "utf8"));
      const events = await readFile(done.state.eventLogPath, "utf8");
      expect(history).toContain("broadcast:completed");
      expect(bridge.getAutoRunState).toHaveBeenCalledOnce();
      expect(bridge.stopAutoRun).toHaveBeenCalledTimes(timing === "before-get" ? 0 : 1);
      expect(actualStop).toHaveBeenCalledTimes(timing === "before-get" ? 0 : 1);
      if (timing !== "before-get") expect(history).toContain("read:running");
      expect(disk).toMatchObject({
        runId: done.runId,
        stepCount: 0,
        phase: "completed",
        scope: target
      });
      expect(events).not.toContain("run_stopped");
      expect(bridge.startAutoRun).toHaveBeenCalledOnce();
      expect(hook.result.current.endpointScopeRunPhase).toBeNull();
      expect(setError).not.toHaveBeenCalled();
      expect(observed).toBe("completed");
      expect(hook.result.current.autoRunState).toMatchObject({
        phase: "completed",
        runId: done.runId,
        scope: target
      });
    } finally {
      resume.resolve();
      unsubscribe();
    }
  });
}

async function completedRun() {
  const { selectedProject } = await fullCanvas();
  const identity = projectInstanceIdentity(selectedProject);
  const result = deferred<DesktopAutoRunState>();
  const unsubscribe = subscribeAutoRunEvents((update) => {
    if (update.projectRoot === identity.rootPath && update.phase === "completed")
      result.resolve(update.state);
  });
  try {
    const receipt = await startAutoRun(identity.rootPath, canvasId, target, 1, {
      tmuxEnabled: false
    });
    const done = await result.promise;
    await setImmediate();
    expect(done.runId).toBe(receipt.runId);
    const { runId, runSessionId, scope, statePath, eventLogPath } = receipt;
    await expect(getAutoRunState(runId)).rejects.toThrow("does not exist");
    const request = {
      ...identity,
      cancelledStart: { canvasId, scope, runSessionId, statePath, eventLogPath }
    };
    const read = async (owner = request, id = runId) => handlers.getAutoRunState(event, id, owner);
    const stop = async (owner = request, id = runId, path = statePath) => {
      const args: Parameters<DesktopBridgeApi["stopAutoRun"]> = [id, path, owner];
      return invokeWorkspaceCommand("stopAutoRun", event, args, () =>
        handlers.stopAutoRun(event, ...args)
      );
    };
    return { request, done, read, stop };
  } finally {
    unsubscribe();
  }
}

it.each([
  "running",
  "pausing",
  "paused",
  "manual",
  "idle"
] as const)("does not treat persisted %s or its recovered phase as terminal", async (phase) => {
  const { read, stop, done } = await completedRun();
  const raw = JSON.stringify({ ...done, phase, explanation: { ...done.explanation, phase } });
  await writeFile(done.statePath, raw);
  await expect(read()).rejects.toThrow("no confirmed terminal state");
  await expect(stop()).rejects.toThrow("no confirmed terminal state");
  expect(await readFile(done.statePath, "utf8")).toBe(raw);
});

it.each([
  "blocked",
  "failed",
  "stopped"
] as const)("preserves persisted %s and its error on repeated cancellation", async (phase) => {
  const { read, stop, done } = await completedRun();
  const error = phase === "stopped" ? null : "execution error";
  const raw = JSON.stringify({
    ...done,
    phase,
    error,
    explanation: { ...done.explanation, phase, error }
  });
  await writeFile(done.statePath, raw);
  await expect(read()).resolves.toMatchObject({ phase, error });
  await expect(stop()).resolves.toMatchObject({ phase, error });
  await expect(stop()).resolves.toMatchObject({ phase, error });
  expect(await readFile(done.statePath, "utf8")).toBe(raw);
  expect(await readFile(done.eventLogPath, "utf8")).not.toContain("run_stopped");
});

it.each([
  { runId: "DESKTOP-RUN-9999" },
  { runSessionId: "other" },
  { runSessionId: undefined },
  { projectRoot: "other" },
  { canvasId: "other" },
  { canvasId: undefined },
  { scope: peer },
  { statePath: "other" },
  { statePath: undefined },
  { eventLogPath: "other" },
  { eventLogPath: undefined }
])("rejects inconsistent original fields %j despite path normalization", async (patch) => {
  const { read, stop, done } = await completedRun();
  const raw = JSON.stringify({ ...done, ...patch });
  await writeFile(done.statePath, raw);
  await expect(read()).rejects.toThrow("auto_run_scope_mismatch");
  await expect(stop()).rejects.toThrow("auto_run_scope_mismatch");
  expect(await readFile(done.statePath, "utf8")).toBe(raw);
});

it("keeps ordinary controls memory-only and rejects lost, broken or replaced authority", async () => {
  const { read, stop, request, done } = await completedRun();
  const { runId, statePath } = done;
  await expect(handlers.getAutoRunState(event, runId, undefined)).rejects.toThrow("does not exist");
  for (const control of [pauseAutoRun, resumeAutoRun, stopAutoRun]) {
    await expect(control(runId, statePath)).rejects.toThrow("does not exist");
  }
  for (const action of [read, stop]) {
    await expect(action(request, "DESKTOP-RUN-9999")).rejects.toThrow("does not exist");
    await expect(action(request, `../${runId}`)).rejects.toThrow("auto_run_scope_mismatch");
    await expect(action({ ...request, createdAt: "2000-01-01T00:00:00.000Z" })).rejects.toThrow();
    for (const patch of [
      { scope: peer },
      { runSessionId: null },
      { statePath: "other" },
      { eventLogPath: "other" }
    ]) {
      await expect(
        action({ ...request, cancelledStart: { ...request.cancelledStart, ...patch } })
      ).rejects.toThrow("auto_run_scope_mismatch");
    }
  }
  await expect(stop(request, runId, `${statePath}.other`)).rejects.toThrow(
    "auto_run_scope_mismatch"
  );
  const original = await readFile(statePath, "utf8");
  for (const content of ["{", "{}"]) {
    await writeFile(statePath, content);
    await expect(read()).rejects.toThrow(/not (a )?valid/);
    await expect(stop()).rejects.toThrow(/not (a )?valid/);
    expect(await readFile(statePath, "utf8")).toBe(content);
  }
  await writeFile(statePath, original);
  await expect(read()).resolves.toMatchObject({ phase: "completed", runId });
  await expect(stop()).resolves.toMatchObject({ phase: "completed", runId });
});

it("stops a retained manual owner once and rejects damaged cancellation authority", async () => {
  vi.stubEnv("PLANWEAVE_HOME", undefined);
  vi.stubEnv("PLANWEAVE_DESKTOP_SETTINGS_FILE", undefined);
  const manifest = basicManifest();
  manifest.executors = { "qa-local": { adapter: "manual" } };
  manifest.execution.defaultExecutor = "qa-local";
  const { root } = await createTestWorkspace(manifest, { trustPackageExecutors: false });
  const identity = projectInstanceIdentity(await getProjectOverview(root));
  const waiting = deferred<DesktopAutoRunState>();
  const unsubscribe = subscribeAutoRunEvents((update) => {
    if (update.projectRoot === root && update.phase === "manual") waiting.resolve(update.state);
  });
  try {
    const { runId, runSessionId, scope, statePath, eventLogPath } = await startAutoRun(
      root,
      canvasId,
      target,
      1,
      { tmuxEnabled: false }
    );
    const manual = await waiting.promise;
    const request = {
      ...identity,
      cancelledStart: { canvasId, scope, runSessionId, statePath, eventLogPath }
    };
    const stop = async () => {
      const args: Parameters<DesktopBridgeApi["stopAutoRun"]> = [runId, statePath, request];
      return invokeWorkspaceCommand("stopAutoRun", event, args, () =>
        handlers.stopAutoRun(event, ...args)
      );
    };
    await expect(handlers.getAutoRunState(event, runId, request)).resolves.toMatchObject({
      phase: "manual"
    });
    await expect(
      handlers.getAutoRunState(event, runId, {
        ...request,
        cancelledStart: { ...request.cancelledStart, scope: peer }
      })
    ).rejects.toThrow("auto_run_scope_mismatch");
    const original = await readFile(statePath, "utf8");
    const args: Parameters<DesktopBridgeApi["stopAutoRun"]> = [
      runId,
      statePath,
      { ...identity, command: { ...autoRunCommand(manual), runSessionId: "other" } }
    ];
    await expect(
      invokeWorkspaceCommand("stopAutoRun", event, args, () => handlers.stopAutoRun(event, ...args))
    ).rejects.toThrow("auto_run_scope_mismatch");
    expect(await readFile(statePath, "utf8")).toBe(original);
    const broken = JSON.stringify({ ...manual, eventLogPath: undefined });
    await writeFile(statePath, broken);
    await expect(stop()).rejects.toThrow("auto_run_scope_mismatch");
    expect(await readFile(statePath, "utf8")).toBe(broken);
    await writeFile(statePath, original);
    await expect(stop()).resolves.toMatchObject({ runId, phase: "stopped" });
    await expect(stop()).resolves.toMatchObject({ runId, phase: "stopped" });
    expect((await readFile(eventLogPath, "utf8")).match(/"type":"run_stopped"/g)).toHaveLength(1);
  } finally {
    unsubscribe();
  }
});
