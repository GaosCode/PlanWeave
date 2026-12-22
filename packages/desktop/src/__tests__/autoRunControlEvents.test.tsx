/* @vitest-environment jsdom */

import { permutations, registerHandoffMatrix } from "./helpers/autoRunHandoffMatrix";
import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import { deferred } from "./helpers/desktopProjectFixtures";
import { defaultAutoRunControlArgs } from "./helpers/autoRunControlHarness";
import {
  handoff,
  sequentialRuns,
  verifyConflictingIdentity,
  verifyConflictAfterStop,
  verifyDisplacedReply,
  verifyHiddenTerminal,
  verifyLongHandoff,
  verifyRepeatedUnconfirmedOwner,
  verifyPromotedTerminal,
  verifyPromotedBoundary,
  verifyCompactedEvent,
  registerConcurrentActiveChecks,
  verifyResetAfterCompaction,
  verifyDisplacedRuns
} from "./helpers/autoRunHandoff";
import { registerPressurePairs } from "./helpers/autoRunPressure";
import { registerVerificationRaces } from "./helpers/autoRunVerification";
import type { DesktopAutoRunEvent, DesktopAutoRunState } from "@planweave-ai/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  autoRunEvent,
  autoRunState,
  cleanupAutoRunControlTestEnvironment,
  createAutoRunChangedBridge,
  createAndStubAutoRunControlBridge,
  createTranslator,
  loadAutoRunControl,
  project,
  selectedBlock,
  stubAutoRunControlBridge
} from "./helpers/autoRunControlHarness";

afterEach(() => {
  cleanupAutoRunControlTestEnvironment();
});

registerVerificationRaces();
registerPressurePairs();

for (const check of ["passive", "reject", "contradicted"] as const) {
  it.each([
    "running",
    "pausing",
    "paused",
    "manual"
  ] as const)(`keeps %s A in control across repeated same-time stale B snapshots (${check})`, (phase) =>
    verifyRepeatedUnconfirmedOwner(phase, check));
}

for (const transition of ["promoted", "reject", "exhausted"] as const) {
  it.each([
    "stopped",
    "failed",
    "blocked",
    "completed"
  ] as const)(`retains a late %s for the confirmed B after its check was ${transition}`, (phase) =>
    verifyPromotedTerminal(phase, transition));
}

for (const reset of ["explicit", "external"] as const) {
  registerConcurrentActiveChecks(reset);
  for (const when of ["earlier", "same-time"] as const) {
    it.each([
      "active",
      "stopped",
      "missing",
      "stale-empty",
      "external-reset",
      "reset",
      "rejected"
    ] as const)(`verifies a ${when} event alone after ${reset} reset (%s)`, (outcome) =>
      verifyCompactedEvent(reset, when, outcome));
  }
  it.each([
    "missing",
    "reentered",
    "B-first-missing",
    "B-first-hanging",
    "summary-first-missing",
    "summary-first-hanging",
    "summary-first-stale",
    "displaced"
  ] as const)(`requires direct evidence for a compacted, %s owner after ${reset} reset`, (recovery) =>
    verifyResetAfterCompaction(35, reset, "reject", recovery));
  for (const outcome of ["reject", "exhausted"] as const) {
    it.each([
      31, 32, 33, 35
    ])(`isolates %i unconfirmed terminals across ${outcome} and ${reset} reset`, (count) =>
      verifyResetAfterCompaction(count, reset, outcome));
  }
}

