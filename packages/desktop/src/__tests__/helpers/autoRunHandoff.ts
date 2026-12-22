import type { DesktopAutoRunState } from "@planweave-ai/runtime";
import { expect, it } from "vitest";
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
  return { a, b, c, coordinator, trace, event, verify, publish, summary, leave, request };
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
    c: later(h.c, 2)
  };
}

type Handoff = ReturnType<typeof sequentialRuns>;

export function verifyRepeatedUnconfirmedOwner(
  phase: "running" | "pausing" | "paused" | "manual",
  outcome: "passive" | "reject" | "contradicted"
) {
  const h = handoff(phase);
  const a = { ...h.a, stepCount: 5, updatedAt: "2026-05-23T00:00:05.000Z" };
  const b = { ...h.b, phase: "stopped" as const };
  const request = () => ({ isCurrent: () => true, matchesRun: () => true });
  h.publish({ kind: "summary", summary: h.summary(a) });
  expect(h.trace).toEqual([a]);
  const capture = () => h.coordinator.captureSummaryRead(() => true);
  let delayed: ReturnType<typeof capture> | undefined;
  if (outcome !== "passive") {
    const previous = h.verify(b, "run_stopped");
    delayed = capture();
    if (outcome === "reject") expect(previous.reject()).toEqual({ error: "failed" });
    else expect(recheck(h, previous.resolve(a), a)).toBe("ignored");
    expect(previous.resolve(b)).toBe("ignored");
    expect(h.trace).toEqual([a]);
  }
  for (let i = delayed ? 0 : 1; i <= 3; i++) {
    const current = i === 0 ? delayed : capture();
    expect(h.publish({ kind: "summary", current, summary: h.summary({ ...b }) })).toBe("ignored");
    expect(h.coordinator.current).toEqual(a);
    expect(h.trace).toEqual([a]);
    const grant = h.coordinator.commandAuthority("stop", a, request);
    expect(grant?.prepare(a)).toBe("dispatch");
    grant?.release();
    expect(h.coordinator.commandAuthority("stop", h.b, request)).toBeNull();
  }
  if (outcome !== "passive") {
    const fresh = h.verify(b, "run_stopped");
    expect(h.trace).toEqual([a]);
    expect(fresh.resolve(b)).toBe("published");
    expect(h.coordinator.current).toEqual(b);
    expect(h.coordinator.commandAuthority("stop", a, request)).toBeNull();
    expect(h.coordinator.commandAuthority("stop", h.b, request)).toBeNull();
    expect(h.event(h.b, "run_started")).toBe("ignored");
    expect(h.trace).toEqual([a, b]);
    return;
  }
  const check = h.verify(h.c, "run_started");
  expect(h.trace).toEqual([a]);
  expect(check.resolve(h.c)).toBe("published");
  expect(h.trace).toEqual([a, h.c]);
  expect(h.coordinator.commandAuthority("stop", a, request)).toBeNull();
  const grant = h.coordinator.commandAuthority("stop", h.c, request);
  expect(grant?.prepare(h.c)).toBe("dispatch");
  grant?.release();
}

export function verifyPromotedTerminal(
  phase: "stopped" | "failed" | "completed" | "blocked",
  transition: "promoted" | "reject" | "exhausted"
) {
  const h = sequentialRuns();
  const check = h.verify(h.b, "run_started");
  if (transition !== "promoted") {
    const successor = h.verify(h.c, "run_started");
    if (transition === "reject") expect(successor.reject()).toEqual({ error: "failed" });
    else expect(recheck(h, successor.resolve(null), null)).toBe("ignored");
  }
  expect(h.trace).toEqual([]);
  const current = h.coordinator.captureSummaryRead(() => true);
  h.publish({ kind: "summary", current, summary: h.summary(h.b) });
  expect(h.trace).toEqual([h.b]);
  const grant = h.coordinator.commandAuthority("stop", h.b, () => h.request);
  expect(grant?.prepare(h.b)).toBe("dispatch");
  grant?.release();
  const ended = { ...h.b, phase };
  check.resolve(ended);
  expect(h.trace).toEqual([h.b, ended]);
  expect(h.coordinator.current).toEqual(ended);
  expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
  expect(check.resolve(h.b)).toBe("ignored");
  expect(check.reject()).toBe("ignored");
  expect(h.event(h.b, "run_started")).toBe("ignored");
  expect(h.publish({ kind: "summary", summary: h.summary(h.b) })).toBe("ignored");
  expect(h.trace).toEqual([h.b, ended]);
}

