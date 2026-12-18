import type {
  DesktopAutoRunScope,
  DesktopAutoRunState,
  DesktopProjectSummary
} from "@planweave-ai/runtime";
import {
  acceptsAutoRunCommand,
  assertAutoRunOwner,
  isNonTerminalAutoRunPhase,
  isResourceTerminalAutoRunPhase,
  projectInstanceIdentity,
  sameAutoRunOwner,
  sameAutoRunScope
} from "@planweave-ai/runtime/browser";
import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import {
  acceptsAutoRunSnapshot,
  hasTerminalEvent,
  acceptsRunEvent,
  autoRunEventMatchesProjectCanvas,
  matchingRunEvent,
  retiredAutoRunOwners,
  recordStartCandidate,
  shouldRefreshGraphForAutoRunEvent,
  sameAutoRunVersion
} from "../autoRunEvents";
import { bridge } from "../bridge";
import type { useAutoRunSelectionGuard } from "./useAutoRunSelectionGuard";

type CaptureSelection = ReturnType<typeof useAutoRunSelectionGuard>;

export type AutoRunStartObservation = ReturnType<CaptureSelection> & {
  cancelled: boolean;
  beforeStart?: DesktopAutoRunState | null;
  receivedRunEvent?: DesktopAutoRunState;
  candidates?: DesktopAutoRunState[];
};

export type AutoRunPublicationArgs = {
  selectedCanvasId: string | null;
  autoRunState: DesktopAutoRunState | null;
  onAutoRunDerivedStateRefresh?: () => Promise<void>;
  selectedProject: DesktopProjectSummary | null;
  setError: (message: string | null) => void;
  setAutoRunState: (state: DesktopAutoRunState | null) => void;
};

function startHandoff(
  start: AutoRunStartObservation,
  next: DesktopAutoRunState,
  source: "summary" | "start" | "progress"
) {
  const provisional = start.receivedRunEvent;
  if (!provisional || provisional.runId === next.runId || !isNonTerminalAutoRunPhase(next.phase))
    return null;
  if (next.startedAt < provisional.startedAt) return false;
  if (source === "summary") return true;
  const owners = start.candidates?.filter((candidate) => candidate.runId === provisional.runId);
  if (!owners?.length || owners.some((owner) => owner.startedAt > next.startedAt)) return false;
  if (source === "start")
    return owners.some((owner) => isResourceTerminalAutoRunPhase(owner.phase));
  return owners.every((owner) => isResourceTerminalAutoRunPhase(owner.phase));
}

