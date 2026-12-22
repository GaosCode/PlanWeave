import { withCurrentRunSessionStorage } from "../runSessions/storageMutation.js";
import { readPendingTransitionIntentResult } from "../autoRun/pendingTransitionIntent.js";
import { withExplanation } from "./runRecovery.js";
import { readRawPersistedAutoRunStateResult } from "./runStateRepository.js";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import {
  activeAgentRunRegistry,
  shutdownDesktopAgentRun
} from "../autoRun/activeAgentRunRegistry.js";
import { runnerCleanupSteps, softStopAgentCleanupWarning } from "../autoRun/liveControl.js";
import { tmuxSessionsForRun, killTmuxSessionsForRun } from "../autoRun/tmuxExecutor.js";
import { isNodeFileNotFoundError } from "../fs/optionalFile.js";
import { readJsonFile, writeJsonFile } from "../json.js";
import type { ProjectWorkspace } from "../types.js";
import { isDesktopRunId } from "./autoRunIdReservations.js";
import { isInFlightAutoRunPhase } from "./autoRunPhasePolicy.js";
import { assertAutoRunOwner } from "./autoRunIdentity.js";
import { autoRunsRoot } from "./runStatePointer.js";
import { desktopAutoRunScopeSchema } from "./types/desktopRunInputSchemas.js";
import type { DesktopAutoRunState } from "./types.js";

const processInstance = randomUUID();
const text = z.string().min(1);
const pendingStopSchema = z.strictObject({
  version: z.literal(1),
  runId: text.refine(isDesktopRunId),
  runSessionId: text.nullable(),
  projectRoot: text,
  canvasId: text.nullable(),
  scope: desktopAutoRunScopeSchema,
  startedAt: text,
  statePath: text,
  eventLogPath: text,
  projectCreatedAt: text.nullable(),
  packageStorageIdentity: text.nullable(),
  resultsStorageIdentity: text.nullable(),
  pid: z.number().int().positive(),
  instance: z.uuid(),
  origin: z.uuid(),
  registrationClosed: z.literal(true).optional(),
  tmux: z.array(
    z.strictObject({
      sessionName: text,
      token: z.uuid(),
      server: z
        .strictObject({ socket: text.refine(isAbsolute), pid: z.number().int().positive() })
        .optional()
    })
  ),
  agents: z.array(z.number().int().positive().nullable()),
  killedTmuxSessions: z.array(text).nullable(),
  agentReleased: z.boolean(),
  agentCleanupWarning: z
    .strictObject({
      alreadyCleaned: z.boolean(),
      message: z.string(),
      failures: z.array(
        z.strictObject({
          step: z.enum([...runnerCleanupSteps, "unknown"]),
          name: z.string(),
          message: z.string()
        })
      )
    })
    .optional()
});
export type PendingStop = z.infer<typeof pendingStopSchema>;
const path = (workspace: ProjectWorkspace) => join(autoRunsRoot(workspace), "pending-stop.json");

export async function readPendingStop(workspace: ProjectWorkspace) {
  let value: unknown;
  try {
    value = await readJsonFile(path(workspace));
  } catch (error) {
    if (isNodeFileNotFoundError(error)) return null;
    throw error;
  }
  const stop = pendingStopSchema.parse(value);
  if (
    stop.projectCreatedAt !== workspace.projectCreatedAt ||
    stop.packageStorageIdentity !== workspace.packageStorageIdentity ||
    stop.resultsStorageIdentity !== workspace.resultsStorageIdentity
  )
    throw new Error("auto_run_scope_mismatch");
  return stop;
}

function assertPendingStop(stop: PendingStop, state: DesktopAutoRunState) {
  assertAutoRunOwner(stop, state);
  if (stop.startedAt !== state.startedAt) throw new Error("auto_run_scope_mismatch");
}

function processGone(pid: number | null) {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ESRCH") return true;
    throw error;
  }
}

function released(stop: PendingStop) {
  return stop.agentReleased && stop.killedTmuxSessions !== null;
}