export function resetAfterCompaction(
  count: number,
  reset: "explicit" | "external",
  outcome: "reject" | "exhausted"
) {
  const h = sequentialRuns();
  const first = h.verify({ ...h.b, phase: "stopped" }, "run_stopped");
  for (let second = 2; second <= count; second++) {
    const next = laterExecution(h, second);
    const check = h.verify({ ...next, phase: "failed" }, "run_failed");
    if (second === count) {
      if (outcome === "reject") expect(check.reject()).toEqual({ error: "failed" });
      else expect(recheck(h, check.resolve(null), null)).toBe("ignored");
    }
    expect(h.trace).toEqual([]);
  }
  const refresh = (state: DesktopAutoRunState | null, refresh?: "project") =>
    h.publish({
      kind: "summary",
      current: h.coordinator.captureSummaryRead(() => true, refresh),
      summary: h.summary(state)
    });
  if (reset === "explicit") h.publish({ kind: "reset" });
  else refresh(null);
  expect(h.trace).toEqual([null]);
  const newer = laterExecution(h, count + 1);
  return { h, first, refresh, newer };
}

export function verifyCompactedEvent(
  reset: "explicit" | "external",
  when: "earlier" | "same-time",
  outcome:
    | "active"
    | "stopped"
    | "missing"
    | "reset"
    | "rejected"
    | "stale-empty"
    | "external-reset"
) {
  const { h, first, refresh, newer } = resetAfterCompaction(35, reset, "reject");
  const state = laterExecution(h, when === "earlier" ? 0.5 : 1);
  const history = h.coordinator.historyEpoch();
  const oldRead = h.coordinator.captureSummaryRead(() => true);
  const lookup = h.event(state, "run_started");
  if (typeof lookup !== "object" || !("verify" in lookup)) throw new Error("missing active check");
  expect(lookup.verify.purpose).toBe("active");
  expect(lookup.verify.target).toEqual(state);
  expect(h.event({ ...state }, "run_started")).toBe("ignored");
  expect(first.resolve(h.b)).toBe("ignored");
  expect(h.coordinator.commandAuthority("stop", state, () => h.request)).toBeNull();
  expect(h.trace).toEqual([null]);
  if (outcome === "stale-empty") {
    expect(h.publish({ kind: "summary", current: oldRead, summary: h.summary(null) })).toBe(
      "ignored"
    );
    expect(h.coordinator.historyEpoch()).toBe(history);
    expect(h.trace).toEqual([null]);
  }
  const stopped = { ...state, phase: "stopped" as const };
  if (outcome === "stopped" || outcome === "missing") {
    expect(h.event(stopped, "run_stopped")).toBe("ignored");
    expect(h.event(state, "run_started")).toBe("ignored");
    expect(h.trace).toEqual([null]);
  }
  const fail = () =>
    h.publish({
      kind: "failure",
      check: lookup.verify,
      request: { ...h.request, isLatestOperation: () => true },
      error: new Error(`Auto Run '${state.runId}' does not exist.`)
    });
  if (outcome === "missing") {
    expect(fail()).toBe("ignored");
    expect(refresh({ ...state })).toBe("ignored");
    expect(h.event({ ...state }, "run_started")).toBe("ignored");
    expect(h.trace).toEqual([null]);
  } else if (outcome === "reset" || outcome === "rejected" || outcome === "external-reset") {
    const result = outcome === "external-reset" ? refresh(null) : h.publish({ kind: "reset" });
    expect(result).toBe("published");
    expect(h.coordinator.historyEpoch()).toBe(history + 1);
    expect(h.trace).toEqual([null, null]);
    if (outcome === "rejected") expect(fail()).toBe("ignored");
    else expect(recheck(h, lookup, state)).toBe("ignored");
    expect(h.event(state, "run_started")).toBe("ignored");
    expect(h.trace).toEqual([null, null]);
  } else {
    expect(recheck(h, lookup, state)).toBe("published");
    expect(h.trace).toEqual([null, outcome === "stopped" ? stopped : state]);
  }
  const grant = h.coordinator.commandAuthority("stop", state, () => h.request);
  if (outcome === "active" || outcome === "stale-empty") {
    expect(grant?.prepare(state)).toBe("dispatch");
    grant?.release();
  } else expect(grant).toBeNull();
  const trace = [...h.trace];
  expect(refresh(newer)).toBe("published");
  expect(recheck(h, lookup, state)).toBe("ignored");
  expect(h.event(h.b, "run_started")).toBe("ignored");
  expect(h.trace).toEqual([...trace, newer]);
}

