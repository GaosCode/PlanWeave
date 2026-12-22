import type {
  DesktopAutoRunScope,
  DesktopAutoRunState,
  DesktopProjectSummary
} from "@planweave-ai/runtime";
import { autoRunCommand, projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { useCallback, useEffect, useLayoutEffect, useMemo } from "react";
import { shouldRefreshGraphForAutoRunEvent } from "../autoRunEvents";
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
    if (!autoRunCoordinator) published.syncSelection(autoRunState, captureSelection());
    return published.retireExpiredContext;
  }, [autoRunState, published, captureSelection, autoRunCoordinator]);
  const commit = useCallback(
    (input: Parameters<AutoRunCoordinator["publish"]>[0]) => {
      const before = published.snapshot();
      const result = published.publish(input);
      if (published.snapshot() !== before && !autoRunCoordinator)
        setAutoRunState(published.current);
      return result;
    },
    [published, autoRunCoordinator, setAutoRunState]
  );
  const clearRun = useCallback(
    (reason?: "endpoint") => commit({ kind: "reset", reason }),
    [commit]
  );
  const beginStart = useCallback(
    (observation: AutoRunStartObservation) => {
      published.beginStart(observation, () => retirePending(observation));
    },
    [published, retirePending]
  );
  const applyAutoRunState = useCallback(
    async (
      state: DesktopAutoRunState,
      options: { refreshDerivedState?: boolean; start?: boolean } = {}
    ) => {
      const request = captureSelection();
      if (
        commit({ kind: options.start ? "start" : "command", state, request }) === "published" &&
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
    const ref = desktopCanvasReference(selectedProject, selectedCanvasId);
    const unbind = published.bindVerifier(selection, async (check) => {
      const request = captureSelection();
      let summary: Awaited<ReturnType<typeof api.getLatestAutoRunSummaryWithDiagnostics>>;
      try {
        summary =
          check.purpose === "active" && !check.requiresOwner
            ? { state: await api.getAutoRunState(check.target.runId), diagnostics: [] }
            : await api.getLatestAutoRunSummaryWithDiagnostics(ref);
      } catch (error) {
        const failure = commit({ kind: "failure", check, request, error });
        if (typeof failure === "object" && "error" in failure)
          setError(failure.error instanceof Error ? failure.error.message : String(failure.error));
        return;
      }
      const before = published.snapshot();
      commit({ kind: "confirmation", check, request, summary });
      if (published.snapshot() !== before) void onAutoRunDerivedStateRefresh?.();
    });
    const unsubscribe = api.onAutoRunChanged((event) => {
      const result = commit({
        kind: "event",
        event,
        request: selection,
        project: selectedProject,
        canvasId: selectedCanvasId
      });
      if (result === "published" && shouldRefreshGraphForAutoRunEvent(event))
        void onAutoRunDerivedStateRefresh?.();
    });
    return () => {
      unbind();
      unsubscribe();
    };
  }, [
    captureSelection,
    commit,
    published,
    onAutoRunDerivedStateRefresh,
    selectedCanvasId,
    selectedProject,
    setError
  ]);

  const controlExistingAutoRun = useCallback(
    async (
      command: "pause" | "resume" | "stop",
      owner: DesktopAutoRunState,
      cancelledStart?: AutoRunStartObservation
    ) => {
      const { runId, statePath } = owner;
      if (!bridge || !selectedProject) return;
      const authority = published.commandAuthority(
        command,
        owner,
        () => captureSelection(true),
        cancelledStart
      );
      if (!authority) return;
      try {
        const identity = projectInstanceIdentity(selectedProject);
        const request = { ...identity, command: autoRunCommand(owner) };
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
        const decision = authority.prepare(current);
        if (decision === "publish")
          return await applyAutoRunState(current, { start: Boolean(cancelledStart) });
        if (decision !== "dispatch") return;
        const next =
          command === "pause"
            ? await bridge.pauseAutoRun(runId, statePath, request)
            : command === "resume"
              ? await bridge.resumeAutoRun(runId, statePath, request)
              : await bridge.stopAutoRun(runId, statePath, cancellation ?? request);
        if (authority.acceptsReceipt(next))
          await applyAutoRunState(next, { start: Boolean(cancelledStart) });
      } catch (caught) {
        const failure = authority.failure();
        if (!failure) return;
        if (failure.restore) await applyAutoRunState(failure.restore, { start: true });
        if (authority.failure())
          setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        authority.release();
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
      const decision = published.resolveStart(observation, started, scope);
      if (!decision) return null;
      if (decision.compensate) await controlExistingAutoRun("stop", started, observation);
      if (decision.publish)
        await applyAutoRunState(decision.publish, {
          refreshDerivedState: decision.refresh,
          start: true
        });
      return decision.result;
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
