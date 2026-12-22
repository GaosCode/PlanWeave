import type { DesktopAutoRunState } from "@planweave-ai/runtime";
import { expect, it } from "vitest";
import { laterExecution, recheck, resetAfterCompaction, sequentialRuns } from "./autoRunHandoff";

type Reset = "explicit" | "external";
type Handoff = ReturnType<typeof sequentialRuns>;
type Terminal = "stopped" | "completed" | "failed" | "blocked";
type Reply = "transient" | "empty" | "mismatch" | "missing";

export function registerVerificationRaces() {
  it("keeps the replacement boundary through the last C read", () => {
    const h = sequentialRuns();
    const b = h.verify(h.b, "run_started");
    const c = h.verify(h.c, "run_started");
    const last = c.resolve(h.a);
    const current = h.coordinator.captureSummaryRead(h.request.isCurrent);
    recheck(h, last, h.a);
    expect(h.publish({ kind: "summary", current, summary: h.summary(h.b) })).toBe("ignored");
    expect(h.coordinator.current).toEqual(h.a);
    expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
    const stop = h.coordinator.commandAuthority("stop", h.a, () => h.request);
    expect(stop?.prepare(h.a)).toBe("dispatch");
    stop?.release();
    expect(b.resolve(h.c)).toBe("ignored");
    h.publish({
      kind: "summary",
      current: h.coordinator.captureSummaryRead(h.request.isCurrent),
      summary: { ...h.summary(h.c), controlOwner: h.b }
    });
    expectOnlyStop(h, h.b);
  });

  it("keeps the current run when the workspace cannot confirm an owner", () => {
    const h = sequentialRuns();
    const check = h.verify(h.b, "run_started");
    const diagnostics = [{ code: "auto_run_owner_conflict", message: "multiple owners" }];
    h.publish({
      kind: "summary",
      current: h.coordinator.captureSummaryRead(h.request.isCurrent),
      summary: { state: h.b, controlOwner: null, diagnostics }
    });
    expect(h.coordinator.current).toEqual(h.a);
    expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
    const stop = h.coordinator.commandAuthority("stop", h.a, () => h.request);
    expect(stop?.prepare(h.a)).toBe("dispatch");
    stop?.release();
    expect(h.coordinator.snapshot().diagnostics).toEqual(diagnostics);
    check.reject();
  });

  it("releases a pending retry on independent denial before a suspended check returns", () => {
    const h = sequentialRuns();
    const ref = "T-001#B-001";
    const blocked = {
      ...h.a,
      phase: "blocked" as const,
      currentRef: ref,
      retryBlockVersion: "V2",
      retryBlock: { ref, eligible: true, reason: null }
    };
    h.publish({ kind: "summary", summary: h.summary(blocked) });
    const grant = h.coordinator.retryAuthority(blocked, null);
    const check = h.verify({ ...blocked, retryBlockVersion: "V3" }, "step_finish");
    expect(grant.waiting).toBeDefined();
    const denied = {
      ...blocked,
      retryBlockVersion: "V3",
      retryBlock: { ref, eligible: false, reason: "resolved" }
    };
    h.publish({
      kind: "summary",
      current: h.coordinator.captureSummaryRead(h.request.isCurrent),
      summary: { ...h.summary(denied), controlOwner: null }
    });
    expect(grant.revoked).toBe(true);
    expect(grant.waiting).toBeUndefined();
    expect(check.resolve(blocked)).toBe("ignored");
    expect(h.coordinator.current).toEqual(denied);
  });

  for (const order of ["before", "after", "fresh"] as const) {
    it.each([
      "deny",
      "confirm",
      "empty",
      "error"
    ] as const)(`closes transferred B across another verification (${order}, %s)`, (result) => {
      const h = sequentialRuns();
      const first = h.verify(h.b, "run_started");
      const peer = first.resolve(h.c);
      if (typeof peer !== "object" || !("verify" in peer)) throw Error("missing C");
      const captured = h.coordinator.captureSummaryRead(() => true);
      const refresh = (
        state: DesktopAutoRunState,
        current = h.coordinator.captureSummaryRead(() => true)
      ) => h.publish({ kind: "summary", summary: h.summary(state), current });
      const next = laterExecution(h, 3);
      const third = h.verify(next, "run_started");
      const settle = () =>
        result === "error"
          ? h.publish({
              kind: "failure",
              check: peer.verify,
              request: h.request,
              error: "unavailable"
            })
          : recheck(h, peer, result === "deny" ? h.a : result === "confirm" ? h.c : null);
      if (order === "before") expect(settle()).toBe("ignored");
      expect(recheck(h, third.resolve(h.a), h.a)).toBe("ignored");
      if (order === "after") expect(settle()).toBe("ignored");
      expect(refresh(h.b, captured)).toBe("ignored");
      expect(h.trace).toEqual([]);
      expect(refresh(h.b)).toBe("published");
      if (order === "fresh") expect(settle()).toBe("ignored");
      expectOnlyStop(h, h.b);
      expect(refresh(next)).toBe("published");
      expect(h.trace).toEqual([h.b, next]);
      expectOnlyStop(h, next);
    });
  }
  it.each([
    33, 48, 96
  ])("coalesces stale direct receipts after %i interrupted transitions and accepts new progress", (count) => {
    const h = sequentialRuns();
    const targets = [];
    for (let i = 1; i <= count; i++) {
      const owner = laterExecution(h, i);
      const check = h.verify(owner, "run_started");
      const progressed = { ...owner, phase: "paused" as const, stepCount: 3 };
      h.event(progressed, "run_paused");
      targets.push({ owner, check, progressed });
    }
    expect(targets.at(-1)?.check.reject()).toEqual({ error: "failed" });
    for (const { check } of targets.slice(0, -1)) expect(check.resolve(null)).toBe("ignored");
    const calls: string[] = [];
    h.coordinator.bindVerifier(h.request, (check) => calls.push(check.target.runId));
    const { owner, progressed } = targets[0];
    const refresh = (state: DesktopAutoRunState) =>
      h.publish({
        kind: "summary",
        current: h.coordinator.captureSummaryRead(() => true),
        summary: h.summary(state)
      });
    const result = refresh(owner);
    if (typeof result === "object" && "verify" in result)
      expect(recheck(h, result, owner)).toBe("ignored");
    for (let i = 0; i < 3; i++) expect(refresh(owner)).toBe("ignored");
    expect(calls.length).toBeLessThanOrEqual(1);
    if (!h.trace.length) expect(refresh(progressed)).toBe("published");
    expect(h.trace).toEqual([progressed]);
    expectOnlyStop(h, progressed);
  });
  for (const count of [31, 32, 33, 35, 48]) {
    for (const pressure of ["running", "paused", "failed", "mixed", "advancing"] as const) {
      for (const answer of ["reject", "deny"] as const) {
        it.each([
          "late",
          "early",
          "repeat"
        ] as const)(`equivalent B under ${count} ${pressure} ${answer} (%s)`, (order) => {
          const exercise = (n: number) => {
            const h = sequentialRuns();
            const first = h.verify(h.b, "run_started");
            const paused = {
              ...h.b,
              phase: "paused" as const,
              stepCount: 3,
              latestOutputSummary: "strong snapshot",
              updatedAt: "2026-05-23T00:00:01.900Z"
            };
            h.event(paused, "run_paused");
            const settle = () =>
              expect(
                first.resolve({ ...h.b, phase: "stopped", updatedAt: "2026-05-23T00:00:01.300Z" })
              ).toBe("ignored");
            for (let i = 2; i <= (order === "repeat" ? n * 2 : n); i++) {
              const phase =
                pressure === "advancing"
                  ? i % 2
                    ? "paused"
                    : "failed"
                  : pressure === "mixed"
                    ? i % 3 === 0
                      ? "running"
                      : i % 3 === 1
                        ? "failed"
                        : "paused"
                    : pressure;
              const initial = laterExecution(h, i);
              const peer = { ...initial, phase, stepCount: phase === "running" ? 0 : 1 };
              const type = `run_${phase === "running" ? "started" : phase}`;
              const check =
                pressure === "advancing" ? h.verify(initial, "run_started") : h.verify(peer, type);
              if (pressure === "advancing") h.event(peer, type);
              if (answer === "reject") expect(check.reject()).toEqual({ error: "failed" });
              else expect(recheck(h, check.resolve(h.a), h.a)).toBe("ignored");
              if ((order === "early" && i === 2) || (order === "repeat" && i === n)) settle();
              expect(h.coordinator.current).toEqual(h.a);
            }
            if (order === "late") settle();
            expect(h.trace).toEqual([]);
            const direct: string[] = [];
            h.coordinator.bindVerifier(h.request, (check) => direct.push(check.target.runId));
            for (let i = 0; i < 3; i++) {
              const result = h.publish({
                kind: "summary",
                current: h.coordinator.captureSummaryRead(() => true),
                summary: h.summary(h.b)
              });
              if (typeof result === "object" && "verify" in result) recheck(h, result, h.b);
            }
            expect(h.trace).toEqual([paused]);
            expect(h.coordinator.canRetry(h.a)).toBe(false);
            expect(h.coordinator.canRetry(paused)).toBe(true);
            expectOnlyStop(h, paused);
            expect(direct).toEqual([]);
            const ended = { ...paused, phase: "stopped" as const, stepCount: 4 };
            expect(h.event(ended, "run_stopped")).toBe("published");
            expect(h.coordinator.commandAuthority("stop", paused, () => h.request)).toBeNull();
            return h.trace;
          };
          expect(exercise(count)).toEqual(exercise(2));
        });
      }
    }
    it.each([
      0, 3
    ] as const)(`retires every known tied identity after ${count} candidates at step %i`, (stepCount) => {
      const h = sequentialRuns();
      const peers = Array.from({ length: count }, (_, i) => ({
        ...laterExecution(h, i + 2),
        startedAt: h.b.startedAt,
        phase: "paused" as const,
        stepCount
      }));
      for (const peer of peers) {
        const check = h.verify(peer, "run_paused");
        expect(recheck(h, check.resolve(h.a), h.a)).toBe("ignored");
      }
      const c = { ...h.c, startedAt: h.b.startedAt };
      expect(h.verify(c, "run_started").resolve(c)).toBe("published");
      for (const peer of peers) {
        expect(
          h.publish({
            kind: "summary",
            summary: h.summary(peer),
            current: h.coordinator.captureSummaryRead(() => true)
          })
        ).toBe("ignored");
      }
      expect(h.trace).toEqual([c]);
      expectOnlyStop(h, c);
      expect(h.verify(h.b, "run_started").resolve(h.b)).toBe("published");
      expectOnlyStop(h, h.b);
    });
  }
  for (const count of [2, 48]) {
    for (const reply of ["denied", "empty", "failed", "positive"] as const) {
      it.each([
        "before",
        "after",
        "confirmed"
      ] as const)(`separates displaced B from ${count} candidates (${reply}, %s)`, (order) => {
        const h = sequentialRuns();
        const first = h.verify(h.b, "run_started");
        const capture = () => h.coordinator.captureSummaryRead(() => true);
        const refresh = (state: DesktopAutoRunState, current = capture()) =>
          h.publish({ kind: "summary", summary: h.summary(state), current });
        const old = capture();
        const settle = () =>
          expect(
            reply === "failed"
              ? first.reject()
              : first.resolve(reply === "denied" ? h.a : reply === "positive" ? h.b : null)
          ).toBe("ignored");
        for (let i = 2; i <= count; i++) {
          const peer = h.verify(laterExecution(h, i), "run_started");
          if (i === count) {
            if (order === "before") settle();
            expect(recheck(h, peer.resolve(h.a), h.a)).toBe("ignored");
          }
        }
        if (order === "after") settle();
        expect(refresh(h.b, old)).toBe("ignored");
        expect(h.trace).toEqual([]);
        expect(refresh(h.b)).toBe("published");
        if (order === "confirmed") settle();
        expect(h.trace).toEqual([h.b]);
        expectOnlyStop(h, h.b);
      });
    }
    it(`isolates equal-time sessions across ${count} denials`, () => {
      const h = sequentialRuns();
      const other = { ...h.b, runSessionId: "other" };
      const read = h.coordinator.captureSummaryRead(() => true);
      for (let i = 1; i <= count; i++) {
        const candidate = i === 1 ? h.b : laterExecution(h, i);
        const check = h.verify(candidate, "run_started");
        expect(recheck(h, check.resolve(h.a), h.a)).toBe("ignored");
      }
      expect(h.publish({ kind: "summary", current: read, summary: h.summary(other) })).toBe(
        "ignored"
      );
      expect(h.trace).toEqual([]);
      const current = h.verify(other, "run_started");
      expect(current.resolve(other)).toBe("published");
      expectOnlyStop(h, other);
    });
  }
  for (const count of [31, 32, 33, 35, 48]) {
    for (const phase of ["paused", "stopped"] as const) {
      for (const reset of ["explicit", "external"] as const) {
        it.each([
          "transient",
          "empty",
          "mismatch",
          "success"
        ] as const)(`preserves ${phase} X after ${reset} reset across ${count} pending checks (%s)`, (reply) => {
          const { h, refresh, x, one, peer, fail, next, queries } = activePair(reset);
          const peers = Array.from({ length: count - 2 }, (_, i) =>
            refresh({ ...laterExecution(h, 1), runId: `Y-${i}`, runSessionId: `Y-${i}` })
          );
          expect(queries).toHaveLength(count);
          const strong = { ...next, phase };
          h.event(strong, phase === "paused" ? "run_paused" : "run_stopped");
          expect(h.trace).toEqual([null]);
          if (reply === "success") recheck(h, one, x);
          else expect(fail(one, reply)).toBe("ignored");
          if (reply !== "success") {
            const retry = refresh(x);
            if (typeof retry === "object" && "verify" in retry) recheck(h, retry, x);
          }
          if (phase === "stopped") {
            expect(h.trace).toEqual(reply === "success" ? [null, strong] : [null]);
            expect(queries).toHaveLength(count);
            expect(h.coordinator.commandAuthority("stop", x, () => h.request)).toBeNull();
          } else {
            expect(h.trace).toEqual([null, strong]);
            expect(queries).toHaveLength(count + Number(reply !== "success"));
            expectOnlyStop(h, strong);
          }
          for (const pending of [peer, ...peers]) expect(recheck(h, pending, null)).toBe("ignored");
        });
      }
    }
    for (const order of ["reply-first", "pressure-first"] as const) {
      it.each([
        1, 4, 36
      ])(`keeps paused B after ${count} handoffs and %i further candidates (${order})`, (extra) => {
        const { h, first, paused, refresh } = delayedProgress(count, "before");
        const late = () =>
          expect(
            first.resolve({ ...h.b, phase: "stopped", updatedAt: "2026-05-23T00:00:01.300Z" })
          ).toBe("ignored");
        if (order === "reply-first") late();
        for (let i = 1; i <= extra; i++)
          expect(h.verify(laterExecution(h, count + i), "run_started").reject()).toEqual({
            error: "failed"
          });
        if (order === "pressure-first") late();
        expect(h.trace).toEqual([]);
        expect(refresh(h.b)).toBe("published");
        expect(h.trace).toEqual([paused]);
        expectOnlyStop(h, paused);
        const terminal = { ...paused, phase: "stopped" as const, stepCount: 4 };
        expect(refresh(terminal)).toBe("published");
        expect(refresh(h.b)).toBe("ignored");
        expect(h.trace).toEqual([paused, terminal]);
      });
    }
  }
  for (const phase of ["stopped", "completed", "failed", "blocked"] as const) {
    for (const order of ["weaker", "stronger", "promoted"] as const) {
      it.each([
        31, 32, 33, 35, 48
      ])(`compares a ${order} late ${phase} against paused B across %i identities`, (count) =>
        verifyProgress(count, order, phase));
    }
  }
  for (const order of ["late-progress", "prior-progress", "progress-during"] as const) {
    it.each([
      31, 32, 33, 35, 48
    ])(`preserves B's nonterminal evidence through %i identities (${order})`, (count) =>
      verifyProgress(count, order));
  }
  it.each([
    "explicit",
    "external",
    "leave",
    "successor",
    "wrong-session",
    "wrong-start"
  ] as const)("isolates displaced progress after %s", (boundary) =>
    verifyProgressBoundary(boundary));
  for (const reset of ["explicit", "external"] as const) {
    for (const result of ["transient", "empty", "mismatch", "missing"] as const) {
      for (const peer of ["pending", "ended"] as const) {
        it.each([
          "progress",
          "repeat"
        ] as const)(`reconciles ${result} X after ${reset} reset with Y ${peer} (%s)`, (update) =>
          verifyActiveRecovery(reset, result, peer, update));
      }
    }
    it.each([
      "retry",
      "reset",
      "switch",
      "successor",
      "peer-wins",
      "peer-later"
    ] as const)(`closes independent X rechecks after ${reset} reset (%s)`, (ending) =>
      verifyActiveBoundary(reset, ending));
  }
}

