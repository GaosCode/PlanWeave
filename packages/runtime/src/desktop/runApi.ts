import {
  buildAutoRunSessionSummary,
  getLatestAutoRunSummaryInWorkspace,
  hasAutoRunInWorkspace
} from "./autoRunSummary.js";
import { rollbackAutoRunInitialization } from "./autoRunInitializationRollback.js";
import { join, resolve } from "node:path";
import {
  prepareStop,
  pendingStopProjection,
  clearReleasedStop,
  cleanStopResources,
  readPendingStop,
  recordStop,
  type PendingStop
} from "./autoRunStopCleanup.js";
import { isExecutorCancelledError } from "../autoRun/executorCancellation.js";
import {
  activeAgentRunRegistry,
  type ActiveAgentRunActionIdentity,
  type ActiveAgentRunSessionActionIdentity
} from "../autoRun/activeAgentRunRegistry.js";
import { type JsonRpcValue, type RunnerInteractionBroker } from "../autoRun/liveControl.js";
import { redactRunnerEventText } from "../autoRun/runnerEventRedaction.js";
import { withExplanation } from "./runRecovery.js";
import { stateGeneration } from "../taskManager/retryGeneration.js";
import { runAutoRunStep } from "../taskManager/autoRun.js";
import {
  resetMaxCycleReviewsForRetryWithRollback,
  type MaxCycleReviewResetTransaction
} from "../taskManager/reviewRetry.js";
import { loadPackage } from "../package/loadPackage.js";
import { withCurrentRunSessionStorage } from "../runSessions/storageMutation.js";
import { resolveTaskCanvasWorkspace } from "./canvasApi.js";
import { autoRunActivityScope, publishAutoRunActivityChange } from "./autoRunActivity.js";
import {
  assertDesktopAgentRunControlAccepted,
  executeDesktopAgentRunControl
} from "./agentRunControlApi.js";
import type { AgentRunControlRespondOutcome } from "../autoRun/agentRunControlContract.js";
import type { ProjectWorkspace } from "../types.js";
import type {
  DesktopAutoRunActivity,
  DesktopAutoRunEventListener,
  DesktopAutoRunOptions,
  DesktopLatestAutoRunSummary,
  DesktopAutoRunScope,
  DesktopAutoRunState,
  DesktopCanvasReference,
  DesktopRuntimeRefreshSnapshot,
  DesktopRuntimeResetOptions,
  DesktopRuntimeResetResult
} from "./types.js";
import {
  appendAutoRunEvent,
  autoRunRoot,
  cloneAutoRunState,
  createAutoRunEvent,
  now
} from "./runStateStore.js";
import {
  nextPersistedAutoRunId,
  listRunDirectories,
  writePersistedAutoRunState
} from "./runStateRepository.js";
import { highestRunId } from "./autoRunIdReservations.js";
import { mutateAutoRunTransition, runSessionPhaseForPhase } from "./autoRunTransition.js";
import { claimScope, latestStatus, stepTransition } from "./runStepState.js";
import { invalidateDesktopProjectProjection } from "./graph/projectProjectionModel.js";
import { formatDesktopDiagnostic } from "./graph/desktopDiagnostics.js";
import {
  appendRunSessionEvent,
  createRunSession,
  resetRuntimeState,
  updateRunSessionWithEvent,
  updateRunSession
} from "../runSessions/index.js";

import {
  clearLatestAutoRunStateSelection,
  readLatestAutoRunStatePointer
} from "./runStatePointer.js";
import {
  acceptsAutoRunCommand,
  isInFlightAutoRunPhase,
  isNonTerminalAutoRunPhase,
  isRecoverableAutoRunPhase,
  isResourceTerminalAutoRunPhase
} from "./autoRunPhasePolicy.js";

import { assertCommandOwner, autoRunMemoryScope } from "./autoRunMemoryScope.js";
import { cancelledAutoRunTerminal } from "./autoRunCancellation.js";
import { checkAutoRunRetry, commitAutoRunRetry, type AutoRunRetry } from "./autoRunRetry.js";
import { assertAutoRunOwner } from "./autoRunIdentity.js";
import type {
  DesktopAutoRunCancellation,
  DesktopAutoRunCommand
} from "./types/desktopRunInputSchemas.js";

const runs = new Map<string, DesktopAutoRunState>();
const firstClaimGenerations = new Map<string, string>();
const runWorkspaces = new Map<string, ProjectWorkspace>();
const stopOperations = new Map<
  string,
  {
    owner: DesktopAutoRunState;
    source: string;
    admission: Promise<void>;
    result: Promise<DesktopAutoRunState>;
  }
>();
const stopIntents = new Set<string>();
const activeLoops = new Set<string>();
const activeStepBlockRefs = new Map<string, Set<string>>();
const stateMutations = new Map<string, Set<symbol>>();
const runtimeResetStateFiles = new Set<string>();

function memoryForWorkspace(workspace: ProjectWorkspace) {
  return autoRunMemoryScope(workspace, {
    runs,
    workspaces: runWorkspaces,
    activeLoops,
    hasPendingOperation: (runId) =>
      stopOperations.has(runId) || runLoopOperations.has(runId) || stateMutations.has(runId)
  });
}