export function useAutoRunPublication({
  autoRunState,
  captureSelection,
  selectedCanvasId,
  retirePending,
  onAutoRunDerivedStateRefresh,
  selectedProject,
  setAutoRunState,
  setError
}: AutoRunPublicationArgs & {
  captureSelection: CaptureSelection;
  retirePending: (start: AutoRunStartObservation) => void;
}) {
  const localStart = useRef<AutoRunStartObservation | null>(null);
  const published = useRef(autoRunState);
  const retired = useRef<readonly DesktopAutoRunState[]>([]);
  const observe = useCallback((next: DesktopAutoRunState | null) => {
    retired.current = retiredAutoRunOwners(retired.current, published.current, next);
    published.current = next;
  }, []);
  useLayoutEffect(() => {
    const selection = captureSelection();
    return () => {
      if (!selection.isCurrent()) observe(null);
    };
  }, [captureSelection, observe]);
  const retireStart = useCallback(
    (start: AutoRunStartObservation) => {
      if (localStart.current !== start) return;
      localStart.current = null;
      retirePending(start);
    },
    [retirePending]
  );
  useLayoutEffect(() => {
    observe(autoRunState && captureSelection().matchesRun(autoRunState) ? autoRunState : null);
    const start = localStart.current;
    if (
      start?.isCurrent() &&
      published.current &&
      startHandoff(start, published.current, "summary")
    )
      retireStart(start);
  }, [autoRunState, captureSelection, retireStart, observe]);
  const ownsStartView = useCallback(
    (start: AutoRunStartObservation) =>
      start.isCurrent() &&
      (start.beforeStart === undefined ||
        (localStart.current === start &&
          (sameAutoRunVersion(published.current, start.beforeStart) ||
            (start.receivedRunEvent &&
              sameAutoRunVersion(published.current, start.receivedRunEvent))))),
    []
  );
  const applyAutoRunState = useCallback(
    async (nextState: DesktopAutoRunState, options: { refreshDerivedState?: boolean } = {}) => {
      const request = captureSelection();
      if (!request.isCurrent() || !request.matchesRun(nextState)) return;
      observe(nextState);
      setAutoRunState(nextState);
      if (options.refreshDerivedState) {
        await onAutoRunDerivedStateRefresh?.();
      }
    },
    [captureSelection, onAutoRunDerivedStateRefresh, setAutoRunState, observe]
  );
  useEffect(() => {
    if (!bridge || !selectedProject) {
      return;
    }
    const request = captureSelection();
    return bridge.onAutoRunChanged((event) => {
      if (!request.isCurrent()) return;
      if (
        !autoRunEventMatchesProjectCanvas(
          event,
          selectedProject.rootPath,
          selectedCanvasId,
          selectedProject.workspaceRoot
        )
      ) {
        return;
      }
      if (
        event.runId !== event.state.runId ||
        event.phase !== event.state.phase ||
        !request.matchesRun(event.state) ||
        matchingRunEvent(retired.current, event.state)
      )
        return;
      const pending = localStart.current?.isCurrent() ? localStart.current : null;
      const successor =
        pending &&
        startHandoff(
          pending,
          event.state,
          event.eventType === "run_started" ? "start" : "progress"
        );
      if (pending) {
        pending.candidates ??= [];
        recordStartCandidate(pending.candidates, event);
      }
      if (
        successor === false ||
        (!successor && !acceptsRunEvent(published.current, event.state, event.eventType))
      )
        return;
      if (successor) retireStart(pending);
      else if (pending) pending.receivedRunEvent = event.state;
      void applyAutoRunState(event.state, {
        refreshDerivedState: shouldRefreshGraphForAutoRunEvent(event)
      });
    });
  }, [applyAutoRunState, captureSelection, retireStart, selectedCanvasId, selectedProject]);

  const stopping = useRef<{
    owner: DesktopAutoRunState;
    request: ReturnType<CaptureSelection>;
  } | null>(null);
  const controlExistingAutoRun = useCallback(
    async (
      command: "pause" | "resume" | "stop",
      owner: DesktopAutoRunState,
      cancelledStart?: AutoRunStartObservation
    ) => {
      const { runId, statePath } = owner;
      if (!bridge || !selectedProject) return;
      const ownsView = () =>
        published.current !== null && sameAutoRunOwner(owner, published.current);
      const validCommand = () =>
        published.current &&
        ownsView() &&
        acceptsAutoRunCommand(command, published.current.phase, owner.phase);
      if (!cancelledStart && !validCommand()) return;
      const ordinaryStop = command === "stop" && !cancelledStart;
      if (
        ordinaryStop &&
        stopping.current?.request.isCurrent() &&
        sameAutoRunOwner(owner, stopping.current.owner)
      )
        return;
      const request = cancelledStart ?? captureSelection(true);
      if (ordinaryStop) stopping.current = { owner, request };
      const stillCurrent = () =>
        request.isCurrent() && (ownsView() || (cancelledStart && ownsStartView(cancelledStart)));
      let confirmed: DesktopAutoRunState | undefined;
      try {
        const identity = projectInstanceIdentity(selectedProject);
        const cancellation = cancelledStart && {
          ...identity,
          cancelledStart: {
            canvasId: owner.canvasId,
            scope: owner.scope,
            runSessionId: owner.runSessionId,
            statePath,
            eventLogPath: owner.eventLogPath
          }
        };
        const current = cancellation
          ? await bridge.getAutoRunState(runId, cancellation)
          : await bridge.getAutoRunState(runId);
        if (!cancelledStart && (!stillCurrent() || !validCommand())) return;
        if (!request.matchesRun(current)) throw new Error("auto_run_scope_mismatch");
        assertAutoRunOwner(owner, current);
        if (cancelledStart) {
          if (hasTerminalEvent(cancelledStart.candidates, owner)) return;
          if (isResourceTerminalAutoRunPhase(current.phase)) {
            if (stillCurrent()) await applyAutoRunState(current);
            return;
          }
          if (!isNonTerminalAutoRunPhase(current.phase)) throw new Error("auto_run_scope_mismatch");
          confirmed = current;
        } else if (!acceptsAutoRunCommand(command, current.phase, owner.phase)) {
          if (
            acceptsAutoRunSnapshot(published.current, current) &&
            (sameAutoRunVersion(owner, published.current) ||
              isResourceTerminalAutoRunPhase(current.phase))
          )
            await applyAutoRunState(current);
          return;
        }
        const atDispatch = published.current;
        const next =
          command === "pause"
            ? await bridge.pauseAutoRun(runId, statePath, identity)
            : command === "resume"
              ? await bridge.resumeAutoRun(runId, statePath, identity)
              : await bridge.stopAutoRun(runId, statePath, cancellation ?? identity);
        if (!stillCurrent()) return;
        confirmed = undefined;
        assertAutoRunOwner(owner, next);
        if (hasTerminalEvent(cancelledStart?.candidates, owner)) return;
        const latest = published.current;
        if (latest && sameAutoRunOwner(latest, owner)) {
          if (!acceptsAutoRunSnapshot(latest, next)) return;
          if (
            !sameAutoRunVersion(latest, atDispatch) &&
            next.updatedAt <= latest.updatedAt &&
            !(isNonTerminalAutoRunPhase(latest.phase) && isResourceTerminalAutoRunPhase(next.phase))
          )
            return;
        }
        await applyAutoRunState(next);
      } catch (caught) {
        if (stillCurrent() && (cancelledStart || validCommand())) {
          if (confirmed && !cancelledStart?.receivedRunEvent) await applyAutoRunState(confirmed);
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      } finally {
        if (stopping.current?.request === request) stopping.current = null;
      }
    },
    [applyAutoRunState, captureSelection, ownsStartView, selectedProject, setError]
  );
  const finishLocalStart = useCallback(
    async (
      observation: AutoRunStartObservation,
      started: DesktopAutoRunState,
      scope: DesktopAutoRunScope
    ) => {
      const candidate = matchingRunEvent(observation.candidates, started);
      const latest = observation.receivedRunEvent;
      const canPublish =
        ownsStartView(observation) &&
        (!latest ||
          latest.runId === started.runId ||
          (!candidate && latest.startedAt <= started.startedAt));
      if (observation.cancelled) {
        if (
          !started.runId ||
          !started.statePath ||
          !started.eventLogPath ||
          !observation.matchesRun(started) ||
          !sameAutoRunScope(scope, started.scope)
        )
          throw new Error("auto_run_scope_mismatch");
        if (candidate && isResourceTerminalAutoRunPhase(candidate.phase)) {
          if (canPublish && !sameAutoRunVersion(candidate, published.current))
            await applyAutoRunState(candidate, { refreshDerivedState: true });
          return null;
        }
        await controlExistingAutoRun("stop", started, observation);
        return null;
      }
      if (!observation.isCurrent()) return null;
      if (candidate) {
        if (canPublish && !sameAutoRunVersion(candidate, published.current))
          await applyAutoRunState(candidate, { refreshDerivedState: true });
        return candidate;
      }
      if (!canPublish) return started;
      await applyAutoRunState(started);
      return started;
    },
    [applyAutoRunState, controlExistingAutoRun, ownsStartView]
  );
  return { finishLocalStart, controlExistingAutoRun, localStart, ownsStartView, published };
}
