import type {
  DesktopAutoRunState as Run,
  DesktopLatestAutoRunSummary as Summary
} from "@planweave-ai/runtime";
import { act } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { autoRunEvent } from "./autoRunControlHarness";
import { laterExecution, sequentialRuns } from "./autoRunHandoff";
import { sessionHarness, subscribeToSession, controlOwner } from "./autoRunSessionHarness";
import { deferred } from "./desktopProjectFixtures";

function paused(s: Run): Run {
  return {
    ...s,
    phase: "paused",
    stepCount: 3,
    updatedAt: new Date(Date.parse(s.startedAt) + 300).toISOString()
  };
}
function view(s: Run | null) {
  return s && [s.runId, s.phase, s.stepCount];
}
async function setup() {
  const h = await sessionHarness(true);
  const { read, listener, control, trace } = await subscribeToSession(h);
  const runs = sequentialRuns();
  const { a, b } = runs;
  const c = { ...runs.c, startedAt: b.startedAt, updatedAt: b.updatedAt };
  const coordinator = h.result.current.autoRunCoordinator;
  const steps: unknown[] = [];
  const direct = vi.mocked(h.bridge.getAutoRunState);
  const stop = vi.mocked(h.bridge.stopAutoRun);
  act(() => h.result.current.setAutoRunState(a));
  trace.length = 0;
  const mark = (input: string) => {
    expect(h.result.current.autoRunCoordinator).toBe(coordinator);
    expect(h.result.current.autoRunState).toEqual(coordinator.current);
    expect(control.result.current.autoRunState).toEqual(coordinator.current);
    steps.push({
      input,
      current: view(coordinator.current),
      trace: trace.map(view),
      diagnostics: h.result.current.autoRunDiagnostics,
      errors: h.setError.mock.calls.slice(),
      retry: control.result.current.autoRunNextAction?.command === "retry_ref",
      reads: read.mock.calls.length,
      byId: direct.mock.calls.map(([id]) => id),
      commands: stop.mock.calls.map(([id]) => id)
    });
    expect(control.result.current.autoRunNextAction?.command).not.toBe("retry_ref");
    expect(h.result.current.autoRunDiagnostics).toEqual([]);
  };
  const event = (s: Run) =>
    listener(autoRunEvent(s, { eventType: s.phase === "paused" ? "run_paused" : "run_started" }));
  const refresh = async (state: Run | null, owner = state) => {
    read.mockResolvedValueOnce({ state, controlOwner: owner, diagnostics: [] });
    await act(async () => {
      await h.result.current.refreshLatestAutoRunSummary();
    });
  };
  async function finish(expected: Run | null) {
    const owner = coordinator.current;
    if (owner) {
      direct.mockResolvedValue(owner);
      stop.mockResolvedValue({ ...owner, phase: "stopped" });
    }
    const click = control.result.current.stopAutoRunClick;
    await act(async () => {
      await Promise.all([click(), click()]);
    });
    mark("stop");
    control.unmount();
    h.unmount();
    expect(owner, JSON.stringify(steps.slice(-5))).toEqual(expected);
    if (expected)
      expect(stop).toHaveBeenCalledExactlyOnceWith(
        expected.runId,
        expected.statePath,
        controlOwner(expected)
      );
    else expect(stop).not.toHaveBeenCalled();
  }
  return {
    a,
    b,
    c,
    h,
    runs,
    read,
    listener,
    event,
    refresh,
    mark,
    finish,
    direct,
    trace,
    coordinator
  };
}

