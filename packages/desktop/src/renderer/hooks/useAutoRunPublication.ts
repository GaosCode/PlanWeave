import type { DesktopAutoRunState, DesktopProjectSummary } from "@planweave-ai/runtime";
import {
  assertAutoRunOwner,
  isNonTerminalAutoRunPhase,
  isResourceTerminalAutoRunPhase,
  projectInstanceIdentity,
  sameAutoRunOwner
} from "@planweave-ai/runtime/browser";
import { useCallback, useLayoutEffect, useRef } from "react";
import { acceptsAutoRunSnapshot, hasTerminalEvent } from "../autoRunEvents";
import { bridge } from "../bridge";
import type { useAutoRunSelectionGuard } from "./useAutoRunSelectionGuard";

type CaptureSelection = ReturnType<typeof useAutoRunSelectionGuard>;

export type AutoRunStartObservation = ReturnType<CaptureSelection> & {
  beforeStart?: DesktopAutoRunState | null;
  receivedRunEvent?: DesktopAutoRunState;
  candidates?: DesktopAutoRunState[];
};

export type AutoRunPublicationArgs = {
  autoRunState: DesktopAutoRunState | null;
  onAutoRunDerivedStateRefresh?: () => Promise<void>;
  selectedProject: DesktopProjectSummary | null;
  setError: (message: string | null) => void;
  setAutoRunState: (state: DesktopAutoRunState | null) => void;
};

export function useAutoRunPublication({
  autoRunState,
  captureSelection,
  onAutoRunDerivedStateRefresh,
  selectedProject,
  setAutoRunState,
  setError
}: AutoRunPublicationArgs & { captureSelection: CaptureSelection }) {
  const localStart = useRef<AutoRunStartObservation | null>(null);
  const published = useRef(autoRunState);
  useLayoutEffect(() => {
    published.current =
      autoRunState && captureSelection().matchesRun(autoRunState) ? autoRunState : null;
  }, [autoRunState, captureSelection]);
  const ownsStartView = useCallback(
    (start: AutoRunStartObservation) =>
      start.isCurrent() &&
      (start.beforeStart === undefined ||
        (localStart.current === start &&
          (published.current === start.beforeStart ||
            published.current === start.receivedRunEvent))),
    []
  );
  const applyAutoRunState = useCallback(
    async (nextState: DesktopAutoRunState, options: { refreshDerivedState?: boolean } = {}) => {
      const request = captureSelection();
      if (!request.isCurrent() || !request.matchesRun(nextState)) return;
      published.current = nextState;
      setAutoRunState(nextState);
      if (options.refreshDerivedState) {
        await onAutoRunDerivedStateRefresh?.();
      }
    },
    [captureSelection, onAutoRunDerivedStateRefresh, setAutoRunState]
  );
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
      if (!cancelledStart && (!ownsView() || owner.phase !== published.current?.phase)) return;
      const request = cancelledStart ?? captureSelection(true);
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
        if (!cancelledStart && (!stillCurrent() || owner.phase !== published.current?.phase))
          return;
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
          if (latest !== atDispatch && next.updatedAt <= latest.updatedAt) return;
        }
        await applyAutoRunState(next);
      } catch (caught) {
        if (stillCurrent() && (cancelledStart || owner.phase === published.current?.phase)) {
          if (confirmed && !cancelledStart?.receivedRunEvent) await applyAutoRunState(confirmed);
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      }
    },
    [applyAutoRunState, captureSelection, ownsStartView, selectedProject, setError]
  );
  return { applyAutoRunState, controlExistingAutoRun, localStart, ownsStartView, published };
}
