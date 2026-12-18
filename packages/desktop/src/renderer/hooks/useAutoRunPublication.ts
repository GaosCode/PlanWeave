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
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  acceptsAutoRunSnapshot,
  hasTerminalEvent,
  autoRunEventMatchesProjectCanvas,
  shouldRefreshGraphForAutoRunEvent,
  sameAutoRunVersion
} from "../autoRunEvents";
import { bridge, desktopCanvasReference } from "../bridge";
import {
  createAutoRunCoordinator,
  type AutoRunCoordinator,
  type AutoRunStartObservation
} from "../run/autoRunCoordinator";
export type { AutoRunStartObservation } from "../run/autoRunCoordinator";
import type { useAutoRunSelectionGuard } from "./useAutoRunSelectionGuard";

type CaptureSelection = ReturnType<typeof useAutoRunSelectionGuard>;

export type AutoRunPublicationArgs = {
  autoRunCoordinator?: AutoRunCoordinator;
  selectedCanvasId: string | null;
  autoRunState: DesktopAutoRunState | null;
  onAutoRunDerivedStateRefresh?: () => Promise<void>;
  selectedProject: DesktopProjectSummary | null;
  setError: (message: string | null) => void;
  setAutoRunState: (state: DesktopAutoRunState | null) => void;
};

export function useAutoRunPublication({
  autoRunCoordinator,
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
  const published = useMemo(
    () => autoRunCoordinator ?? createAutoRunCoordinator(() => captureSelection().isCurrent()),
    [autoRunCoordinator, captureSelection]
  );
  const { localStart, ownsStartView } = published;
  useLayoutEffect(() => {
    if (autoRunCoordinator || (autoRunState && !captureSelection().matchesRun(autoRunState)))
      return;
    if (!sameAutoRunVersion(published.current, autoRunState))
      published.publish({ kind: "verified", summary: { state: autoRunState, diagnostics: [] } });
  }, [autoRunState, published, captureSelection, autoRunCoordinator]);
  const commit = useCallback(
    (input: Parameters<AutoRunCoordinator["publish"]>[0]) => {
      const result = published.publish(input);
      if (result === "published" && !autoRunCoordinator) setAutoRunState(published.current);
      return result;
    },
    [published, autoRunCoordinator, setAutoRunState]
  );
  const clearRun = useCallback(() => commit({ kind: "reset" }), [commit]);
  const beginStart = useCallback(
    (observation: AutoRunStartObservation) => {
      observation.beforeStart = published.current;
      observation.onRetire = () => retirePending(observation);
      localStart.current = observation;
    },
    [localStart, published, retirePending]
  );
  const applyAutoRunState = useCallback(
    async (
      state: DesktopAutoRunState,
      options: { refreshDerivedState?: boolean; start?: boolean } = {}
    ) => {
      const request = captureSelection();
      if (!request.isCurrent() || !request.matchesRun(state)) return;
      if (
        commit({ kind: options.start ? "start" : "command", state }) === "published" &&
        options.refreshDerivedState
      )
        await onAutoRunDerivedStateRefresh?.();
    },
    [captureSelection, commit, onAutoRunDerivedStateRefresh]
  );
  useEffect(() => {
    const api = bridge;
    if (!api || !selectedProject || selectedCanvasId === null) return;
    const selection = captureSelection();
    return api.onAutoRunChanged((event) => {
      if (
        !selection.isCurrent() ||
        !autoRunEventMatchesProjectCanvas(
          event,
          selectedProject.rootPath,
          selectedCanvasId,
          selectedProject.workspaceRoot
        ) ||
        event.runId !== event.state.runId ||
        event.phase !== event.state.phase ||
        !selection.matchesRun(event.state)
      )
        return;
      const result = commit({ kind: "event", event });
      if (result === "published" && shouldRefreshGraphForAutoRunEvent(event))
        void onAutoRunDerivedStateRefresh?.();
      if (result !== "verify") return;
      const current = published.verify();
      const request = captureSelection();
      void api
        .getLatestAutoRunSummaryWithDiagnostics(
          desktopCanvasReference(selectedProject, selectedCanvasId)
        )
        .then((summary) => {
          if (
            !current() ||
            !request.isLatestOperation() ||
            !summary.state ||
            !sameAutoRunOwner(summary.state, event.state)
          )
            return;
          if (commit({ kind: "verified", summary }) === "published")
            void onAutoRunDerivedStateRefresh?.();
        })
        .catch((caught: unknown) => {
          if (current() && request.isLatestOperation())
            setError(caught instanceof Error ? caught.message : String(caught));
        });
    });
  }, [
    captureSelection,
    commit,
    onAutoRunDerivedStateRefresh,
    published,
    selectedCanvasId,
    selectedProject,
    setError
  ]);

  const stopping = useRef<{
    owner: DesktopAutoRunState;
    request: Pick<ReturnType<CaptureSelection>, "isCurrent">;
  } | null>(null);
  const controlExistingAutoRun = useCallback(
    async (
      command: "pause" | "resume" | "stop",
      owner: DesktopAutoRunState,
      cancelledStart?: AutoRunStartObservation
    ) => {
      const { runId, statePath } = owner;
      if (!bridge || !selectedProject) return;
      const authority = published.commandAuthority(command, owner, cancelledStart);
      const { validCommand } = authority;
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
      const stillCurrent = () => authority.stillCurrent(request);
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
          if (cancelledStart.retired || hasTerminalEvent(cancelledStart.candidates, owner)) return;
          if (isResourceTerminalAutoRunPhase(current.phase)) {
            if (stillCurrent()) await applyAutoRunState(current, { start: true });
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
        if (!authority.acceptsReceipt(next, atDispatch)) return;
        await applyAutoRunState(next, { start: Boolean(cancelledStart) });
      } catch (caught) {
        if (stillCurrent() && (cancelledStart || validCommand())) {
          if (confirmed && !cancelledStart?.receivedRunEvent)
            await applyAutoRunState(confirmed, { start: true });
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      } finally {
        if (stopping.current?.request === request) stopping.current = null;
      }
    },
    [applyAutoRunState, captureSelection, selectedProject, setError, published]
  );
  const finishLocalStart = useCallback(
    async (
      observation: AutoRunStartObservation,
      started: DesktopAutoRunState,
      scope: DesktopAutoRunScope
    ) => {
      if (observation.retired) return null;
      const { candidate, canPublish } = published.resolveStart(observation, started);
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
            await applyAutoRunState(candidate, { refreshDerivedState: true, start: true });
          return null;
        }
        await controlExistingAutoRun("stop", started, observation);
        return null;
      }
      if (!observation.isCurrent()) return null;
      if (candidate) {
        if (canPublish && !sameAutoRunVersion(candidate, published.current))
          await applyAutoRunState(candidate, { refreshDerivedState: true, start: true });
        return candidate;
      }
      if (!canPublish) return started;
      await applyAutoRunState(started, { start: true });
      return started;
    },
    [applyAutoRunState, controlExistingAutoRun, published]
  );
  return {
    clearRun,
    beginStart,
    finishLocalStart,
    controlExistingAutoRun,
    localStart,
    ownsStartView,
    published
  };
}
