import { manifestTestBuilder } from "./manifestTestBuilder.js";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { autoRunCommand } from "../desktop/autoRunIdentity.js";
import { desktopAutoRunCommandSchema } from "../desktop/types/desktopRunInputSchemas.js";
import * as agents from "../autoRun/activeAgentRunRegistry.js";
import * as tmux from "../autoRun/tmuxExecutor.js";
import * as transition from "../desktop/autoRunTransition.js";
import * as packages from "../package/loadPackage.js";
import * as memory from "../desktop/autoRunMemoryScope.js";
import * as steps from "../taskManager/autoRunStep.js";
import * as api from "../desktop/runApi.js";
import { readPendingStop } from "../desktop/autoRunStopCleanup.js";
import { getRunSession } from "../runSessions/index.js";
import * as executors from "../autoRun/executors.js";
import * as scheduler from "../taskManager/claimScheduler.js";
import * as runtime from "../taskManager/runtimeContext.js";
import { readState, writeState } from "../state.js";
import { basicManifest, createTestWorkspace } from "./promptTestHelpers.js";
import { probeStopOrder } from "./autoRunStopBarrier.js";
import { onceFaultAdapters } from "./support/autoRunTransitionRecoveryTestHarness.js";
import type { AutoRunStepResult } from "../types.js";

const work: AutoRunStepResult = {
  kind: "batch_submitted",
  claim: { kind: "batch", refs: ["T-001#B-001"], effectiveExecutors: {} },
  steps: []
};
const idle: AutoRunStepResult = { kind: "idle", claim: { kind: "none" } };
const cleanups: (() => void)[] = [];
afterEach(async () => {
  for (const release of cleanups.splice(0)) release();
  vi.restoreAllMocks();
  await api.shutdownDesktopAutoRuns();
  delete process.env.PLANWEAVE_HOME;
});

function barrier() {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  cleanups.push(gate.resolve);
  return {
    entered: reached.promise,
    release: gate.resolve,
    hold: () => {
      reached.resolve();
      return gate.promise;
    }
  };
}

for (const phase of ["completed", "failed", "blocked"] as const) {
  it.each([
    "state",
    "event"
  ] as const)(`preserves ${phase} when Stop queues after %s`, async (boundary) => {
    const result = await probeStopOrder("ordinary", phase, boundary);
    expect(result.timeline).toContain("queued");
    expect(result).toMatchObject({
      reply: phase,
      phase,
      latest: phase,
      session: phase,
      terminal: [`session_${phase}`]
    });
    expect(result.events.map((e) => e.type)).not.toContain("run_stopped");
  });
  it(`keeps stopped ahead of ${phase}`, async () => {
    const result = await probeStopOrder("stop-first", phase);
    expect(result).toMatchObject({
      reply: "stopped",
      phase: "stopped",
      latest: "stopped",
      session: "stopped",
      terminal: ["session_stopped"]
    });
    expect(result.events.map((e) => e.type)).toEqual([
      "run_started",
      "step_start",
      "run_stopped",
      ...(phase === "failed" ? [] : ["stopped_step_ignored"])
    ]);
  });
}
it.each([
  "cancel",
  "released",
  "observed"
] as const)("keeps terminal ownership for %s", async (order) => {
  const result = await probeStopOrder(order);
  expect(result).toMatchObject({
    phase: "completed",
    terminal: ["session_completed"],
    reply: order === "released" ? expect.stringContaining("does not exist") : "completed"
  });
});