type DesktopRunLoopOperation = {
  result: Promise<void>;
  handled: Promise<void>;
  error: unknown | null;
  inFlight: boolean;
  resumeRequested: boolean;
};
const runLoopOperations = new Map<string, DesktopRunLoopOperation>();
const runAbortControllers = new Map<string, AbortController>();
const runCliAbortControllers = new Map<string, AbortController>();
const autoRunEventListeners = new Set<DesktopAutoRunEventListener>();
const desktopInteractionBroker: RunnerInteractionBroker = {
  mode: "interactive",
  requestAvailable: () => undefined
};

function normalizeAutoRunOptions(options?: DesktopAutoRunOptions): Required<DesktopAutoRunOptions> {
  const executorOverride = options?.executorOverride?.trim() ?? null;
  if (options?.executorOverride != null && executorOverride === "") {
    throw new Error("Desktop Auto Run executor override must not be empty.");
  }
  return {
    tmuxEnabled: options?.tmuxEnabled ?? true,
    acpRecovery: options?.acpRecovery ?? null,
    executorOverride
  };
}

async function setState(
  runId: string,
  patch:
    | Partial<DesktopAutoRunState>
    | ((state: DesktopAutoRunState) => Partial<DesktopAutoRunState>),
  eventType?: string,
  data: Record<string, unknown> = {},
  shouldApply: (authority: DesktopAutoRunState) => boolean | Promise<boolean> = (authority) =>
    isInFlightAutoRunPhase(authority.phase),
  requireStoredIdentity = true
): Promise<DesktopAutoRunState> {
  const current = runs.get(runId);
  if (!current) {
    throw new Error(`Auto Run '${runId}' does not exist.`);
  }
  const pendingMutations = stateMutations.get(runId) ?? new Set<symbol>();
  const reservation = Symbol();
  pendingMutations.add(reservation);
  stateMutations.set(runId, pendingMutations);
  try {
    const workspace = await workspaceForAutoRunState(current);
    let pending = false;
    const mutation = await mutateAutoRunTransition({
      workspace,
      runId,
      memoryState: current,
      requireStoredIdentity,
      eventType: eventType ?? "phase_change",
      data,
      buildSessionSummary: buildAutoRunSessionSummary,
      mutate: async (authority) => {
        assertAutoRunOwner(current, authority);
        if (current.startedAt !== authority.startedAt) throw new Error("auto_run_scope_mismatch");
        if (
          eventType !== "run_stopped" &&
          (stopIntents.has(runId) || (await readPendingStop(workspace)))
        ) {
          pending = true;
          return null;
        }
        if (!(await shouldApply(authority))) return null;
        const changes = typeof patch === "function" ? patch(authority) : patch;
        if (eventType === "step_finish") data.pausedAfterStep = authority.phase === "pausing";
        return withExplanation({ ...authority, ...changes, updatedAt: now() });
      }
    });
    if (runWorkspaces.get(runId) !== workspace || !runs.has(runId)) return mutation.state;
    if (pending && isNonTerminalAutoRunPhase(mutation.state.phase)) {
      const state = pendingStopProjection(mutation.state);
      runs.set(runId, state);
      return state;
    }
    runs.set(runId, mutation.state);
    if (mutation.applied && mutation.eventType) {
      emitAutoRunChanged(mutation.state, mutation.eventType, workspace);
    }
    releaseRunResources(runId, mutation.state);
    return mutation.state;
  } finally {
    pendingMutations.delete(reservation);
    if (pendingMutations.size === 0 && stateMutations.get(runId) === pendingMutations) {
      stateMutations.delete(runId);
    }
  }
}

async function workspaceForAutoRunState(state: DesktopAutoRunState): Promise<ProjectWorkspace> {
  const workspace = runWorkspaces.get(state.runId);
  if (!workspace) {
    throw new Error(`Auto Run '${state.runId}' has no captured workspace.`);
  }
  return workspace;
}

async function appendDesktopRunSessionEvent(
  state: DesktopAutoRunState,
  eventType: string,
  data: Record<string, unknown> = {}
): Promise<void> {
  if (!state.runSessionId) {
    return;
  }
  const workspace = await workspaceForAutoRunState(state);
  await appendRunSessionEvent(workspace, state.runSessionId, eventType, {
    phase: runSessionPhaseForPhase(state.phase),
    desktopRunId: state.runId,
    autoRunPhase: state.phase,
    stepCount: state.stepCount,
    ...data
  });
}

function emitAutoRunChanged(
  state: DesktopAutoRunState,
  eventType: string,
  workspace: ProjectWorkspace
): void {
  for (const listener of autoRunEventListeners) {
    const event = createAutoRunEvent(state, eventType, workspace);
    try {
      listener(event);
    } catch (error) {
      console.error("Auto Run event listener failed.", error);
    }
  }
}

export function subscribeAutoRunEvents(listener: DesktopAutoRunEventListener): () => void {
  autoRunEventListeners.add(listener);
  return () => {
    autoRunEventListeners.delete(listener);
  };
}

function updateActiveStepBlocks(
  runId: string,
  workspace: ProjectWorkspace,
  refs: readonly string[],
  active: boolean
): void {
  const blocks = activeStepBlockRefs.get(runId) ?? new Set<string>();
  const count = blocks.size;
  for (const ref of refs) {
    if (active) blocks.add(ref);
    else blocks.delete(ref);
  }
  if (blocks.size === count) return;
  if (blocks.size === 0) activeStepBlockRefs.delete(runId);
  else activeStepBlockRefs.set(runId, blocks);
  publishAutoRunActivityChange(workspace);
}

