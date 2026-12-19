import type { DesktopAutoRunState } from "@planweave-ai/runtime";
import { expect } from "vitest";
import { createAutoRunCoordinator } from "../../renderer/run/autoRunCoordinator";
import { autoRunEvent, autoRunState, project } from "./autoRunControlHarness";

export function handoff(previous: DesktopAutoRunState["phase"] = "running") {
  const coordinator = createAutoRunCoordinator();
  const a = autoRunState({ runId: "A", phase: previous });
  const b = autoRunState({
    runId: "B",
    runSessionId: "B",
    statePath: "/B",
    eventLogPath: "/B/log"
  });
  const c = autoRunState({
    runId: "C",
    runSessionId: "C",
    statePath: "/C",
    eventLogPath: "/C/log"
  });
  const publish = coordinator.publish;
  const summary = (state: DesktopAutoRunState | null) => ({ state, diagnostics: [] });
  const event = (state: DesktopAutoRunState, eventType = "phase_change") =>
    publish({
      kind: "event",
      event: autoRunEvent(state, { eventType }),
      project,
      canvasId: "canvas-main",
      request
    });
  publish({ kind: "summary", summary: summary(a) });
  const trace: (DesktopAutoRunState | null)[] = [];
  coordinator.subscribe(() => trace.push(coordinator.current));
  let selected = true;
  const request = {
    isCurrent: () => selected,
    matchesRun: () => true,
    isLatestOperation: () => true
  };
  const leave = () => {
    selected = false;
    coordinator.retireExpiredContext();
  };
  const verify = (state: DesktopAutoRunState, type: string) => {
    const result = event(state, type);
    if (typeof result !== "object" || !("verify" in result))
      throw new Error("missing verification");
    const check = result.verify;
    return {
      resolve: (next: DesktopAutoRunState | null) =>
        publish({ kind: "confirmation", check, request, summary: summary(next) }),
      reject: () => publish({ kind: "failure", check, request, error: "failed" })
    };
  };
  return { a, b, c, coordinator, trace, event, verify, publish, summary, leave };
}

export function sequentialRuns() {
  const h = handoff();
  function later(state: DesktopAutoRunState, n: number) {
    const at = `2026-05-23T00:00:0${n}.000Z`;
    return { ...state, startedAt: at, updatedAt: at };
  }
  return {
    ...h,
    b: later(h.b, 1),
    c: later(h.c, 2),
    request: { isCurrent: () => true, matchesRun: () => true }
  };
}

type Handoff = ReturnType<typeof sequentialRuns>;

function recheck(
  h: Handoff,
  result: ReturnType<Handoff["event"]>,
  next: DesktopAutoRunState | null
) {
  if (typeof result !== "object" || !("verify" in result)) throw new Error("missing recheck");
  return h.publish({
    kind: "confirmation",
    check: result.verify,
    request: h.request,
    summary: h.summary(next)
  });
}

function recover(h: Handoff, owner: DesktopAutoRunState, expected: DesktopAutoRunState) {
  const previous = h.coordinator.current;
  const from = h.trace.length;
  let confirmed = false;
  for (let i = 0; i < 3; i++) {
    h.publish({ kind: "summary", summary: h.summary(owner), current: () => true });
    if (h.coordinator.current?.runId === owner.runId) confirmed = true;
    expect(h.coordinator.current).toEqual(confirmed ? expected : previous);
  }
  expect(h.coordinator.current).toEqual(expected);
  for (const state of h.trace.slice(from)) expect(state).toEqual(expected);
}

