import { act, renderHook } from "@testing-library/react";
import type {
  DesktopBridgeApi,
  DesktopLatestAutoRunSummary,
  DesktopAutoRunState
} from "@planweave-ai/runtime";
import { useSyncExternalStore } from "react";
import { expect, vi } from "vitest";
import { createDesktopBridgeMock } from "../desktopBridgeMock";
import { deferred, project, projectSnapshot } from "./desktopProjectFixtures";
import { autoRunEvent, defaultAutoRunControlArgs, autoRunState } from "./autoRunControlHarness";
import { createTranslator } from "../../renderer/i18n";

export async function sessionHarness() {
  const bridge = createDesktopBridgeMock({
    listProjects: vi.fn().mockResolvedValue([]),
    getDesktopProjectSnapshot: vi.fn().mockResolvedValue(projectSnapshot()),
    getLatestAutoRunSummaryWithDiagnostics: vi.fn<
      DesktopBridgeApi["getLatestAutoRunSummaryWithDiagnostics"]
    >(async (ref) => ({
      state: autoRunState({
        projectRoot: ref.projectRoot,
        canvasId: ref.canvasId ?? null,
        runId: `RUN-${ref.projectRoot}-${ref.canvasId}`
      }),
      diagnostics: [{ code: `diag-${ref.canvasId}`, message: "Current" }]
    }))
  });
  vi.stubGlobal("planweave", bridge);
  vi.resetModules();
  const { useDesktopProject } = await import("../../renderer/hooks/useDesktopProject");
  const { useDesktopProjectSession } = await import(
    "../../renderer/hooks/useDesktopProjectSession"
  );
  const setError = vi.fn();
  const { result, unmount } = renderHook(() => {
    const projectState = useDesktopProject({
      planweaveHome: "",
      autoSelectInitialProject: false,
      setError,
      t: createTranslator("en"),
      updateSettings: vi.fn()
    });
    return useDesktopProjectSession({
      captureErrorClear: () => vi.fn(),
      projectState,
      language: "en",
      setError,
      clearSelectedBlockRecords: vi.fn(),
      selectBlock: vi.fn(),
      setActiveView: vi.fn(),
      setBlockInspectorOpen: vi.fn(),
      setSelectedBlock: vi.fn(),
      setSelectedRunRecord: vi.fn()
    });
  });
  await act(async () => {
    await result.current.openProject(project, "canvas-main", { recordCanvasSelection: false });
  });
  return { bridge, result, setError, unmount };
}

export async function verifyRuntimeDiagnostics(mode: "diagnostics" | "reject") {
  const h = await sessionHarness();
  const a = h.result.current.autoRunState;
  if (!a) throw new Error("missing owner");
  const read = vi.mocked(h.bridge.getDesktopRuntimeRefresh);
  const old = deferred<Awaited<ReturnType<typeof h.bridge.getDesktopRuntimeRefresh>>>();
  read.mockClear().mockReturnValueOnce(old.promise);
  h.setError.mockClear();
  const previous = h.result.current.refreshRuntimeState();
  expect(read).toHaveBeenCalledOnce();
  const b = autoRunState({
    runId: "B",
    runSessionId: "B",
    statePath: "/B/state",
    eventLogPath: "/B/events",
    startedAt: "2026-05-23T00:00:01.000Z",
    updatedAt: "2026-05-23T00:00:01.000Z"
  });
  act(() => h.result.current.setAutoRunState(b));
  expect(h.result.current.autoRunState).toEqual(b);
  const snapshot = h.result.current.runtimeRefreshSnapshot;
  const trace: (DesktopAutoRunState | null)[] = [];
  const coordinator = h.result.current.autoRunCoordinator;
  coordinator.subscribe(() => trace.push(coordinator.current));
  await act(async () => {
    if (mode === "reject") old.reject(new Error("old failure"));
    else
      old.resolve({
        latestAutoRun: a,
        diagnostics: [{ code: "old", message: "stale" }],
        errors: ["old failure"]
      });
    await expect(previous).resolves.toBeUndefined();
  });
  expect(h.result.current.autoRunState).toEqual(b);
  expect(h.result.current.runtimeDiagnostics).toEqual([]);
  expect(h.result.current.autoRunDiagnostics).toEqual([]);
  expect(h.result.current.runtimeRefreshSnapshot).toBe(snapshot);
  expect(h.setError).not.toHaveBeenCalled();
  if (mode === "reject") {
    const error = new Error("current failure");
    read.mockRejectedValueOnce(error);
    await act(async () => {
      await expect(h.result.current.refreshRuntimeState()).rejects.toBe(error);
    });
  } else {
    const diagnostics = [{ code: "current", message: "current failure" }];
    read.mockResolvedValueOnce({ latestAutoRun: b, diagnostics, errors: ["current failure"] });
    await act(async () => {
      await h.result.current.refreshRuntimeState();
    });
    expect(h.result.current.runtimeDiagnostics).toEqual(diagnostics);
    expect(h.result.current.autoRunDiagnostics).toEqual(diagnostics);
    expect(h.setError).toHaveBeenCalledExactlyOnceWith("current failure");
  }
  expect(h.result.current.autoRunState).toEqual(b);
  for (const state of trace) expect(state).toEqual(b);
  expect(read).toHaveBeenCalledTimes(2);
}