export function registerConcurrentActiveChecks(reset: "explicit" | "external") {
  it(`retains the first direct read among 35 same-time owners after ${reset} reset`, () =>
    verifyActiveCapacity(reset, 35));
  if (reset === "explicit") {
    for (const target of ["same", "successor"] as const) {
      it.each([
        "before",
        "during",
        "after",
        "untracked"
      ] as const)(`checks empty read timing (%s) for a ${target} handoff`, (when) => {
        const h = sequentialRuns();
        const capture = () => h.coordinator.captureSummaryRead(() => true);
        const epoch = h.coordinator.historyEpoch();
        const before = capture();
        const first = h.verify(h.b, "run_started");
        const during = capture();
        const next = target === "same" ? h.b : h.c;
        const second = first.resolve(target === "same" ? null : next);
        const reads = { before, during, after: capture(), untracked: () => true };
        const clears = when === "after" || (target === "same" && when === "during");
        const result = h.publish({
          kind: "summary",
          current: reads[when],
          summary: h.summary(null)
        });
        expect(result).toBe(clears ? "published" : "ignored");
        expect(h.trace).toEqual(clears ? [null] : []);
        expect(h.coordinator.historyEpoch()).toBe(epoch + (clears ? 1 : 0));
        expect(recheck(h, second, next)).toBe(clears ? "ignored" : "published");
        expect(first.resolve(h.b)).toBe("ignored");
        expect(h.trace).toEqual(clears ? [null] : [next]);
        const stop = h.coordinator.commandAuthority("stop", next, () => h.request);
        if (clears) expect(stop).toBeNull();
        else expect(stop?.prepare(next)).toBe("dispatch");
        stop?.release();
      });
    }
    it("keeps the first displaced terminal across 35 pending handoffs", () =>
      verifyDisplacedCapacity(35));
    it.each([
      33, 35
    ])("restores an identical stopped B receipt after %i terminal observations", (count) =>
      verifyDisplacedCapacity(count, "stopped", "reject", "equal-terminal"));
    it.each([
      0.5, 1
    ])("keeps X at +%is after an empty active check with A still current", (start) => {
      const { h, refresh } = displacedCapacity(35, "reject", true, false, start);
      const x = laterExecution(h, start);
      const confirmed = { ...x, stepCount: 1 };
      const request = () => h.request;
      const direct = refresh(x);
      const peer = refresh(h.b);
      expect(direct).toMatchObject({ verify: { purpose: "active", target: x } });
      expect(peer).toMatchObject({ verify: { purpose: "active", target: h.b } });
      expect(recheck(h, peer, null)).toBe("ignored");
      expect(h.coordinator.current).toEqual(h.a);
      expect(h.coordinator.commandAuthority("stop", x, request)).toBeNull();
      expect(h.trace).toEqual([]);
      expect(recheck(h, direct, confirmed)).toBe("published");
      expect(h.trace).toEqual([confirmed]);
      expect(h.coordinator.commandAuthority("stop", h.a, request)).toBeNull();
      const grant = h.coordinator.commandAuthority("stop", confirmed, request);
      expect(grant?.prepare(confirmed)).toBe("dispatch");
      grant?.release();
    });
    for (const outcome of ["reject", "exhausted"] as const) {
      for (const phase of ["stopped", "failed", "completed", "blocked"] as const) {
        for (const order of ["reply-first", "promoted", "terminal-pressure"] as const) {
          it.each([
            31, 32, 33, 35
          ])(`merges displaced B ${phase} at %i handoffs (${order}, ${outcome})`, (count) =>
            verifyDisplacedCapacity(count, phase, outcome, order));
        }
      }
    }
    it.each([
      "explicit",
      "external",
      "leave",
      "retired",
      { runSessionId: "other" },
      { statePath: "/wrong/state" },
      { eventLogPath: "/wrong/events" },
      { startedAt: "2026-05-23T00:00:01.500Z" },
      { scope: { kind: "task" as const, taskId: "T-003" } }
    ] as const)("isolates a displaced terminal after 35 handoffs (%j)", verifyDisplacedBoundary);
  }
  for (const timing of ["earlier", "same-time"] as const) {
    for (const first of ["X", "peers"] as const) {
      it.each([
        2, 31, 32, 33, 35
      ])(`verifies ${timing} X with %i active reads after ${reset} reset (${first} first)`, (count) =>
        verifyActiveCapacity(reset, count, timing, first));
      it.each([
        "error",
        "empty",
        "wrong"
      ] as const)(`keeps ${timing} X across 34 %s reads after ${reset} reset (${first} first)`, (reply) =>
        verifyActiveCapacity(reset, 35, timing, first, reply));
    }
    it.each([
      "duplicate",
      "hanging",
      "reset"
    ] as const)(`protects ${timing} X with 35 active reads after ${reset} reset (%s)`, (reply) =>
      verifyActiveCapacity(reset, 35, timing, "peers", reply));
  }
  for (const first of ["X", "B"] as const) {
    it.each([
      "missing",
      "empty",
      "error",
      "mismatch"
    ] as const)(`confirms X after ${reset} reset with ${first} answering first and B returning %s`, (outcome) =>
      verifyConcurrentActiveChecks(reset, first, outcome));
  }
  it(`confirms X after ${reset} reset while B's later lookup hangs`, () =>
    verifyConcurrentActiveChecks(reset, "X", "hanging"));
}