async function handoff(count: number, advance: boolean, early: boolean) {
  const { a, b, c, read, event, refresh, mark, finish, trace, runs } = await setup();
  read.mockResolvedValue({ state: a, diagnostics: [] });
  for (let i = 0; i < count; i++) {
    const s =
      i === 0
        ? b
        : { ...laterExecution(runs, i + 4), startedAt: b.startedAt, updatedAt: b.updatedAt };
    await act(async () => {
      if (advance) event(s);
      event(paused(s));
    });
    expect(read).toHaveBeenCalledTimes(2 * (i + 1));
    expect(trace).toEqual([]);
    mark(`denied ${s.runId}`);
  }
  const pending = deferred<Summary>();
  read.mockReturnValueOnce(pending.promise);
  act(() => event(c));
  mark("Qc");
  const send = async () => {
    await refresh(paused(b));
    mark("B/3");
  };
  if (!early) {
    await send();
    expect.soft(trace.map(view)).toEqual([]);
  }
  await act(async () => pending.resolve({ state: c, diagnostics: [] }));
  mark("Qc=C");
  if (early) await send();
  expect.soft(trace.map(view)).toEqual([view(c)]);
  await finish(c);
}

type Mode = "recover" | "old" | "fresh" | "explicit" | "external" | "replace" | "no-owner";
type Reply = "zero" | "one" | "empty" | "error";
async function recovery(count: number, first: Reply, mode: Mode) {
  const { a, b, c, read, event, refresh, mark, finish, trace, runs, direct, coordinator } =
    await setup();
  const pending = Array.from({ length: count }, () => deferred<Summary>());
  for (const [i, q] of pending.entries()) {
    const s = i === 0 ? b : laterExecution(runs, i + 1);
    read.mockReturnValueOnce(q.promise);
    act(() => {
      event(s);
      event(paused(s));
    });
    mark(`Q ${s.runId}`);
  }
  expect(read).toHaveBeenCalledTimes(count);
  const last = pending.pop();
  if (!last) throw Error("missing check");
  await act(async () => {
    last.reject(Error("interrupted"));
    for (const q of pending) q.resolve({ state: null, diagnostics: [] });
  });
  mark("settled");
  expect(trace).toEqual([]);
  const firstRead = deferred<Run | null>();
  const next = deferred<Run>();
  const capture = vi.spyOn(coordinator, "captureSummaryRead");
  const strong = paused(b);
  const issue = async () => {
    await refresh(b);
    const current = capture.mock.results.at(-1)?.value;
    if (typeof current !== "function") throw Error("missing summary request");
    return () =>
      act(() => {
        for (let i = 0; i < 3; i++)
          coordinator.publish({
            kind: "summary",
            current,
            summary: { state: b, controlOwner: b, diagnostics: [] }
          });
      });
  };
  if (mode === "no-owner") {
    await refresh(b, a);
    mark("A confirmed");
    expect(direct).not.toHaveBeenCalled();
    await finish(a);
    return;
  }
  direct.mockImplementation(vi.fn().mockReturnValue(firstRead.promise));
  const repeat = await issue();
  mark("refresh 1");
  const fetch = direct.mock.calls.length;
  expect(fetch).toBeLessThanOrEqual(1);
  if (fetch) expect(direct).toHaveBeenCalledExactlyOnceWith(b.runId);
  repeat();
  mark("repeat pending");
  expect.soft(direct).toHaveBeenCalledTimes(fetch);
  const reset = mode === "external" || mode === "explicit";
  const newer = {
    ...c,
    startedAt: "2026-05-24T00:00:00.000Z",
    updatedAt: "2026-05-24T00:00:00.000Z"
  };
  if (reset || mode === "replace") {
    if (mode === "explicit")
      act(() => {
        coordinator.publish({ kind: "reset" });
      });
    else await refresh(reset ? null : newer);
    mark(mode);
  }
  await act(async () => {
    if (first === "error" && fetch) firstRead.reject(Error("temporary"));
    else
      firstRead.resolve(
        reset || mode === "replace"
          ? strong
          : first === "empty"
            ? null
            : first === "one"
              ? {
                  ...b,
                  stepCount: 1,
                  updatedAt: new Date(Date.parse(b.startedAt) + 100).toISOString()
                }
              : b
      );
  });
  mark("reply 1");
  repeat();
  mark("repeat settled");
  expect.soft(direct).toHaveBeenCalledTimes(fetch);
  if (mode === "recover") {
    await act(async () => {
      coordinator.publish({
        kind: "summary",
        current: coordinator.captureSummaryRead(() => true),
        summary: { state: b, controlOwner: b, diagnostics: [] }
      });
    });
    mark("derived read");
    expect.soft(direct).toHaveBeenCalledTimes(fetch);
  }
  if (reset || mode === "replace") {
    await finish(reset ? null : newer);
    return;
  }
  if (fetch) expect.soft(trace).toEqual([]);
  else expect.soft(coordinator.current).toEqual(strong);
  direct.mockReturnValue(next.promise);
  if (mode === "fresh") await refresh(strong);
  else await issue();
  mark("refresh 2");
  const needsRead = fetch > 0 && mode !== "fresh";
  expect
    .soft(direct.mock.calls.map(([id]) => id))
    .toEqual(Array(fetch + Number(needsRead)).fill(b.runId));
  await act(async () => next.resolve(mode === "old" ? b : strong));
  mark("reply 2");
  if (mode === "old") {
    if (fetch) {
      expect.soft(trace).toEqual([]);
      expect.soft(coordinator.current).toEqual(a);
    }
    await refresh(strong);
    mark("positive control");
  }
  expect
    .soft(
      trace
        .filter((s) => s?.runId === b.runId)
        .every((s) => s?.phase === "paused" && s.stepCount === 3)
    )
    .toBe(true);
  if (fetch) expect.soft(trace.map(view)).toEqual([view(strong)]);
  await finish(strong);
}