export function verifyConflictingIdentity(
  patch: Partial<DesktopAutoRunState>,
  order: "wrong-first" | "real-first",
  outcome: "reject" | "empty" | "previous" | "direct"
) {
  const h = sequentialRuns();
  const wrong = { ...h.b, ...patch };
  const stopped = { ...h.b, phase: "stopped" as const };
  const first =
    order === "wrong-first" ? h.verify(wrong, "run_started") : h.verify(stopped, "run_stopped");
  if (order === "wrong-first") h.event(stopped, "run_stopped");
  else h.event(wrong, "run_started");
  expect(h.coordinator.current).toEqual(h.a);
  expect(h.trace).toEqual([]);
  if (outcome === "reject") expect(first.reject()).toEqual({ error: "failed" });
  else if (outcome === "direct") {
    expect(first.resolve(h.b)).toBe("published");
    expect(h.trace).toEqual([stopped]);
  } else {
    const again = first.resolve(outcome === "previous" ? h.a : null);
    expect(h.trace.every((state) => state?.runId === h.a.runId)).toBe(true);
    recheck(h, again, h.b);
  }
  recover(h, h.b, stopped);
  for (const state of h.trace) expect(state).toEqual(stopped);
  expect(first.reject()).toBe("ignored");
  expect(first.resolve(wrong)).toBe("ignored");
  expect(h.event(wrong, "run_started")).toBe("ignored");
  expect(h.coordinator.current).toEqual(stopped);
}

export function verifyConflictAfterStop(
  patch: Partial<DesktopAutoRunState>,
  order: "repeat" | "single" | "reverse"
) {
  const h = sequentialRuns();
  const wrong = { ...h.b, ...patch };
  const aEnded = { ...h.a, phase: "stopped" as const };
  const bEnded = { ...h.b, phase: "stopped" as const };
  const first =
    order === "reverse" ? h.verify(bEnded, "run_stopped") : h.verify(wrong, "run_started");
  if (order === "reverse") h.event(wrong, "run_started");
  else h.event(bEnded, "run_stopped");
  expect(first.reject()).toEqual({ error: "failed" });
  expect(h.trace).toEqual([]);
  h.event(aEnded, "run_stopped");
  expect(h.trace).toEqual([aEnded]);
  const next = order === "single" ? "ignored" : h.event(wrong, "run_started");
  expect(h.coordinator.commandAuthority("stop", wrong, () => h.request)).toBeNull();
  expect(h.trace).toEqual([aEnded]);
  if (typeof next === "object" && "verify" in next) recheck(h, next, h.b);
  recover(h, h.b, bEnded);
  expect(h.trace[0]).toEqual(aEnded);
  for (const state of h.trace.slice(1)) expect(state).toEqual(bEnded);
  expect(first.resolve(wrong)).toBe("ignored");
  expect(h.coordinator.commandAuthority("stop", wrong, () => h.request)).toBeNull();
  expect(h.coordinator.current).toEqual(bEnded);
}

export function verifyDisplacedReply(
  mode: "reject" | "confirm" | "reset" | "leave",
  order: "B-first" | "C-first"
) {
  const h = sequentialRuns();
  const b = h.verify(h.b, "run_started");
  const c = h.verify(h.c, "run_started");
  const ended = { ...h.b, phase: "stopped" as const };
  if (mode === "reset") h.publish({ kind: "reset" });
  if (mode === "leave") h.leave();
  const late = () => {
    const before = [...h.trace];
    expect(b.resolve(ended)).toBe("ignored");
    expect(h.trace).toEqual(before);
  };
  if (order === "B-first") late();
  if (mode === "reject") expect(c.reject()).toEqual({ error: "failed" });
  else if (mode === "confirm") expect(c.resolve(h.c)).toBe("published");
  else expect(c.resolve(h.c)).toBe("ignored");
  if (order === "C-first") late();
  if (mode === "reject" || mode === "leave") {
    expect(h.trace).toEqual([]);
    recover(h, h.b, mode === "reject" ? ended : h.b);
  } else {
    h.publish({ kind: "summary", current: () => true, summary: h.summary(h.b) });
    expect(h.trace).toEqual([mode === "confirm" ? h.c : null]);
  }
  expect(b.reject()).toBe("ignored");
}