function displacedCapacity(
  count: number,
  outcome: "reject" | "exhausted",
  terminals: boolean,
  stopped = false,
  peerStart?: number
) {
  const h = sequentialRuns();
  if (peerStart) h.verify({ ...laterExecution(h, peerStart), stepCount: 1 }, "run_started");
  const first = stopped
    ? h.verify({ ...h.b, phase: "stopped" }, "run_stopped")
    : h.verify(peerStart ? { ...h.b, stepCount: 1 } : h.b, "run_started");
  for (let i = 2; i <= count; i++) {
    const owner = laterExecution(h, i);
    const next = terminals
      ? h.verify({ ...owner, phase: "failed" }, "run_failed")
      : h.verify(owner, "run_started");
    if (i === count) {
      if (outcome === "reject") expect(next.reject()).toEqual({ error: "failed" });
      else expect(recheck(h, next.resolve(null), null)).toBe("ignored");
    }
    expect(h.trace).toEqual([]);
    expect(h.coordinator.current).toEqual(h.a);
  }
  const refresh = (state: DesktopAutoRunState | null) =>
    h.publish({
      kind: "summary",
      current: h.coordinator.captureSummaryRead(() => true),
      summary: h.summary(state)
    });
  return { h, first, refresh, successor: laterExecution(h, count + 1) };
}