export function activeAutoRunBlockRefsInWorkspace(workspace: ProjectWorkspace): string[] {
  return memoryForWorkspace(workspace)
    .values()
    .flatMap(({ runId }) => {
      const owner = runWorkspaces.get(runId);
      if (
        owner?.projectCreatedAt !== workspace.projectCreatedAt ||
        owner?.packageStorageIdentity !== workspace.packageStorageIdentity ||
        owner?.resultsStorageIdentity !== workspace.resultsStorageIdentity
      )
        return [];
      return [...(activeStepBlockRefs.get(runId) ?? [])];
    });
}

export async function listActiveAutoRunBlockRefs(ref: DesktopCanvasReference): Promise<string[]> {
  return (await getAutoRunActivity(ref)).activeBlockRefs;
}

export async function getAutoRunActivity(
  ref: DesktopCanvasReference
): Promise<DesktopAutoRunActivity> {
  const workspace = await resolveTaskCanvasWorkspace(ref.projectRoot, ref.canvasId);
  return {
    scope: autoRunActivityScope(workspace),
    activeBlockRefs: activeAutoRunBlockRefsInWorkspace(workspace)
  };
}

async function runLoop(runId: string): Promise<void> {
  if (activeLoops.has(runId)) {
    return;
  }
  activeLoops.add(runId);
  try {
    while (true) {
      const current = runs.get(runId);
      if (
        !current ||
        runAbortControllers.get(runId)?.signal.aborted ||
        stopIntents.has(runId) ||
        (current.phase !== "running" && current.phase !== "pausing")
      ) {
        return;
      }
      if (current.phase === "pausing") {
        const settled = await setState(
          runId,
          { phase: "paused" },
          "pause_completed",
          {},
          (state) => state.phase === "pausing"
        );
        if (settled.phase !== "running") return;
        continue;
      }
      if (current.stepCount >= current.stepLimit) {
        await setState(
          runId,
          { phase: "paused", error: "Step limit reached." },
          "step_limit_reached",
          {},
          (state) => isInFlightAutoRunPhase(state.phase) && state.stepCount >= state.stepLimit
        );
        return;
      }
      try {
        const workspace = await workspaceForAutoRunState(current);
        const { manifest } = await loadPackage(workspace);
        if (runs.get(runId)?.phase !== "running") continue;
        await appendAutoRunEvent(current, "step_start", { scope: current.scope });
        await appendDesktopRunSessionEvent(current, "step_start", { scope: current.scope });
        const stop = stopOperations.get(runId);
        if (stop) await stop.admission;
        const beforeClaim = runs.get(runId);
        const operation = runLoopOperations.get(runId);
        if (
          !beforeClaim ||
          stopIntents.has(runId) ||
          beforeClaim.phase === "stopped" ||
          runAbortControllers.get(runId)?.signal.aborted
        ) {
          return;
        }
        if (operation) operation.inFlight = true;
        const step = await runAutoRunStep({
          firstClaimGeneration: firstClaimGenerations.get(runId),
          projectRoot: workspace,
          executorName: current.options.executorOverride ?? undefined,
          parallel: manifest.execution.parallel.enabled,
          scope: claimScope(current.scope),
          tmuxEnabled: current.options.tmuxEnabled,
          tmuxOwnerRunId: runId,
          desktopRunId: runId,
          runSessionId: current.runSessionId ?? undefined,
          signal: runAbortControllers.get(runId)?.signal,
          cliSignal: runCliAbortControllers.get(runId)?.signal,
          interactionBroker: desktopInteractionBroker,
          acpRecovery: current.options.acpRecovery ?? undefined,
          onClaimActivity: (refs, active) => updateActiveStepBlocks(runId, workspace, refs, active)
        }).finally(() => {
          firstClaimGenerations.delete(runId);
          const refs = activeStepBlockRefs.get(runId);
          if (refs) updateActiveStepBlocks(runId, workspace, [...refs], false);
        });
        if (operation) operation.inFlight = false;
        invalidateDesktopProjectProjection(current.projectRoot);
        const { record, warnings } = await latestStatus(workspace);
        const afterStep = runs.get(runId);
        if (
          !afterStep ||
          stopIntents.has(runId) ||
          runAbortControllers.get(runId)?.signal.aborted ||
          afterStep.phase === "stopped"
        ) {
          if (afterStep?.phase === "stopped") {
            await appendAutoRunEvent(afterStep, "stopped_step_ignored", {
              stepKind: step.kind,
              stoppedPhase: afterStep.phase
            });
            await appendDesktopRunSessionEvent(afterStep, "stopped_step_ignored", {
              stepKind: step.kind,
              stoppedPhase: afterStep.phase
            });
          }
          return;
        }

        const { changes, data } = stepTransition(step, record, warnings);
        await setState(
          runId,
          changes,
          "step_finish",
          data,
          (state) => isInFlightAutoRunPhase(state.phase) && state.stepCount === current.stepCount
        );
      } catch (error) {
        const operation = runLoopOperations.get(runId);
        if (operation) operation.inFlight = false;
        const afterError = runs.get(runId);
        if (
          !afterError ||
          stopIntents.has(runId) ||
          runAbortControllers.get(runId)?.signal.aborted ||
          afterError.phase === "stopped"
        ) {
          return;
        }
        if (isExecutorCancelledError(error)) {
          await setState(
            runId,
            { phase: "stopped", error: null },
            "run_stopped",
            {},
            (state) => !stopIntents.has(runId) && isInFlightAutoRunPhase(state.phase)
          );
          return;
        }
        await setState(
          runId,
          {
            phase: "failed",
            error: error instanceof Error ? error.message : String(error)
          },
          "run_failed"
        );
        return;
      }
    }
  } finally {
    activeLoops.delete(runId);
    releaseRunResources(runId);
  }
}