async function unrelatedTerminals(count: number) {
  const { b, h, runs, read, listener, event, mark, finish, direct, coordinator } = await setup();
  const capture = vi.spyOn(coordinator, "captureSummaryRead");
  const first = deferred<Summary>();
  read.mockReturnValueOnce(first.promise).mockRejectedValue(Error("unavailable"));
  direct.mockRejectedValue(Error("temporary"));
  const refresh = h.result.current.refreshLatestAutoRunSummary();
  const current = capture.mock.results.at(-1)?.value;
  if (typeof current !== "function") throw Error("missing summary request");
  for (let i = 2; i <= count + 1; i++) {
    const peer = laterExecution(runs, i);
    await act(async () => {
      event(peer);
      listener(autoRunEvent({ ...peer, phase: "failed" }, { eventType: "run_failed" }));
    });
  }
  mark("terminal pressure");
  const summary = { state: b, controlOwner: b, diagnostics: [] };
  await act(async () => {
    first.resolve(summary);
    await refresh;
  });
  mark("B/0");
  for (let i = 1; i <= 4; i++) {
    await act(async () => {
      coordinator.publish({ kind: "summary", current, summary });
    });
    mark(`repeat ${i}`);
  }
  expect(read).toHaveBeenCalledTimes(count + 1);
  expect.soft(direct).not.toHaveBeenCalled();
  await finish(b);
}

export function registerPressurePairs() {
  for (const count of [2, 32, 33, 65])
    it(`pressure pair terminal ${count}`, () => unrelatedTerminals(count));
  for (const count of [2, 31, 32, 33, 35, 48, 96]) {
    for (const advance of [true, false])
      for (const early of [true, false]) {
        if (count === 96 && (early || advance)) continue;
        it(`pressure pair C1 ${count} ${advance ? "advanced" : "paused"} ${early ? "after" : "during"}`, () =>
          handoff(count, advance, early));
      }
    for (const first of ["zero", "one", "empty", "error"] as const) {
      for (const mode of [
        "recover",
        "old",
        "fresh",
        "explicit",
        "external",
        "replace",
        "no-owner"
      ] as const) {
        if (count === 96 && (first !== "zero" || mode !== "recover")) continue;
        if (
          mode !== "recover" &&
          first !== "zero" &&
          !(first === "error" && ["explicit", "external", "replace"].includes(mode))
        )
          continue;
        it(`pressure pair C2 ${count} ${first} ${mode}`, () => recovery(count, first, mode));
      }
    }
  }
}