export async function prepareStop(
  workspace: ProjectWorkspace,
  state: DesktopAutoRunState,
  previous: PendingStop | null,
  registrationClosed: boolean
) {
  if (previous) {
    assertPendingStop(previous, state);
    if (previous.instance !== processInstance && !processGone(previous.pid))
      throw new Error("Auto Run cleanup is owned by another process.");
  }
  const { runId, runSessionId, projectRoot, canvasId, scope, startedAt, statePath, eventLogPath } =
    state;
  const { projectCreatedAt, packageStorageIdentity, resultsStorageIdentity } = workspace;
  const tmux = previous?.tmux ?? tmuxSessionsForRun(runId);
  const initial = previous ?? {
    version: 1,
    origin: processInstance,
    registrationClosed: registrationClosed || undefined,
    runId,
    runSessionId: runSessionId ?? null,
    projectRoot,
    canvasId,
    scope,
    startedAt,
    statePath,
    eventLogPath,
    projectCreatedAt,
    packageStorageIdentity,
    resultsStorageIdentity,
    tmux,
    agents: activeAgentRunRegistry.desktopProcessIds(runId),
    agentReleased: false,
    killedTmuxSessions: tmux.length || isInFlightAutoRunPhase(state.phase) ? null : []
  };
  const stop = pendingStopSchema.parse({ ...initial, instance: processInstance, pid: process.pid });
  await writeJsonFile(path(workspace), stop);
  return stop;
}

export async function recordStop(workspace: ProjectWorkspace, stop: PendingStop) {
  const current = await readPendingStop(workspace);
  if (
    !current ||
    current.instance !== processInstance ||
    current.runId !== stop.runId ||
    current.startedAt !== stop.startedAt ||
    current.runSessionId !== stop.runSessionId
  )
    throw new Error("auto_run_scope_mismatch");
  await writeJsonFile(path(workspace), pendingStopSchema.parse(stop));
}

export async function clearReleasedStop(workspace: ProjectWorkspace, state: DesktopAutoRunState) {
  const stop = await readPendingStop(workspace);
  if (!stop) return;
  assertPendingStop(stop, state);
  if (!released(stop)) throw new Error("Auto Run cleanup is still unconfirmed.");
  await rm(path(workspace), { force: true });
}

export async function cleanStopResources(
  stop: PendingStop,
  controller: AbortController | undefined
) {
  const reopening = stop.origin !== processInstance;
  const errors: unknown[] = [];
  const { runId } = stop;
  try {
    if (stop.killedTmuxSessions === null) {
      if (reopening && !stop.tmux.length) {
        if (!stop.registrationClosed) throw new Error("Cannot verify previous tmux cleanup.");
        stop.killedTmuxSessions = [];
      } else {
        stop.killedTmuxSessions = await killTmuxSessionsForRun(runId, stop.tmux);
      }
    }
  } catch (error) {
    errors.push(error);
  }
  try {
    if (!stop.agentReleased) {
      if (
        reopening ||
        (stop.agents.length && !activeAgentRunRegistry.desktopProcessIds(runId).length)
      ) {
        if ((!stop.agents.length && !stop.registrationClosed) || !stop.agents.every(processGone))
          throw new Error("Cannot confirm previous Agent exit. Retry Stop after the Agent exits.");
      } else {
        await shutdownDesktopAgentRun(runId, "Desktop Auto Run stopped.");
      }
      stop.agentReleased = true;
    }
  } catch (error) {
    const warning = softStopAgentCleanupWarning(error);
    if (warning && !warning.failures.some((failure) => failure.step === "process_terminate")) {
      stop.agentCleanupWarning = warning;
      stop.agentReleased = true;
    } else errors.push(error);
  } finally {
    controller?.abort(new Error("Desktop Auto Run stopped."));
  }
  if (errors.length) delete stop.registrationClosed;
  if (errors.length === 1) throw errors[0];
  if (errors.length)
    throw new AggregateError(
      errors,
      `Auto Run '${runId}' Agent and tmux cleanup did not complete cleanly.`
    );
}

export const pendingStopMessage =
  "Auto Run cleanup is pending. Retry Stop to confirm resource release.";

export function pendingStopProjection(state: DesktopAutoRunState) {
  return withExplanation({ ...state, phase: "pausing", error: pendingStopMessage });
}

export async function pendingStopState(workspace: ProjectWorkspace) {
  if (!(await readPendingStop(workspace))) return null;
  return withCurrentRunSessionStorage(workspace, async () => {
    const stop = await readPendingStop(workspace);
    if (!stop) return null;
    const raw = await readRawPersistedAutoRunStateResult(workspace, stop.runId, {
      requireStoredIdentity: true
    });
    if (raw.status !== "ok")
      throw new Error(
        raw.status === "unreadable"
          ? raw.diagnostic.message
          : "Pending Stop has no stored authority."
      );
    assertPendingStop(stop, raw.state);
    if (
      raw.state.phase === "stopped" &&
      released(stop) &&
      (await readPendingTransitionIntentResult(workspace, stop.runId)).status === "absent"
    ) {
      await clearReleasedStop(workspace, raw.state);
      return raw.state;
    }
    return pendingStopProjection(raw.state);
  });
}