export function listDesktopPendingAgentRequests(identity: ActiveAgentRunActionIdentity) {
  return activeAgentRunRegistry.listPending(identity);
}

export function respondToDesktopAgentRequest(
  ref: DesktopCanvasReference,
  recordId: string,
  identity: ActiveAgentRunActionIdentity,
  outcome: AgentRunControlRespondOutcome
): Promise<void> {
  return executeDesktopAgentRunControl({
    ref,
    recordId,
    action: {
      kind: "respond",
      identity,
      outcome,
      ...("kind" in outcome
        ? {
            audit: {
              decisionSource: "planweave-desktop",
              reason:
                outcome.kind === "cancel"
                  ? "User cancelled the permission request in PlanWeave Desktop."
                  : null
            }
          }
        : {})
    }
  }).then(assertDesktopAgentRunControlAccepted);
}

export function respondToDesktopAgentAuthenticationRequest(
  identity: ActiveAgentRunActionIdentity,
  value: JsonRpcValue
): Promise<void> {
  if (identity.desktopRunId == null) {
    return Promise.reject(new Error("Desktop authentication requires an exact desktopRunId."));
  }
  return activeAgentRunRegistry.respondAuthentication(identity, value);
}

export function cancelDesktopAgentRun(
  ref: DesktopCanvasReference,
  recordId: string,
  identity: ActiveAgentRunSessionActionIdentity
): Promise<void> {
  return executeDesktopAgentRunControl({
    ref,
    recordId,
    action: { kind: "cancel", identity }
  }).then(assertDesktopAgentRunControlAccepted);
}

function launchRunLoop(runId: string): void {
  const active = runLoopOperations.get(runId);
  if (active) {
    active.resumeRequested = true;
    return;
  }
  const result = runLoop(runId);
  const operation: DesktopRunLoopOperation = {
    result,
    handled: Promise.resolve(),
    error: null,
    resumeRequested: false,
    inFlight: false
  };
  operation.handled = result.then(
    () => {
      if (runLoopOperations.get(runId) === operation) {
        runLoopOperations.delete(runId);
        if (
          operation.resumeRequested &&
          runs.get(runId)?.phase === "running" &&
          !stopOperations.has(runId) &&
          !stopIntents.has(runId) &&
          !runAbortControllers.get(runId)?.signal.aborted
        )
          launchRunLoop(runId);
      }
    },
    (error: unknown) => {
      operation.error = error;
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        `Desktop Auto Run '${runId}' loop failed: ${redactRunnerEventText(message).text}`
      );
    }
  );
  runLoopOperations.set(runId, operation);
}

function isRunIdConflictProtected(state: DesktopAutoRunState): boolean {
  // Ownership comes from phase policy; activeLoops is process evidence, not a second rule set.
  return isNonTerminalAutoRunPhase(state.phase);
}

function sameAutoRunTarget(
  state: DesktopAutoRunState,
  projectRoot: string,
  canvasId: string | null
): boolean {
  return state.projectRoot === projectRoot && state.canvasId === canvasId;
}

async function stopResetTargetAutoRuns(
  projectRoot: string,
  canvasId: string | null,
  workspace: ProjectWorkspace
): Promise<string[]> {
  const memory = memoryForWorkspace(workspace);
  const { state: latest } = await getLatestAutoRunSummaryInWorkspace(
    projectRoot,
    canvasId,
    workspace,
    memory,
    rehydratePersistedRun
  );
  const runIds = new Set(
    memory
      .values()
      .filter(
        (run) =>
          sameAutoRunTarget(run, projectRoot, canvasId) && isRecoverableAutoRunPhase(run.phase)
      )
      .map((run) => run.runId)
  );
  if (
    latest &&
    sameAutoRunTarget(latest, projectRoot, canvasId) &&
    isRecoverableAutoRunPhase(latest.phase)
  ) {
    runIds.add(latest.runId);
  }

  const stoppedRunIds: string[] = [];
  for (const runId of runIds) {
    const current = memory.get(runId);
    if (!current || !isRecoverableAutoRunPhase(current.phase)) {
      continue;
    }
    await stopAutoRun(runId);
    stoppedRunIds.push(runId);
  }
  return stoppedRunIds;
}

function activeResetTargetAutoRunIds(
  projectRoot: string,
  canvasId: string | null,
  workspace: ProjectWorkspace
): string[] {
  const memory = memoryForWorkspace(workspace);
  return memory
    .values()
    .filter(
      (run) =>
        sameAutoRunTarget(run, projectRoot, canvasId) &&
        // activeLoops is runtime loop evidence only; phase ownership stays in the policy.
        (isInFlightAutoRunPhase(run.phase) || memory.hasActiveLoop(run.runId))
    )
    .map((run) => run.runId)
    .sort();
}

