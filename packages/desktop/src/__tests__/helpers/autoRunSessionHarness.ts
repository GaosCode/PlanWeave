import { act, renderHook } from "@testing-library/react";
import type {
  DesktopBridgeApi,
  DesktopLatestAutoRunSummary,
  DesktopAutoRunState
} from "@planweave-ai/runtime";
import { useSyncExternalStore } from "react";
import { autoRunCommand, projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { expect, it, vi } from "vitest";
import { createDesktopBridgeMock } from "../desktopBridgeMock";
import { deferred, project, projectSnapshot } from "./desktopProjectFixtures";
import { autoRunEvent, defaultAutoRunControlArgs, autoRunState } from "./autoRunControlHarness";
import { createTranslator } from "../../renderer/i18n";
import { sequentialRuns } from "./autoRunHandoff";
import { registerOwnershipRaces, verifyDelayedOwner } from "./autoRunSessionOwnership";

export function controlOwner(state: DesktopAutoRunState) {
  return { ...projectInstanceIdentity(project), command: autoRunCommand(state) };
}

export async function sessionHarness(
  empty = false,
  installBridge?: (api: DesktopBridgeApi) => void
) {
  const bridge = createDesktopBridgeMock({
    listProjects: vi.fn().mockResolvedValue([]),
    getDesktopProjectSnapshot: vi.fn().mockResolvedValue(projectSnapshot()),
    getLatestAutoRunSummaryWithDiagnostics: vi.fn<
      DesktopBridgeApi["getLatestAutoRunSummaryWithDiagnostics"]
    >(async (ref) => ({
      state: empty
        ? null
        : autoRunState({
            projectRoot: ref.projectRoot,
            canvasId: ref.canvasId ?? null,
            runId: `RUN-${ref.projectRoot}-${ref.canvasId}`
          }),
      diagnostics: [{ code: `diag-${ref.canvasId}`, message: "Current" }]
    }))
  });
  if (installBridge) installBridge(bridge);
  else {
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
  }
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

export async function subscribeToSession(h: Awaited<ReturnType<typeof sessionHarness>>) {
  const { useAutoRunControl } = await import("../../renderer/hooks/useAutoRunControl");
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
  const read = vi.mocked(h.bridge.getLatestAutoRunSummaryWithDiagnostics);
  read.mockClear();
  const trace: (DesktopAutoRunState | null)[] = [];
  coordinator.subscribe(() => trace.push(coordinator.current));
  return { control, listener, read, trace };
}

type CompactRecovery =
  | "same-time"
  | "earlier"
  | "stopped"
  | "rejected"
  | "replaced"
  | "late-error"
  | "stopped-before-read"
  | "stopped-before-missing"
  | "wrong-terminal"
  | "paused-before-read";

export function registerCompactedRunChecks() {
  it.each([
    "same-time",
    "earlier",
    "stopped",
    "rejected",
    "replaced",
    "stopped-before-read",
    "stopped-before-missing",
    "paused-before-read",
    "wrong-terminal",
    "late-error"
  ] as const)("confirms a compacted run by ID through the session (%s)", (mode) =>
    verifyCompactedRun(mode));
  it.each([
    { runSessionId: "wrong" },
    { statePath: "/wrong/state" },
    { eventLogPath: "/wrong/events" },
    { startedAt: "2026-05-23T00:00:01.500Z" },
    { scope: { kind: "task" as const, taskId: "T-003" } }
  ])("rejects mismatched direct evidence for a compacted owner %j", (patch) =>
    verifyCompactedRun(patch));
}

async function verifyCompactedRun(mode: CompactRecovery | Partial<DesktopAutoRunState>) {
  const h = await sessionHarness();
  const { control, listener, trace, read } = await subscribeToSession(h);
  const current = h.result.current.autoRunState;
  if (!current) throw new Error("missing owner");
  h.setError.mockClear();
  const owner = (id: string, elapsed: number) => {
    const time = new Date(Date.parse(current.startedAt) + elapsed).toISOString();
    return autoRunState({
      runId: id,
      runSessionId: id,
      statePath: `/${id}/state`,
      eventLogPath: `/${id}/events`,
      startedAt: time,
      updatedAt: time
    });
  };
  const original =
    mode === "stopped" ? owner("run-1", 1000) : owner("real", mode === "earlier" ? 500 : 1000);
  const target =
    mode === "stopped"
      ? original
      : { ...original, updatedAt: new Date(Date.parse(original.updatedAt) + 1).toISOString() };
  const direct = deferred<DesktopAutoRunState>();
  const byId = vi.mocked(h.bridge.getAutoRunState).mockReturnValueOnce(direct.promise);
  read.mockResolvedValue({ state: null, diagnostics: [] });
  await act(async () => {
    if (mode !== "stopped") listener(autoRunEvent(target, { eventType: "run_started" }));
    for (let i = 1; i <= (mode === "stopped" ? 35 : 34); i++)
      listener(
        autoRunEvent(
          { ...owner(`run-${i}`, 1000 * i), phase: "stopped" },
          { eventType: "run_stopped" }
        )
      );
  });
  expect(trace).toEqual([]);
  expect(read.mock.calls.length).toBeLessThanOrEqual(36);
  expect(byId).not.toHaveBeenCalled();
  const ended = { ...target, phase: "stopped" as const };
  const successor = owner("successor", 36_000);
  const refresh = async (state: DesktopAutoRunState) => {
    read.mockResolvedValueOnce({ state, diagnostics: [] });
    await act(async () => {
      await h.result.current.refreshLatestAutoRunSummary();
    });
  };
  await refresh(original);
  expect(byId).toHaveBeenCalledExactlyOnceWith(target.runId);
  expect(trace).toEqual([]);
  expect(h.result.current.autoRunState).toEqual(current);
  const replaced = mode === "replaced" || mode === "late-error";
  const paused = { ...target, phase: "paused" as const, stepCount: 1 };
  const released = mode === "stopped-before-missing";
  if (
    mode === "stopped-before-read" ||
    released ||
    mode === "wrong-terminal" ||
    mode === "paused-before-read"
  ) {
    const observed =
      mode === "wrong-terminal"
        ? { ...ended, runSessionId: "other" }
        : mode === "paused-before-read"
          ? paused
          : ended;
    act(() => listener(autoRunEvent(observed, { eventType: `run_${observed.phase}` })));
    expect(trace).toEqual([]);
    expect(byId).toHaveBeenCalledOnce();
  }
  if (replaced) {
    await refresh(successor);
    expect(trace).toEqual([successor]);
  }
  const mismatch = typeof mode === "object";
  if (released) read.mockClear().mockResolvedValue({ state: ended, diagnostics: [] });
  await act(async () => {
    if (released) direct.reject(new Error(`Auto Run '${target.runId}' does not exist.`));
    else if (mode === "rejected" || mode === "late-error")
      direct.reject(new Error("direct read failed"));
    else if (mismatch) direct.resolve({ ...target, ...mode });
    else direct.resolve(mode === "stopped" ? ended : target);
  });
  if (mode === "rejected" || mismatch) {
    expect(trace).toEqual([]);
    expect(h.result.current.autoRunState).toEqual(current);
    await refresh(ended);
  }
  const expected = replaced
    ? successor
    : mode === "paused-before-read"
      ? paused
      : mode === "same-time" || mode === "earlier" || mode === "wrong-terminal"
        ? target
        : ended;
  expect(h.result.current.autoRunState).toEqual(expected);
  expect(control.result.current.autoRunState).toEqual(expected);
  expect(trace).toEqual([expected]);
  expect(byId).toHaveBeenCalledOnce();
  if (released) expect(read).toHaveBeenCalledOnce();
  if (replaced || released) expect(h.setError).not.toHaveBeenCalled();
}

async function eligibilitySession(withRetry: boolean) {
  const h = await sessionHarness();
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
  if (withRetry) {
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
  const { control, listener, read, trace } = await subscribeToSession(h);
  const runtime = deferred<Awaited<ReturnType<typeof h.bridge.getDesktopRuntimeRefresh>>>();
  vi.mocked(h.bridge.getDesktopRuntimeRefresh).mockReturnValueOnce(runtime.promise);
  const lookup = deferred<DesktopLatestAutoRunSummary>();
  const refresh = () => h.result.current.refreshRuntimeState();
  const { retryBlock: _retry, ...sparse } = blocked;
  return { h, control, blocked, listener, read, lookup, runtime, trace, refresh, sparse };
}

type ProjectionSource = "summary" | "runtime";

export function registerOwnerChecks() {
  registerOwnershipRaces(sessionHarness, subscribeToSession);
  for (const source of ["summary", "runtime"] as const) {
    it(`does not confirm same-time B from an old ${source} while its check is pending`, async () => {
      const h = await sessionHarness();
      await verifyDelayedOwner(h, await subscribeToSession(h), source);
    });
    it.each([
      "running",
      "pausing",
      "paused",
      "manual"
    ] as const)(`stops %s A once despite alternating stale same-time reads starting with ${source}`, (phase) =>
      verifyRepeatedSessionRead(phase, source));
    it.each([
      "normal",
      "rejected",
      "exhausted"
    ] as const)(`merges the late stopped B after ${source} promoted B and a %s check`, (mode) =>
      verifyPromotedSession(source, mode));
  }
}

async function refreshOwner(
  h: Awaited<ReturnType<typeof sessionHarness>>,
  source: ProjectionSource,
  state: DesktopAutoRunState
) {
  await act(async () => {
    if (source === "summary") {
      vi.mocked(h.bridge.getLatestAutoRunSummaryWithDiagnostics).mockResolvedValueOnce({
        state,
        diagnostics: []
      });
      await h.result.current.refreshLatestAutoRunSummary();
    } else {
      vi.mocked(h.bridge.getDesktopRuntimeRefresh).mockResolvedValueOnce({
        latestAutoRun: state,
        diagnostics: [],
        errors: []
      });
      await h.result.current.refreshRuntimeState();
    }
  });
}

async function verifyRepeatedSessionRead(
  phase: "running" | "pausing" | "paused" | "manual",
  source: ProjectionSource
) {
  const h = await sessionHarness();
  const owner = h.result.current.autoRunState;
  if (!owner) throw new Error("missing current run");
  const a = { ...owner, phase, stepCount: 5, updatedAt: "2026-05-23T00:00:05.000Z" };
  const b = { ...sequentialRuns().b, startedAt: a.startedAt, phase: "stopped" as const };
  act(() => h.result.current.setAutoRunState(a));
  const { control, trace, read } = await subscribeToSession(h);
  h.setError.mockClear();
  const runtime = vi.mocked(h.bridge.getDesktopRuntimeRefresh).mockClear();
  for (const input of [source, source === "summary" ? "runtime" : "summary", source] as const) {
    await refreshOwner(h, input, structuredClone(b));
    expect(h.result.current.autoRunState).toEqual(a);
    expect(control.result.current.autoRunState).toEqual(a);
    expect(trace).toEqual([]);
  }
  expect(read).toHaveBeenCalledTimes(source === "summary" ? 2 : 1);
  expect(runtime).toHaveBeenCalledTimes(source === "runtime" ? 2 : 1);
  const ended = { ...a, phase: "stopped" as const };
  const byId = vi.mocked(h.bridge.getAutoRunState).mockResolvedValueOnce(a);
  const stop = vi.mocked(h.bridge.stopAutoRun).mockResolvedValueOnce(ended);
  const click = control.result.current.stopAutoRunClick;
  await act(async () => {
    await Promise.all([click(), click()]);
  });
  expect(byId).toHaveBeenCalledExactlyOnceWith(a.runId);
  expect(stop).toHaveBeenCalledExactlyOnceWith(a.runId, a.statePath, controlOwner(a));
  expect(trace).toEqual([ended]);
  expect(h.setError).not.toHaveBeenCalled();
}

async function verifyPromotedSession(
  source: ProjectionSource,
  mode: "normal" | "rejected" | "exhausted"
) {
  const h = await sessionHarness();
  const { control, listener, trace, read } = await subscribeToSession(h);
  h.setError.mockClear();
  const { b, c } = sequentialRuns();
  const pending = deferred<DesktopLatestAutoRunSummary>();
  read.mockReturnValueOnce(pending.promise);
  const emit = (state: DesktopAutoRunState) =>
    act(() => listener(autoRunEvent(state, { eventType: "run_started" })));
  emit(b);
  if (mode !== "normal") {
    if (mode === "rejected") read.mockRejectedValueOnce(new Error("C unavailable"));
    else {
      const empty = { state: null, diagnostics: [] };
      read.mockResolvedValueOnce(empty).mockResolvedValueOnce(empty);
    }
    emit(c);
    await act(async () => undefined);
  }
  expect(read).toHaveBeenCalledTimes(mode === "normal" ? 1 : mode === "rejected" ? 2 : 3);
  expect(h.setError.mock.calls).toEqual(mode === "rejected" ? [["C unavailable"]] : []);
  h.setError.mockClear();
  expect(trace).toEqual([]);
  await refreshOwner(h, source, b);
  expect(trace).toEqual([b]);
  const stopB = control.result.current.stopAutoRunClick;
  const ended = { ...b, phase: "stopped" as const };
  read.mockClear();
  await act(async () => pending.resolve({ state: ended, diagnostics: [] }));
  expect(h.result.current.autoRunState).toEqual(ended);
  expect(control.result.current.autoRunState).toEqual(ended);
  expect(trace).toEqual([b, ended]);
  await act(stopB);
  expect(h.bridge.getAutoRunState).not.toHaveBeenCalled();
  expect(h.bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
  expect(h.setError).not.toHaveBeenCalled();
}

type RecheckResult = "denied" | "fresh" | "reject" | "diagnostic" | "empty";

export function registerProjectionConflicts() {
  it.each(["reset", "empty", "replace", "deny", "equivalent"] as const)(
    "checks the captured action in the same turn as %s publication",
    verifySameTurnRetry
  );
  for (const source of ["summary", "runtime"] as const) {
    for (const deniedFrom of ["refresh", "replacement"] as const) {
      it.each([
        "refresh",
        "replacement"
      ] as const)(`reconciles ${source} crossing an event replacement (denied by ${deniedFrom}, %s first)`, (first) =>
        verifyReplacementConflict(source, first, deniedFrom));
    }
    it.each([
      "recheck",
      "new-read"
    ] as const)(`suspends retries after another ${source} conflict during Q2 (%s first)`, (first) =>
      verifyConflictDuringRecheck(source, first));
    for (const trigger of ["V1", "V3"] as const) {
      it.each([
        "refresh",
        "lookup"
      ] as const)(`reconciles stale V2 ${source} and denied V3 after ${trigger} (%s first)`, (first) =>
        verifyProjectionConflict(source, trigger, first, "denied"));
    }
    for (const first of ["refresh", "lookup"] as const) {
      it.each([
        "reject",
        "diagnostic",
        "empty",
        "fresh"
      ] as const)(`blocks stale retries across ${source} conflict with ${first} first and %s recheck`, (outcome) =>
        verifyProjectionConflict(source, "V3", first, outcome));
    }
  }
}

async function verifyReplacementConflict(
  source: ProjectionSource,
  first: "refresh" | "replacement",
  deniedFrom: "refresh" | "replacement"
) {
  const { h, control, blocked, listener, read, lookup, runtime, refresh, sparse, trace } =
    await eligibilitySession(true);
  const old = control.result.current.autoRunNextAction;
  if (!old?.enabled || old.command !== "retry_ref") throw new Error("missing initial retry");
  const ordinary = source === "summary";
  const denied = {
    ...blocked,
    retryBlockVersion: "V3",
    retryBlock: { ref: "T-001#B-001", eligible: false, reason: "resolved" }
  };
  const emit = (retryBlockVersion: string) =>
    act(() =>
      listener(autoRunEvent({ ...sparse, retryBlockVersion }, { eventType: "step_finish" }))
    );
  const snapshot = deferred<DesktopLatestAutoRunSummary>();
  const replacement = deferred<DesktopLatestAutoRunSummary>();
  read.mockReturnValueOnce(lookup.promise);
  emit("V1");
  if (ordinary) read.mockReturnValueOnce(snapshot.promise);
  const pending = ordinary ? h.result.current.refreshLatestAutoRunSummary() : refresh();
  read
    .mockReturnValueOnce(replacement.promise)
    .mockResolvedValueOnce({ state: denied, diagnostics: [] });
  emit("V3");
  const queries = ordinary ? 3 : 2;
  expect(read).toHaveBeenCalledTimes(queries);
  expect(control.result.current.autoRunNextAction?.enabled).toBe(false);
  const settle = async (kind: "refresh" | "replacement") => {
    const state = kind === deniedFrom ? denied : structuredClone(blocked);
    await act(async () => {
      if (kind === "replacement") replacement.resolve({ state, diagnostics: [] });
      else {
        if (ordinary) snapshot.resolve({ state, diagnostics: [] });
        else runtime.resolve({ latestAutoRun: state, diagnostics: [], errors: [] });
        await pending;
      }
    });
  };
  await settle(first);
  if (first === "refresh") expect(control.result.current.autoRunNextAction?.enabled).toBe(false);
  await settle(first === "refresh" ? "replacement" : "refresh");
  await act(async () => lookup.resolve({ state: blocked, diagnostics: [] }));
  expect(h.result.current.autoRunState).toEqual(denied);
  expect(control.result.current.autoRunNextAction).toMatchObject({
    command: "retry_ref",
    enabled: false
  });
  expect(read).toHaveBeenCalledTimes(queries + 1);
  const confirmed = trace.findIndex((state) => state?.retryBlockVersion === "V3");
  expect(confirmed).toBeGreaterThanOrEqual(0);
  for (const state of trace.slice(confirmed)) expect(state).toEqual(denied);
  const disabled = control.result.current.autoRunNextAction;
  if (!disabled) throw new Error("missing denied retry");
  await act(async () => {
    await control.result.current.handleAutoRunNextAction(old);
    await control.result.current.handleAutoRunNextAction(disabled);
  });
  expect(h.bridge.captureAutoRunRetry).not.toHaveBeenCalled();
  expect(h.bridge.unblockBlock).not.toHaveBeenCalled();
  expect(h.bridge.startAutoRun).not.toHaveBeenCalled();
  const fresh = { ...blocked, retryBlockVersion: "V4" };
  read.mockResolvedValueOnce({ state: fresh, diagnostics: [] });
  await act(async () => {
    await h.result.current.refreshLatestAutoRunSummary();
  });
  expect(h.result.current.autoRunState).toEqual(fresh);
  expect(control.result.current.autoRunNextAction?.enabled).toBe(true);
  expect(read).toHaveBeenCalledTimes(queries + 2);
  await act(async () => control.result.current.handleAutoRunNextAction(old));
  expect(h.bridge.captureAutoRunRetry).not.toHaveBeenCalled();
  expect(h.setError).not.toHaveBeenCalled();
}

async function verifyConflictDuringRecheck(
  source: ProjectionSource,
  first: "recheck" | "new-read"
) {
  const { h, control, blocked, listener, read, lookup, runtime, refresh, sparse } =
    await eligibilitySession(true);
  const old = control.result.current.autoRunNextAction;
  if (!old?.enabled || old.command !== "retry_ref") throw new Error("missing initial retry");
  const v3 = { ...blocked, retryBlockVersion: "V3" };
  const v4 = {
    ...blocked,
    retryBlockVersion: "V4",
    retryBlock: { ref: "T-001#B-001", eligible: false, reason: "released" }
  };
  const v5 = { ...blocked, retryBlockVersion: "V5" };
  const recheck = deferred<DesktopLatestAutoRunSummary>();
  const newer = deferred<DesktopLatestAutoRunSummary>();
  read
    .mockReturnValueOnce(lookup.promise)
    .mockResolvedValueOnce({ state: blocked, diagnostics: [] })
    .mockReturnValueOnce(recheck.promise);
  act(() =>
    listener(autoRunEvent({ ...sparse, retryBlockVersion: "V3" }, { eventType: "step_finish" }))
  );
  await act(async () => {
    await h.result.current.refreshLatestAutoRunSummary();
  });
  expect(read).toHaveBeenCalledTimes(2);
  await act(async () => lookup.resolve({ state: v3, diagnostics: [] }));
  expect(read).toHaveBeenCalledTimes(3);
  expect(control.result.current.autoRunNextAction?.enabled).toBe(false);
  const ordinary = source === "summary";
  if (ordinary) read.mockReturnValueOnce(newer.promise);
  const pending = ordinary ? h.result.current.refreshLatestAutoRunSummary() : refresh();
  const expectedReads = ordinary ? 4 : 3;
  expect(read).toHaveBeenCalledTimes(expectedReads);
  const completeRead = async () => {
    await act(async () => {
      if (ordinary) newer.resolve({ state: v4, diagnostics: [] });
      else runtime.resolve({ latestAutoRun: v4, diagnostics: [], errors: [] });
      await pending;
    });
  };
  const completeCheck = async () => {
    await act(async () => recheck.resolve({ state: v3, diagnostics: [] }));
  };
  if (first === "recheck") {
    await completeCheck();
    expect(h.result.current.autoRunState).toEqual(v3);
    await completeRead();
  } else {
    await completeRead();
    expect(control.result.current.autoRunNextAction?.enabled).toBe(false);
    await completeCheck();
  }
  expect(control.result.current.autoRunNextAction).toMatchObject({
    command: "retry_ref",
    enabled: false
  });
  expect(read).toHaveBeenCalledTimes(expectedReads);
  await act(async () => control.result.current.handleAutoRunNextAction(old));
  expect(h.bridge.captureAutoRunRetry).not.toHaveBeenCalled();
  expect(h.bridge.unblockBlock).not.toHaveBeenCalled();
  expect(h.bridge.startAutoRun).not.toHaveBeenCalled();
  for (const state of [v4, v5]) {
    read.mockResolvedValueOnce({ state, diagnostics: [] });
    await act(async () => {
      await h.result.current.refreshLatestAutoRunSummary();
    });
    expect(h.result.current.autoRunState).toEqual(state);
    expect(control.result.current.autoRunNextAction).toMatchObject({
      command: "retry_ref",
      enabled: state.retryBlock?.eligible
    });
  }
  expect(read).toHaveBeenCalledTimes(expectedReads + 2);
  expect(h.setError).not.toHaveBeenCalled();
}

async function verifySameTurnRetry(mode: "reset" | "empty" | "replace" | "deny" | "equivalent") {
  const { h, control, blocked } = await eligibilitySession(true);
  const coordinator = h.result.current.autoRunCoordinator;
  const { autoRunNextAction: old, handleAutoRunNextAction } = control.result.current;
  if (!old?.enabled || old.command !== "retry_ref") throw new Error("missing initial retry");
  const next = structuredClone(blocked);
  if (mode === "replace") next.retryBlockVersion = "replacement";
  if (mode === "deny")
    next.retryBlock = { ref: "T-001#B-001", eligible: false, reason: "released" };
  const scope = { kind: "block" as const, blockRef: "T-001#B-001" };
  const started = autoRunState({
    scope,
    startedAt: "2026-05-23T00:00:01.000Z",
    updatedAt: "2026-05-23T00:00:01.000Z"
  });
  vi.mocked(h.bridge.startAutoRun).mockResolvedValueOnce(started);
  await act(async () => {
    if (mode === "reset") coordinator.publish({ kind: "reset" });
    else
      coordinator.publish({
        kind: "summary",
        current: coordinator.captureSummaryRead(() => true),
        summary: { state: mode === "empty" ? null : next, diagnostics: [] }
      });
    await handleAutoRunNextAction(old);
  });
  const calls = mode === "equivalent" ? 1 : 0;
  expect(h.bridge.captureAutoRunRetry).toHaveBeenCalledTimes(calls);
  expect(h.bridge.preflightAutoRunRetry).toHaveBeenCalledTimes(calls);
  expect(h.bridge.startAutoRun).toHaveBeenCalledTimes(calls);
  expect(h.bridge.unblockBlock).not.toHaveBeenCalled();
  if (mode === "equivalent") expect(h.result.current.autoRunState).toEqual(started);
  else if (mode === "reset" || mode === "empty") expect(h.result.current.autoRunState).toBeNull();
  else expect(h.result.current.autoRunState).toEqual(next);
  expect(h.setError).not.toHaveBeenCalled();
}

async function verifyProjectionConflict(
  source: ProjectionSource,
  trigger: "V1" | "V3",
  first: "refresh" | "lookup",
  outcome: RecheckResult
) {
  const { h, control, blocked, listener, read, lookup, runtime, trace, refresh, sparse } =
    await eligibilitySession(true);
  const old = control.result.current.autoRunNextAction;
  if (!old?.enabled || old.command !== "retry_ref") throw new Error("missing V2 action");
  const noDispatch = async () => {
    await act(async () => control.result.current.handleAutoRunNextAction(old));
    expect(h.bridge.captureAutoRunRetry).not.toHaveBeenCalled();
    expect(h.bridge.unblockBlock).not.toHaveBeenCalled();
    expect(h.bridge.startAutoRun).not.toHaveBeenCalled();
  };
  const denied = {
    ...blocked,
    retryBlockVersion: "V3",
    retryBlock: { ref: "T-001#B-001", eligible: false, reason: "resolved elsewhere" }
  };
  const fresh = {
    ...blocked,
    retryBlockVersion: "V4",
    retryBlock: { ref: "T-001#B-001", eligible: true, reason: "new block" }
  };
  const ordinary = source === "summary";
  const initialReads = ordinary ? 2 : 1;
  const summary = deferred<DesktopLatestAutoRunSummary>();
  const confirm = deferred<DesktopLatestAutoRunSummary>();
  read.mockReturnValueOnce(lookup.promise);
  act(() =>
    listener(autoRunEvent({ ...sparse, retryBlockVersion: trigger }, { eventType: "step_finish" }))
  );
  expect(read).toHaveBeenCalledOnce();
  if (outcome !== "denied") await noDispatch();
  if (ordinary) read.mockReturnValueOnce(summary.promise);
  const pending = ordinary ? h.result.current.refreshLatestAutoRunSummary() : refresh();
  expect(read).toHaveBeenCalledTimes(initialReads);
  read.mockReturnValueOnce(confirm.promise);
  const releaseRefresh = async () => {
    await act(async () => {
      if (ordinary) summary.resolve({ state: structuredClone(blocked), diagnostics: [] });
      else
        runtime.resolve({ latestAutoRun: structuredClone(blocked), diagnostics: [], errors: [] });
    });
  };
  const releaseLookup = async () => {
    await act(async () => lookup.resolve({ state: denied, diagnostics: [] }));
  };
  if (first === "refresh") {
    await releaseRefresh();
    expect(h.result.current.autoRunState).toEqual(blocked);
    await releaseLookup();
  } else {
    await releaseLookup();
    expect(h.result.current.autoRunState).toEqual(denied);
    await releaseRefresh();
  }
  const beforeConfirmation = h.result.current.autoRunState;
  if (outcome !== "denied") await noDispatch();
  const diagnostics = [{ code: "state_unreadable", message: "Cannot read current run" }];
  const coordinator = h.result.current.autoRunCoordinator;
  const history = coordinator.historyEpoch();
  await act(async () => {
    if (outcome === "reject") confirm.reject(new Error("recheck unavailable"));
    else if (outcome === "diagnostic") confirm.resolve({ state: null, diagnostics });
    else if (outcome === "empty") confirm.resolve({ state: null, diagnostics: [] });
    else confirm.resolve({ state: outcome === "fresh" ? fresh : denied, diagnostics: [] });
    await pending;
  });
  if (outcome === "empty") {
    expect(h.result.current.autoRunState).toBeNull();
    expect(control.result.current.autoRunNextAction).toBeNull();
    expect(coordinator.historyEpoch()).toBeGreaterThan(history);
  } else if (outcome === "reject" || outcome === "diagnostic") {
    expect(h.result.current.autoRunState).toEqual(beforeConfirmation);
    expect(coordinator.historyEpoch()).toBe(history);
    if (outcome === "reject")
      expect(h.setError).toHaveBeenCalledExactlyOnceWith("recheck unavailable");
    else expect(h.result.current.autoRunDiagnostics).toEqual(diagnostics);
  } else {
    expect(h.result.current.autoRunState).toEqual(outcome === "fresh" ? fresh : denied);
    expect(control.result.current.autoRunNextAction).toMatchObject({
      command: "retry_ref",
      enabled: outcome === "fresh"
    });
  }
  expect(read).toHaveBeenCalledTimes(initialReads + 1);
  const confirmed = trace.findIndex((state) => state?.retryBlockVersion === "V3");
  if (outcome === "denied") {
    expect(confirmed).toBeGreaterThanOrEqual(0);
    for (const state of trace.slice(confirmed)) expect(state).toEqual(denied);
  }
  if (confirmed >= 0) {
    for (const state of trace.slice(confirmed)) expect(state?.retryBlockVersion).not.toBe("V2");
  }
  await noDispatch();
  if (outcome !== "reject") expect(h.setError).not.toHaveBeenCalled();
  if (outcome === "fresh" || outcome === "empty") return;
  read.mockResolvedValue({ state: fresh, diagnostics: [] });
  await act(async () => {
    await h.result.current.refreshLatestAutoRunSummary();
  });
  expect(h.result.current.autoRunState).toEqual(fresh);
  expect(control.result.current.autoRunNextAction).toMatchObject({
    command: "retry_ref",
    enabled: true
  });
  expect(read).toHaveBeenCalledTimes(initialReads + 2);
  await noDispatch();
  if (outcome !== "reject") expect(h.setError).not.toHaveBeenCalled();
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
  const { h, control, blocked, listener, read, lookup, runtime, trace, refresh, sparse } =
    await eligibilitySession(typeof mode === "object");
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