describe("auto run control hook events", () => {
  it("ignores another Home and queued retired subscriptions for the same source root and canvas", async () => {
    const callbacks: ((event: DesktopAutoRunEvent) => void)[] = [];
    createAndStubAutoRunControlBridge({
      onAutoRunChanged: vi.fn((callback) => {
        callbacks.push(callback);
        return () => undefined;
      })
    });
    const { useAutoRunControl } = await loadAutoRunControl();
    const projectA = { ...project, workspaceRoot: "/home-a/projects/demo" };
    const projectB = { ...project, workspaceRoot: "/home-b/projects/demo" };
    const { result, rerender } = renderHook(
      ({ selectedProject }) => {
        const [state, setState] = useState<DesktopAutoRunState | null>(null);
        return useAutoRunControl({
          autoRunState: state,
          openRunWorkspace: vi.fn(),
          selectedCanvasId: "canvas-main",
          selectedBlock: null,
          selectedProject,
          selectedTaskPanelId: null,
          setAutoRunState: setState,
          setError: vi.fn(),
          t: createTranslator("zh-CN"),
          tmuxMonitoringEnabled: true
        });
      },
      { initialProps: { selectedProject: projectA } }
    );
    const queuedA = callbacks.at(-1)!;
    rerender({ selectedProject: projectB });
    const runningA = autoRunState({ phase: "running", stepCount: 7 });
    const eventA = autoRunEvent(runningA, {
      workspaceRoot: projectA.workspaceRoot,
      planweaveHome: "/home-a"
    });
    await act(async () => {
      callbacks.at(-1)!(eventA);
      queuedA(eventA);
    });
    expect(result.current.autoRunState).toBeNull();

    const runningB = autoRunState({ phase: "running", stepCount: 2 });
    const queuedB = callbacks.at(-1)!;
    await act(async () => {
      queuedB(
        autoRunEvent(runningB, { workspaceRoot: projectB.workspaceRoot, planweaveHome: "/home-b" })
      );
    });
    expect(result.current.autoRunState).toEqual(runningB);

    rerender({ selectedProject: projectA });
    await act(async () => {
      queuedA(eventA);
      queuedB(
        autoRunEvent(runningB, { workspaceRoot: projectB.workspaceRoot, planweaveHome: "/home-b" })
      );
    });
    expect(result.current.autoRunState).toEqual(runningB);
    await act(async () => {
      callbacks.at(-1)!(eventA);
    });
    expect(result.current.autoRunState).toEqual(runningA);
  });

  it("updates auto-run state from matching subscription events without polling", async () => {
    const runningState = autoRunState();
    const eventState = autoRunState({
      phase: "pausing",
      stepCount: 1,
      currentRef: selectedBlock.ref,
      updatedAt: "2026-05-23T00:00:01.000Z"
    });
    const { bridge, emitAutoRunEvent } = createAutoRunChangedBridge({
      startAutoRun: vi.fn().mockResolvedValue(runningState),
      getAutoRunState: vi.fn()
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();
    const onAutoRunDerivedStateRefresh = vi.fn().mockResolvedValue(undefined);

    const { result } = renderHook(() => {
      const [autoRunStateValue, setAutoRunState] = useState<DesktopAutoRunState | null>(null);
      return useAutoRunControl({
        autoRunState: autoRunStateValue,
        openRunWorkspace: vi.fn(),
        onAutoRunDerivedStateRefresh,
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState,
        setError: vi.fn(),
        t: createTranslator("zh-CN"),
        tmuxMonitoringEnabled: true
      });
    });

    await act(async () => {
      await result.current.handleAutoRunClick();
    });
    await act(async () => {
      emitAutoRunEvent(autoRunEvent(eventState));
    });

    expect(bridge.getAutoRunState).not.toHaveBeenCalled();
    expect(result.current.autoRunState).toEqual(eventState);
    expect(onAutoRunDerivedStateRefresh).not.toHaveBeenCalled();
  });

  it("adopts an external auto-run event when no local auto-run state exists", async () => {
    const externalRunState = autoRunState({
      runId: "DESKTOP-RUN-EXTERNAL",
      phase: "running",
      updatedAt: "2026-05-23T00:00:03.000Z"
    });
    const { bridge, emitAutoRunEvent } = createAutoRunChangedBridge({
      getAutoRunState: vi.fn()
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();

    const { result } = renderHook(() => {
      const [autoRunStateValue, setAutoRunState] = useState<DesktopAutoRunState | null>(null);
      return useAutoRunControl({
        autoRunState: autoRunStateValue,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState,
        setError: vi.fn(),
        t: createTranslator("zh-CN"),
        tmuxMonitoringEnabled: true
      });
    });

    await act(async () => {
      emitAutoRunEvent(autoRunEvent(externalRunState, { eventType: "run_started" }));
    });

    expect(bridge.onAutoRunChanged).toHaveBeenCalled();
    expect(bridge.getAutoRunState).not.toHaveBeenCalled();
    expect(result.current.autoRunState).toEqual(externalRunState);
  });

  it("adopts an external run_started event over an old settled local run", async () => {
    const oldCompletedState = autoRunState({
      runId: "DESKTOP-RUN-OLD",
      phase: "completed",
      updatedAt: "2026-05-23T00:00:02.000Z"
    });
    const externalRunState = autoRunState({
      runId: "DESKTOP-RUN-EXTERNAL",
      phase: "running",
      updatedAt: "2026-05-23T00:00:03.000Z"
    });
    const { bridge, emitAutoRunEvent } = createAutoRunChangedBridge({
      getAutoRunState: vi.fn()
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();

    const { result } = renderHook(() => {
      const [autoRunStateValue, setAutoRunState] = useState<DesktopAutoRunState | null>(
        oldCompletedState
      );
      return useAutoRunControl({
        autoRunState: autoRunStateValue,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState,
        setError: vi.fn(),
        t: createTranslator("zh-CN"),
        tmuxMonitoringEnabled: true
      });
    });

    await act(async () => {
      emitAutoRunEvent(autoRunEvent(externalRunState, { eventType: "run_started" }));
    });

    expect(bridge.getAutoRunState).not.toHaveBeenCalled();
    expect(result.current.autoRunState).toEqual(externalRunState);
  });

  it("adopts an external run_started event after the current run settles", async () => {
    const runningState = autoRunState({
      runId: "DESKTOP-RUN-CURRENT",
      phase: "running",
      updatedAt: "2026-05-23T00:00:01.000Z"
    });
    const pausedState = autoRunState({
      ...runningState,
      phase: "paused",
      updatedAt: "2026-05-23T00:00:02.000Z"
    });
    const externalRunState = autoRunState({
      runId: "DESKTOP-RUN-EXTERNAL",
      phase: "running",
      updatedAt: "2026-05-23T00:00:03.000Z"
    });
    const { bridge, emitAutoRunEvent } = createAutoRunChangedBridge({
      getAutoRunState: vi.fn(),
      getLatestAutoRunSummaryWithDiagnostics: vi.fn().mockResolvedValue({
        state: externalRunState,
        diagnostics: []
      })
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();

    const { result } = renderHook(() => {
      const [autoRunStateValue, setAutoRunState] = useState<DesktopAutoRunState | null>(
        runningState
      );
      return useAutoRunControl({
        autoRunState: autoRunStateValue,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState,
        setError: vi.fn(),
        t: createTranslator("zh-CN"),
        tmuxMonitoringEnabled: true
      });
    });

    await act(async () => {
      emitAutoRunEvent(autoRunEvent(pausedState, { eventType: "phase_change" }));
    });
    await act(async () => {
      emitAutoRunEvent(autoRunEvent(externalRunState, { eventType: "run_started" }));
    });

    expect(bridge.getLatestAutoRunSummaryWithDiagnostics).toHaveBeenCalledOnce();
    expect(bridge.getAutoRunState).not.toHaveBeenCalled();
    expect(result.current.autoRunState).toEqual(externalRunState);
  });

  it("refreshes graph data once after an auto-run event reaches a settled phase", async () => {
    const runningState = autoRunState();
    const pausedState = autoRunState({
      phase: "paused",
      stepCount: 1,
      currentRef: selectedBlock.ref,
      currentExecutor: "codex",
      elapsedMs: 1000,
      latestOutputSummary: "paused after block",
      latestRecordId: "T-ALPHA#B-001::RUN-001",
      latestRecordPath: "/tmp/metadata.json",
      updatedAt: "2026-05-23T00:00:01.000Z"
    });
    const { bridge, emitAutoRunEvent } = createAutoRunChangedBridge();
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();
    const onAutoRunDerivedStateRefresh = vi.fn().mockResolvedValue(undefined);

    const { result } = renderHook(() => {
      const [autoRunStateValue, setAutoRunState] = useState<DesktopAutoRunState | null>(null);
      return useAutoRunControl({
        autoRunState: autoRunStateValue,
        openRunWorkspace: vi.fn(),
        onAutoRunDerivedStateRefresh,
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState,
        setError: vi.fn(),
        t: createTranslator("zh-CN"),
        tmuxMonitoringEnabled: true
      });
    });

    await act(async () => {
      result.current.setAutoRunState(runningState);
    });
    await act(async () => {
      emitAutoRunEvent(autoRunEvent(pausedState, { eventType: "phase_change" }));
    });

    expect(onAutoRunDerivedStateRefresh).toHaveBeenCalledTimes(1);
  });
});

it.each([
  "pause",
  "resume",
  "stop"
] as const)("refuses %s when the same run ID lookup belongs to another Home", async (command) => {
  const owner = autoRunState({ phase: command === "resume" ? "paused" : "running" });
  const foreign = autoRunState({
    ...owner,
    statePath: "/other-home/run/state.json",
    eventLogPath: "/other-home/run/events.ndjson"
  });
  const bridge = createAndStubAutoRunControlBridge({
    getAutoRunState: vi.fn().mockResolvedValue(foreign),
    pauseAutoRun: vi.fn().mockResolvedValue(foreign),
    resumeAutoRun: vi.fn().mockResolvedValue(foreign),
    stopAutoRun: vi.fn().mockResolvedValue(foreign)
  });
  const setError = vi.fn();
  const { useAutoRunControl } = await loadAutoRunControl();
  const { result } = renderHook(() =>
    useAutoRunControl({
      autoRunState: owner,
      openRunWorkspace: vi.fn(),
      selectedCanvasId: "canvas-main",
      selectedBlock: null,
      selectedProject: project,
      selectedTaskPanelId: null,
      setAutoRunState: vi.fn(),
      setError,
      t: createTranslator("en"),
      tmuxMonitoringEnabled: false
    })
  );
  await act(() =>
    command === "stop" ? result.current.stopAutoRunClick() : result.current.handleAutoRunClick()
  );
  expect(bridge.pauseAutoRun).not.toHaveBeenCalled();
  expect(bridge.resumeAutoRun).not.toHaveBeenCalled();
  expect(bridge.stopAutoRun).not.toHaveBeenCalled();
  expect(setError).toHaveBeenCalledWith("auto_run_scope_mismatch");
});

describe("auto run ownership confirmation", () => {
  for (const phase of ["running", "pausing", "paused", "manual"] as const) {
    it.each([
      "running",
      "paused",
      "manual",
      "stopped",
      "completed",
      "failed",
      "blocked"
    ] as const)(`merges ${phase} with a successor's %s event only once`, (observed) => {
      const h = handoff(phase);
      const pending = h.verify(h.b, "run_started");
      const latest = { ...h.b, phase: observed, stepCount: 2 };
      expect(h.event(latest)).toBe("ignored");
      expect(h.event(latest)).toBe("ignored");
      expect(h.event(h.b, "run_started")).toBe("ignored");
      expect(h.trace).toEqual([]);
      const ended = { ...h.a, phase: "stopped" as const };
      h.event(ended);
      pending.resolve(h.b);
      expect(h.trace).toEqual([ended, latest]);
      expect(h.event(h.a, "run_started")).toBe("ignored");
      expect(h.coordinator.current).toEqual(latest);
    });
  }
  it.each([
    "reset",
    "session",
    "new-event"
  ] as const)("retires pending confirmation on %s", (mode) => {
    const h = handoff();
    const old = h.verify(h.b, "run_started");
    if (mode === "reset") h.publish({ kind: "reset" });
    if (mode === "session") h.publish({ kind: "summary", summary: h.summary(h.c) });
    if (mode === "new-event") h.verify(h.c, "run_started").resolve(h.c);
    expect(old.resolve(h.b)).toBe("ignored");
    expect(old.reject()).toBe("ignored");
    expect(h.trace).toEqual([mode === "reset" ? null : h.c]);
  });
  it.each([
    { runSessionId: "invalid" },
    { statePath: "/wrong" },
    { eventLogPath: "/wrong" },
    { scope: { kind: "task" as const, taskId: "T-001" } }
  ])("isolates a conflicting identity %j", (patch) => {
    const h = handoff();
    const pending = h.verify(h.b, "run_started");
    h.event({ ...h.b, ...patch, phase: "failed" });
    const real = { ...h.b, phase: "blocked" as const };
    h.event(real);
    h.publish({ kind: "summary", summary: h.summary(h.b) });
    expect(pending.reject()).toBe("ignored");
    expect(h.trace).toEqual([real]);
  });
  it("rechecks on a fresh event after failure and never replays the rejected query", () => {
    const h = handoff();
    const failed = h.verify(h.b, "run_started");
    expect(failed.reject()).toEqual({ error: "failed" });
    const ended = { ...h.b, phase: "completed" as const };
    const retry = h.verify(ended, "run_completed");
    expect(failed.resolve(h.b)).toBe("ignored");
    retry.resolve(h.b);
    expect(h.trace).toEqual([ended]);
  });
  it("admits a verified terminal even when the start event was lost", () => {
    const h = handoff();
    const ended = { ...h.b, phase: "stopped" as const };
    const pending = h.verify(ended, "run_stopped");
    pending.resolve(h.b);
    expect(h.trace).toEqual([ended]);
  });
});

it.each([
  "null",
  "conflict",
  "previous"
] as const)("reconfirms a %s response at most once", (mode) => {
  const h = handoff();
  const query = h.verify(h.b, "run_started");
  const unexpected =
    mode === "null" ? null : mode === "previous" ? h.a : { ...h.b, runSessionId: "unexpected" };
  const retry = query.resolve(unexpected);
  if (typeof retry !== "object" || !("verify" in retry)) throw new Error("missing recheck");
  expect(query.resolve(h.b)).toBe("ignored");
  const request = { isCurrent: () => true, matchesRun: () => true, isLatestOperation: () => true };
  expect(
    h.publish({
      kind: "confirmation",
      check: retry.verify,
      request,
      summary: h.summary(unexpected)
    })
  ).toBe("ignored");
  expect(h.trace).toEqual([]);
  const latest = { ...h.b, phase: "manual" as const };
  h.verify(latest, "phase_change").resolve(h.b);
  expect(h.trace).toEqual([latest]);
});

it("keeps authorization of an admitted retry separate from a same-version eligibility refresh", () => {
  const h = handoff();
  const request = { isCurrent: () => true, matchesRun: () => true };
  const granted = {
    ...h.b,
    phase: "blocked" as const,
    retryBlockVersion: "one",
    retryBlock: { ref: "T-001#B-001", eligible: true, reason: "pending" }
  };
  const released = { ...granted, retryBlock: { ...granted.retryBlock, eligible: false } };
  const query = h.verify(granted, "run_blocked");
  query.resolve(released);
  expect(h.coordinator.current).toEqual(released);
  h.coordinator.syncSelection(granted, request);
  const retry = h.coordinator.retryAuthority(granted, null);
  h.coordinator.syncSelection(released, request);
  expect(h.coordinator.current).toEqual(released);
  expect(retry.current(null)).toBe(true);
  retry.release();
});

it.each([
  "progress",
  "terminal"
] as const)("keeps C's confirmation across a displaced same-tick B %s", (mode) => {
  const h = handoff();
  const b = h.verify(h.b, "run_started");
  const c = h.verify(h.c, "run_started");
  if (mode === "terminal") h.event({ ...h.a, phase: "stopped" });
  const stale = { ...h.b, phase: mode === "progress" ? ("paused" as const) : ("stopped" as const) };
  expect(h.event(stale)).toBe("ignored");
  expect(b.resolve(h.b)).toBe("ignored");
  expect(c.resolve(h.c)).toBe("published");
  expect(h.event(h.b, "run_started")).toBe("ignored");
  expect(h.event(stale)).toBe("ignored");
  expect(h.coordinator.current).toEqual(h.c);
  expect(h.trace).toEqual(mode === "progress" ? [h.c] : [{ ...h.a, phase: "stopped" }, h.c]);
});

it.each([
  "early",
  "late",
  "reject",
  "hanging",
  "return",
  "remount"
] as const)("retires a lookup across a changed package fingerprint (%s)", async (mode) => {
  const h = handoff();
  const old = deferred<ReturnType<typeof h.summary>>();
  const phase = mode === "hanging" ? "stopped" : "paused";
  const observed = { ...h.b, phase } as const;
  const fresh = deferred<ReturnType<typeof h.summary>>();
  const lookup = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
  const setError = vi.fn();
  const { bridge, emitAutoRunEvent } = createAutoRunChangedBridge({
    getLatestAutoRunSummaryWithDiagnostics: lookup
  });
  stubAutoRunControlBridge(bridge);
  const { useAutoRunControl } = await loadAutoRunControl();
  const mount = () =>
    renderHook(
      (scopeIdentity: string) =>
        useAutoRunControl(
          defaultAutoRunControlArgs({
            selectedProject: project,
            autoRunCoordinator: h.coordinator,
            autoRunState: h.coordinator.current,
            startAutoRunScope: Object.assign(async () => undefined, { scopeIdentity }),
            setError
          })
        ),
      { initialProps: "first" }
    );
  const hook = mount();
  act(() => emitAutoRunEvent(autoRunEvent(h.b, { eventType: "run_started" })));
  expect(lookup).toHaveBeenCalledOnce();
  if (mode === "remount") {
    hook.unmount();
    mount();
  } else {
    hook.rerender("second");
    if (mode === "return") hook.rerender("first");
  }
  if (mode === "early") await act(async () => old.resolve(h.summary(h.b)));
  const emit = () => emitAutoRunEvent(autoRunEvent(observed, { eventType: `run_${phase}` }));
  act(emit);
  expect(lookup).toHaveBeenCalledTimes(2);
  if (mode === "reject") await act(async () => old.reject(new Error("obsolete query")));
  else if (mode !== "early" && mode !== "hanging")
    await act(async () => old.resolve(h.summary(h.b)));
  act(emit);
  expect(h.trace).toEqual([]);
  expect(lookup).toHaveBeenCalledTimes(2);
  await act(async () => fresh.resolve(h.summary(observed)));
  expect(h.trace).toEqual([observed]);
  expect(setError).not.toHaveBeenCalledWith("obsolete query");
});

it.each([
  "ordinary",
  "empty",
  "displaced"
] as const)("keeps C pending across an older ordinary B summary (%s)", (mode) => {
  const h = handoff();
  const b = { ...h.b, startedAt: "2026-05-23T00:00:01.000Z" };
  const c = { ...h.c, startedAt: "2026-05-23T00:00:02.000Z" };
  const old = mode === "displaced" ? h.verify(b, "run_started") : null;
  const pending = h.verify(c, "run_started");
  h.publish({
    kind: "summary",
    current: () => true,
    summary: h.summary(mode === "empty" ? null : b)
  });
  old?.resolve(b);
  expect(h.trace).toEqual([]);
  pending.resolve(c);
  expect(h.trace).toEqual([c]);
  expect(h.coordinator.current).toEqual(c);
});

for (const phase of ["running", "pausing", "paused", "manual"] as const) {
  it.each([
    "step",
    "record"
  ] as const)(`keeps committed %s progress for ${phase} in either order`, (evidence) => {
    for (const reverse of [false, true]) {
      const h = handoff();
      const next = { ...h.b, phase, stepCount: 1, latestRecordId: "r1", latestRecordPath: "/B/r1" };
      const earlier = { ...h.b, stepCount: evidence === "step" ? 0 : 1 };
      const pending = h.verify(reverse ? next : earlier, "phase_change");
      pending.resolve(reverse ? earlier : next);
      expect(h.trace).toEqual([next]);
      h.publish({ kind: "summary", summary: h.summary(earlier) });
      h.event(earlier);
      expect(h.trace).toEqual([next]);
    }
  });
}

it.each([
  "paused",
  "stopped"
] as const)("reconciles stronger %s evidence from the first unseen successor response", (phase) => {
  const h = handoff();
  const c = {
    ...h.c,
    startedAt: "2026-05-23T00:00:03.000Z",
    updatedAt: "2026-05-23T00:00:03.000Z"
  };
  const progressed = { ...c, phase, stepCount: phase === "paused" ? 1 : 0 };
  const first = h.verify(h.b, "run_started");
  const again = first.resolve(progressed);
  if (typeof again !== "object" || !("verify" in again)) throw new Error("missing recheck");
  expect(h.trace).toEqual([]);
  const request = { isCurrent: () => true, matchesRun: () => true };
  expect(
    h.publish({ kind: "confirmation", check: again.verify, request, summary: h.summary(c) })
  ).toBe("published");
  expect(h.trace).toEqual([progressed]);
  expect(first.reject()).toBe("ignored");
});

it.each([
  { runSessionId: "another" },
  { statePath: "/wrong" },
  { eventLogPath: "/other" },
  { scope: { kind: "task" as const, taskId: "T-001" } }
])("requires consistent evidence for a missed owner and can recover after %j", (invalid) => {
  const h = handoff();
  const c = {
    ...h.c,
    startedAt: "2026-05-23T00:00:03.000Z",
    updatedAt: "2026-05-23T00:00:03.000Z"
  };
  const again = h.verify(h.b, "run_started").resolve(c);
  if (typeof again !== "object" || !("verify" in again)) throw new Error("missing recheck");
  const request = { isCurrent: () => true, matchesRun: () => true };
  expect(
    h.publish({
      kind: "confirmation",
      check: again.verify,
      request,
      summary: h.summary({ ...c, ...invalid })
    })
  ).toBe("ignored");
  expect(h.trace).toEqual([]);
  h.verify(c, "run_started").resolve(c);
  expect(h.trace).toEqual([c]);
});

it.each([
  "verified",
  "start",
  "command",
  "reset"
] as const)("keeps verification separate from a displaced %s", (kind) => {
  const h = handoff();
  const b = {
    ...h.b,
    startedAt: "2026-05-23T00:00:01.000Z",
    updatedAt: "2026-05-23T00:00:01.000Z"
  };
  const c = {
    ...h.c,
    startedAt: "2026-05-23T00:00:02.000Z",
    updatedAt: "2026-05-23T00:00:02.000Z"
  };
  const request = { isCurrent: () => true, matchesRun: () => true };
  if (kind === "start") h.coordinator.beginStart({ ...request, cancelled: false }, vi.fn());
  const pending = h.verify(c, "run_started");
  if (kind === "reset") {
    h.publish({ kind: "summary", summary: h.summary(null) });
    expect(h.trace).toEqual([]);
    h.publish({ kind: "reset" });
    expect(pending.resolve(c)).toBe("ignored");
    expect(h.trace).toEqual([null]);
    return;
  }
  if (kind === "verified") h.publish({ kind, summary: h.summary(b) });
  else h.publish({ kind, state: b, request });
  expect(h.trace).toEqual([]);
  pending.resolve(c);
  expect(h.trace).toEqual([c]);
});

it.each([
  ["paused", "running"],
  ["running", "paused"]
] as const)("keeps %s across an indistinguishable stale %s refresh", (current, phase) => {
  const h = handoff(current);
  h.publish({ kind: "summary", summary: h.summary({ ...h.a, phase }) });
  expect(h.trace).toEqual([]);
  expect(h.coordinator.current).toEqual(h.a);
});

registerHandoffMatrix();

it("accepts a strictly newer C from a summary read started before B verification", () => {
  const h = sequentialRuns();
  const current = h.coordinator.captureSummaryRead(() => true);
  const pending = h.verify(h.b, "run_started");
  expect(h.trace).toEqual([]);
  expect(h.publish({ kind: "summary", summary: h.summary(h.c), current })).toBe("published");
  expect(h.coordinator.current).toEqual(h.c);
  expect(pending.resolve(h.b)).toBe("ignored");
  expect(pending.reject()).toBe("ignored");
  expect(h.trace).toEqual([h.c]);
});

it.each(permutations("ABSC"))("keeps the authoritative successor in order %s", (order) => {
  const h = sequentialRuns();
  const again = h.verify(h.b, "run_started").resolve(h.c);
  if (typeof again !== "object" || !("verify" in again)) throw new Error("missing recheck");
  const ended = { ...h.a, phase: "stopped" as const };
  let confirmed = false;
  let stopped = false;
  for (const key of order) {
    if (key === "A") h.event(ended, "run_stopped");
    if (key === "B") h.event({ ...h.b, phase: "stopped" }, "run_stopped");
    if (key === "S") h.publish({ kind: "summary", summary: h.summary(h.b), current: () => true });
    if (key === "C")
      h.publish({
        kind: "confirmation",
        check: again.verify,
        request: h.request,
        summary: h.summary(h.c)
      });
    if (key === "C") confirmed = true;
    if (key === "A" && !confirmed) stopped = true;
    expect(h.trace).toEqual([...(stopped ? [ended] : []), ...(confirmed ? [h.c] : [])]);
    expect(h.coordinator.current).toEqual(confirmed ? h.c : stopped ? ended : h.a);
  }
  expect(h.coordinator.current).toEqual(h.c);
  expect(h.trace).toEqual(order.indexOf("A") < order.indexOf("C") ? [ended, h.c] : [h.c]);
});

for (const outcome of ["reject", "exhausted"] as const) {
  it.each([
    ...permutations("ABSC"),
    "early-B-CSA"
  ])(`retains stopped B when C is ${outcome} in order %s`, (order) => {
    const h = sequentialRuns();
    const first = h.verify(h.b, "run_started");
    const ended = { ...h.b, phase: "stopped" as const };
    let stopped = false;
    function stopB() {
      h.event(ended, "run_stopped");
      stopped = true;
    }
    if (order.startsWith("early")) stopB();
    const again = first.resolve(h.c);
    if (typeof again !== "object" || !("verify" in again)) throw new Error("missing recheck");
    const refresh = () =>
      h.publish({ kind: "summary", summary: h.summary(h.b), current: () => true });
    const request = { ...h.request, isLatestOperation: () => true };
    for (const key of order.startsWith("early") ? "CSA" : order) {
      const start = h.trace.length;
      if (key === "A") h.event({ ...h.a, phase: "stopped" }, "run_stopped");
      if (key === "B") stopB();
      if (key === "S") refresh();
      if (key === "C") {
        if (outcome === "reject")
          h.publish({ kind: "failure", check: again.verify, request, error: "unavailable" });
        else
          h.publish({
            kind: "confirmation",
            check: again.verify,
            request,
            summary: h.summary(h.b)
          });
      }
      for (const state of [...h.trace.slice(start), h.coordinator.current]) {
        expect(state?.runId).not.toBe(h.c.runId);
        if (stopped && state?.runId === h.b.runId) expect(state).toEqual(ended);
      }
    }
    for (let i = 0; i < 3; i++) {
      refresh();
      if (h.coordinator.current?.runId === h.b.runId) expect(h.coordinator.current).toEqual(ended);
    }
    expect(h.coordinator.current).toEqual(ended);
  });
}

it.each([
  "failed",
  "exhausted"
] as const)("recovers ordinary B after %s conflicting evidence", (mode) => {
  const h = sequentialRuns();
  const wrong = { ...h.b, runSessionId: "wrong", statePath: "/wrong" };
  const first = h.verify(wrong, "run_started");
  if (mode === "failed") first.reject();
  else {
    const again = first.resolve(h.b);
    if (typeof again !== "object" || !("verify" in again)) throw new Error("missing recheck");
    h.publish({
      kind: "confirmation",
      check: again.verify,
      request: h.request,
      summary: h.summary(h.b)
    });
  }
  h.event({ ...h.a, phase: "stopped" }, "run_stopped");
  for (let i = 0; i < 3; i++)
    h.publish({ kind: "summary", summary: h.summary(h.b), current: () => true });
  expect(h.coordinator.current).toEqual(h.b);
});

it("retains a stopped successor while a late started event crosses the second query", () => {
  const h = sequentialRuns();
  const ended = { ...h.c, phase: "stopped" as const };
  const again = h.verify(h.b, "run_started").resolve(ended);
  if (typeof again !== "object" || !("verify" in again)) throw new Error("missing recheck");
  expect(h.event(h.c, "run_started")).toBe("ignored");
  h.publish({
    kind: "confirmation",
    check: again.verify,
    request: h.request,
    summary: h.summary(h.c)
  });
  expect(h.trace).toEqual([ended]);
  expect(h.event(h.c, "run_started")).toBe("ignored");
  expect(h.coordinator.current).toEqual(ended);
});

it.each([
  "failed",
  "exhausted"
] as const)("releases a %s C candidate for real earlier B", (mode) => {
  const h = sequentialRuns();
  const first = h.verify(h.c, "run_started");
  if (mode === "failed") first.reject();
  else {
    const again = first.resolve(null);
    if (typeof again !== "object" || !("verify" in again)) throw new Error("missing recheck");
    h.publish({
      kind: "confirmation",
      check: again.verify,
      request: h.request,
      summary: h.summary(null)
    });
  }
  h.event({ ...h.a, phase: "stopped" }, "run_stopped");
  for (let n = 0; n < 3; n++)
    h.publish({ kind: "summary", summary: h.summary(h.b), current: () => true });
  expect(h.coordinator.current).toEqual(h.b);
  const paused = { ...h.b, phase: "paused" as const };
  h.event(paused, "run_paused");
  expect(h.coordinator.current).toEqual(paused);
  expect(first.resolve(h.c)).toBe("ignored");
});

it.each([
  "diagnostics",
  "expired",
  "start",
  "lookup",
  "lookup-diagnostics"
] as const)("does not clear a run on empty %s evidence", (mode) => {
  const h = sequentialRuns();
  const request = { ...h.request, cancelled: false };
  if (mode === "start") h.coordinator.beginStart(request, vi.fn());
  const pending = mode.startsWith("lookup") ? h.verify(h.b, "run_started") : null;
  const diagnostics = mode.endsWith("diagnostics")
    ? [{ code: "broken", message: "partial read" }]
    : [];
  h.publish({
    kind: "summary",
    current: () => mode !== "expired",
    summary: { state: null, diagnostics }
  });
  expect(h.coordinator.current).toEqual(h.a);
  expect(h.coordinator.snapshot().diagnostics).toEqual(diagnostics);
  if (pending) {
    pending.resolve(h.b);
    expect(h.coordinator.current).toEqual(h.b);
    expect(h.coordinator.snapshot().diagnostics).toEqual([]);
  }
});

it("releases query ownership after reset and admits a reentered run", () => {
  const h = sequentialRuns();
  const pending = h.verify(h.c, "run_started");
  h.publish({ kind: "reset" });
  h.publish({ kind: "summary", current: () => true, summary: h.summary(h.b) });
  expect(pending.resolve(h.c)).toBe("ignored");
  expect(pending.reject()).toBe("ignored");
  expect(h.trace).toEqual([null, h.b]);
});

it.each(["pending", "same-tick"] as const)("rejects %s pre-reset events after reset", (mode) => {
  const h = handoff();
  if (mode === "pending") {
    const query = h.verify(h.b, "run_started");
    h.publish({ kind: "reset" });
    expect(h.event(h.b, "run_started")).toBe("ignored");
    expect(query.resolve(h.b)).toBe("ignored");
    expect(h.trace).toEqual([null]);
  } else {
    h.publish({ kind: "reset" });
    h.publish({ kind: "summary", summary: h.summary(h.b), current: () => true });
    expect(h.event(h.a, "run_started")).toBe("ignored");
    expect(h.trace).toEqual([null, h.b]);
  }
});

it("retires both a pending start and its candidate when reset precedes confirmation", () => {
  const h = sequentialRuns();
  const retired = vi.fn();
  h.coordinator.beginStart({ ...h.request, cancelled: false }, retired);
  const query = h.verify(h.b, "run_started");
  h.publish({ kind: "reset" });
  expect(retired).toHaveBeenCalledOnce();
  expect(h.coordinator.localStart.current).toBeNull();
  expect(h.event(h.b, "run_started")).toBe("ignored");
  expect(query.resolve(h.b)).toBe("ignored");
  expect(h.trace).toEqual([null]);
});

for (const timing of ["before-C", "before-D", "during-D"] as const) {
  it.each([
    {},
    { runSessionId: "foreign" },
    { statePath: "/foreign/state" },
    { eventLogPath: "/foreign/events" },
    { scope: { kind: "task" as const, taskId: "T-003" } }
  ])(`recovers B stopped ${timing} when D fails after C with competing identity %j`, (patch) => {
    const h = sequentialRuns();
    const first = h.verify(h.b, "run_started");
    const ended = { ...h.b, phase: "stopped" as const };
    const conflict = { ...h.b, ...patch, phase: "failed" as const };
    const stopB = () => h.event(ended, "run_stopped");
    if (Object.keys(patch).length) h.event(conflict, "run_failed");
    if (timing === "before-C") stopB();
    const again = first.resolve(h.c);
    if (typeof again !== "object" || !("verify" in again)) throw new Error("missing C check");
    if (timing === "before-D") stopB();
    const at = "2026-05-23T00:00:03.000Z";
    const d = autoRunState({
      runId: "D",
      runSessionId: "D",
      statePath: "/D",
      eventLogPath: "/D/log",
      startedAt: at,
      updatedAt: at
    });
    const last = h.verify(d, "run_started");
    if (timing === "during-D") stopB();
    if (Object.keys(patch).length) h.event(conflict, "run_failed");
    expect(h.trace).toEqual([]);
    expect(
      h.publish({
        kind: "confirmation",
        check: again.verify,
        request: h.request,
        summary: h.summary(h.c)
      })
    ).toBe("ignored");
    expect(last.reject()).toEqual({ error: "failed" });
    const aStopped = { ...h.a, phase: "stopped" as const };
    h.event(aStopped, "run_stopped");
    for (let i = 0; i < 3; i++)
      h.publish({ kind: "summary", summary: h.summary(h.b), current: () => true });
    expect(h.coordinator.current).toEqual(ended);
    for (const state of h.trace)
      expect(state).toEqual(state?.runId === h.a.runId ? aStopped : ended);
    expect(last.resolve(d)).toBe("ignored");
    expect(first.resolve(h.b)).toBe("ignored");
    expect(h.coordinator.current).toEqual(ended);
  });
}

it.each([
  { runSessionId: "foreign" },
  { statePath: "/foreign/state" },
  { eventLogPath: "/foreign/events" },
  { scope: { kind: "task" as const, taskId: "T-003" } },
  { startedAt: "2026-05-23T00:00:00.500Z" },
  { startedAt: "2026-05-23T00:00:01.500Z", updatedAt: "2026-05-23T00:00:01.500Z" }
])("confirms the real stopped B after an impostor starts first %j", (patch) => {
  const h = sequentialRuns();
  const wrong = { ...h.b, ...patch };
  const pending = h.verify(wrong, "run_started");
  const ended = { ...h.b, phase: "stopped" as const };
  expect(h.event(ended, "run_stopped")).toBe("ignored");
  expect(h.coordinator.current).toEqual(h.a);
  expect(h.trace).toEqual([]);
  expect(pending.resolve(h.b)).toBe("published");
  expect(h.coordinator.current).toEqual(ended);
  expect(h.trace).toEqual([ended]);
  expect(pending.resolve(wrong)).toBe("ignored");
  expect(pending.reject()).toBe("ignored");
  expect(h.event(h.b, "run_started")).toBe("ignored");
  expect(h.trace).toEqual([ended]);
});

const identityChanges = [
  { runSessionId: "foreign" },
  { statePath: "/foreign/state" },
  { eventLogPath: "/foreign/events" },
  { scope: { kind: "task" as const, taskId: "T-003" } },
  { startedAt: "2026-05-23T00:00:00.500Z" },
  { startedAt: "2026-05-23T00:00:01.500Z", updatedAt: "2026-05-23T00:00:01.500Z" }
];

it.each([
  "leave",
  "reset",
  "external",
  "retired",
  "rejected",
  "weaker",
  "during-C",
  "confirmed-first",
  ...identityChanges
] as const)("isolates an old B check after promotion: %j", verifyPromotedBoundary);

it("retires a captured summary with its expired scope even if the project is current", () => {
  const h = sequentialRuns();
  const old = h.verify(h.b, "run_started");
  const current = h.coordinator.captureSummaryRead(() => true);
  h.leave();
  expect(h.publish({ kind: "summary", current, summary: h.summary(h.b) })).toBe("ignored");
  expect(old.resolve(h.b)).toBe("ignored");
  expect(old.reject()).toBe("ignored");
  expect(h.coordinator.current).toEqual(h.a);
  expect(h.trace).toEqual([]);
  const fresh = h.coordinator.captureSummaryRead(() => true);
  h.publish({ kind: "summary", current: fresh, summary: h.summary(h.c) });
  expect(h.trace).toEqual([h.c]);
});

for (const order of ["B-first", "C-first"] as const) {
  it.each([
    "reject",
    "confirm",
    "reset",
    "leave"
  ] as const)(`retains a displaced B confirmation only in its valid context (${order}, %s)`, (mode) =>
    verifyDisplacedReply(mode, order));
}

for (const order of ["repeat", "single", "reverse"] as const) {
  it.each(identityChanges)(`rejects unverified B after A stopped (${order}) %j`, (patch) =>
    verifyConflictAfterStop(patch, order));
}

for (const order of ["wrong-first", "real-first"] as const) {
  for (const outcome of ["reject", "empty", "previous", "direct"] as const) {
    it.each(identityChanges)(`keeps the real B terminal across ${order} ${outcome} %j`, (patch) =>
      verifyConflictingIdentity(patch, order, outcome));
  }
}

for (const source of ["missing-start", "second-reply", "ordinary", "later-owner"] as const) {
  it.each([
    "stopped",
    "completed",
    "failed",
    "blocked"
  ] as const)(`retains the ${source} terminal %s without prematurely granting ownership`, (phase) =>
    verifyHiddenTerminal(source, phase));
}

it("recovers each confirmed terminal after multiple handoff replacements", verifyDisplacedRuns);

it.each(["terminal", "successor"] as const)(
  "retains safety through 35 unconfirmed runs and recovers a confirmed %s",
  verifyLongHandoff
);