function verifyDisplacedCapacity(
  count: number,
  phase: "stopped" | "failed" | "completed" | "blocked" = "stopped",
  outcome: "reject" | "exhausted" = "reject",
  order: "reply-first" | "promoted" | "terminal-pressure" | "equal-terminal" = "reply-first"
) {
  const equal = order === "equal-terminal";
  const { h, first, refresh, successor } = displacedCapacity(
    count,
    outcome,
    equal || order === "terminal-pressure",
    equal
  );
  const ended = { ...h.b, phase };
  const trace = order === "promoted" ? [h.b, ended] : [ended];
  if (order === "promoted") {
    expect(refresh(h.b)).toBe("published");
    expect(h.trace).toEqual([h.b]);
    const grant = h.coordinator.commandAuthority("stop", h.b, () => h.request);
    expect(grant?.prepare(h.b)).toBe("dispatch");
    grant?.release();
    expect(first.resolve(ended)).toBe("published");
    expect(h.trace).toEqual(trace);
  } else {
    expect(first.resolve(ended)).toBe("ignored");
    expect(h.trace).toEqual([]);
  }
  for (let n = 0; n < 2; n++) {
    refresh(structuredClone(h.b));
    expect(h.coordinator.current).toEqual(ended);
    expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
    expect(h.trace).toEqual(trace);
  }
  expect(first.reject()).toBe("ignored");
  expect(h.event(h.b, "run_started")).toBe("ignored");
  expect(refresh(successor)).toBe("published");
  expect(first.resolve(ended)).toBe("ignored");
  expect(refresh(h.b)).toBe("ignored");
  expect(h.trace).toEqual([...trace, successor]);
  const grant = h.coordinator.commandAuthority("stop", successor, () => h.request);
  expect(grant?.prepare(successor)).toBe("dispatch");
  grant?.release();
}

function verifyDisplacedBoundary(
  boundary: "explicit" | "external" | "leave" | "retired" | Partial<DesktopAutoRunState>
) {
  const reset = boundary === "explicit" || boundary === "external";
  const { h, first, refresh, successor } = displacedCapacity(
    35,
    "reject",
    reset || boundary === "retired"
  );
  if (boundary === "explicit") h.publish({ kind: "reset" });
  if (boundary === "external") refresh(null);
  if (boundary === "leave") h.leave();
  if (boundary === "retired") expect(refresh(successor)).toBe("published");
  const terminal = { ...h.b, phase: "stopped" as const };
  const before = [...h.trace];
  expect(
    first.resolve(typeof boundary === "object" ? { ...terminal, ...boundary } : terminal)
  ).toBe("ignored");
  expect(first.resolve(terminal)).toBe("ignored");
  expect(h.trace).toEqual(before);
  if (reset || boundary === "retired") {
    expect(refresh(h.b)).not.toBe("published");
    expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
    expect(h.trace).toEqual(reset ? [null] : [successor]);
    if (reset) expect(refresh(successor)).toBe("published");
    expect(h.coordinator.current).toEqual(successor);
  } else {
    expect(refresh(h.b)).toBe("published");
    expect(h.trace).toEqual([h.b]);
  }
}

