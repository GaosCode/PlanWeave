import { randomUUID } from "node:crypto";
import { readPendingStop, cleanStopResources } from "../desktop/autoRunStopCleanup.js";
import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { autoRunCommand } from "../desktop/autoRunIdentity.js";
import { desktopAutoRunCommandSchema } from "../desktop/types/desktopRunInputSchemas.js";
import * as agents from "../autoRun/activeAgentRunRegistry.js";
import * as tmux from "../autoRun/tmuxExecutor.js";
import * as persistence from "../desktop/runStatePersistence.js";
import { resolveTaskCanvasWorkspace } from "../desktop/canvasApi.js";
import { withCurrentRunSessionStorage } from "../runSessions/storageMutation.js";
import {
  initializeAutoRunUnderCanvasLock,
  getLatestAutoRunSummaryWithDiagnostics,
  getAutoRunState,
  pauseAutoRun,
  resumeAutoRun,
  stopAutoRun,
  startAutoRun
} from "../desktop/runApi.js";
import { createTestWorkspace } from "./promptTestHelpers.js";
import { probeStopOrder } from "./autoRunStopBarrier.js";

afterEach(() => {
  vi.restoreAllMocks();
});

async function setup() {
  const { root, init } = await createTestWorkspace();
  const workspace = await resolveTaskCanvasWorkspace(root, null);
  const state = await withCurrentRunSessionStorage(workspace, () =>
    initializeAutoRunUnderCanvasLock(workspace, root, null)
  );
  const { id, kind, workspaceRoot, rootPath } = init.workspace;
  const request = desktopAutoRunCommandSchema.parse({
    projectId: id,
    rootPath,
    kind,
    workspaceRoot,
    createdAt: init.project.createdAt,
    command: autoRunCommand(state)
  });
  return { state, request, root, workspace };
}

it("ignores a Stop queued behind a completed state before projecting its events", async () => {
  const agent = vi.spyOn(agents, "shutdownDesktopAgentRun");
  const kill = vi.spyOn(tmux, "killTmuxSessionsForRun");
  const result = await probeStopOrder("ordinary");
  expect(result).toMatchObject({
    reply: "completed",
    phase: "completed",
    latest: "completed",
    session: "completed",
    terminal: ["session_completed"]
  });
  expect(result.events.map((event) => event.type)).not.toContain("run_stopped");
  expect(agent).not.toHaveBeenCalled();
  expect(kill).not.toHaveBeenCalled();
});

it("refuses a different owner before joining Stop or touching either resource", async () => {
  const { state, request } = await setup();
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const agent = vi.spyOn(agents, "shutdownDesktopAgentRun").mockImplementation(async () => {
    entered.resolve();
    await gate.promise;
  });
  const kill = vi.spyOn(tmux, "killTmuxSessionsForRun");
  const write = vi.spyOn(persistence, "writePersistedAutoRunState");
  const { runId, statePath } = state;
  const original = stopAutoRun(runId, statePath, request);
  try {
    await entered.promise;
    for (const bad of [
      { ...request, createdAt: "different" },
      { ...request, command: { ...request.command, runSessionId: "different" } },
      { ...request, command: { ...request.command, eventLogPath: "different" } }
    ]) {
      for (const control of [pauseAutoRun, resumeAutoRun, stopAutoRun])
        await expect(control(runId, statePath, bad)).rejects.toThrow("auto_run_scope_mismatch");
    }
    await expect(
      stopAutoRun(runId, statePath, { ...request, command: autoRunCommand(state, "unit") })
    ).rejects.toThrow("auto_run_stop_in_progress");
    expect(write).not.toHaveBeenCalled();
    const duplicate = stopAutoRun(runId, statePath, request);
    gate.resolve();
    expect(await duplicate).toEqual(await original);
    expect(agent).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve();
    await original;
  }
});

it("retries a failed cleanup without repeating confirmed work or resuming the loop", async () => {
  const { state, request, root } = await setup();
  const agent = vi
    .spyOn(agents, "shutdownDesktopAgentRun")
    .mockRejectedValueOnce(new Error("agent did not exit"));
  const kill = vi.spyOn(tmux, "killTmuxSessionsForRun");
  const stop = () => stopAutoRun(state.runId, state.statePath, request);
  await expect(stop()).rejects.toThrow("agent did not exit");
  await expect(getAutoRunState(state.runId)).resolves.toMatchObject({
    phase: "pausing",
    error: expect.stringContaining("Retry Stop")
  });
  await expect(startAutoRun(root, null)).rejects.toThrow("another Auto Run is active");
  await expect(getLatestAutoRunSummaryWithDiagnostics(root, null)).resolves.toMatchObject({
    diagnostics: [{ code: "auto_run_cleanup_pending" }]
  });
  await expect(resumeAutoRun(state.runId, state.statePath, request)).resolves.toMatchObject({
    phase: "pausing"
  });
  await expect(stop()).resolves.toMatchObject({ phase: "stopped" });
  expect(agent).toHaveBeenCalledTimes(2);
  expect(kill).toHaveBeenCalledTimes(1);
  expect(
    (await readFile(state.eventLogPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).type)
  ).toEqual(["run_started", "run_stopped"]);
});

it("uses the pre-cleanup registration boundary only for a known empty owner after restart", async () => {
  const { state, request, workspace } = await setup();
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const agent = vi.spyOn(agents, "shutdownDesktopAgentRun").mockImplementation(async () => {
    entered.resolve();
    await gate.promise;
  });
  const kill = vi.spyOn(tmux, "killTmuxSessionsForRun");
  const original = stopAutoRun(state.runId, state.statePath, request);
  try {
    await entered.promise;
    const stop = await readPendingStop(workspace);
    if (!stop) throw Error("Missing cleanup evidence");
    expect(stop).toMatchObject({
      registrationClosed: true,
      agents: [],
      tmux: [],
      killedTmuxSessions: null,
      agentReleased: false
    });
    const reopened = { ...stop, origin: randomUUID() };
    await expect(
      cleanStopResources({ ...reopened, registrationClosed: undefined }, undefined)
    ).rejects.toThrow(AggregateError);
    await expect(cleanStopResources({ ...reopened, agents: [null] }, undefined)).rejects.toThrow(
      "Cannot confirm previous Agent exit"
    );
    await cleanStopResources(reopened, undefined);
    expect(reopened).toMatchObject({ killedTmuxSessions: [], agentReleased: true });
    expect(agent).toHaveBeenCalledTimes(1);
    expect(kill).toHaveBeenCalledTimes(1);
  } finally {
    gate.resolve();
    await original;
  }
});