function releaseRunResources(runId: string, state = runs.get(runId)): void {
  if (!state || isRunIdConflictProtected(state)) {
    return;
  }
  if (activeLoops.has(runId) || stopOperations.has(runId)) {
    return;
  }
  firstClaimGenerations.delete(runId);
  runWorkspaces.delete(runId);
  runAbortControllers.delete(runId);
  runCliAbortControllers.delete(runId);
  runs.delete(runId);
}

function rehydratePersistedRun(
  state: DesktopAutoRunState,
  workspace: ProjectWorkspace
): DesktopAutoRunState {
  const rehydrated = state.phase === "paused" ? withExplanation(state) : state;
  memoryForWorkspace(workspace).assertCanAdopt(rehydrated);
  runs.set(rehydrated.runId, rehydrated);
  runWorkspaces.set(rehydrated.runId, workspace);
  runAbortControllers.set(rehydrated.runId, new AbortController());
  runCliAbortControllers.set(rehydrated.runId, new AbortController());
  return rehydrated;
}

function clearAutoRunInitializationMemory(runId: string, workspace: ProjectWorkspace): void {
  if (!memoryForWorkspace(workspace).get(runId)) return;
  activeLoops.delete(runId);
  runs.delete(runId);
  firstClaimGenerations.delete(runId);
  runWorkspaces.delete(runId);
  runAbortControllers.delete(runId);
  runCliAbortControllers.delete(runId);
  runLoopOperations.delete(runId);
  stopOperations.delete(runId);
  stopIntents.delete(runId);
}

export async function initializeAutoRunUnderCanvasLock(
  workspace: ProjectWorkspace,
  projectRoot: string,
  canvasId: string | null | undefined,
  scope: DesktopAutoRunScope = { kind: "project" },
  stepLimit = 20,
  options?: DesktopAutoRunOptions,
  request?: AutoRunRetry | { workspaceRetryRef: string },
  retrySignal?: AbortSignal
): Promise<DesktopAutoRunState> {
  if (runtimeResetStateFiles.has(resolve(workspace.stateFile))) {
    throw new Error("Cannot start Auto Run while runtime state reset is in progress.");
  }
  if (await hasAutoRunInWorkspace(workspace, memoryForWorkspace(workspace))) {
    throw new Error("Cannot start Auto Run while another Auto Run is active.");
  }
  const { manifest } = await loadPackage(workspace);
  const retry = request && "workspaceRetryRef" in request ? undefined : request;
  if (
    request &&
    "workspaceRetryRef" in request &&
    (scope.kind !== "block" || request.workspaceRetryRef !== scope.blockRef)
  )
    throw new Error("auto_run_scope_mismatch");
  const releaseRetry = retry && (await checkAutoRunRetry(workspace, scope, retry));
  retrySignal?.throwIfAborted();
  const previousPointer = await readLatestAutoRunStatePointer(workspace);
  const runId = await nextPersistedAutoRunId(workspace, {
    isReserved: memoryForWorkspace(workspace).isReserved
  });
  let sessionId: string | null = null;
  let reviewReset: MaxCycleReviewResetTransaction | null = null;
  let admitted = false;
  try {
    const session = await createRunSession({
      projectRoot: workspace,
      kind: "run",
      trigger: "desktop",
      scope
    });
    sessionId = session.sessionId;
    const root = autoRunRoot(workspace, runId);
    const timestamp = now();
    const normalizedOptions = normalizeAutoRunOptions(options);
    const state = withExplanation({
      runId,
      runSessionId: session.sessionId,
      projectRoot,
      canvasId: canvasId ?? null,
      scope,
      phase: "running",
      stepCount: 0,
      stepLimit,
      currentRef: null,
      currentExecutor: null,
      elapsedMs: 0,
      latestOutputSummary: null,
      latestRecordId: null,
      latestRecordPath: null,
      statePath: join(root, "state.json"),
      eventLogPath: join(root, "events.ndjson"),
      options: normalizedOptions,
      error: null,
      startedAt: timestamp,
      updatedAt: timestamp
    });
    memoryForWorkspace(workspace).assertCanAdopt(state, true);
    runs.set(runId, state);
    admitted = true;
    runAbortControllers.set(runId, new AbortController());
    runCliAbortControllers.set(runId, new AbortController());
    runWorkspaces.set(runId, workspace);
    await writePersistedAutoRunState(state);
    reviewReset = await resetMaxCycleReviewsForRetryWithRollback({
      projectRoot: workspace,
      scope: claimScope(scope)
    });
    await appendAutoRunEvent(state, "run_started", {
      scope,
      resetMaxCycleReviewRefs: reviewReset.refs
    });
    await updateRunSession(workspace, session.sessionId, {
      phase: "running",
      autoRun: {
        desktopRunId: runId,
        stepCount: 0,
        parallel: manifest.execution.parallel.enabled,
        executorOverride: normalizedOptions.executorOverride,
        effectiveExecutor: null,
        agentId: null,
        runnerKind: null,
        stopReason: null
      },
      error: null
    });
    await appendRunSessionEvent(workspace, session.sessionId, "run_started", {
      phase: "running",
      desktopRunId: runId,
      scope,
      resetMaxCycleReviewRefs: reviewReset.refs
    });
    retrySignal?.throwIfAborted();
    if (retry && releaseRetry && !reviewReset.refs.includes(retry.blockRef))
      await commitAutoRunRetry(workspace, retry);
    if (request && (!retry || releaseRetry || reviewReset.refs.includes(retry.blockRef))) {
      const generation = await stateGeneration(workspace.stateFile);
      if (!generation) throw new Error("auto_run_retry_stale");
      firstClaimGenerations.set(runId, generation);
    }
    emitAutoRunChanged(state, "run_started", workspace);
    return cloneAutoRunState(state);
  } catch (error) {
    let initializationError = error;
    if (reviewReset !== null) {
      try {
        await reviewReset.rollback();
      } catch (rollbackError) {
        initializationError = new AggregateError(
          [error, rollbackError],
          `Auto Run '${runId}' initialization failed and review retry state rollback did not complete.`
        );
      }
    }
    if (admitted) clearAutoRunInitializationMemory(runId, workspace);
    return rollbackAutoRunInitialization({
      workspace,
      runId,
      sessionId,
      previousPointer,
      originalError: initializationError
    });
  }
}