function verifyActiveCapacity(
  reset: "explicit" | "external",
  count: number,
  timing: "earlier" | "same-time" = "same-time",
  winner: "X" | "peers" = "peers",
  reply: "missing" | "error" | "empty" | "wrong" | "duplicate" | "hanging" | "reset" = "missing"
) {
  const { h, refresh, newer } = resetAfterCompaction(35, reset, "reject");
  const x = laterExecution(h, timing === "earlier" ? 0.5 : 1);
  const issued: DesktopAutoRunState[] = [];
  const unbind = h.coordinator.bindVerifier(h.request, (check) => issued.push(check.target));
  const first = refresh(x);
  expect(first).toMatchObject({ verify: { purpose: "active", target: x } });
  const checks = Array.from({ length: count - 1 }, (_, i) => {
    const id = `peer-${i}`;
    const other = {
      ...h.b,
      runId: id,
      runSessionId: id,
      statePath: `/${id}`,
      eventLogPath: `/${id}/log`
    };
    const read = refresh(other);
    if (typeof read !== "object" || !("verify" in read))
      throw new Error("missing active peer check");
    expect(read.verify.target).toEqual(other);
    expect(read.verify.purpose).toBe("active");
    expect(h.coordinator.commandAuthority("stop", other, () => h.request)).toBeNull();
    expect(h.trace).toEqual([null]);
    return read.verify;
  });
  expect(issued).toEqual([x, ...checks.map(({ target }) => target)]);
  expect(h.coordinator.commandAuthority("stop", x, () => h.request)).toBeNull();
  if (reply === "duplicate") {
    expect(refresh(structuredClone(x))).toBe("ignored");
    expect(h.event(structuredClone(x), "run_started")).toBe("ignored");
    expect(issued).toHaveLength(count);
  }
  if (reply === "reset") {
    if (reset === "explicit") h.publish({ kind: "reset" });
    else refresh(null);
    expect(recheck(h, first, x)).toBe("ignored");
    expect(h.coordinator.commandAuthority("stop", x, () => h.request)).toBeNull();
    expect(h.trace).toEqual([null, null]);
  }
  if (winner === "X") expect(recheck(h, first, structuredClone(x))).toBe("published");
  if (reply !== "hanging") {
    const expected = reply === "reset" ? [null, null] : winner === "X" ? [null, x] : [null];
    for (const check of checks) {
      const answer =
        reply === "empty" || reply === "wrong"
          ? recheck(h, { verify: check }, reply === "empty" ? null : x)
          : h.publish({
              kind: "failure",
              check,
              request: { ...h.request, isLatestOperation: () => true },
              error: new Error(
                reply === "error"
                  ? "read failed"
                  : `Auto Run '${check.target.runId}' does not exist.`
              )
            });
      expect(answer).toBe("ignored");
      expect(h.trace).toEqual(expected);
      expect(h.coordinator.commandAuthority("stop", check.target, () => h.request)).toBeNull();
      if (winner === "peers")
        expect(h.coordinator.commandAuthority("stop", x, () => h.request)).toBeNull();
    }
  }
  if (reply !== "reset") {
    if (winner === "peers") expect(recheck(h, first, x)).toBe("published");
    expect(h.trace).toEqual([null, x]);
    const grant = h.coordinator.commandAuthority("stop", x, () => h.request);
    expect(grant?.prepare(x)).toBe("dispatch");
    expect(h.coordinator.commandAuthority("stop", x, () => h.request)).toBeNull();
    grant?.release();
  }
  expect(issued).toHaveLength(count);
  expect(refresh(newer)).toBe("published");
  expect(recheck(h, first, x)).toBe("ignored");
  expect(h.event(x, "run_started")).toBe("ignored");
  expect(h.trace).toEqual([null, reply === "reset" ? null : x, newer]);
  unbind();
}

function verifyConcurrentActiveChecks(
  reset: "explicit" | "external",
  first: "X" | "B",
  outcome: "missing" | "empty" | "error" | "mismatch" | "hanging"
) {
  const { h, refresh, newer } = resetAfterCompaction(35, reset, "reject");
  const x = laterExecution(h, 1);
  const checks: DesktopAutoRunState[] = [];
  const unbind = h.coordinator.bindVerifier(h.request, (check) => checks.push(check.target));
  const live = refresh(x);
  const stale = refresh(h.b);
  if (typeof stale !== "object" || !("verify" in stale)) throw new Error("missing B direct read");
  expect(live).toMatchObject({ verify: { purpose: "active", target: x } });
  expect(stale.verify.purpose).toBe("active");
  expect(checks).toEqual([x, h.b]);
  expect(refresh(x)).toBe("ignored");
  expect(refresh(h.b)).toBe("ignored");
  expect(h.event(h.b, "run_started")).toBe("ignored");
  expect(h.coordinator.commandAuthority("stop", x, () => h.request)).toBeNull();
  expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
  expect(h.trace).toEqual([null]);
  const answerB = () => {
    if (outcome === "hanging") return;
    const result =
      outcome === "empty" || outcome === "mismatch"
        ? recheck(h, stale, outcome === "empty" ? null : { ...h.b, runSessionId: "other" })
        : h.publish({
            kind: "failure",
            check: stale.verify,
            request: { ...h.request, isLatestOperation: () => true },
            error: new Error(
              outcome === "missing" ? `Auto Run '${h.b.runId}' does not exist.` : "B unavailable"
            )
          });
    expect(result).toBe("ignored");
    expect(h.trace).toEqual(first === "B" ? [null] : [null, x]);
  };
  if (first === "B") answerB();
  expect(recheck(h, live, x)).toBe("published");
  expect(h.trace).toEqual([null, x]);
  if (first === "X") answerB();
  expect(h.event(h.b, "run_started")).toBe("ignored");
  expect(refresh(h.b)).toBe("ignored");
  expect(h.coordinator.current).toEqual(x);
  expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
  const grant = h.coordinator.commandAuthority("stop", x, () => h.request);
  expect(grant?.prepare(x)).toBe("dispatch");
  grant?.release();
  expect(refresh(newer)).toBe("published");
  expect(recheck(h, live, x)).toBe("ignored");
  expect(h.trace).toEqual([null, x, newer]);
  expect(checks).toEqual([x, h.b]);
  unbind();
}