async function heldRun(fails = false) {
  const { root, init } = await createTestWorkspace();
  const scope = vi.spyOn(memory, "autoRunMemoryScope");
  const step = barrier();
  const run = vi.spyOn(steps, "runAutoRunStep").mockImplementation(async () => {
    await step.hold();
    if (fails) throw Error("step failed");
    return work;
  });
  const state = await api.startAutoRun(root, null, { kind: "project" }, 1, { tmuxEnabled: false });
  await step.entered;
  const { runId, statePath } = state;
  const { id, kind, workspaceRoot, rootPath } = init.workspace;
  const request = desktopAutoRunCommandSchema.parse({
    projectId: id,
    kind,
    workspaceRoot,
    rootPath,
    createdAt: init.project.createdAt,
    command: autoRunCommand(state, "unit")
  });
  const stop = () => api.stopAutoRun(runId, statePath, request);
  const active = () => scope.mock.calls[0][1].activeLoops.has(runId);
  const events = async () =>
    (await readFile(state.eventLogPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).type);
  const raw = async () => JSON.parse(await readFile(statePath, "utf8"));
  async function verify() {
    await vi.waitFor(() => expect(active()).toBe(false));
    for (let i = 0; i < 2; i++) {
      expect(await api.getLatestAutoRunSummary(root, null)).toMatchObject({ phase: "stopped" });
      expect(await raw()).toMatchObject({ phase: "stopped" });
      expect((await events()).filter((t) => t === "run_stopped")).toHaveLength(1);
      const detail = await getRunSession(root, state.runSessionId!);
      expect(detail.session?.phase).toBe("stopped");
      expect(detail.events.filter((e) => e.type === "session_stopped")).toHaveLength(1);
      expect(await readPendingStop(init.workspace)).toBeNull();
      expect(
        await transition.readPendingTransitionIntentResult(init.workspace, runId)
      ).toMatchObject({ status: "absent" });
    }
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].signal?.aborted).toBe(true);
    run.mockResolvedValue(idle);
    const next = await api.startAutoRun(root, null, { kind: "project" }, 1, { tmuxEnabled: false });
    expect(next.runId).not.toBe(runId);
    await vi.waitFor(async () =>
      expect((await api.getLatestAutoRunSummary(root, null))?.phase).toBe("completed")
    );
    expect(run).toHaveBeenCalledTimes(2);
  }
  return { root, init, step, run, state, stop, active, events, raw, verify };
}

for (const fails of [false, true]) {
  it.each([
    "cleanup",
    "step"
  ])(`settles ${fails ? "throw" : "return"} with %s first and a failed Stop`, async (first) => {
    const cleanup = barrier();
    const test = await heldRun(fails);
    const { step, root, active, stop, events, verify } = test;
    const agent = vi.spyOn(agents, "shutdownDesktopAgentRun").mockImplementationOnce(async () => {
      await cleanup.hold();
      throw Error("hard cleanup");
    });
    const kill = vi.spyOn(tmux, "killTmuxSessionsForRun");
    const result = expect(stop()).rejects.toThrow("hard cleanup");
    await cleanup.entered;
    const pending = await readPendingStop(test.init.workspace);
    expect(pending).toMatchObject({ agents: [], tmux: [] });
    expect(pending?.registrationClosed).toBeUndefined();
    expect(active()).toBe(true);
    await expect(api.resetDesktopRuntimeState(root, null, { force: true })).rejects.toThrow(
      "cleanup is pending"
    );
    if (first === "step") {
      step.release();
      await vi.waitFor(() => expect(active()).toBe(false));
    }
    cleanup.release();
    await result;
    step.release();
    await vi.waitFor(() => expect(active()).toBe(false));
    expect(await events()).toEqual(["run_started", "step_start"]);
    await expect(api.startAutoRun(root, null)).rejects.toThrow("another Auto Run is active");
    expect(
      (await api.getLatestAutoRunSummaryWithDiagnostics(root, null)).diagnostics
    ).toMatchObject([{ code: "auto_run_cleanup_pending" }]);
    await stop();
    expect(agent).toHaveBeenCalledTimes(2);
    expect(kill).toHaveBeenCalledTimes(1);
    await verify();
  });
}

it.each([
  "writeState",
  "writeCommitMarker",
  "appendAutoRunEvent",
  "updateSession",
  "appendSessionEvent"
] as const)("recovers aborted Stop after %s failure", async (boundary) => {
  const test = await heldRun();
  const agent = vi.spyOn(agents, "shutdownDesktopAgentRun");
  const kill = vi.spyOn(tmux, "killTmuxSessionsForRun");
  const mutate = transition.mutateAutoRunTransition;
  const adapters =
    boundary === "writeCommitMarker"
      ? {
          writeCommitMarker: async () => {
            throw Error("injected marker");
          }
        }
      : onceFaultAdapters(boundary);
  const spy = vi
    .spyOn(transition, "mutateAutoRunTransition")
    .mockImplementation((input) => mutate({ ...input, adapters }));
  await expect(test.stop()).rejects.toThrow("injected");
  spy.mockRestore();
  expect((await test.raw()).phase).toBe(boundary === "writeState" ? "running" : "stopped");
  expect(
    await transition.readPendingTransitionIntentResult(test.init.workspace, test.state.runId)
  ).toMatchObject({ status: "ok" });
  test.step.release();
  await vi.waitFor(() => expect(test.active()).toBe(false));
  await test.stop();
  expect(agent).toHaveBeenCalledTimes(1);
  expect(kill).toHaveBeenCalledTimes(1);
  await test.verify();
});