function expectOnlyStop(h: Handoff, owner: DesktopAutoRunState) {
  expect(h.coordinator.commandAuthority("stop", h.a, () => h.request)).toBeNull();
  const stop = h.coordinator.commandAuthority("stop", owner, () => h.request);
  expect(stop?.prepare(owner)).toBe("dispatch");
  expect(h.coordinator.commandAuthority("stop", owner, () => h.request)).toBeNull();
  stop?.release();
}

function delayedProgress(count: number, order: "before" | "during" | "late") {
  const h = sequentialRuns();
  const first = h.verify(h.b, "run_started");
  const paused = {
    ...h.b,
    phase: "paused" as const,
    stepCount: 3,
    updatedAt: "2026-05-23T00:00:01.900Z"
  };
  if (order === "before") h.event(paused, "run_paused");
  for (let i = 2; i <= count; i++) {
    const check = h.verify(laterExecution(h, i), "run_started");
    if (order === "during" && i === count) h.event(paused, "run_paused");
    if (i === count) expect(check.reject()).toEqual({ error: "failed" });
    expect(h.coordinator.current).toEqual(h.a);
    expect(h.trace).toEqual([]);
  }
  const refresh = (state: DesktopAutoRunState | null) =>
    h.publish({
      kind: "summary",
      current: h.coordinator.captureSummaryRead(() => true),
      summary: h.summary(state)
    });
  return { h, first, paused, refresh };
}