export function verifyResetAfterCompaction(
  count: number,
  reset: "explicit" | "external",
  outcome: "reject" | "exhausted",
  recovery?:
    | "missing"
    | "reentered"
    | "displaced"
    | "B-first-missing"
    | "B-first-hanging"
    | "summary-first-missing"
    | "summary-first-hanging"
    | "summary-first-stale"
) {
  const { h, first, refresh, newer } = resetAfterCompaction(count, reset, outcome);
  if (recovery) {
    const oldFirst = recovery === "B-first-missing" || recovery === "B-first-hanging";
    const summaryFirst = recovery.startsWith("summary-first-");
    const reentered = recovery === "reentered" || oldFirst || summaryFirst;
    const state = reentered
      ? {
          ...h.b,
          runId: "fresh",
          runSessionId: "fresh",
          statePath: "/fresh/state",
          eventLogPath: "/fresh/log"
        }
      : h.b;
    const failB = (pending: ReturnType<typeof refresh>) => {
      if (typeof pending !== "object" || !("verify" in pending)) throw new Error("missing B check");
      expect(
        h.publish({
          kind: "failure",
          check: pending.verify,
          request: { ...h.request, isLatestOperation: () => true },
          error: new Error(`Auto Run '${h.b.runId}' does not exist.`)
        })
      ).toBe("ignored");
      expect(refresh({ ...h.b })).toBe("ignored");
      expect(h.event({ ...h.b }, "run_started")).toBe("ignored");
      expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
      expect(h.trace).toEqual([null]);
    };
    const capture = () => h.coordinator.captureSummaryRead(() => true);
    const earlyX = recovery === "summary-first-stale" ? capture() : null;
    const old = summaryFirst ? refresh(h.b) : oldFirst ? h.event(h.b, "run_started") : null;
    if (old) {
      expect(old).toMatchObject({ verify: { purpose: "active", target: h.b } });
      expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
      expect(h.trace).toEqual([null]);
      if (earlyX) {
        expect(h.publish({ kind: "summary", current: earlyX, summary: h.summary(state) })).toBe(
          "ignored"
        );
        expect(refresh(h.b)).toBe("ignored");
        expect(h.coordinator.commandAuthority("stop", state, () => h.request)).toBeNull();
        failB(old);
      }
    }
    const lateB = summaryFirst ? capture() : null;
    const lookup = refresh(state);
    if (typeof lookup !== "object" || !("verify" in lookup)) throw new Error("missing direct read");
    expect(lookup.verify.purpose).toBe("active");
    expect(lookup.verify.target).toEqual(state);
    expect(h.coordinator.commandAuthority("stop", state, () => h.request)).toBeNull();
    expect(h.trace).toEqual([null]);
    expect(first.resolve(h.b)).toBe("ignored");
    if (lateB)
      expect(h.publish({ kind: "summary", current: lateB, summary: h.summary(h.b) })).toBe(
        "ignored"
      );
    if (summaryFirst && !earlyX) expect(refresh(h.b)).toBe("ignored");
    expect(h.event(h.b, "run_started")).toBe("ignored");
    expect(refresh(state)).toBe("ignored");
    expect(h.trace).toEqual([null]);
    if (
      recovery === "missing" ||
      recovery === "B-first-missing" ||
      recovery === "summary-first-missing"
    )
      failB(old ?? lookup);
    if (reentered) {
      expect(recheck(h, lookup, state)).toBe("published");
      if (summaryFirst) expect(h.event(h.b, "run_started")).toBe("ignored");
      expect(h.trace).toEqual([null, state]);
      const grant = h.coordinator.commandAuthority("stop", state, () => h.request);
      expect(grant?.prepare(state)).toBe("dispatch");
      grant?.release();
      expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
    }
    expect(refresh(newer)).toBe("published");
    expect(recheck(h, lookup, h.b)).toBe("ignored");
    expect(h.coordinator.current).toEqual(newer);
    expect(h.trace).toEqual(reentered ? [null, state, newer] : [null, newer]);
    return;
  }
  expect(first.resolve(h.b)).toBe("ignored");
  expect(h.event(h.b, "run_started")).not.toBe("published");
  expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
  expect(refresh(h.b)).not.toBe("published");
  expect(h.coordinator.current).toBeNull();
  expect(h.trace).toEqual([null]);
  refresh(newer);
  expect(h.trace).toEqual([null, newer]);
  const grant = h.coordinator.commandAuthority("stop", newer, () => h.request);
  expect(grant?.prepare(newer)).toBe("dispatch");
  grant?.release();
  expect(h.event(h.b, "run_started")).toBe("ignored");
  expect(h.trace).toEqual([null, newer]);
}