export async function verifyStoppedIntermediateSession() {
  const h = await sessionHarness();
  const { useAutoRunControl } = await import("../../renderer/hooks/useAutoRunControl");
  const a = h.result.current.autoRunState;
  if (!a) throw new Error("missing owner");
  function owner(id: string, at: string) {
    return autoRunState({
      runId: id,
      runSessionId: id,
      statePath: `/${id}`,
      eventLogPath: `/${id}/events`,
      startedAt: at,
      updatedAt: at
    });
  }
  const b = owner("B", "2026-05-23T00:00:01.000Z");
  const c = owner("C", "2026-05-23T00:00:02.000Z");
  const stale = deferred<DesktopLatestAutoRunSummary>();
  const first = deferred<DesktopLatestAutoRunSummary>();
  const second = deferred<DesktopLatestAutoRunSummary>();
  const read = vi.mocked(h.bridge.getLatestAutoRunSummaryWithDiagnostics);
  read
    .mockClear()
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockResolvedValue({ state: b, diagnostics: [] });
  const refresh = h.result.current.refreshLatestAutoRunSummary();
  const changed = vi.fn<DesktopBridgeApi["onAutoRunChanged"]>(() => () => undefined);
  h.bridge.onAutoRunChanged = changed;
  h.bridge.getAutoRunRetrospective = vi.fn().mockResolvedValue(null);
  const coordinator = h.result.current.autoRunCoordinator;
  const trace: (DesktopAutoRunState | null)[] = [];
  coordinator.subscribe(() => trace.push(coordinator.current));
  renderHook(() =>
    useAutoRunControl(
      defaultAutoRunControlArgs({
        selectedProject: project,
        autoRunState: a,
        autoRunCoordinator: coordinator,
        setError: h.setError
      })
    )
  );
  const listener = changed.mock.calls.at(-1)?.[0];
  if (!listener) throw new Error("missing event subscription");
  const emit = (state: DesktopAutoRunState, eventType: string) =>
    act(() => listener(autoRunEvent(state, { eventType })));
  emit(b, "run_started");
  await act(async () => first.resolve({ state: c, diagnostics: [] }));
  expect(read).toHaveBeenCalledTimes(3);
  const ended = { ...b, phase: "stopped" as const };
  emit(ended, "run_stopped");
  await act(async () => second.reject(new Error("authority unavailable")));
  await act(async () => {
    stale.resolve({ state: b, diagnostics: [] });
    await refresh;
  });
  emit({ ...a, phase: "stopped" }, "run_stopped");
  expect(read).toHaveBeenCalledTimes(3);
  for (let i = 0; i < 3; i++)
    await act(async () => {
      await h.result.current.refreshLatestAutoRunSummary();
    });
  for (const state of trace) {
    expect(state?.runId).not.toBe(c.runId);
    if (state?.runId === b.runId) expect(state).toEqual(ended);
  }
  expect(h.result.current.autoRunState).toEqual(ended);
}