export function verifyHiddenTerminal(
  source: "missing-start" | "second-reply" | "ordinary" | "later-owner",
  phase: "stopped" | "failed" | "completed" | "blocked"
) {
  const h = sequentialRuns();
  const later = source === "later-owner";
  const ended = { ...(later ? h.c : h.b), phase };
  if (source === "missing-start") {
    const check = h.verify(h.c, "run_started");
    h.event(ended, `run_${phase}`);
    expect(h.trace).toEqual([]);
    expect(check.reject()).toEqual({ error: "failed" });
    expect(check.resolve(h.c)).toBe("ignored");
  } else {
    const again = h.verify(h.b, "run_started").resolve(h.c);
    if (later) h.event(ended, `run_${phase}`);
    if (source === "ordinary")
      h.publish({ kind: "summary", summary: h.summary(ended), current: () => true });
    expect(h.trace).toEqual([]);
    recheck(h, again, source === "second-reply" ? ended : null);
  }
  expect(h.trace).toEqual([]);
  recover(h, h.b, later ? h.b : ended);
  if (later) {
    recover(h, h.c, ended);
    expect(h.event(h.b, "run_started")).toBe("ignored");
  }
  expect(h.coordinator.current).toEqual(ended);
}

export function verifyDisplacedRuns() {
  const h = sequentialRuns();
  const runs = [
    h.b,
    h.c,
    ...["D", "E", "F", "G"].map((id, index) => {
      const time = `2026-05-23T00:00:0${index + 3}.000Z`;
      return autoRunState({
        runId: id,
        runSessionId: id,
        statePath: `/${id}`,
        eventLogPath: `/${id}/events`,
        startedAt: time,
        updatedAt: time
      });
    })
  ];
  const checks = runs.map((run) => {
    const check = h.verify(run, "run_started");
    h.event({ ...run, phase: "stopped" }, "run_stopped");
    expect(h.trace).toEqual([]);
    return check;
  });
  expect(checks.at(-1)?.reject()).toEqual({ error: "failed" });
  for (const [idx, run] of runs.entries()) {
    expect(checks[idx]?.resolve(run)).toBe("ignored");
    recover(h, run, { ...run, phase: "stopped" });
    expect(h.event(run, "run_started")).toBe("ignored");
    expect(h.coordinator.current).toEqual({ ...run, phase: "stopped" });
  }
}

export function verifyLongHandoff(recovery: "terminal" | "successor") {
  const h = sequentialRuns();
  const ended = { ...h.b, phase: "stopped" as const };
  const initial = h.verify(h.b, "run_started");
  h.event(ended, "run_stopped");
  function run(second: number) {
    const id = `run-${second}`;
    const time = new Date(Date.parse(h.a.startedAt) + 1000 * second).toISOString();
    return autoRunState({
      runId: id,
      runSessionId: id,
      statePath: `/${id}`,
      eventLogPath: `/${id}/log`,
      startedAt: time,
      updatedAt: time
    });
  }
  for (let second = 2; second <= 35; second++) {
    const next = run(second);
    const check = h.verify(next, "run_started");
    h.event({ ...next, phase: "failed" }, "run_failed");
    if (second === 35) expect(check.reject()).toEqual({ error: "failed" });
    expect(h.trace).toEqual([]);
  }
  expect(initial.resolve(h.b)).toBe("ignored");
  for (let i = 0; i < 3; i++) {
    h.publish({ kind: "summary", summary: h.summary(h.b), current: () => true });
    const current = h.coordinator.current;
    expect(current).toEqual(current?.runId === h.b.runId ? ended : h.a);
  }
  for (const state of h.trace) expect(state).toEqual(ended);
  const latest = recovery === "terminal" ? ended : run(36);
  recover(h, latest, latest);
  h.publish({ kind: "summary", summary: h.summary(h.b), current: () => true });
  expect(h.coordinator.current).toEqual(latest);
}