function verifyProgress(
  count: number,
  order:
    | "weaker"
    | "stronger"
    | "promoted"
    | "late-progress"
    | "prior-progress"
    | "progress-during",
  phase?: Terminal
) {
  const { h, first, paused, refresh } = delayedProgress(
    count,
    order === "late-progress" ? "late" : order === "progress-during" ? "during" : "before"
  );
  const stronger = order === "stronger";
  const reply = phase
    ? {
        ...h.b,
        phase,
        stepCount: stronger ? 4 : 0,
        updatedAt: stronger ? "2026-05-23T00:00:01.950Z" : "2026-05-23T00:00:01.300Z"
      }
    : order === "late-progress"
      ? paused
      : h.b;
  const expected = stronger ? reply : paused;
  if (order === "promoted") {
    expect(refresh(paused)).toBe("published");
    expect(h.trace).toEqual([paused]);
  }
  expect(first.resolve(reply)).toBe("ignored");
  if (order !== "promoted") {
    expect(h.trace).toEqual([]);
    expect(h.coordinator.current).toEqual(h.a);
    expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
    expect(refresh(phase ? paused : h.b)).toBe("published");
  }
  expect(h.coordinator.current).toEqual(expected);
  expect(h.trace).toEqual([expected]);
  expect(first.resolve({ ...paused, stepCount: 6 })).toBe("ignored");
  expect(refresh(h.b)).toBe("ignored");
  expect(h.trace).toEqual([expected]);
  if (stronger) expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
  else expectOnlyStop(h, paused);
}

