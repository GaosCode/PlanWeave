import { readFile } from "node:fs/promises";
import { vi } from "vitest";
import { z } from "zod";
import {
  autoRunNdjsonEventSchema,
  desktopAutoRunPhaseSchema
} from "../desktop/autoRunEventSchema.js";
import * as steps from "../taskManager/autoRunStep.js";
import * as store from "../desktop/runStateStore.js";
import * as persistence from "../desktop/runStatePersistence.js";
import * as transitions from "../desktop/autoRunTransition.js";
import {
  getAutoRunState,
  getLatestAutoRunSummary,
  shutdownDesktopAutoRuns,
  startAutoRun,
  stopAutoRun,
  subscribeAutoRunEvents
} from "../desktop/runApi.js";
import { getRunSession } from "../runSessions/index.js";
import { createTestWorkspace } from "./promptTestHelpers.js";

type Order = "ordinary" | "cancel" | "released" | "observed" | "stop-first";

function latch() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

export async function probeStopOrder(
  order: Order,
  phase: "completed" | "failed" | "blocked" = "completed",
  boundary: "state" | "event" = "state"
) {
  const { root, init } = await createTestWorkspace();
  const reached = latch();
  const resume = latch();
  const queued = latch();
  const projected = latch();
  const timeline: string[] = [];
  const write = persistence.writePersistedAutoRunState;
  const mutate = transitions.mutateAutoRunTransition;
  const step = vi.spyOn(steps, "runAutoRunStep").mockImplementation(async () => {
    if (order === "stop-first") {
      reached.open();
      await resume.wait;
    }
    if (phase === "failed") throw Error("step failed");
    if (phase === "blocked") return { kind: "blocked", claim: { kind: "none" } };
    return { kind: "idle", claim: { kind: "none" } };
  });
  const append = store.appendAutoRunEvent;
  const eventsWriter = vi
    .spyOn(store, "appendAutoRunEvent")
    .mockImplementation(async (state, type, data) => {
      await append(state, type, data);
      if (boundary === "event" && state.phase === phase) {
        timeline.push(`event-written:${type}`);
        reached.open();
        await resume.wait;
      }
    });
  const writer = vi
    .spyOn(persistence, "writePersistedAutoRunState")
    .mockImplementation(async (state) => {
      await write(state);
      timeline.push(`disk:${state.phase}`);
      if (boundary === "state" && state.phase === phase) {
        reached.open();
        await resume.wait;
      }
    });
  const queue = vi.spyOn(transitions, "mutateAutoRunTransition").mockImplementation((input) => {
    const pending = mutate(input);
    timeline.push(`queue:${input.eventType}`);
    if (input.eventType === "run_stopped") queued.open();
    return pending;
  });
  let stopping: Promise<string> | undefined;
  const unsubscribe = subscribeAutoRunEvents(({ state }) => {
    timeline.push(`event:${state.phase}`);
    if (state.phase !== phase) return;
    if (order === "observed") stopping = stop(state.runId, state.statePath);
    projected.open();
  });
  async function stop(id: string, path: string, cancellation?: Parameters<typeof stopAutoRun>[2]) {
    try {
      return (await stopAutoRun(id, path, cancellation)).phase;
    } catch (error) {
      return String(error);
    }
  }
  try {
    const started = await startAutoRun(root, null, { kind: "project" }, 1, { tmuxEnabled: false });
    const { runId, statePath, eventLogPath, scope, canvasId, runSessionId } = started;
    if (!runSessionId) throw Error("Missing session");
    const disk = async () =>
      z
        .object({ phase: desktopAutoRunPhaseSchema })
        .parse(JSON.parse(await readFile(statePath, "utf8"))).phase;
    await reached.wait;
    timeline.push(`barrier:${await disk()}`, `memory:${(await getAutoRunState(runId)).phase}`);
    if (order === "released" || order === "observed") {
      resume.open();
      await projected.wait;
      if (order === "released") {
        await readFile(statePath, "utf8");
        stopping = stop(runId, statePath);
      }
    } else {
      const { id, rootPath, workspaceRoot, kind } = init.workspace;
      stopping = stop(
        runId,
        statePath,
        order === "cancel"
          ? {
              projectId: id,
              rootPath,
              workspaceRoot,
              kind,
              createdAt: init.project.createdAt,
              cancelledStart: { scope, canvasId, statePath, eventLogPath, runSessionId }
            }
          : undefined
      );
      if (order === "stop-first") await stopping;
      else
        timeline.push(
          await Promise.race([
            queued.wait.then(() => "queued"),
            stopping.then((result) => `early:${result}`)
          ])
        );
      resume.open();
    }
    const reply = await stopping;
    await shutdownDesktopAutoRuns();
    const phase = await disk();
    const events = (await readFile(eventLogPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => {
        const { type, previousPhase, nextPhase, phase } = autoRunNdjsonEventSchema.parse(
          JSON.parse(line)
        );
        return { type, previousPhase, nextPhase, phase };
      });
    const detail = await getRunSession(root, runSessionId);
    const terminal = detail.events
      .map((event) => event.type)
      .filter((type) => /^session_(completed|stopped|failed|blocked|manual)$/.test(type));
    const latest = await getLatestAutoRunSummary(root, null);
    return {
      order,
      timeline,
      reply,
      phase,
      events,
      terminal,
      session: detail.session?.phase,
      diagnostics: detail.diagnostics,
      latest: latest?.phase
    };
  } finally {
    resume.open();
    try {
      await stopping;
      await shutdownDesktopAutoRuns();
    } finally {
      unsubscribe();
      step.mockRestore();
      writer.mockRestore();
      eventsWriter.mockRestore();
      queue.mockRestore();
    }
  }
}