export async function verifyEligibilitySessionRefresh(
  mode:
    | "older"
    | "current"
    | "summary-pending"
    | "summary-confirmed"
    | "runtime-pending"
    | "runtime-confirmed"
    | { source: "summary" | "runtime"; receipt: "V2" | "V3" | "reject" | "handoff" }
) {
  const h = await sessionHarness();
  const { useAutoRunControl } = await import("../../renderer/hooks/useAutoRunControl");
  expect(h.setError).toHaveBeenCalledExactlyOnceWith(null);
  h.setError.mockClear();
  const active = h.result.current.autoRunState;
  if (!active) throw new Error("missing owner");
  const blocked: DesktopAutoRunState = {
    ...active,
    phase: "blocked",
    currentRef: "T-001#B-001",
    retryBlockVersion: "V2",
    retryBlock: { ref: "T-001#B-001", eligible: true, reason: "replacement" }
  };
  if (typeof mode === "object") {
    blocked.explanation = {
      ...active.explanation,
      phase: "blocked",
      currentRef: blocked.currentRef,
      nextAction: {
        ...active.explanation.nextAction,
        kind: "resolve_error",
        message: "replacement",
        ref: blocked.currentRef
      }
    };
  }
  await act(async () => {
    h.result.current.setAutoRunState(blocked);
  });
  expect(h.result.current.autoRunState).toEqual(blocked);
  const changed = vi.fn<DesktopBridgeApi["onAutoRunChanged"]>(() => () => undefined);
  h.bridge.onAutoRunChanged = changed;
  h.bridge.getAutoRunRetrospective = vi.fn().mockResolvedValue(null);
  const coordinator = h.result.current.autoRunCoordinator;
  const control = renderHook(() => {
    const snapshot = useSyncExternalStore(coordinator.subscribe, coordinator.snapshot);
    return useAutoRunControl(
      defaultAutoRunControlArgs({
        selectedProject: project,
        autoRunState: snapshot.state,
        autoRunCoordinator: coordinator,
        setError: h.setError
      })
    );
  });
  const listener = changed.mock.calls.at(-1)?.[0];
  if (!listener) throw new Error("missing subscription");
  const runtime = deferred<Awaited<ReturnType<typeof h.bridge.getDesktopRuntimeRefresh>>>();
  vi.mocked(h.bridge.getDesktopRuntimeRefresh).mockReturnValueOnce(runtime.promise);
  const lookup = deferred<DesktopLatestAutoRunSummary>();
  const read = vi.mocked(h.bridge.getLatestAutoRunSummaryWithDiagnostics);
  read.mockClear();
  const trace: (DesktopAutoRunState | null)[] = [];
  coordinator.subscribe(() => trace.push(coordinator.current));
  const refresh = () => h.result.current.refreshRuntimeState();
  const { retryBlock: _retry, ...sparse } = blocked;
  if (typeof mode === "object") {
    const old = control.result.current.autoRunNextAction;
    if (!old?.enabled || old.command !== "retry_ref") throw new Error("missing V2 action");
    read.mockReturnValueOnce(lookup.promise);
    act(() =>
      listener(autoRunEvent({ ...sparse, retryBlockVersion: "V1" }, { eventType: "step_finish" }))
    );
    expect(read).toHaveBeenCalledOnce();
    const empty = deferred<DesktopLatestAutoRunSummary>();
    const ordinary = mode.source === "summary";
    if (ordinary) read.mockReturnValueOnce(empty.promise);
    const pending = ordinary ? h.result.current.refreshLatestAutoRunSummary() : refresh();
    const successor = autoRunState({
      runId: "successor",
      runSessionId: "successor",
      statePath: "/successor/state",
      eventLogPath: "/successor/events",
      startedAt: "2026-05-23T00:00:03.000Z",
      updatedAt: "2026-05-23T00:00:03.000Z"
    });
    await act(async () => {
      if (mode.receipt === "reject") lookup.reject(new Error("lookup unavailable"));
      else
        lookup.resolve({
          state:
            mode.receipt === "V3"
              ? {
                  ...blocked,
                  retryBlockVersion: "V3",
                  retryBlock: { ref: "T-001#B-001", eligible: true, reason: "third" }
                }
              : blocked,
          diagnostics: []
        });
    });
    if (mode.receipt === "handoff") {
      act(() => listener(autoRunEvent(successor, { eventType: "run_started" })));
      expect(h.result.current.autoRunState).toEqual(successor);
    }
    const expected = mode.receipt === "handoff" ? successor : null;
    const start = trace.length;
    await act(async () => {
      if (ordinary) empty.resolve({ state: null, diagnostics: [] });
      else runtime.resolve({ latestAutoRun: null, diagnostics: [], errors: [] });
      await pending;
    });
    expect(h.result.current.autoRunState).toEqual(expected);
    for (const state of trace.slice(start)) expect(state).toEqual(expected);
    expect(control.result.current.autoRunNextAction?.command).not.toBe("retry_ref");
    await act(async () => control.result.current.handleAutoRunNextAction(old));
    expect(h.bridge.captureAutoRunRetry).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(ordinary ? 2 : 1);
    if (mode.receipt !== "reject") expect(h.setError).not.toHaveBeenCalled();
    return;
  }
  if (mode !== "older" && mode !== "current") {
    const ordinary = mode.startsWith("summary");
    const old = deferred<DesktopLatestAutoRunSummary>();
    if (ordinary) read.mockReturnValueOnce(old.promise);
    const previous = ordinary ? h.result.current.refreshLatestAutoRunSummary() : refresh();
    read.mockReturnValueOnce(lookup.promise);
    const v3 = {
      ...blocked,
      retryBlockVersion: "V3",
      retryBlock: { ref: "T-001#B-001", eligible: true, reason: "newest" }
    };
    act(() =>
      listener(autoRunEvent({ ...sparse, retryBlockVersion: "V3" }, { eventType: "step_finish" }))
    );
    expect(read).toHaveBeenCalledTimes(ordinary ? 2 : 1);
    const confirm = async () => {
      await act(async () => lookup.resolve({ state: v3, diagnostics: [] }));
      expect(h.result.current.autoRunState).toEqual(v3);
    };
    const confirmed = mode.endsWith("confirmed");
    if (confirmed) await confirm();
    await act(async () => {
      if (ordinary) old.resolve({ state: structuredClone(blocked), diagnostics: [] });
      else
        runtime.resolve({ latestAutoRun: structuredClone(blocked), diagnostics: [], errors: [] });
      await previous;
    });
    expect(h.result.current.autoRunState).toEqual(confirmed ? v3 : blocked);
    if (!confirmed) await confirm();
    const index = trace.findIndex((state) => state?.retryBlockVersion === "V3");
    expect(index).toBeGreaterThanOrEqual(0);
    for (const state of trace.slice(index)) expect(state).toEqual(v3);
    expect(read).toHaveBeenCalledTimes(ordinary ? 2 : 1);
    expect(h.setError).not.toHaveBeenCalled();
    return;
  }
  read.mockReturnValueOnce(lookup.promise);
  let pending = mode === "older" ? refresh() : null;
  act(() =>
    listener(autoRunEvent({ ...sparse, retryBlockVersion: "V1" }, { eventType: "step_finish" }))
  );
  expect(read).toHaveBeenCalledOnce();
  pending ??= refresh();
  await act(async () => {
    runtime.resolve({ latestAutoRun: null, diagnostics: [], errors: [] });
    await pending;
  });
  const expected = mode === "older" ? blocked : null;
  expect(h.result.current.autoRunState).toEqual(expected);
  await act(async () => lookup.resolve({ state: blocked, diagnostics: [] }));
  expect(h.result.current.autoRunState).toEqual(expected);
  for (const state of trace) expect(state).toEqual(expected);
  expect(read).toHaveBeenCalledOnce();
  expect(h.setError).not.toHaveBeenCalled();
}
