import { act } from "@testing-library/react";
import type { DesktopAutoRunState, DesktopLatestAutoRunSummary } from "@planweave-ai/runtime";
import { autoRunCommand, projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { expect, it, vi } from "vitest";
import { autoRunEvent } from "./autoRunControlHarness";
import { laterExecution, recheck, resetAfterCompaction, sequentialRuns } from "./autoRunHandoff";
import type { sessionHarness, subscribeToSession } from "./autoRunSessionHarness";
import { deferred, project } from "./desktopProjectFixtures";

type Session = Awaited<ReturnType<typeof sessionHarness>>;
type Control = Awaited<ReturnType<typeof subscribeToSession>>;
type Source = "summary" | "runtime";
type PostCheckOutcome = "stale-B" | "fresh-B" | "ended-B" | "other-session" | "later-C";
type ActivePhase = "running" | "pausing" | "paused" | "manual";
type DelayedOutcome =
  | "keep"
  | "recheck"
  | "rejected"
  | "B-confirmed"
  | "B-fresh"
  | "B-ended"
  | "C-pending"
  | "C-confirmed";

export function registerOwnershipRaces(
  open: typeof sessionHarness,
  subscribe: typeof subscribeToSession
) {
  it.each([
    "same-time",
    "earlier"
  ] as const)("stops %s X after a wrong-session peer read while A is still active", async (timing) => {
    const h = await open();
    await verifyActiveOwner(h, await subscribe(h), "none", "peers", timing);
  });
  for (const source of ["summary", "runtime"] as const) {
    for (const timing of ["same-time", "later"] as const) {
      it.each([
        "stale-B",
        "fresh-B",
        "ended-B",
        "other-session",
        "later-C"
      ] as const)(`checks ${timing} B against ${source} results after two A confirmations (%s)`, async (outcome) => {
        const h = await open();
        await verifyPostCheckRead(h, await subscribe(h), source, timing, outcome);
      });
    }
    it.each([
      "verify-C",
      "verify-A",
      "read-C",
      "fresh-B",
      "ended-A"
    ] as const)(`distinguishes an earlier ${source} read from confirmation of a later B (%s)`, async (outcome) => {
      const h = await open();
      await verifyOrderedHandoff(h, await subscribe(h), source, outcome);
    });
    for (const phase of ["running", "pausing", "paused", "manual"] as const) {
      it.each([
        "recheck",
        "rejected",
        "B-confirmed",
        "B-fresh",
        "B-ended",
        "C-pending",
        "C-confirmed"
      ] as const)(`keeps ${phase} A until a verified handoff despite a stale ${source} (%s)`, async (outcome) => {
        const h = await open();
        await verifyDelayedOwner(h, await subscribe(h), source, phase, outcome);
      });
    }
  }
  for (const reset of ["explicit", "external"] as const) {
    for (const phase of ["stopped", "completed", "failed", "blocked"] as const) {
      for (const order of ["end-X-Y", "end-Y-X", "end-X-missing", "end-missing-X"] as const) {
        it.each([
          31, 32, 33, 35, 37
        ])(`retains ${phase} X among %i owners after ${reset} reset (${order})`, (count) =>
          verifyEarlierTerminal(reset, phase, order, count));
      }
    }
    for (const phase of ["stopped", "completed"] as const) {
      it.each([
        "end-X-Y",
        "end-Y-X",
        "Y-X-end",
        "Y-end-X",
        "X-end-Y",
        "end-X-missing",
        "end-missing-X"
      ] as const)(`merges ${phase} X with a later Y after ${reset} reset (%s)`, (order) =>
        verifyEarlierTerminal(reset, phase, order));
    }
    for (const first of ["peers", "X"] as const) {
      it.each([
        "same-time",
        "earlier"
      ] as const)(`stops %s X once after ${reset} reset and 35 active checks with ${first} first`, async (timing) => {
        const h = await open();
        await verifyActiveOwner(h, await subscribe(h), reset, first, timing);
      });
    }
  }
}

function orderedReader(h: Session, read: Control["read"], source: Source) {
  const runtime = vi.mocked(h.bridge.getDesktopRuntimeRefresh).mockClear();
  const startRead = () => {
    const value = deferred<DesktopAutoRunState>();
    if (source === "runtime")
      runtime.mockReturnValueOnce(
        value.promise.then((latestAutoRun) => ({ latestAutoRun, diagnostics: [], errors: [] }))
      );
    else read.mockReturnValueOnce(value.promise.then((state) => ({ state, diagnostics: [] })));
    const pending =
      source === "runtime"
        ? h.result.current.refreshRuntimeState()
        : h.result.current.refreshLatestAutoRunSummary();
    return (state: DesktopAutoRunState) =>
      act(async () => {
        value.resolve(structuredClone(state));
        await pending;
      });
  };
  return { runtime, startRead };
}

async function verifyPostCheckRead(
  h: Session,
  { control, listener, read, trace }: Control,
  source: Source,
  timing: "same-time" | "later",
  outcome: PostCheckOutcome
) {
  const a = h.result.current.autoRunState;
  if (!a) throw new Error("missing A");
  const { b: candidate, c } = sequentialRuns();
  const b = timing === "later" ? candidate : { ...candidate, startedAt: a.startedAt };
  const ended = { ...b, phase: "stopped" as const };
  const { runtime, startRead } = orderedReader(h, read, source);
  h.setError.mockClear();
  const release = startRead();
  const first = deferred<DesktopLatestAutoRunSummary>();
  const second = deferred<DesktopLatestAutoRunSummary>();
  const initial = source === "summary" ? 2 : 1;
  const coordinator = h.result.current.autoRunCoordinator;
  const request = () => ({ isCurrent: () => true, matchesRun: () => true });
  const expectA = () => {
    expect(trace).toEqual([]);
    expect(control.result.current.autoRunState).toEqual(a);
    expect(h.result.current.autoRunState).toEqual(a);
    expect(coordinator.commandAuthority("stop", b, request)).toBeNull();
    const grant = coordinator.commandAuthority("stop", a, request);
    expect(grant?.prepare(a)).toBe("dispatch");
    grant?.release();
  };
  read.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  act(() => listener(autoRunEvent(b, { eventType: "run_started" })));
  expect(read).toHaveBeenCalledTimes(initial);
  expectA();
  await act(async () => first.resolve({ state: structuredClone(a), diagnostics: [] }));
  expect(read).toHaveBeenCalledTimes(initial + 1);
  if (outcome === "ended-B") act(() => listener(autoRunEvent(ended, { eventType: "run_stopped" })));
  if (outcome === "fresh-B") await release(b);
  expectA();
  await act(async () => second.resolve({ state: structuredClone(a), diagnostics: [] }));
  expectA();
  if (outcome === "later-C") await release(c);
  else if (outcome !== "fresh-B") {
    await release(outcome === "other-session" ? { ...b, runSessionId: "other" } : b);
    expectA();
  }
  if (outcome === "fresh-B") await startRead()(b);
  if (outcome === "ended-B") {
    read.mockResolvedValueOnce({ state: structuredClone(b), diagnostics: [] });
    await act(async () => listener(autoRunEvent(b, { eventType: "run_started" })));
  }
  const winner =
    outcome === "later-C" ? c : outcome === "fresh-B" ? b : outcome === "ended-B" ? ended : a;
  const expected = winner === a ? [] : [winner];
  expect(trace).toEqual(expected);
  expect(control.result.current.autoRunState).toEqual(winner);
  expect(h.result.current.autoRunState).toEqual(winner);
  const extra = outcome === "ended-B" || (outcome === "fresh-B" && source === "summary");
  expect(read).toHaveBeenCalledTimes(initial + 1 + Number(extra));
  expect(runtime).toHaveBeenCalledTimes(source === "runtime" ? (outcome === "fresh-B" ? 2 : 1) : 0);
  expect(h.bridge.getAutoRunState).not.toHaveBeenCalled();
  expect(h.bridge.stopAutoRun).not.toHaveBeenCalled();
  if (winner === ended) {
    await act(control.result.current.stopAutoRunClick);
    expect(coordinator.commandAuthority("stop", b, request)).toBeNull();
    expect(h.bridge.getAutoRunState).not.toHaveBeenCalled();
    expect(h.bridge.stopAutoRun).not.toHaveBeenCalled();
    expect(trace).toEqual(expected);
  } else {
    const stopped = await expectSessionStop(h, control, winner);
    expect(trace).toEqual([...expected, stopped]);
  }
  expect(h.setError).not.toHaveBeenCalled();
}

async function verifyOrderedHandoff(
  h: Session,
  { control, listener, read, trace }: Control,
  source: Source,
  outcome: "verify-C" | "verify-A" | "read-C" | "fresh-B" | "ended-A"
) {
  const a = h.result.current.autoRunState;
  if (!a) throw new Error("missing A");
  const { b, c } = sequentialRuns();
  const { runtime, startRead } = orderedReader(h, read, source);
  h.setError.mockClear();
  const release = startRead();
  const check = deferred<DesktopLatestAutoRunSummary>();
  const again = deferred<DesktopLatestAutoRunSummary>();
  const initial = source === "summary" ? 2 : 1;
  read.mockReturnValueOnce(check.promise);
  act(() => listener(autoRunEvent(b, { eventType: "run_started" })));
  expect(read).toHaveBeenCalledTimes(initial);
  expect(trace).toEqual([]);
  const direct = outcome === "read-C";
  await release(direct ? c : b);
  expect(trace).toEqual(direct ? [c] : []);
  expect(control.result.current.autoRunState).toEqual(direct ? c : a);
  const expected: DesktopAutoRunState[] = [];
  const pending = outcome === "fresh-B" || outcome === "ended-A";
  const winner = pending ? b : outcome === "verify-A" ? a : c;
  if (pending) {
    if (outcome === "ended-A") {
      const stopped = { ...a, phase: "stopped" as const };
      act(() => listener(autoRunEvent(stopped, { eventType: "run_stopped" })));
      expected.push(stopped);
      expect(trace).toEqual(expected);
    }
    await startRead()(b);
  } else if (direct) {
    await act(async () => check.resolve({ state: b, diagnostics: [] }));
  } else {
    read.mockReturnValueOnce(again.promise);
    await act(async () => check.resolve({ state: winner, diagnostics: [] }));
    expect(read).toHaveBeenCalledTimes(initial + 1);
    expect(trace).toEqual([]);
    await act(async () => again.resolve({ state: structuredClone(winner), diagnostics: [] }));
  }
  if (winner !== a) expected.push(winner);
  expect(trace).toEqual(expected);
  expect(control.result.current.autoRunState).toEqual(winner);
  expect(h.result.current.autoRunState).toEqual(winner);
  expect(read).toHaveBeenCalledTimes(
    initial + (direct || (pending && source === "runtime") ? 0 : 1)
  );
  expect(runtime).toHaveBeenCalledTimes(source === "runtime" ? (pending ? 2 : 1) : 0);
  const stopped = await expectSessionStop(h, control, winner);
  if (pending) await act(async () => check.reject(new Error("late B check")));
  expect(trace).toEqual([...expected, stopped]);
  expect(h.setError).not.toHaveBeenCalled();
}

function verifyEarlierTerminal(
  reset: "explicit" | "external",
  phase: "stopped" | "completed" | "failed" | "blocked",
  order: string,
  count = 2
) {
  const { h, refresh } = resetAfterCompaction(35, reset, "reject");
  const x = laterExecution(h, 0.5);
  const y = laterExecution(h, 1);
  const ended = { ...x, phase };
  const qx = refresh(x);
  const qy = refresh(y);
  expect(qx).toMatchObject({ verify: { purpose: "active", target: x } });
  if (typeof qy !== "object" || !("verify" in qy)) throw new Error("missing Y check");
  expect(qy.verify).toMatchObject({ purpose: "active", target: y });
  const trace: (DesktopAutoRunState | null)[] = [null];
  const request = () => h.request;
  let observed = false;
  for (const step of order.split("-")) {
    const last = trace.at(-1);
    if (step === "end") {
      observed = true;
      h.event(ended, `run_${phase}`);
      if (last === x) trace.push(ended);
      for (let i = 1; i <= count - 2; i++) {
        const peer = { ...laterExecution(h, 1 + i / 100), phase: "stopped" as const };
        expect(h.event(peer, "run_stopped")).toBe("ignored");
        expect(h.trace).toEqual(trace);
        expect(h.coordinator.current).toEqual(trace.at(-1));
        expect(h.coordinator.commandAuthority("stop", x, request)).toBeNull();
        expect(h.coordinator.commandAuthority("stop", y, request)).toBeNull();
      }
    } else if (step === "X") {
      recheck(h, qx, structuredClone(x));
      if (last !== y) trace.push(observed ? ended : x);
      expect(recheck(h, qx, x)).toBe("ignored");
    } else if (step === "Y") {
      expect(recheck(h, qy, structuredClone(y))).toBe("published");
      trace.push(y);
      expect(recheck(h, qy, y)).toBe("ignored");
    } else {
      expect(
        h.publish({
          kind: "failure",
          check: qy.verify,
          request: { ...h.request, isLatestOperation: () => true },
          error: new Error(`Auto Run '${y.runId}' does not exist.`)
        })
      ).toBe("ignored");
      expect(recheck(h, qy, y)).toBe("ignored");
    }
    expect(h.trace).toEqual(trace);
    expect(h.coordinator.current).toEqual(trace.at(-1));
    if (trace.at(-1) !== x) expect(h.coordinator.commandAuthority("stop", x, request)).toBeNull();
    if (trace.at(-1) !== y) expect(h.coordinator.commandAuthority("stop", y, request)).toBeNull();
  }
  expect(h.event(x, "run_started")).toBe("ignored");
  expect(recheck(h, qx, x)).toBe("ignored");
  expect(h.trace).toEqual(trace);
  if (!order.includes("missing")) {
    const grant = h.coordinator.commandAuthority("stop", y, request);
    expect(grant?.prepare(y)).toBe("dispatch");
    expect(h.coordinator.commandAuthority("stop", y, request)).toBeNull();
    grant?.release();
  } else expect(h.coordinator.current).toEqual(ended);
}

async function expectSessionStop(
  h: Session,
  control: Control["control"],
  owner: DesktopAutoRunState
) {
  const ended = { ...owner, phase: "stopped" as const };
  const byId = vi.mocked(h.bridge.getAutoRunState).mockClear().mockResolvedValueOnce(owner);
  const stop = vi.mocked(h.bridge.stopAutoRun).mockResolvedValueOnce(ended);
  const click = control.result.current.stopAutoRunClick;
  await act(async () => {
    await Promise.all([click(), click()]);
  });
  expect(byId).toHaveBeenCalledExactlyOnceWith(owner.runId);
  expect(stop).toHaveBeenCalledExactlyOnceWith(owner.runId, owner.statePath, {
    ...projectInstanceIdentity(project),
    command: autoRunCommand(owner)
  });
  expect(control.result.current.autoRunState).toEqual(ended);
  expect(h.result.current.autoRunState).toEqual(ended);
  return ended;
}

export async function verifyDelayedOwner(
  h: Session,
  { control, listener, read, trace }: Control,
  source: Source,
  phase: ActivePhase = "running",
  outcome: DelayedOutcome = "keep"
) {
  const owner = h.result.current.autoRunState;
  if (!owner) throw new Error("missing current run");
  const a = { ...owner, phase, stepCount: 5, updatedAt: "2026-05-23T00:00:05.000Z" };
  const { b: original, c } = sequentialRuns();
  const active = { ...original, startedAt: a.startedAt };
  const b =
    outcome === "B-confirmed" || outcome === "B-fresh"
      ? active
      : { ...active, phase: "stopped" as const };
  const newOwner = outcome === "C-pending" || outcome === "C-confirmed";
  const summary = deferred<DesktopLatestAutoRunSummary>();
  const runtime = deferred<Awaited<ReturnType<typeof h.bridge.getDesktopRuntimeRefresh>>>();
  const pending = deferred<DesktopLatestAutoRunSummary>();
  const later = deferred<DesktopLatestAutoRunSummary>();
  const requested = source === "summary" ? 2 : 1;
  const coordinator = h.result.current.autoRunCoordinator;
  const assertStillOwned = () => {
    expect(trace).toEqual([a]);
    expect(h.result.current.autoRunState).toEqual(a);
    expect(control.result.current.autoRunState).toEqual(a);
    const request = () => ({ isCurrent: () => true, matchesRun: () => true });
    expect(coordinator.commandAuthority("stop", active, request)).toBeNull();
    const grant = coordinator.commandAuthority("stop", a, request);
    expect(grant?.prepare(a)).toBe("dispatch");
    grant?.release();
  };
  h.setError.mockClear();
  if (outcome === "recheck" || newOwner) act(() => h.result.current.setAutoRunState(a));
  if (source === "summary") read.mockReturnValueOnce(summary.promise);
  else vi.mocked(h.bridge.getDesktopRuntimeRefresh).mockReturnValueOnce(runtime.promise);
  const old =
    source === "summary"
      ? h.result.current.refreshLatestAutoRunSummary()
      : h.result.current.refreshRuntimeState();
  read.mockReturnValueOnce(pending.promise).mockResolvedValue({ state: a, diagnostics: [] });
  if (outcome !== "recheck" && !newOwner) act(() => h.result.current.setAutoRunState(a));
  act(() =>
    listener(autoRunEvent(b, { eventType: b.phase === "running" ? "run_started" : "run_stopped" }))
  );
  expect(read).toHaveBeenCalledTimes(requested);
  assertStillOwned();
  if (newOwner || outcome === "recheck") {
    read.mockReturnValueOnce(later.promise);
    if (newOwner) act(() => listener(autoRunEvent(c, { eventType: "run_started" })));
    else await act(async () => pending.resolve({ state: a, diagnostics: [] }));
    expect(read).toHaveBeenCalledTimes(requested + 1);
    assertStillOwned();
  }
  if (outcome === "C-confirmed") {
    await act(async () => later.resolve({ state: c, diagnostics: [] }));
    expect(trace).toEqual([a, c]);
  }
  await act(async () => {
    if (source === "summary") summary.resolve({ state: b, diagnostics: [] });
    else runtime.resolve({ latestAutoRun: b, diagnostics: [], errors: [] });
    await old;
  });
  if (outcome === "C-confirmed") expect(trace).toEqual([a, c]);
  else assertStillOwned();
  if (newOwner) {
    await act(async () => pending.reject(new Error("late B")));
    if (outcome === "C-pending") {
      assertStillOwned();
      await act(async () => later.resolve({ state: c, diagnostics: [] }));
    }
  } else if (outcome === "B-fresh") {
    read.mockResolvedValueOnce({ state: active, diagnostics: [] });
    await act(async () => {
      await h.result.current.refreshLatestAutoRunSummary();
    });
    expect(trace).toEqual([a, active]);
    await act(async () => pending.resolve({ state: a, diagnostics: [] }));
  } else if (outcome === "recheck") {
    await act(async () => later.resolve({ state: a, diagnostics: [] }));
  } else if (outcome === "rejected") {
    await act(async () => pending.reject(new Error("B unavailable")));
    expect(h.setError).toHaveBeenCalledExactlyOnceWith("B unavailable");
    h.setError.mockClear();
  } else {
    await act(async () =>
      pending.resolve({ state: outcome === "keep" ? a : active, diagnostics: [] })
    );
  }
  const extra =
    outcome === "B-confirmed" || outcome === "B-ended" || outcome === "rejected" ? 0 : 1;
  expect(read).toHaveBeenCalledTimes(requested + extra);
  const final = newOwner ? c : outcome.startsWith("B-") ? b : a;
  const expected = final === a ? [a] : [a, final];
  expect(trace).toEqual(expected);
  expect(h.result.current.autoRunState).toEqual(final);
  expect(control.result.current.autoRunState).toEqual(final);
  expect(h.bridge.getAutoRunState).not.toHaveBeenCalled();
  expect(h.bridge.stopAutoRun).not.toHaveBeenCalled();
  if (outcome === "B-ended") {
    await act(control.result.current.stopAutoRunClick);
    expect(h.bridge.getAutoRunState).not.toHaveBeenCalled();
    expect(h.bridge.stopAutoRun).not.toHaveBeenCalled();
    expect(trace).toEqual(expected);
  } else {
    const ended = await expectSessionStop(h, control, final);
    expect(trace).toEqual([...expected, ended]);
  }
  expect(h.setError).not.toHaveBeenCalled();
}

async function verifyActiveOwner(
  h: Session,
  { control, listener, read, trace }: Control,
  reset: "explicit" | "external" | "none",
  first: "peers" | "X",
  timing: "earlier" | "same-time"
) {
  const { a, b } = sequentialRuns();
  h.setError.mockClear();
  const owner = (id: string, elapsed: number) => {
    const time = new Date(Date.parse(a.startedAt) + elapsed).toISOString();
    return {
      ...b,
      runId: id,
      runSessionId: id,
      statePath: `/${id}`,
      eventLogPath: `/${id}/log`,
      startedAt: time,
      updatedAt: time
    };
  };
  read.mockResolvedValue({ state: null, diagnostics: [] });
  await act(async () => {
    for (let i = 1; i <= 35; i++)
      listener(
        autoRunEvent(
          { ...owner(`old-${i}`, i * 1000), phase: "failed" },
          { eventType: "run_failed" }
        )
      );
  });
  expect(trace).toEqual([]);
  expect(read).toHaveBeenCalledTimes(36);
  const initial = h.result.current.autoRunState;
  const prefix = reset === "none" ? [] : [null];
  if (reset !== "none")
    await act(async () => {
      if (reset === "explicit") h.result.current.setAutoRunState(null);
      else await h.result.current.refreshLatestAutoRunSummary();
    });
  expect(trace).toEqual(prefix);
  const x = owner("X", timing === "earlier" ? 500 : 1000);
  const peers = Array.from({ length: reset === "none" ? 1 : 34 }, (_, i) => owner(`Y-${i}`, 1000));
  const results = [x, ...peers].map((state) => ({
    state,
    receipt: deferred<DesktopAutoRunState>()
  }));
  const direct = vi.mocked(h.bridge.getAutoRunState);
  for (const { state, receipt } of results) {
    direct.mockReturnValueOnce(receipt.promise);
    read.mockResolvedValueOnce({ state, diagnostics: [] });
    await act(async () => {
      await h.result.current.refreshLatestAutoRunSummary();
    });
    expect(trace).toEqual(prefix);
    expect(control.result.current.autoRunState).toEqual(reset === "none" ? initial : null);
  }
  const calls = results.map(({ state }) => [state.runId]);
  expect(direct.mock.calls).toEqual(calls);
  if (reset !== "none") {
    read.mockResolvedValueOnce({ state: structuredClone(x), diagnostics: [] });
    await act(async () => {
      await h.result.current.refreshLatestAutoRunSummary();
      listener(autoRunEvent(structuredClone(x), { eventType: "run_started" }));
    });
  }
  expect(direct.mock.calls).toEqual(calls);
  expect(trace).toEqual(prefix);
  const [live, ...others] = results;
  const resolve = async () => {
    await act(async () => live.receipt.resolve(structuredClone(x)));
    expect(trace).toEqual([...prefix, x]);
  };
  if (first === "X") await resolve();
  await act(async () => {
    for (const { state, receipt } of others) {
      if (reset === "none") receipt.resolve({ ...state, runSessionId: "wrong" });
      else receipt.reject(new Error(`Auto Run '${state.runId}' does not exist.`));
    }
  });
  expect(trace).toEqual(first === "X" ? [...prefix, x] : prefix);
  if (first === "peers") await resolve();
  expect(direct.mock.calls).toEqual(calls);
  expect(control.result.current.autoRunState).toEqual(x);
  expect(h.bridge.stopAutoRun).not.toHaveBeenCalled();
  const ended = await expectSessionStop(h, control, x);
  expect(trace).toEqual([...prefix, x, ended]);
  expect(h.setError).not.toHaveBeenCalled();
}