function verifyProgressBoundary(
  boundary: "explicit" | "external" | "leave" | "successor" | "wrong-session" | "wrong-start"
) {
  const { h, first, paused, refresh } = delayedProgress(35, "late");
  if (boundary === "explicit") h.publish({ kind: "reset" });
  if (boundary === "external") refresh(null);
  if (boundary === "leave") h.leave();
  if (boundary === "successor") refresh(laterExecution(h, 36));
  const before = [...h.trace];
  const reply =
    boundary === "wrong-session"
      ? { ...paused, runSessionId: "other" }
      : boundary === "wrong-start"
        ? { ...paused, startedAt: h.a.startedAt }
        : paused;
  expect(first.resolve(reply)).toBe("ignored");
  expect(first.reject()).toBe("ignored");
  expect(h.trace).toEqual(before);
  if (reply !== paused) {
    expect(refresh(h.b)).toBe("published");
    expect(h.trace).toEqual([h.b]);
    expectOnlyStop(h, h.b);
  } else if (boundary !== "leave") {
    expect(refresh(h.b)).not.toBe("published");
    expect(h.trace).toEqual(before);
    expect(h.coordinator.commandAuthority("stop", h.b, () => h.request)).toBeNull();
  }
}

function activePair(reset: Reset) {
  const { h, refresh, newer } = resetAfterCompaction(35, reset, "reject");
  const x = laterExecution(h, 0.5);
  const y = laterExecution(h, 1);
  const next = {
    ...x,
    stepCount: 3,
    phase: "paused" as const,
    updatedAt: "2026-05-23T00:00:01.900Z"
  };
  const queries: DesktopAutoRunState[] = [];
  h.coordinator.bindVerifier(h.request, (check) => queries.push(check.target));
  const one = refresh(x);
  const peer = refresh(y);
  expect(queries).toEqual([x, y]);
  expect(refresh(x)).toBe("ignored");
  expect(refresh(y)).toBe("ignored");
  expect(h.trace).toEqual([null]);
  const fail = (result: ReturnType<typeof refresh>, reply: Reply) => {
    if (typeof result !== "object" || !("verify" in result))
      throw new Error("missing direct query");
    const check = result.verify;
    if (reply === "empty" || reply === "mismatch")
      return recheck(
        h,
        result,
        reply === "empty" ? null : { ...check.target, runSessionId: "wrong" }
      );
    return h.publish({
      kind: "failure",
      check,
      request: { ...h.request, isLatestOperation: () => true },
      error: new Error(
        reply === "missing"
          ? `Auto Run '${check.target.runId}' does not exist.`
          : "lookup unavailable"
      )
    });
  };
  return { h, refresh, newer, x, y, next, queries, one, peer, fail };
}