export async function releaseRemoteAutoRunRetry(
  workspace: ProjectWorkspace,
  retry: AutoRunRetry,
  signal?: AbortSignal
) {
  if (retry.scope.kind !== "block") throw new Error("auto_run_scope_mismatch");
  await withCurrentRunSessionStorage(workspace, async () => {
    if (await hasAutoRunInWorkspace(workspace, memoryForWorkspace(workspace)))
      throw new Error("auto_run_retry_stale");
    if (await checkAutoRunRetry(workspace, retry.scope, retry)) {
      await commitAutoRunRetry(workspace, retry, { signal });
    }
  });
}

export async function startAutoRun(
  projectRoot: string,
  canvasId: string | null | undefined,
  scope: DesktopAutoRunScope = { kind: "project" },
  stepLimit = 20,
  options?: DesktopAutoRunOptions,
  retry?: AutoRunRetry,
  retrySignal?: AbortSignal
): Promise<DesktopAutoRunState> {
  const workspace = await resolveTaskCanvasWorkspace(projectRoot, canvasId);
  const state = await withCurrentRunSessionStorage(workspace, () =>
    initializeAutoRunUnderCanvasLock(
      workspace,
      projectRoot,
      canvasId,
      scope,
      stepLimit,
      options,
      retry,
      retrySignal
    )
  );
  launchInitializedAutoRun(state.runId);
  return state;
}

export function launchInitializedAutoRun(runId: string): void {
  launchRunLoop(runId);
}

function readOwnedAutoRunState(runId: string, expectedStatePath?: string): DesktopAutoRunState {
  const current = runs.get(runId);
  if (!current) {
    throw new Error(`Auto Run '${runId}' does not exist.`);
  }
  if (
    expectedStatePath !== undefined &&
    resolve(current.statePath) !== resolve(expectedStatePath)
  ) {
    throw new Error("auto_run_scope_mismatch");
  }
  return current;
}

function commandOwner(
  runId: string,
  path?: string,
  request?: DesktopAutoRunCommand | DesktopAutoRunCancellation
) {
  const current = readOwnedAutoRunState(runId, path);
  if (request) assertCommandOwner(current, runWorkspaces.get(runId), path, request);
  return current;
}

export async function pauseAutoRun(
  runId: string,
  expectedStatePath?: string,
  request?: DesktopAutoRunCommand
) {
  commandOwner(runId, expectedStatePath, request);
  if (request?.command.source === "unit") throw new Error("auto_run_scope_mismatch");
  return cloneAutoRunState(
    await setState(runId, { phase: "pausing" }, "pause_requested", {}, (authority) =>
      acceptsAutoRunCommand("pause", authority.phase)
    )
  );
}

export async function resumeAutoRun(
  runId: string,
  expectedStatePath?: string,
  request?: DesktopAutoRunCommand
) {
  commandOwner(runId, expectedStatePath, request);
  if (request?.command.source === "unit") throw new Error("auto_run_scope_mismatch");
  let accepted = false;
  const state = await setState(
    runId,
    { phase: "running", error: null },
    "run_resumed",
    {},
    (authority) => {
      accepted = acceptsAutoRunCommand("resume", authority.phase);
      return accepted;
    }
  );
  if (accepted && runs.get(runId) === state && !stopIntents.has(runId)) launchRunLoop(runId);
  return cloneAutoRunState(state);
}

