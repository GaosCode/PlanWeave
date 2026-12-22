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
  for (const source of ["summary", "runtime"] as const) {
    for (const result of ["A", "C", "empty", "error", "fresh", "same"] as const) {
      it.each([
        "before",
        "during",
        "after"
      ] as const)(`transfers B verification to C via ${source} (${result}, %s)`, async (timing) => {
        const h = await open();
        const { listener, read, control, trace } = await subscribe(h);
        const a = h.result.current.autoRunState;
        if (!a) throw Error("missing A");
        const { b, c } = sequentialRuns();
        const { startRead } = orderedReader(h, read, source);
        const one = deferred<DesktopLatestAutoRunSummary>();
        const two = deferred<DesktopLatestAutoRunSummary>();
        const prior = timing === "before" ? startRead() : null;
        read.mockReturnValueOnce(one.promise);
        act(() => listener(autoRunEvent(b, { eventType: "run_started" })));
        const during = timing === "during" ? startRead() : null;
        read.mockReturnValueOnce(two.promise);
        await act(async () => one.resolve({ state: result === "same" ? a : c, diagnostics: [] }));
        const release = prior ?? during ?? startRead();
        expect(trace).toEqual([]);
        await act(async () => {
          if (result === "error") two.reject(Error("unavailable"));
          else
            two.resolve({
              state: result === "C" ? c : result === "empty" ? null : a,
              diagnostics: []
            });
        });
        await release(b);
        expect.soft(trace).toEqual(result === "C" ? [c] : []);
        const winner = result === "C" ? c : result === "fresh" ? b : a;
        await startRead()(result === "fresh" ? b : a);
        const actual = control.result.current.autoRunState;
        if (!actual) throw Error("lost owner");
        expect.soft(actual).toEqual(winner);
        await expectSessionStop(h, control, actual);
        expect(h.bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(
          winner.runId,
          winner.statePath,
          { ...projectInstanceIdentity(project), command: autoRunCommand(winner) }
        );
      });
    }
  }
  for (const reset of ["explicit", "external"] as const) {
    for (const via of ["event", "summary", "runtime", "direct"] as const) {
      it.each([
        "running",
        "stopped"
      ] as const)(`retains ${via} terminal after ${reset} reset despite stale %s`, async (reply) => {
        const h = await open();
        const session = await subscribe(h);
        const { read, listener, control, trace } = session;
        const { owner } = await prepareCompactedSession(h, session, reset);
        const x = owner("X", 500);
        const ended = { ...x, phase: "stopped" as const, stepCount: 3 };
        const { startRead } = orderedReader(h, read, via === "runtime" ? "runtime" : "summary");
        const first = deferred<DesktopAutoRunState>();
        const direct = vi
          .mocked(h.bridge.getAutoRunState)
          .mockReturnValueOnce(first.promise)
          .mockResolvedValue(reply === "running" ? x : ended);
        await startRead()(x);
        if (via === "event") act(() => listener(autoRunEvent(ended, { eventType: "run_stopped" })));
        else if (via !== "direct") await startRead()(ended);
        await act(async () => first.resolve(ended));
        expect(trace).toEqual([null]);
        await startRead()(x);
        await act(async () => {
          await control.result.current.stopAutoRunClick();
        });
        expect.soft(h.bridge.stopAutoRun).not.toHaveBeenCalled();
        expect.soft(direct).toHaveBeenCalledExactlyOnceWith(x.runId);
        expect.soft(trace).toEqual([null]);
        const later = owner("new", 40000);
        await startRead()(later);
        expect(h.result.current.autoRunState).toEqual(later);
      });
    }
  }
  for (const count of [31, 32, 33, 35, 48]) {
    it.each([
      "tie",
      "progress"
    ] as const)(`checks Stop after ${count} paused candidates (%s)`, async (mode) => {
      const h = await open();
      const { read, listener, control, trace } = await subscribe(h);
      const a = h.result.current.autoRunState;
      if (!a) throw Error("missing A");
      const runs = sequentialRuns();
      const { b, c } = runs;
      const strong = {
        ...b,
        phase: "paused" as const,
        stepCount: 3,
        updatedAt: "2026-05-23T00:00:01.900Z"
      };
      const first = deferred<DesktopLatestAutoRunSummary>();
      read.mockResolvedValue({ state: a, diagnostics: [] }).mockReturnValueOnce(first.promise);
      const send = (state: DesktopAutoRunState, eventType: string) =>
        listener(autoRunEvent(state, { eventType }));
      act(() => {
        send(b, "run_started");
        send(strong, "run_paused");
      });
      const answer = async () =>
        first.resolve({
          state:
            mode === "tie" ? a : { ...b, phase: "stopped", updatedAt: "2026-05-23T00:00:01.300Z" },
          diagnostics: []
        });
      if (mode === "tie") await act(answer);
      for (let i = 2; i <= count; i++)
        await act(async () => {
          send({ ...laterExecution(runs, i), phase: "paused", stepCount: 1 }, "run_paused");
        });
      expect(trace).toEqual([]);
      const tied = { ...c, startedAt: b.startedAt };
      if (mode === "tie") {
        read.mockResolvedValueOnce({ state: tied, diagnostics: [] });
        await act(async () => send(tied, "run_started"));
        expect(trace).toEqual([tied]);
      } else await act(answer);
      const { startRead } = orderedReader(h, read, "summary");
      const stale = mode === "tie" ? strong : b;
      const direct = vi.mocked(h.bridge.getAutoRunState).mockResolvedValue(stale);
      for (let i = 0; i < 3; i++) await startRead()(stale);
      const winner = mode === "tie" ? tied : strong;
      expect.soft(trace).toEqual([winner]);
      expect.soft(direct).not.toHaveBeenCalled();
      const actual = control.result.current.autoRunState;
      if (!actual) throw Error("missing stop owner");
      await expectSessionStop(h, control, actual);
      expect(h.bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(winner.runId, winner.statePath, {
        ...projectInstanceIdentity(project),
        command: autoRunCommand(winner)
      });
    });
  }
  for (const source of ["summary", "runtime"] as const) {
    for (const first of ["A", "empty"] as const) {
      for (const order of ["B-first", "C-first", "fresh", "no-C"] as const) {
        it.each([
          "before",
          "during",
          "between"
        ] as const)(`isolates displaced B denial for ${source} after ${first} (${order}, %s)`, async (issue) => {
          const h = await open();
          const { listener, control, read, trace } = await subscribe(h);
          const { b, c } = sequentialRuns();
          const a = h.result.current.autoRunState;
          if (!a) throw new Error("missing A");
          const { startRead } = orderedReader(h, read, source);
          const one = deferred<DesktopLatestAutoRunSummary>();
          const two = deferred<DesktopLatestAutoRunSummary>();
          const peer = deferred<DesktopLatestAutoRunSummary>();
          const prior = issue === "before" ? startRead() : null;
          read.mockReturnValueOnce(one.promise);
          act(() => listener(autoRunEvent(b, { eventType: "run_started" })));
          const during = issue === "during" ? startRead() : null;
          read.mockReturnValueOnce(two.promise);
          await act(async () => one.resolve({ state: first === "A" ? a : null, diagnostics: [] }));
          const release = prior ?? during ?? startRead();
          const answer = (value: typeof one) =>
            act(async () => value.resolve({ state: a, diagnostics: [] }));
          if (order !== "no-C") {
            read
              .mockReturnValueOnce(peer.promise)
              .mockResolvedValueOnce({ state: a, diagnostics: [] });
            act(() => listener(autoRunEvent(c, { eventType: "run_started" })));
          }
          if (order === "B-first" || order === "no-C") await answer(two);
          if (order !== "no-C") await answer(peer);
          if (order === "C-first" || order === "fresh") await answer(two);
          expect(trace).toEqual([]);
          await release(b);
          expect.soft(trace).toEqual([]);
          const winner = order === "fresh" ? b : a;
          await startRead()(winner);
          const actual = control.result.current.autoRunState;
          expect.soft(actual).toEqual(winner);
          if (!actual) throw new Error("missing owner");
          expect(h.bridge.getAutoRunState).not.toHaveBeenCalled();
          const stopped = await expectSessionStop(h, control, actual);
          expect(h.bridge.stopAutoRun).toHaveBeenCalledExactlyOnceWith(
            winner.runId,
            winner.statePath,
            { ...projectInstanceIdentity(project), command: autoRunCommand(winner) }
          );
          expect(trace.at(-1)).toEqual(stopped);
        });
      }
    }
  }
  for (const reset of ["explicit", "external"] as const) {
    it.each([
      32, 33, 35
    ])(`does not stop a stale X after ${reset} reset with %i active lookups`, async (count) => {
      const h = await open();
      const session = await subscribe(h);
      const { listener, control, trace, read } = session;
      const { owner } = await prepareCompactedSession(h, session, reset);
      const x = owner("X", 500);
      const ended = {
        ...x,
        phase: "stopped" as const,
        stepCount: 3,
        updatedAt: "2026-05-23T00:00:01.900Z"
      };
      const direct = vi.mocked(h.bridge.getAutoRunState);
      const pending = Array.from({ length: count }, () => deferred<DesktopAutoRunState>());
      const refresh = async (state: DesktopAutoRunState) => {
        read.mockResolvedValueOnce({ state, diagnostics: [] });
        await act(async () => {
          await h.result.current.refreshLatestAutoRunSummary();
        });
      };
      for (const [i, item] of pending.entries()) {
        direct.mockReturnValueOnce(item.promise);
        await refresh(i === 0 ? x : owner(`Y-${i}`, 1000));
      }
      expect(direct).toHaveBeenCalledTimes(count);
      act(() => listener(autoRunEvent(ended, { eventType: "run_stopped" })));
      await act(async () => pending[0].reject(new Error("temporary")));
      direct.mockResolvedValue(x);
      await refresh(x);
      await act(async () => {
        await control.result.current.stopAutoRunClick();
      });
      expect.soft(h.bridge.stopAutoRun).not.toHaveBeenCalled();
      expect.soft(trace).toEqual([null]);
      expect.soft(direct).toHaveBeenCalledTimes(count);
      await act(async () => {
        for (const item of pending.slice(1)) item.resolve({ ...x, runSessionId: "wrong" });
      });
      expect(h.result.current.autoRunState).toBeNull();
    });
  }
  it.each([
    "same-time",
    "earlier"
  ] as const)("stops %s X after a wrong-session peer read while A is still active", async (timing) => {
    const h = await open();
    await verifyActiveOwner(h, await subscribe(h), "none", "peers", timing);
  });
  for (const source of ["summary", "runtime"] as const) {
    for (const timing of ["same-time", "later"] as const) {
      for (const issue of ["first", "second"] as const) {
        it.each([
          "early-B",
          "late-B",
          "later-C",
          "fresh-B"
        ] as const)(`gates ${timing} B for a ${source} read issued during the ${issue} verification (%s)`, async (result) => {
          const h = await open();
          await verifyReadAtDenial(h, await subscribe(h), source, timing, issue, result);
        });
      }
      it(`keeps ${timing} A across a ${source} read spanning the first denial`, async () => {
        const h = await open();
        await verifyReadAtDenial(h, await subscribe(h), source, timing, "first", "between");
      });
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
    for (const result of ["transient", "mismatch", "missing"] as const) {
      it.each([
        "progress",
        "repeat"
      ] as const)(`handles X ${result} while Y is pending after ${reset} reset (%s)`, async (update) => {
        const h = await open();
        await verifyActiveRetry(h, await subscribe(h), reset, result, update);
      });
    }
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

async function verifyReadAtDenial(
  h: Session,
  { control, listener, read, trace }: Control,
  source: Source,
  timing: "same-time" | "later",
  issue: "first" | "second",
  outcome: "early-B" | "late-B" | "later-C" | "fresh-B" | "between"
) {
  const a = h.result.current.autoRunState;
  if (!a) throw new Error("missing A");
  const { b: candidate, c } = sequentialRuns();
  const b = timing === "later" ? candidate : { ...candidate, startedAt: a.startedAt };
  const { runtime, startRead } = orderedReader(h, read, source);
  h.setError.mockClear();
  const check = deferred<DesktopLatestAutoRunSummary>();
  const again = deferred<DesktopLatestAutoRunSummary>();
  read.mockReturnValueOnce(check.promise);
  act(() => listener(autoRunEvent(b, { eventType: "run_started" })));
  expect(read).toHaveBeenCalledOnce();
  expect(trace).toEqual([]);
  const resolveA = (value: typeof check) =>
    act(async () => value.resolve({ state: structuredClone(a), diagnostics: [] }));
  const prior = issue === "first" ? startRead() : null;
  const early = outcome === "early-B";
  const promoted = early && prior !== null;
  if (promoted) await prior(b);
  else read.mockReturnValueOnce(again.promise);
  await resolveA(check);
  expect(read).toHaveBeenCalledTimes(
    1 + Number(prior !== null && source === "summary") + Number(!promoted)
  );
  expect(trace).toEqual(promoted ? [b] : []);
  const release = prior ?? startRead();
  if (!promoted) {
    if (early || outcome === "between") await release(b);
    expect(trace).toEqual(early ? [b] : []);
    await resolveA(again);
    expect(trace).toEqual(early ? [b] : []);
  }
  if (!early && outcome !== "between") await release(outcome === "later-C" ? c : b);
  const candidateWinner = early ? b : outcome === "later-C" ? c : a;
  expect(control.result.current.autoRunState).toEqual(candidateWinner);
  expect(trace).toEqual(candidateWinner === a ? [] : [candidateWinner]);
  if (candidateWinner === a) await startRead()(outcome === "fresh-B" ? b : a);
  const winner = outcome === "fresh-B" ? b : candidateWinner;
  expect(h.result.current.autoRunState).toEqual(winner);
  expect(control.result.current.autoRunState).toEqual(winner);
  for (const state of trace) expect(state).toEqual(winner);
  const total = 1 + Number(candidateWinner === a);
  expect(read).toHaveBeenCalledTimes(1 + Number(!promoted) + (source === "summary" ? total : 0));
  expect(runtime).toHaveBeenCalledTimes(source === "runtime" ? total : 0);
  expect(h.bridge.getAutoRunState).not.toHaveBeenCalled();
  expect(h.bridge.stopAutoRun).not.toHaveBeenCalled();
  const priorTrace = [...trace];
  const stopped = await expectSessionStop(h, control, winner);
  expect(trace).toEqual([...priorTrace, stopped]);
  expect(h.setError).not.toHaveBeenCalled();
}

async function prepareCompactedSession(
  h: Session,
  { listener, read, trace }: Control,
  reset: "explicit" | "external" | "none",
  timing?: "earlier" | "same-time"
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
    if (reset === "none")
      for (const state of [owner("X", timing === "earlier" ? 500 : 1000), owner("Y-0", 1000)])
        listener(autoRunEvent({ ...state, stepCount: 1 }, { eventType: "run_started" }));
    for (let i = 1; i <= (reset === "none" ? 33 : 35); i++)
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

  return { owner, initial, prefix };
}

async function verifyActiveOwner(
  h: Session,
  session: Control,
  reset: "explicit" | "external" | "none",
  first: "peers" | "X",
  timing: "earlier" | "same-time"
) {
  const { control, listener, read, trace } = session;
  const { owner, initial, prefix } = await prepareCompactedSession(h, session, reset, timing);
  const x = {
    ...owner("X", timing === "earlier" ? 500 : 1000),
    stepCount: reset === "none" ? 1 : 0
  };
  const peers = Array.from({ length: reset === "none" ? 1 : 34 }, (_, i) => owner(`Y-${i}`, 1000));
  const results = [x, ...peers].map((state) => ({
    state,
    receipt: deferred<DesktopAutoRunState>()
  }));
  const direct = vi.mocked(h.bridge.getAutoRunState);
  for (const { state, receipt } of results) {
    direct.mockReturnValueOnce(receipt.promise);
    read.mockResolvedValueOnce({ state: { ...state, stepCount: 0 }, diagnostics: [] });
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

async function verifyActiveRetry(
  h: Session,
  session: Control,
  reset: "explicit" | "external",
  result: "transient" | "missing" | "mismatch",
  update: "progress" | "repeat"
) {
  const { control, trace, read } = session;
  const { owner, prefix } = await prepareCompactedSession(h, session, reset);
  const x = owner("X", 500);
  const y = owner("Y", 1000);
  const next =
    update === "progress"
      ? { ...x, stepCount: 3, phase: "paused" as const, updatedAt: "2026-05-23T00:00:01.900Z" }
      : structuredClone(x);
  const refresh = (state: DesktopAutoRunState) => {
    read.mockResolvedValueOnce({ state: structuredClone(state), diagnostics: [] });
    return act(async () => {
      await h.result.current.refreshLatestAutoRunSummary();
    });
  };
  const original = deferred<DesktopAutoRunState>();
  const peer = deferred<DesktopAutoRunState>();
  const retry = deferred<DesktopAutoRunState>();
  const direct = vi
    .mocked(h.bridge.getAutoRunState)
    .mockReturnValueOnce(original.promise)
    .mockReturnValueOnce(peer.promise);
  if (result !== "missing") direct.mockReturnValueOnce(retry.promise);
  await refresh(x);
  await refresh(y);
  await refresh(x);
  expect(direct.mock.calls).toEqual([["X"], ["Y"]]);
  await act(async () => {
    if (result === "mismatch") original.resolve({ ...x, runSessionId: "wrong" });
    else
      original.reject(
        new Error(
          result === "missing" ? "Auto Run 'X' does not exist." : "X temporarily unavailable"
        )
      );
  });
  expect(direct.mock.calls).toEqual([["X"], ["Y"]]);
  expect(trace).toEqual(prefix);
  expect(h.setError).not.toHaveBeenCalled();
  await refresh(next);
  await refresh(next);
  expect(direct.mock.calls).toEqual(result === "missing" ? [["X"], ["Y"]] : [["X"], ["Y"], ["X"]]);
  expect(trace).toEqual(prefix);
  expect(h.bridge.stopAutoRun).not.toHaveBeenCalled();
  const winner = result === "missing" ? y : next;
  await act(async () => {
    if (result === "missing") peer.resolve(y);
    else retry.resolve(next);
  });
  expect(trace).toEqual([...prefix, winner]);
  expect(control.result.current.autoRunState).toEqual(winner);
  expect(h.result.current.autoRunState).toEqual(winner);
  if (result !== "missing")
    await act(async () => peer.reject(new Error("Auto Run 'Y' does not exist.")));
  const ended = await expectSessionStop(h, control, winner);
  expect(trace).toEqual([...prefix, winner, ended]);
  expect(h.setError).not.toHaveBeenCalled();
}