function verifyActiveRecovery(
  reset: Reset,
  reply: Reply,
  waiting: "pending" | "ended",
  update: "progress" | "repeat"
) {
  const { h, refresh, x, y, next, queries, one, peer, fail } = activePair(reset);
  if (waiting === "ended") expect(fail(peer, "missing")).toBe("ignored");
  const failure = fail(one, reply);
  if (waiting === "ended" && reply === "transient")
    expect(failure).toEqual({ error: new Error("lookup unavailable") });
  else expect(failure).toBe("ignored");
  expect(queries).toEqual([x, y]);
  expect(h.trace).toEqual([null]);
  const fresh = update === "progress" ? next : structuredClone(x);
  expect(refresh(x)).toBe("ignored");
  expect(queries).toEqual([x, y]);
  const retry = refresh(fresh, "project");
  expect(refresh(fresh)).toBe("ignored");
  expect(h.coordinator.commandAuthority("stop", fresh, () => h.request)).toBeNull();
  expect(h.trace).toEqual([null]);
  if (reply === "missing") {
    expect(retry).toBe("ignored");
    expect(h.event(x, "run_started")).toBe("ignored");
    expect(queries).toEqual([x, y]);
    if (waiting === "pending") {
      expect(recheck(h, peer, y)).toBe("published");
      expect(h.trace).toEqual([null, y]);
      expectOnlyStop(h, y);
    }
    return;
  }
  expect(queries).toEqual([x, y, fresh]);
  expect(retry).toMatchObject({ verify: { purpose: "active", target: fresh } });
  expect(recheck(h, one, x)).toBe("ignored");
  expect(h.trace).toEqual([null]);
  expect(recheck(h, retry, fresh)).toBe("published");
  expect(fail(peer, "transient")).toBe("ignored");
  expect(h.trace).toEqual([null, fresh]);
  expectOnlyStop(h, fresh);
  expect(queries).toEqual([x, y, fresh]);
}