async function settleStop(
  current: DesktopAutoRunState,
  admitted: () => void,
  request?: DesktopAutoRunCommand | DesktopAutoRunCancellation
) {
  const { runId } = current;
  const workspace = await workspaceForAutoRunState(current);
  const loop = runLoopOperations.get(runId);
  const command = request && "command" in request ? request.command : undefined;
  const requestedPhase = command?.phase ?? current.phase;
  const canStop = (authority: DesktopAutoRunState) =>
    isNonTerminalAutoRunPhase(authority.phase) &&
    acceptsAutoRunCommand("stop", authority.phase, requestedPhase);
  const prepared: { stop?: PendingStop } = {};
  let stopped: DesktopAutoRunState;
  try {
    const checked = await setState(
      runId,
      {},
      "run_stopped",
      {},
      async (authority) => {
        if (command?.source === "unit" && authority.stepLimit !== 1)
          throw new Error("auto_run_scope_mismatch");
        const previous = await readPendingStop(workspace);
        if (!canStop(authority)) {
          if (previous && isResourceTerminalAutoRunPhase(authority.phase))
            await clearReleasedStop(workspace, authority);
          return false;
        }
        prepared.stop = await prepareStop(workspace, authority, previous, !loop?.inFlight);
        stopIntents.add(runId);
        return false;
      },
      request !== undefined || !loop?.error
    );
    admitted();
    const stop = prepared.stop;
    if (!stop) return checked;
    try {
      await cleanStopResources(stop, runAbortControllers.get(runId));
    } finally {
      await withCurrentRunSessionStorage(workspace, () => recordStop(workspace, stop));
    }
    stopped = await setState(
      runId,
      { phase: "stopped" },
      "run_stopped",
      {
        killedTmuxSessions: stop.killedTmuxSessions,
        ...(stop.agentCleanupWarning ? { agentCleanupWarning: stop.agentCleanupWarning } : {})
      },
      canStop,
      request !== undefined || !loop?.error
    );
    if (!isResourceTerminalAutoRunPhase(stopped.phase))
      throw new Error("Auto Run cleanup has no confirmed terminal state.");
    await withCurrentRunSessionStorage(workspace, () => clearReleasedStop(workspace, stopped));
  } catch (error) {
    const state = runs.get(runId);
    if (prepared.stop && state && isNonTerminalAutoRunPhase(state.phase))
      runs.set(runId, pendingStopProjection(state));
    if (loop?.error) {
      throw new AggregateError(
        [error, loop.error],
        `Desktop Auto Run '${runId}' stop and loop settlement both failed.`
      );
    }
    throw error;
  }
  if (loop?.error && runLoopOperations.get(runId) === loop) runLoopOperations.delete(runId);
  else if (loop && !loop.inFlight) {
    try {
      await loop.result;
    } finally {
      await loop.handled;
      if (runLoopOperations.get(runId) === loop) runLoopOperations.delete(runId);
    }
  }
  return stopped;
}

export async function stopAutoRun(
  runId: string,
  expectedStatePath?: string,
  request?: DesktopAutoRunCancellation | DesktopAutoRunCommand
): Promise<DesktopAutoRunState> {
  if (request && "cancelledStart" in request) {
    if (request.cancelledStart.statePath !== expectedStatePath)
      throw new Error("auto_run_scope_mismatch");
    const terminal = cancelledAutoRunTerminal(runId, request, runs.get(runId));
    if (terminal) return terminal;
  }
  const current = commandOwner(runId, expectedStatePath, request);
  const source =
    request && "cancelledStart" in request ? "cancel" : (request?.command.source ?? "control");
  const pending = stopOperations.get(runId);
  if (request && "command" in request && !isNonTerminalAutoRunPhase(request.command.phase))
    return cloneAutoRunState(current);
  if (pending) {
    assertAutoRunOwner(pending.owner, current);
    if (pending.source !== source) throw new Error("auto_run_stop_in_progress");
    return cloneAutoRunState(await pending.result);
  }
  if (!isNonTerminalAutoRunPhase(current.phase)) return cloneAutoRunState(current);
  let admitted!: () => void;
  const admission = new Promise<void>((resolve) => {
    admitted = resolve;
  });
  const operation = {
    owner: current,
    source,
    admission,
    result: settleStop(current, admitted, request)
  };
  stopOperations.set(runId, operation);
  try {
    return cloneAutoRunState(await operation.result);
  } finally {
    admitted();
    if (stopOperations.get(runId) === operation) {
      stopOperations.delete(runId);
      stopIntents.delete(runId);
      releaseRunResources(runId);
    }
  }
}

export async function shutdownDesktopAutoRuns(
  reason = "PlanWeave Desktop is shutting down."
): Promise<void> {
  const runIds = new Set([
    ...runLoopOperations.keys(),
    ...[...runs.values()].filter((run) => isRunIdConflictProtected(run)).map((run) => run.runId)
  ]);
  const loopOperations = new Map(runLoopOperations);
  for (const runId of runIds) {
    runAbortControllers.get(runId)?.abort(new Error(reason));
    runCliAbortControllers.get(runId)?.abort(new Error(reason));
  }
  const stopResults = await Promise.allSettled(
    [...runIds].flatMap((id) => (runs.has(id) ? [stopAutoRun(id)] : []))
  );
  const loopResults = await Promise.allSettled(
    [...loopOperations.values()].map((operation) => operation.result)
  );
  await Promise.all([...loopOperations.values()].map((operation) => operation.handled));
  for (const [runId, operation] of loopOperations) {
    if (runLoopOperations.get(runId) === operation) {
      runLoopOperations.delete(runId);
    }
  }
  const agentCleanup = await Promise.allSettled([activeAgentRunRegistry.shutdown(reason)]);
  const failures = [...stopResults, ...loopResults, ...agentCleanup].flatMap((result) =>
    result.status === "rejected" ? [result.reason] : []
  );
  if (failures.length > 0) {
    throw new AggregateError(failures, "Desktop Auto Run shutdown did not complete cleanly.");
  }
}