export function verifyPromotedBoundary(
  mode:
    | "leave"
    | "reset"
    | "external"
    | "retired"
    | "rejected"
    | "weaker"
    | "during-C"
    | "confirmed-first"
    | Partial<DesktopAutoRunState>
) {
  const h = sequentialRuns();
  const check = h.verify(h.b, "run_started");
  const ended = { ...h.b, phase: "stopped" as const };
  const refresh = (state: DesktopAutoRunState | null) =>
    h.publish({
      kind: "summary",
      current: h.coordinator.captureSummaryRead(() => true),
      summary: h.summary(state)
    });
  if (mode === "confirmed-first") {
    const current = h.coordinator.captureSummaryRead(() => true);
    expect(check.resolve(ended)).toBe("published");
    expect(h.publish({ kind: "summary", current, summary: h.summary(h.b) })).toBe("ignored");
    expect(h.trace).toEqual([ended]);
    return;
  }
  const promoted = mode === "weaker" ? { ...h.b, stepCount: 3 } : h.b;
  expect(refresh(promoted)).toBe("published");
  expect(h.trace).toEqual([promoted]);
  if (mode === "during-C") {
    const newer = h.verify(h.c, "run_started");
    check.resolve(ended);
    expect(h.trace).toEqual([h.b, ended]);
    expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
    expect(check.reject()).toBe("ignored");
    expect(newer.resolve(h.c)).toBe("published");
    expect(h.trace).toEqual([h.b, ended, h.c]);
    expect(h.coordinator.current).toEqual(h.c);
    return;
  }
  if (mode === "retired") expect(refresh(h.c)).toBe("published");
  if (mode === "reset") h.publish({ kind: "reset" });
  if (mode === "external") refresh(null);
  if (mode === "leave") h.leave();
  const previous = h.coordinator.current;
  const trace = [...h.trace];
  if (mode === "rejected") expect(check.reject()).toBe("ignored");
  else {
    const state = typeof mode === "object" ? { ...ended, ...mode } : ended;
    expect(check.resolve(state)).toBe("ignored");
  }
  expect(check.resolve(ended)).toBe("ignored");
  expect(h.coordinator.current).toEqual(previous);
  expect(h.trace).toEqual(trace);
}

export function recheck(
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

export function laterExecution(h: Handoff, second: number) {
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

export function verifyLongHandoff(recovery: "terminal" | "successor") {
  const h = sequentialRuns();
  const ended = { ...h.b, phase: "stopped" as const };
  const initial = h.verify(h.b, "run_started");
  h.event(ended, "run_stopped");
  const run = (second: number) => laterExecution(h, second);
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