function verifyActiveBoundary(
  reset: Reset,
  ending: "retry" | "reset" | "switch" | "successor" | "peer-wins" | "peer-later"
) {
  const { h, refresh, newer, x, y, next, queries, one, peer, fail } = activePair(reset);
  expect(fail(one, "transient")).toBe("ignored");
  let retry = refresh(next);
  expect(queries).toEqual([x, y, next]);
  expect(refresh(next)).toBe("ignored");
  expect(h.trace).toEqual([null]);
  if (ending === "retry") {
    expect(fail(retry, "transient")).toBe("ignored");
    expect(queries).toEqual([x, y, next]);
    expect(refresh(next)).toBe("ignored");
    retry = refresh(next, "project");
    expect(refresh(next)).toBe("ignored");
    expect(queries).toEqual([x, y, next, next]);
  }
  if (ending === "retry" || ending === "peer-later") {
    expect(recheck(h, retry, next)).toBe("published");
    expect(h.trace).toEqual([null, next]);
    if (ending === "peer-later") {
      expect(recheck(h, peer, y)).toBe("published");
      expect(h.trace).toEqual([null, next, y]);
      expect(h.coordinator.commandAuthority("stop", next, () => h.request)).toBeNull();
      expectOnlyStop(h, y);
    } else expectOnlyStop(h, next);
    return;
  }
  if (ending === "reset") {
    if (reset === "explicit") h.publish({ kind: "reset" });
    else refresh(null);
    expect(h.trace).toEqual([null, null]);
  }
  if (ending === "switch") h.leave();
  if (ending === "successor") expect(refresh(newer)).toBe("published");
  if (ending === "peer-wins") expect(recheck(h, peer, y)).toBe("published");
  const previous = h.coordinator.current;
  const trace = [...h.trace];
  expect(recheck(h, retry, next)).toBe("ignored");
  expect(fail(peer, "transient")).toBe("ignored");
  expect(h.trace).toEqual(trace);
  expect(h.coordinator.current).toEqual(previous);
  expect(h.coordinator.commandAuthority("stop", next, () => h.request)).toBeNull();
  if (ending === "successor" || ending === "peer-wins")
    expectOnlyStop(h, ending === "successor" ? newer : y);
  expect(queries).toEqual([x, y, next]);
}