export async function resetDesktopRuntimeState(
  projectRoot: string,
  canvasId: string | null | undefined,
  options: DesktopRuntimeResetOptions = {}
): Promise<DesktopRuntimeResetResult> {
  const normalizedCanvasId = canvasId ?? null;
  const workspace = await resolveTaskCanvasWorkspace(projectRoot, normalizedCanvasId);
  const session = await createRunSession({
    projectRoot: workspace,
    kind: "reset",
    trigger: "desktop",
    phase: "resetting"
  });
  let stoppedAutoRunIds: string[] = [];
  const targetStateFile = resolve(workspace.stateFile);
  let ownsResetTarget = false;

  try {
    if (runtimeResetStateFiles.has(targetStateFile)) {
      throw new Error("Runtime state reset is already in progress for this canvas.");
    }
    runtimeResetStateFiles.add(targetStateFile);
    ownsResetTarget = true;
    if (await readPendingStop(workspace))
      throw new Error(
        "Cannot reset runtime state while Auto Run cleanup is pending. Retry Stop first."
      );
    const activeRunIds = activeResetTargetAutoRunIds(projectRoot, normalizedCanvasId, workspace);
    if (activeRunIds.length > 0) {
      throw new Error(
        `Cannot reset runtime state while Auto Run is active (${activeRunIds.join(", ")}). Stop Auto Run and wait for the current step to settle first.`
      );
    }
    if (options.force === true) {
      stoppedAutoRunIds = await stopResetTargetAutoRuns(projectRoot, normalizedCanvasId, workspace);
    }
    const reset = await resetRuntimeState({
      projectRoot: workspace,
      force: options.force,
      reason: options.reason,
      session
    });
    const resetTargetRunIds = memoryForWorkspace(workspace)
      .values()
      .filter((run) => sameAutoRunTarget(run, projectRoot, normalizedCanvasId))
      .map((run) => run.runId);
    await clearLatestAutoRunStateSelection(
      workspace,
      highestRunId(await listRunDirectories(workspace))
    );
    for (const runId of resetTargetRunIds) {
      clearAutoRunInitializationMemory(runId, workspace);
    }
    invalidateDesktopProjectProjection(projectRoot);
    const finishedAt = new Date().toISOString();
    const completedSession = await updateRunSessionWithEvent(
      workspace,
      session.sessionId,
      {
        phase: "completed",
        finishedAt
      },
      "session_completed",
      {
        phase: "completed",
        finishedAt,
        stoppedAutoRunIds
      }
    );
    return {
      ...reset,
      session: completedSession,
      stoppedAutoRunIds
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const finishedAt = new Date().toISOString();
    await updateRunSessionWithEvent(
      workspace,
      session.sessionId,
      {
        phase: "failed",
        finishedAt,
        error: message
      },
      "session_failed",
      {
        phase: "failed",
        finishedAt,
        error: message,
        stoppedAutoRunIds
      }
    );
    throw error;
  } finally {
    if (ownsResetTarget) {
      runtimeResetStateFiles.delete(targetStateFile);
    }
  }
}

export async function getAutoRunState(
  runId: string,
  cancelledStart?: DesktopAutoRunCancellation
): Promise<DesktopAutoRunState> {
  const state = runs.get(runId);
  if (cancelledStart) {
    const terminal = cancelledAutoRunTerminal(runId, cancelledStart, state);
    if (terminal) return terminal;
  }
  if (!state) {
    throw new Error(`Auto Run '${runId}' does not exist.`);
  }
  return cloneAutoRunState(state);
}

export async function getLatestAutoRunSummaryWithDiagnostics(
  projectRoot: string,
  canvasId?: string | null
): Promise<Required<DesktopLatestAutoRunSummary>> {
  const normalizedCanvasId = canvasId ?? null;
  const workspace = await resolveTaskCanvasWorkspace(projectRoot, normalizedCanvasId);
  return getLatestAutoRunSummaryInWorkspace(
    projectRoot,
    normalizedCanvasId,
    workspace,
    memoryForWorkspace(workspace),
    rehydratePersistedRun
  );
}

export async function getLatestAutoRunSummary(
  projectRoot: string,
  canvasId?: string | null
): Promise<DesktopAutoRunState | null> {
  return (await getLatestAutoRunSummaryWithDiagnostics(projectRoot, canvasId)).state;
}

export async function hasNonTerminalAutoRunForTarget(
  projectRoot: string,
  canvasId?: string | null
): Promise<boolean> {
  const workspace = await resolveTaskCanvasWorkspace(projectRoot, canvasId);
  return hasAutoRunInWorkspace(workspace, memoryForWorkspace(workspace));
}

export async function getDesktopRuntimeRefresh(
  ref: DesktopCanvasReference
): Promise<DesktopRuntimeRefreshSnapshot> {
  const { state, controlOwner, diagnostics } = await getLatestAutoRunSummaryWithDiagnostics(
    ref.projectRoot,
    ref.canvasId
  );
  return {
    latestAutoRun: state,
    ...(state && { controlOwner }),
    diagnostics,
    errors: diagnostics.map(formatDesktopDiagnostic)
  };
}

export { listAutoRunEvents } from "./autoRunSummary.js";