it.each([
  "pause-first",
  "resume-first",
  "step-first"
] as const)("uses locked step authority with %s", async (order) => {
  const { root } = await createTestWorkspace();
  const finish = barrier();
  const mutate = transition.mutateAutoRunTransition;
  const load = packages.loadPackage;
  const unsubscribe = api.subscribeAutoRunEvents(({ state }) => {
    if (order === "step-first" && state.phase === "running" && state.stepCount === 1) {
      vi.spyOn(packages, "loadPackage").mockImplementationOnce(async (...args) => {
        const result = await load(...args);
        await finish.hold();
        return result;
      });
      unsubscribe();
    }
  });
  cleanups.push(unsubscribe);
  vi.spyOn(transition, "mutateAutoRunTransition").mockImplementation(async (input) => {
    if (order !== "step-first" && input.eventType === "step_finish") await finish.hold();
    return mutate(input);
  });
  const run = vi.spyOn(steps, "runAutoRunStep").mockResolvedValueOnce(work).mockResolvedValue(idle);
  const state = await api.startAutoRun(root, null, { kind: "project" }, 2, { tmuxEnabled: false });
  const { runId, eventLogPath } = state;
  await finish.entered;
  expect((await api.pauseAutoRun(runId)).phase).toBe("pausing");
  if (order === "resume-first") expect((await api.resumeAutoRun(runId)).phase).toBe("running");
  finish.release();
  if (order !== "resume-first") {
    await vi.waitFor(async () =>
      expect(await api.getAutoRunState(runId)).toMatchObject({ phase: "paused", stepCount: 1 })
    );
    expect(run).toHaveBeenCalledTimes(1);
    await api.resumeAutoRun(runId);
  }
  await vi.waitFor(async () =>
    expect(await api.getLatestAutoRunSummary(root, null)).toMatchObject({
      phase: "completed",
      stepCount: 1
    })
  );
  const events = (await readFile(eventLogPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(events.filter((e) => e.type === "step_start")).toHaveLength(2);
  expect(events.filter((e) => e.type === "step_finish")).toMatchObject([
    {
      phase: order === "pause-first" ? "paused" : "running",
      pausedAfterStep: order === "pause-first"
    },
    { phase: "completed", pausedAfterStep: false }
  ]);
  expect(events.filter((e) => e.type === "run_resumed")).toHaveLength(1);
  expect(run).toHaveBeenCalledTimes(2);
});

it.each([true, false])("guards pause_completed against Resume first=%s", async (resumeFirst) => {
  const { root, init } = await createTestWorkspace();
  const { withCurrentRunSessionStorage } = await import("../runSessions/storageMutation.js");
  const state = await withCurrentRunSessionStorage(init.workspace, () =>
    api.initializeAutoRunUnderCanvasLock(init.workspace, root, null)
  );
  const { runId } = state;
  await api.pauseAutoRun(runId);
  const finish = barrier();
  const mutate = transition.mutateAutoRunTransition;
  vi.spyOn(transition, "mutateAutoRunTransition").mockImplementation(async (input) => {
    if (input.eventType === "pause_completed") await finish.hold();
    return mutate(input);
  });
  const run = vi.spyOn(steps, "runAutoRunStep").mockResolvedValue(idle);
  api.launchInitializedAutoRun(runId);
  await finish.entered;
  if (!resumeFirst) {
    finish.release();
    await vi.waitFor(async () => expect((await api.getAutoRunState(runId)).phase).toBe("paused"));
  }
  await Promise.all([api.resumeAutoRun(runId), api.resumeAutoRun(runId)]);
  finish.release();
  await vi.waitFor(async () =>
    expect(await api.getLatestAutoRunSummary(root, null)).toMatchObject({
      phase: "completed",
      stepCount: 0
    })
  );
  const events = (await readFile(state.eventLogPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).type);
  expect(events.filter((e) => e === "pause_completed")).toHaveLength(resumeFirst ? 0 : 1);
  expect(events.filter((e) => e === "run_resumed")).toHaveLength(1);
  expect(run).toHaveBeenCalledTimes(1);
});

it.each([
  "blocked",
  "failed",
  "manual"
] as const)("keeps %s above a pending pause", async (phase) => {
  const { root } = await createTestWorkspace();
  const step = barrier();
  const actual = steps.runAutoRunStep;
  vi.spyOn(steps, "runAutoRunStep").mockImplementation(async (input) => {
    await step.hold();
    if (phase === "manual") return actual(input);
    if (phase === "failed") throw Error("failure");
    return { kind: "blocked", claim: { kind: "none" } };
  });
  const { runId } = await api.startAutoRun(root, null, { kind: "project" }, 1, {
    tmuxEnabled: false,
    executorOverride: "manual"
  });
  await step.entered;
  await api.pauseAutoRun(runId);
  step.release();
  await vi.waitFor(async () =>
    expect(await api.getLatestAutoRunSummary(root, null)).toMatchObject({
      phase,
      stepCount: phase === "failed" ? 0 : 1
    })
  );
  if (phase === "manual") {
    await expect(api.startAutoRun(root, null)).rejects.toThrow("another Auto Run is active");
    expect((await api.stopAutoRun(runId)).phase).toBe("stopped");
  }
});

it.each([
  "pausing",
  "paused"
] as const)("starts the next unit only after confirmed release from %s", async (phase) => {
  const test = await heldRun();
  if (phase === "pausing") await api.pauseAutoRun(test.state.runId);
  else {
    test.step.release();
    await vi.waitFor(async () =>
      expect(await test.raw()).toMatchObject({ phase: "paused", stepCount: 1 })
    );
  }
  const kill = vi
    .spyOn(agents, "shutdownDesktopAgentRun")
    .mockRejectedValueOnce(Error("agent still active"));
  await expect(test.stop()).rejects.toThrow("agent still active");
  await expect(api.startAutoRun(test.root, null)).rejects.toThrow("another Auto Run is active");
  test.step.release();
  await test.stop();
  expect(kill).toHaveBeenCalledTimes(2);
  await test.verify();
});

function localUnitManifest() {
  return manifestTestBuilder()
    .withExecutor("local-unit", {
      adapter: "agent",
      agent: "codex",
      runner: { transport: "cli" },
      command: process.execPath,
      args: [
        "-e",
        "let input='';process.stdin.on('data',c=>input+=c);process.stdin.on('end',()=>console.log(input.includes('Review task')?JSON.stringify({reviewBlockRef:'T-001#R-001',taskId:'T-001',verdict:'passed',content:'ok'}):'implementation'))"
      ]
    })
    .withDefaultExecutor("local-unit")
    .build();
}

it.each([
  "first",
  "parallel",
  "second",
  "claimed"
] as const)("orders ordinary Stop against claim activity: %s", async (mode) => {
  const parallel = mode === "parallel";
  const { root, init } = await createTestWorkspace(
    mode === "second"
      ? localUnitManifest()
      : basicManifest({ parallel, includeSecondTask: parallel, maxConcurrent: 2 })
  );
  const gate = barrier();
  const memoryScope = vi.spyOn(memory, "autoRunMemoryScope");
  const adapter = vi.spyOn(executors, "createExecutorAdapter");
  const original = steps.runAutoRunStep;
  const activity = vi.fn();
  let count = 0;
  const run = vi.spyOn(steps, "runAutoRunStep").mockImplementation(async (input) => {
    if (++count === 1 && mode === "second") return original(input);
    if (mode !== "claimed") await gate.hold();
    const result = await original({
      ...input,
      onClaimActivity(refs, active) {
        activity(refs, active);
        input.onClaimActivity?.(refs, active);
      }
    });
    if (mode === "claimed") await gate.hold();
    return result;
  });
  const ref = "T-001#B-001";
  const state = await api.startAutoRun(
    root,
    null,
    parallel || mode === "second" ? { kind: "project" } : { kind: "block", blockRef: ref },
    20,
    mode === "second" ? { tmuxEnabled: false } : { tmuxEnabled: false, executorOverride: "manual" }
  );
  await gate.entered;
  const input = run.mock.calls[count - 1][0];
  expect(input.firstClaimGeneration).toBeUndefined();
  const { id, kind, workspaceRoot, rootPath, stateFile } = init.workspace;
  const before = await readState(stateFile);
  expect(before.currentRefs).toEqual(mode === "claimed" ? [ref] : []);
  if (mode === "second") expect(before.blocks[ref].status).toBe("completed");
  const request = desktopAutoRunCommandSchema.parse({
    projectId: id,
    kind,
    workspaceRoot,
    rootPath,
    createdAt: init.project.createdAt,
    command: autoRunCommand((await api.getAutoRunState(state.runId))!)
  });
  expect((await api.stopAutoRun(state.runId, state.statePath, request)).phase).toBe("stopped");
  expect(input.signal?.aborted).toBe(true);
  expect(await readState(stateFile)).toEqual(before);
  gate.release();
  await vi.waitFor(() =>
    expect(memoryScope.mock.calls[0][1].activeLoops.has(state.runId)).toBe(false)
  );
  const events = (await readFile(state.eventLogPath, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line).type);
  expect(events.filter((type) => type === "run_stopped")).toHaveLength(1);
  expect(JSON.parse(await readFile(state.statePath, "utf8")).phase).toBe("stopped");
  expect({
    refs: (await readState(stateFile)).currentRefs,
    claims: activity.mock.calls.filter(([, active]) => active).length,
    adapters: adapter.mock.calls.length,
    ignored: events.filter((type) => type === "stopped_step_ignored").length
  }).toEqual({
    refs: before.currentRefs,
    claims: mode === "claimed" ? 1 : 0,
    adapters: mode === "claimed" || mode === "second" ? 1 : 0,
    ignored: mode === "claimed" ? 1 : 0
  });
  expect(await readState(stateFile)).toEqual(before);
  const runDir = join(
    init.workspace.resultsDir,
    "T-001",
    "blocks",
    mode === "second" ? "R-001" : "B-001",
    "runs",
    "RUN-001"
  );
  if (mode === "claimed") expect((await stat(runDir)).isDirectory()).toBe(true);
  else await expect(stat(runDir)).rejects.toMatchObject({ code: "ENOENT" });
});

it("checks cancellation after reconciling state inside the claim lock", async () => {
  const {
    init: { workspace }
  } = await createTestWorkspace();
  const controller = new AbortController();
  const persist = runtime.persistReconciledRuntimeState;
  vi.spyOn(runtime, "persistReconciledRuntimeState").mockImplementationOnce(async (context) => {
    await persist(context);
    controller.abort();
  });
  await expect(
    steps.runAutoRunStep({ projectRoot: workspace, signal: controller.signal })
  ).rejects.toMatchObject({ name: "AbortError" });
  expect((await readState(workspace.stateFile)).currentRefs).toEqual([]);
});

it("checks cancellation on sequential fallback after an empty parallel claim", async () => {
  const {
    init: { workspace }
  } = await createTestWorkspace(basicManifest({ parallel: true }));
  const ready = await readState(workspace.stateFile);
  const done = structuredClone(ready);
  done.blocks["T-001#B-001"] = { status: "completed" };
  done.blocks["T-001#R-001"] = { status: "completed" };
  await writeState(workspace.stateFile, done);
  const controller = new AbortController();
  const claim = scheduler.claimNext;
  const calls = vi.spyOn(scheduler, "claimNext").mockImplementationOnce(async (options) => {
    const result = await claim(options);
    expect(result).toMatchObject({ kind: "none", reason: "no_parallel_blocks" });
    await writeState(workspace.stateFile, ready);
    controller.abort();
    return result;
  });
  await expect(
    steps.runAutoRunStep({ projectRoot: workspace, parallel: true, signal: controller.signal })
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(calls).toHaveBeenCalledTimes(2);
  expect(await readState(workspace.stateFile)).toEqual(ready);
});

it("releases two consecutive single-step units before observing completion", async () => {
  const { root, init } = await createTestWorkspace(localUnitManifest());
  const start = () => api.startAutoRun(root, null, { kind: "project" }, 1, { tmuxEnabled: false });
  const { id, rootPath, workspaceRoot, kind } = init.workspace;
  const cleanup = vi.spyOn(agents, "shutdownDesktopAgentRun");
  for (const currentRef of ["T-001#B-001", "T-001#R-001"]) {
    const state = await start();
    await vi.waitFor(async () =>
      expect(await api.getAutoRunState(state.runId)).toMatchObject({
        phase: "paused",
        stepCount: 1,
        currentRef
      })
    );
    await expect(start()).rejects.toThrow("another Auto Run is active");
    const request = desktopAutoRunCommandSchema.parse({
      projectId: id,
      kind,
      rootPath,
      workspaceRoot,
      createdAt: init.project.createdAt,
      command: autoRunCommand(state, "unit")
    });
    expect((await api.stopAutoRun(state.runId, state.statePath, request)).phase).toBe("stopped");
  }
  const last = await start();
  await vi.waitFor(async () =>
    expect(await api.getLatestAutoRunSummary(root, null)).toMatchObject({
      runId: last.runId,
      phase: "completed",
      stepCount: 0
    })
  );
  expect(cleanup).toHaveBeenCalledTimes(2);
});
