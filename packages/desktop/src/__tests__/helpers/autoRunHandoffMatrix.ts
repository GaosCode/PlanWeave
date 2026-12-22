import { registerPendingChecks } from "./autoRunPendingChecks";
import { act } from "@testing-library/react";
import type {
  DesktopBridgeApi,
  DesktopAutoRunState as Run,
  DesktopLatestAutoRunSummary as Summary
} from "@planweave-ai/runtime";
import { expect, it, vi } from "vitest";
import { deferred, project } from "./desktopProjectFixtures";
import { autoRunEvent } from "./autoRunControlHarness";
import { sequentialRuns, laterExecution } from "./autoRunHandoff";
import { sessionHarness, subscribeToSession, controlOwner } from "./autoRunSessionHarness";

export function permutations(order: string): string[] {
  if (!order) return [""];
  return [...order].flatMap((key) =>
    permutations(order.replace(key, "")).map((rest) => key + rest)
  );
}

let moduleBridge: DesktopBridgeApi | undefined;
let active: DesktopBridgeApi;
function installBridge(bridge: DesktopBridgeApi) {
  active = bridge;
  if (!moduleBridge) {
    vi.resetModules();
    moduleBridge = new Proxy(bridge, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => Reflect.apply(Reflect.get(active, key), active, args);
      }
    });
  }
  vi.stubGlobal("planweave", moduleBridge);
}
async function fixture() {
  const h = await sessionHarness(true, installBridge);
  const { read, listener, control, trace } = await subscribeToSession(h);
  const runs = sequentialRuns();
  const { a, b, c } = runs;
  const d = laterExecution(runs, 4);
  const coordinator = h.result.current.autoRunCoordinator;
  const steps: unknown[] = [];
  const pending = new Map<string, ReturnType<typeof deferred<Summary>>>();
  const stop = vi.mocked(h.bridge.stopAutoRun);
  const byId = vi.mocked(h.bridge.getAutoRunState);
  const state = () => h.result.current.autoRunState;
  const mark = (input: string) => {
    const s = coordinator.current;
    steps.push({
      n: steps.length + 1,
      input,
      projection: s && [s.runId, s.phase, s.stepCount],
      owner: s?.phase === "running" ? s.runId : null,
      pending: [...pending.keys()],
      errors: h.setError.mock.calls.slice(),
      dispatch: stop.mock.calls.map((x) => x[0]),
      byId: byId.mock.calls.map((x) => x[0])
    });
  };
  let name = "Qb";
  read.mockImplementation(() => {
    const q = deferred<Summary>();
    if (pending.has(name)) throw Error(`duplicate ${name}`);
    pending.set(name, q);
    mark(`issue ${name}`);
    return q.promise;
  });
  const event = (run: Run, type = "run_started") => {
    if (type === "run_stopped") name = `terminal-${run.runId}`;
    act(() => listener(autoRunEvent(run, { eventType: type })));
    mark(`${type} ${run.runId}`);
  };
  const initial = () => {
    expect(state()).toBeNull();
    act(() => h.result.current.setAutoRunState(a));
    mark("initial A");
  };
  const start = (target: Run) => {
    name = `Q${target.runId.toLowerCase()}`;
    event(target);
    expect(pending.has(name)).toBe(true);
  };
  const reply = async (
    key: string,
    run: Run | null | "reject",
    next = "Qc",
    owner?: Run | null
  ) => {
    const q = pending.get(key);
    if (!q) throw Error(`missing ${key}${JSON.stringify(steps)}`);
    pending.delete(key);
    name = next;
    mark(`return ${key} ${typeof run === "string" ? run : (run?.runId ?? "empty")}`);
    await act(async () => {
      if (run === "reject") q.reject(Error("unavailable"));
      else q.resolve({ state: run, diagnostics: [], controlOwner: owner });
    });
    mark(`settled ${key}`);
  };
  const issue = (key = "I") => {
    name = key;
    const before = read.mock.calls.length;
    const selection = h.result.current.captureProjectSelection();
    const request = h.result.current.refreshLatestAutoRunSummary();
    expect(read).toHaveBeenCalledTimes(before + 1);
    return async (run: Run, owner?: Run | null) => {
      expect(selection.isCurrent()).toBe(true);
      await reply(key, run, "unexpected", owner);
      await request;
    };
  };
  const click = async (run: Run) => {
    byId.mockResolvedValueOnce(run);
    stop.mockResolvedValueOnce({ ...run, phase: "stopped" });
    await act(async () => {
      await control.result.current.stopAutoRunClick();
    });
    mark(`Stop ${run.runId}`);
    expect(stop).toHaveBeenCalledExactlyOnceWith(run.runId, run.statePath, controlOwner(run));
  };
  const close = async () => {
    control.unmount();
    h.unmount();
    for (const q of pending.values()) q.resolve({ state: null, diagnostics: [] });
    await Promise.resolve();
  };
  return {
    ...h,
    read,
    listener,
    control,
    trace,
    initial,
    start,
    event,
    reply,
    issue,
    click,
    close,
    state,
    steps,
    mark,
    pending,
    stop,
    byId,
    a,
    b,
    c,
    d,
    coordinator
  };
}
type Outcome = "confirm" | "reject" | "exhausted";
type Fixture = Awaited<ReturnType<typeof fixture>>;
function settle(h: Fixture, outcome: Outcome) {
  return h.reply("Qc", outcome === "confirm" ? h.c : outcome === "reject" ? "reject" : h.b);
}
function timeline(order: string, index: number) {
  const sequence = ["A0", "Qb", "Qb=C", "Qc", ...order];
  sequence.splice(index === 3 ? sequence.indexOf("S") : index, 0, "I");
  return sequence;
}
function verifyOrder(sequence: string[], fresh: boolean) {
  const at = (key: string) => sequence.indexOf(key);
  expect(at("I")).toBeGreaterThanOrEqual(0);
  expect(at("I")).toBeLessThan(at("S"));
  expect(at("Qb")).toBeLessThan(at("Qb=C"));
  expect(at("Qc")).toBeLessThan(at("C"));
  expect(at("I") > at("C")).toBe(fresh);
}
async function replay(
  sequence: string[],
  outcome: Outcome,
  fresh: boolean,
  cross = false,
  probe = false
) {
  const h = await fixture();
  const { a, b, c } = h;
  let release: ReturnType<typeof h.issue> | undefined;
  let stoppedA = false,
    stoppedB = false,
    settled = false,
    returned = false;
  try {
    for (const action of sequence) {
      switch (action) {
        case "I":
          release = h.issue();
          break;
        case "A0":
          h.initial();
          break;
        case "Qb":
          h.start(b);
          break;
        case "Qb=C":
          await h.reply("Qb", c);
          break;
        case "Qc":
          expect(h.pending.has("Qc")).toBe(true);
          break;
        case "A":
          stoppedA = true;
          h.event({ ...a, phase: "stopped" }, "run_stopped");
          break;
        case "B":
          stoppedB = true;
          h.event({ ...b, phase: "stopped" }, "run_stopped");
          break;
        case "S":
          if (!release) throw Error("S before I");
          await release(b, b);
          returned = true;
          break;
        case "C":
          await settle(h, outcome);
          settled = true;
          break;
        default:
          throw Error(action);
      }
      const current = h.state();
      expect(h.stop).not.toHaveBeenCalled();
      if (settled && outcome === "confirm") expect(current).toEqual(c);
      else if (current?.runId === "B") {
        expect(stoppedB || (fresh && returned && outcome !== "confirm")).toBe(true);
        expect(current.phase).toBe(stoppedB ? "stopped" : "running");
      } else if (current) expect(current).toEqual(stoppedA ? { ...a, phase: "stopped" } : a);
      else expect(action).toBe("I");
      for (const update of h.trace.splice(0)) {
        if (update?.runId === "C") expect(settled && outcome === "confirm").toBe(true);
        if (update?.runId === "B" && stoppedB) expect(update.phase).toBe("stopped");
      }
    }
    if (probe) {
      const target = h.state();
      if (target?.phase === "running") await h.click(target);
      else {
        await act(async () => {
          await h.control.result.current.stopAutoRunClick();
        });
        expect(h.stop).not.toHaveBeenCalled();
        h.mark("Stop denied");
      }
      return;
    }
    if (h.pending.has("terminal-B")) await h.reply("terminal-B", "reject");
    expect([...h.pending.keys()]).toEqual([]);
    if (cross) {
      const winner = outcome === "confirm" ? c : fresh ? b : a;
      expect(h.state()).toEqual(winner);
      await h.click(winner);
    } else if (outcome !== "confirm") {
      await h.issue("fresh")(b, b);
      expect(h.state()).toEqual({ ...b, phase: "stopped" });
    }
  } catch (error) {
    throw Error(JSON.stringify(h.steps), { cause: error });
  } finally {
    await h.close();
  }
}
export function registerHandoffMatrix() {
  registerCandidateProgress();
  registerStops();
  registerPendingChecks();
  const probes = new Set<string>();
  it("isolates the old selection before a late summary", async () => {
    const h = await fixture();
    try {
      h.initial();
      const old = deferred<Summary>();
      h.read.mockReturnValueOnce(old.promise);
      const selection = h.result.current.captureProjectSelection();
      const request = h.result.current.refreshLatestAutoRunSummary();
      h.read.mockResolvedValue({ state: null, diagnostics: [] });
      await act(async () => {
        await h.result.current.openProject(project, "canvas-other", {
          recordCanvasSelection: false
        });
      });
      expect(selection.isCurrent()).toBe(false);
      const snapshot = h.coordinator.snapshot();
      h.setError.mockClear();
      await act(async () => {
        old.resolve({
          state: h.b,
          controlOwner: h.b,
          diagnostics: [{ code: "old", message: "stale" }]
        });
        await request;
      });
      expect(h.coordinator.snapshot()).toBe(snapshot);
      expect(h.setError).not.toHaveBeenCalled();
      expect(h.stop).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });
  const ids = new Set<string>();
  for (const outcome of ["confirm", "reject", "exhausted"] as const) {
    for (const order of permutations("ABSC")) {
      for (let index = 0; index < 4; index++) {
        const sequence = timeline(order, index);
        const fresh = index === 3 && order.indexOf("C") < order.indexOf("S");
        const id = `${outcome} ${sequence.join(" ")}`;
        if (ids.has(id)) throw Error(id);
        ids.add(id);
        for (let n = 1; n <= sequence.length; n++) {
          const prefix = sequence.slice(0, n);
          if (prefix.at(-1) === "Qb=C") continue;
          const label = `${prefix.includes("C") ? outcome : "pending"} ${prefix.join(" ")}`;
          if (probes.has(label)) continue;
          probes.add(label);
          it(`probe ${label}`, () => replay(prefix, outcome, fresh, false, true));
        }
        it(`causal ${id}`, async () => {
          verifyOrder(sequence, fresh);
          await replay(sequence, outcome, fresh);
        });
      }
    }
    it(`withholds B without owner ${outcome}`, async () => {
      const h = await fixture();
      try {
        h.initial();
        h.start(h.b);
        await h.reply("Qb", h.c);
        await settle(h, outcome);
        await h.issue()(h.b, null);
        expect(h.state()?.runId).not.toBe("B");
        expect(h.stop).not.toHaveBeenCalled();
      } finally {
        await h.close();
      }
    });
    for (const fresh of [false, true]) {
      it(`cross ${outcome} fresh=${fresh}`, async () => {
        const sequence = ["A0", "Qb", "Qb=C", "Qc", ...(fresh ? "CIS" : "ICS")];
        verifyOrder(sequence, fresh);
        expect(() => verifyOrder(sequence, !fresh)).toThrow();
        await replay(sequence, outcome, fresh, true);
      });
    }
  }
  it("covers all causal schedules", () => expect(ids.size).toBe(288));
}
function registerStops() {
  for (const phase of ["completed", "stopped", "blocked", "failed"] as const) {
    for (const via of [
      "first",
      "last",
      "both",
      "displaced",
      "event",
      "summary",
      "foreign"
    ] as const) {
      it(`late Stop ${via} ${phase}`, async () => {
        const h = await fixture();
        const old = deferred<Run>();
        const end = { ...h.a, phase, stepCount: 3 };
        try {
          h.initial();
          h.byId.mockReturnValueOnce(old.promise);
          h.stop.mockResolvedValueOnce({ ...h.a, phase: "stopped" });
          let pending!: Promise<unknown>;
          act(() => {
            pending = h.control.result.current.stopAutoRunClick();
          });
          expect(h.byId).toHaveBeenCalledExactlyOnceWith("A");
          h.mark("captured Stop A");
          if (via === "event") h.event(end, "step_finish");
          else if (via === "summary") await h.issue()(end);
          else if (via === "foreign")
            h.event({ ...end, projectRoot: `${project.rootPath}-other` }, "step_finish");
          else {
            h.start(h.b);
            if (via === "displaced") h.start(h.c);
            await h.reply("Qb", via === "last" ? h.a : end, "Qb2");
            if (h.pending.has("Qb2")) await h.reply("Qb2", via === "first" ? h.a : end);
            if (via === "displaced") await h.reply("Qc", "reject");
          }
          expect(h.state()).toEqual(via === "foreign" ? h.a : end);
          await act(async () => {
            old.resolve(h.a);
            await pending;
          });
          h.mark("released Stop A");
          if (via === "foreign")
            expect(h.stop).toHaveBeenCalledExactlyOnceWith("A", h.a.statePath, controlOwner(h.a));
          else {
            expect(h.state()).toEqual(end);
            expect(h.stop).not.toHaveBeenCalled();
          }
        } finally {
          old.resolve(h.a);
          await h.close();
        }
      });
    }
  }
  for (const mode of ["direct", "event", "retryA", "retryEmpty"] as const) {
    for (const source of ["runtime", "summary"] as const) {
      for (const fresh of [false, true]) {
        it(`handoff ${mode} ${source} fresh=${fresh}`, async () => {
          const h = await fixture();
          const runtime = deferred<Run>();
          function issue() {
            if (source === "summary") return h.issue();
            vi.mocked(h.bridge.getDesktopRuntimeRefresh).mockReturnValueOnce(
              runtime.promise.then((latestAutoRun) => ({
                latestAutoRun,
                controlOwner: latestAutoRun,
                diagnostics: [],
                errors: []
              }))
            );
            const request = h.result.current.refreshRuntimeState();
            h.mark("issue runtime");
            return async (run: Run) => {
              await act(async () => {
                runtime.resolve(run);
                await request;
              });
              h.mark("return runtime");
            };
          }
          try {
            h.initial();
            h.start(h.b);
            if (mode === "event") h.start(h.c);
            const retry = mode === "retryA" || mode === "retryEmpty";
            await h.reply(
              "Qb",
              retry ? (mode === "retryA" ? h.a : null) : h.c,
              retry ? "Qb2" : "Qc"
            );
            const old = fresh ? null : issue();
            if (retry) await h.reply("Qb2", h.c);
            else {
              await h.reply("Qc", h.a, "Qc2");
              if (h.pending.has("Qc2")) await h.reply("Qc2", h.a);
            }
            await (old ?? issue())(h.b);
            expect(h.state()).toEqual(fresh ? h.b : h.a);
            if (!fresh) await h.issue("renew")(h.a, h.a);
            await h.click(fresh ? h.b : h.a);
          } finally {
            runtime.resolve(h.a);
            await h.close();
          }
        });
      }
    }
  }
  it("keeps D after late C", async () => {
    const h = await fixture();
    try {
      h.initial();
      h.start(h.b);
      await h.reply("Qb", h.c);
      h.start(h.d);
      await h.reply(`Q${h.d.runId}`, h.d);
      await h.reply("Qc", h.c);
      await h.click(h.d);
    } finally {
      await h.close();
    }
  });
}

function registerCandidateProgress() {
  for (const via of ["reject", "transfer", "event-first", "event-last", "active"] as const) {
    it(`candidate progress requires workspace confirmation after ${via}`, async () => {
      const h = await fixture();
      try {
        h.initial();
        h.start(h.b);
        if (via === "reject" || via === "active") await h.reply("Qb", "reject");
        else {
          if (via === "event-first") h.start(h.c);
          await h.reply("Qb", h.c);
          if (via === "event-last") h.start(h.c);
          await h.reply("Qc", "reject");
        }
        const current = via === "active" ? h.a : { ...h.a, phase: "stopped" as const };
        if (via !== "active") h.event(current, "run_stopped");
        const progress = { ...h.b, stepCount: 2 };
        h.event(progress, "step_finish");
        if (via !== "active") {
          h.byId.mockResolvedValue(progress);
          h.stop.mockResolvedValue({ ...progress, phase: "stopped" });
          await act(async () => {
            await h.control.result.current.stopAutoRunClick();
          });
          h.mark("Stop before confirmation");
          expect(h.stop).not.toHaveBeenCalled();
          expect(h.byId).not.toHaveBeenCalled();
        }
        expect(h.state()).toEqual(current);
        expect(h.pending.size).toBe(1);
        const [check] = h.pending.keys();
        await h.reply(check, h.b, "unexpected", h.b);
        expect(h.state()).toEqual(progress);
        await h.click(progress);
      } finally {
        await h.close();
      }
    });
  }
  it("candidate progress does not block a new execution after A stops", async () => {
    const h = await fixture();
    try {
      h.initial();
      h.start(h.b);
      await h.reply("Qb", "reject");
      h.event({ ...h.a, phase: "stopped" }, "run_stopped");
      h.event(h.d);
      expect(h.state()).toEqual(h.d);
      await h.click(h.d);
    } finally {
      await h.close();
    }
  });
}
