import {
  assertAutoRunOwner,
  isNonTerminalAutoRunPhase,
  isResourceTerminalAutoRunPhase,
  projectInstanceIdentity,
  sameAutoRunOwner,
  sameAutoRunScope
} from "@planweave-ai/runtime/browser";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from "react";
import type * as React from "react";
import type {
  DesktopAutoRunRetrospectiveSummary,
  DesktopAutoRunScope,
  DesktopAutoRunState,
  DesktopBlockDetail,
  DesktopProjectSummary
} from "@planweave-ai/runtime";
import {
  autoRunEventMatchesProjectCanvas,
  shouldRefreshGraphForAutoRunEvent
} from "../autoRunEvents";
import { bridge, desktopCanvasReference } from "../bridge";
import type { createTranslator } from "../i18n";
import {
  buildAutoRunNextActionDescriptor,
  type AutoRunNextActionDescriptor
} from "../run/autoRunNextActions";
import type { AutoRunScopeMode, FloatingControlDrag, FloatingControlPosition } from "../types";
import { clamp } from "../viewHelpers";
import type {
  EndpointScopeCancellationState,
  LocalAutoRunScopeStarter,
  WorkspaceAgentEndpointScopeStarter
} from "./useWorkspaceAgentEndpointRun";
import type { CollaborationRuntimeAvailabilityView } from "../collaboration/runtimeAvailabilityView";
import type { CanvasLocator } from "../../shared/canvasLocator";
import { useAutoRunSelectionGuard } from "./useAutoRunSelectionGuard";
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";
import {
  collaborationRuntimeOperationsAllowed,
  collaborationRuntimeResetAllowed,
  collaborationRuntimeStartAllowed,
  collaborationRuntimeUnavailableCode
} from "../collaboration/runtimeAvailabilityView";
import {
  projectRemoteLifecyclePhase,
  type RemoteRunLifecyclePhase
} from "../collaboration/remoteRunViewModels";

export type EndpointScopeRunPhase =
  | "preparing"
  | "running"
  | "completed"
  | "failed"
  | "cancelling"
  | "cancel_failed";

type UseAutoRunControlArgs = {
  autoRunState: DesktopAutoRunState | null;
  captureErrorClear: CaptureDesktopErrorClear;
  onAutoRunDerivedStateRefresh?: () => Promise<void>;
  selectedCanvasId: string | null;
  selectedBlock: DesktopBlockDetail | null;
  selectedProject: DesktopProjectSummary | null;
  selectedTaskPanelId: string | null;
  openRunWorkspace: (locator: {
    projectRoot: string;
    canvasId: string;
    recordId: string;
  }) => Promise<void>;
  setError: (message: string | null) => void;
  setAutoRunState: (state: DesktopAutoRunState | null) => void;
  t: ReturnType<typeof createTranslator>;
  tmuxMonitoringEnabled: boolean;
  initialPosition?: FloatingControlPosition | null;
  position?: FloatingControlPosition | null;
  onPositionCommit?: (position: FloatingControlPosition) => void;
  startAutoRunScope?: WorkspaceAgentEndpointScopeStarter;
  stopAutoRunScope?: () => Promise<void>;
  endpointScopeCancellation?: EndpointScopeCancellationState | null;
  runtimeAvailability: CollaborationRuntimeAvailabilityView;
  canvasLocator?: CanvasLocator | null;
  resetWorkspaceRuntime?: () => Promise<void>;
};

type FloatingControlViewport = {
  maxLeft: number;
  maxTop: number;
};

const floatingControlInset = 12;

function acceptsRunEvent(
  current: DesktopAutoRunState | null,
  next: DesktopAutoRunState,
  eventType: string
) {
  if (!current) return true;
  const terminal = isResourceTerminalAutoRunPhase(current.phase);
  if (current.runId !== next.runId) {
    if (isActiveAutoRunState(current) || next.startedAt < current.startedAt) return false;
    return (
      next.startedAt > current.startedAt ||
      eventType === "run_started" ||
      (terminal && isNonTerminalAutoRunPhase(next.phase))
    );
  }
  return (
    sameAutoRunOwner(current, next) &&
    eventType !== "run_started" &&
    next.updatedAt >= current.updatedAt &&
    (!terminal || isResourceTerminalAutoRunPhase(next.phase))
  );
}

function terminalEvent(
  events: readonly DesktopAutoRunState[] | undefined,
  owner: DesktopAutoRunState
) {
  return events?.find((event) => sameAutoRunOwner(owner, event));
}

function isActiveAutoRunState(state: DesktopAutoRunState | null): boolean {
  return state?.phase === "running" || state?.phase === "pausing";
}

function isValidControlPosition(
  position: FloatingControlPosition | null | undefined
): position is FloatingControlPosition {
  return Boolean(
    position &&
      Number.isFinite(position.left) &&
      Number.isFinite(position.top) &&
      position.left >= 0 &&
      position.top >= 0
  );
}

function missingAutoRunStateError(caught: unknown, runId: string): boolean {
  const message = caught instanceof Error ? caught.message : String(caught);
  return message.includes(`Auto Run '${runId}'`) && message.includes("auto_run_state_missing");
}

function sameControlPosition(
  left: FloatingControlPosition | null,
  right: FloatingControlPosition | null
): boolean {
  return left?.left === right?.left && left?.top === right?.top;
}

function sameControlViewport(
  left: FloatingControlViewport | null,
  right: FloatingControlViewport | null
): boolean {
  return left?.maxLeft === right?.maxLeft && left?.maxTop === right?.maxTop;
}

function clampControlPosition(
  position: FloatingControlPosition,
  drag: FloatingControlDrag
): FloatingControlPosition {
  return {
    left: clamp(position.left, drag.minLeft, drag.maxLeft),
    top: clamp(position.top, drag.minTop, drag.maxTop)
  };
}

function clampMeasuredControlPosition(
  position: FloatingControlPosition,
  viewport: FloatingControlViewport
): FloatingControlPosition {
  return {
    left: clamp(position.left, floatingControlInset, viewport.maxLeft),
    top: clamp(position.top, floatingControlInset, viewport.maxTop)
  };
}

function measuredControlViewport(element: HTMLElement): FloatingControlViewport | null {
  const surface = element.closest("[data-graph-surface]");
  if (!(surface instanceof HTMLElement)) {
    return null;
  }
  const controlBounds = element.getBoundingClientRect();
  const surfaceBounds = surface.getBoundingClientRect();
  return {
    maxLeft: Math.max(
      floatingControlInset,
      surfaceBounds.width - controlBounds.width - floatingControlInset
    ),
    maxTop: Math.max(
      floatingControlInset,
      surfaceBounds.height - controlBounds.height - floatingControlInset
    )
  };
}

function positionFromPointer(
  event: React.PointerEvent<HTMLButtonElement>,
  drag: FloatingControlDrag
): FloatingControlPosition {
  return clampControlPosition(
    {
      left: event.clientX - drag.containerLeft - drag.offsetX,
      top: event.clientY - drag.containerTop - drag.offsetY
    },
    drag
  );
}

const actionOwner = Symbol("autoRunActionOwner");

export function useAutoRunControl({
  autoRunState,
  captureErrorClear,
  onAutoRunDerivedStateRefresh,
  selectedCanvasId,
  selectedBlock,
  selectedProject,
  selectedTaskPanelId,
  openRunWorkspace,
  setError,
  setAutoRunState,
  t,
  tmuxMonitoringEnabled,
  initialPosition,
  position,
  onPositionCommit,
  startAutoRunScope,
  stopAutoRunScope,
  endpointScopeCancellation = null,
  runtimeAvailability,
  canvasLocator,
  resetWorkspaceRuntime
}: UseAutoRunControlArgs) {
  const [autoRunScopeMode, setAutoRunScopeMode] = useState<AutoRunScopeMode>("project");
  const [reportedEndpointScopeRunPhase, setEndpointScopeRunPhase] =
    useState<EndpointScopeRunPhase | null>(null);
  const stopRequest = useRef<object | null>(null);
  const endpointScopeRunPhase =
    stopRequest.current && reportedEndpointScopeRunPhase === "cancelling"
      ? "cancelling"
      : endpointScopeCancellation
        ? endpointScopeCancellation.phase === "failed"
          ? "cancel_failed"
          : "cancelling"
        : reportedEndpointScopeRunPhase;
  const previousCancellation = useRef(endpointScopeCancellation);
  useEffect(() => {
    if (previousCancellation.current && !endpointScopeCancellation) setEndpointScopeRunPhase(null);
    previousCancellation.current = endpointScopeCancellation;
  }, [endpointScopeCancellation]);
  const [miniRunPanelOpen, setMiniRunPanelOpen] = useState(false);
  const [autoRunControlPosition, setAutoRunControlPosition] =
    useState<FloatingControlPosition | null>(() => {
      const configuredPosition = position !== undefined ? position : initialPosition;
      return isValidControlPosition(configuredPosition) ? configuredPosition : null;
    });
  const [autoRunControlDrag, setAutoRunControlDrag] = useState<FloatingControlDrag | null>(null);
  const [autoRunControlElement, setAutoRunControlElement] = useState<HTMLDivElement | null>(null);
  const [autoRunControlViewport, setAutoRunControlViewport] =
    useState<FloatingControlViewport | null>(null);

  const captureSelection = useAutoRunSelectionGuard(
    selectedProject?.rootPath ?? null,
    selectedCanvasId,
    canvasLocator,
    JSON.stringify([
      selectedProject && projectInstanceIdentity(selectedProject),
      startAutoRunScope?.scopeIdentity
    ])
  );

  const runKey =
    autoRunState &&
    JSON.stringify([
      autoRunState.projectRoot,
      autoRunState.canvasId,
      autoRunState.runId,
      autoRunState.runSessionId,
      autoRunState.statePath,
      autoRunState.eventLogPath,
      autoRunState.scope,
      autoRunState.phase,
      autoRunState.stepCount,
      autoRunState.currentRef,
      autoRunState.updatedAt
    ]);
  const historyOwner = useMemo(() => ({ captureSelection, runKey }), [captureSelection, runKey]);
  const [history, setAutoRunRetrospective] = useState<{
    owner: typeof historyOwner;
    summary: DesktopAutoRunRetrospectiveSummary;
  } | null>(null);
  const autoRunRetrospective = history?.owner === historyOwner ? history.summary : null;
  const source = autoRunRetrospective && !autoRunState ? history : historyOwner;
  const currentSource = useRef({ historyOwner, source });
  useLayoutEffect(() => {
    currentSource.current = { historyOwner, source };
  }, [historyOwner, source]);

  type PendingScope = ReturnType<typeof captureSelection> & {
    local: boolean;
    cancelled: boolean;
    unblockingRetry?: string;
    receivedRunEvent?: DesktopAutoRunState;
    terminalEvents?: DesktopAutoRunState[];
  };
  const pendingScope = useRef<PendingScope | null>(null);
  const localStart = useRef<PendingScope | null>(null);
  const published = useRef(autoRunState);
  useLayoutEffect(() => {
    published.current =
      autoRunState && captureSelection().matchesRun(autoRunState) ? autoRunState : null;
  }, [autoRunState, captureSelection]);
  const currentScopePhase = useRef(endpointScopeRunPhase);
  useLayoutEffect(() => {
    currentScopePhase.current = endpointScopeRunPhase;
  }, [endpointScopeRunPhase]);
  const scopeBusy = useCallback(() => {
    const phase = currentScopePhase.current;
    return (
      phase === "running" ||
      phase === "preparing" ||
      phase === "cancelling" ||
      phase === "cancel_failed" ||
      Boolean(stopRequest.current || pendingScope.current?.isCurrent())
    );
  }, []);

  const autoRunControlRef = useCallback((element: HTMLDivElement | null) => {
    setAutoRunControlElement((currentElement) =>
      currentElement === element ? currentElement : element
    );
  }, []);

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
      cancelledStart?: PendingScope
    ) => {
      const { runId, statePath } = owner;
      if (!bridge || !selectedProject) return;
      const request = cancelledStart ?? captureSelection(command === "resume");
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
        if (!cancelledStart && !request.isCurrent()) return;
        if (!request.matchesRun(current)) throw new Error("auto_run_scope_mismatch");
        assertAutoRunOwner(owner, current);
        if (cancelledStart) {
          if (terminalEvent(cancelledStart.terminalEvents, owner)) return;
          if (isResourceTerminalAutoRunPhase(current.phase)) {
            if (request.isCurrent()) await applyAutoRunState(current);
            return;
          }
          if (!isNonTerminalAutoRunPhase(current.phase)) throw new Error("auto_run_scope_mismatch");
          confirmed = current;
        }
        const next =
          command === "pause"
            ? await bridge.pauseAutoRun(runId, statePath, identity)
            : command === "resume"
              ? await bridge.resumeAutoRun(runId, statePath, identity)
              : await bridge.stopAutoRun(runId, statePath, cancellation ?? identity);
        if (!request.isCurrent()) return;
        confirmed = undefined;
        assertAutoRunOwner(owner, next);
        if (terminalEvent(cancelledStart?.terminalEvents, owner)) return;
        await applyAutoRunState(next);
      } catch (caught) {
        if (request.isCurrent()) {
          if (confirmed && !cancelledStart?.receivedRunEvent) setAutoRunState(confirmed);
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      }
    },
    [applyAutoRunState, captureSelection, selectedProject, setAutoRunState, setError]
  );
  const autoRunRunId = autoRunState?.runId ?? null;
  const activeRunId = isActiveAutoRunState(autoRunState) ? autoRunRunId : null;

  useEffect(() => {
    if (position === undefined) {
      return;
    }
    const nextPosition = isValidControlPosition(position) ? position : null;
    setAutoRunControlPosition((currentPosition) =>
      sameControlPosition(currentPosition, nextPosition) ? currentPosition : nextPosition
    );
  }, [position]);

  useEffect(() => {
    if (!autoRunControlElement) {
      setAutoRunControlViewport((currentViewport) =>
        currentViewport === null ? currentViewport : null
      );
      return;
    }

    const updateViewport = () => {
      const nextViewport = measuredControlViewport(autoRunControlElement);
      setAutoRunControlViewport((currentViewport) =>
        sameControlViewport(currentViewport, nextViewport) ? currentViewport : nextViewport
      );
    };
    updateViewport();

    const surface = autoRunControlElement.closest("[data-graph-surface]");
    const resizeObserver =
      typeof ResizeObserver === "function" ? new ResizeObserver(updateViewport) : null;
    resizeObserver?.observe(autoRunControlElement);
    if (surface instanceof HTMLElement) {
      resizeObserver?.observe(surface);
    }
    window.addEventListener("resize", updateViewport);
    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener("resize", updateViewport);
    };
  }, [autoRunControlElement]);

  const loadHistory = useEffectEvent((owner: typeof historyOwner) => {
    if (!bridge || !selectedProject || selectedCanvasId === null || activeRunId) {
      setAutoRunRetrospective(null);
      return;
    }
    let cancelled = false;
    const selection = owner.captureSelection();
    const current = () =>
      !cancelled && selection.isCurrent() && currentSource.current.historyOwner === owner;
    const ref = desktopCanvasReference(selectedProject, selectedCanvasId);
    const publishErrorIfCurrent = captureErrorClear("background");
    const shouldUseLatestEffectiveRun =
      autoRunState?.phase === "completed" && autoRunState.stepCount === 0;
    const loadRetrospective =
      autoRunRunId && !shouldUseLatestEffectiveRun
        ? bridge.getAutoRunRetrospective(ref, autoRunRunId)
        : bridge.getLatestAutoRunRetrospective(ref);
    void loadRetrospective
      .then((summary) => {
        if (!current()) return;
        if (
          !summary ||
          summary.projectRoot !== selectedProject.rootPath ||
          summary.canvasId !== selectedCanvasId ||
          (autoRunState &&
            !shouldUseLatestEffectiveRun &&
            (summary.runId !== autoRunState.runId ||
              (summary.runSessionId ?? null) !== (autoRunState.runSessionId ?? null) ||
              !sameAutoRunScope(summary.scope, autoRunState.scope)))
        ) {
          setAutoRunRetrospective(null);
          return;
        }
        setAutoRunRetrospective((previous) =>
          previous?.owner === owner && previous.summary === summary ? previous : { owner, summary }
        );
      })
      .catch((caught) => {
        if (current()) {
          if (autoRunRunId && missingAutoRunStateError(caught, autoRunRunId)) {
            setAutoRunRetrospective(null);
            setAutoRunState(null);
            return;
          }
          setAutoRunRetrospective(null);
          publishErrorIfCurrent(() =>
            setError(caught instanceof Error ? caught.message : String(caught))
          );
        }
      });
    return () => {
      cancelled = true;
    };
  });
  useEffect(() => loadHistory(historyOwner), [historyOwner]);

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
        !acceptsRunEvent(published.current, event.state, event.eventType)
      )
        return;
      const pending = localStart.current;
      if (pending?.isCurrent()) {
        const previous = pending.receivedRunEvent;
        if (
          previous &&
          previous.runId !== event.runId &&
          isResourceTerminalAutoRunPhase(previous.phase) &&
          isNonTerminalAutoRunPhase(event.phase) &&
          pendingScope.current === pending
        ) {
          pendingScope.current = null;
          setEndpointScopeRunPhase(null);
        }
        pending.receivedRunEvent = event.state;
        if (isResourceTerminalAutoRunPhase(event.state.phase)) {
          pending.terminalEvents ??= [];
          pending.terminalEvents.unshift(event.state);
        }
      }
      void applyAutoRunState(event.state, {
        refreshDerivedState: shouldRefreshGraphForAutoRunEvent(event)
      });
    });
  }, [applyAutoRunState, captureSelection, selectedCanvasId, selectedProject]);

  const selectedAutoRunScope = useCallback((): DesktopAutoRunScope | null => {
    if (autoRunScopeMode === "project") {
      return { kind: "project" };
    }
    if (autoRunScopeMode === "selectedTask" && selectedTaskPanelId) {
      return { kind: "task", taskId: selectedTaskPanelId };
    }
    if (!selectedBlock) {
      return null;
    }
    if (autoRunScopeMode === "selectedTask") {
      return { kind: "task", taskId: selectedBlock.taskId };
    }
    return { kind: "block", blockRef: selectedBlock.ref };
  }, [autoRunScopeMode, selectedBlock, selectedTaskPanelId]);

  const runtimeOperationsAllowed = collaborationRuntimeOperationsAllowed(runtimeAvailability);
  const runtimeStateUninitialized =
    canvasLocator?.kind === "workspace" && runtimeAvailability.kind === "state_uninitialized";
  const runtimeStartAllowed =
    collaborationRuntimeStartAllowed(runtimeAvailability) &&
    (!runtimeStateUninitialized || Boolean(startAutoRunScope));
  const runtimeResetAllowed =
    collaborationRuntimeResetAllowed(runtimeAvailability) &&
    (canvasLocator?.kind !== "workspace" || Boolean(resetWorkspaceRuntime));
  const runtimeUnavailableCode = collaborationRuntimeUnavailableCode(runtimeAvailability);
  const selectedRemoteRunPhase: RemoteRunLifecyclePhase | null = (() => {
    const runtime = selectedBlock?.remoteExecution ?? null;
    return runtime
      ? projectRemoteLifecyclePhase({ observation: null, runtime, canDispatch: false })
      : null;
  })();
  const startDisabledReason =
    runtimeAvailability.kind === "unavailable" && runtimeAvailability.reason === "host_offline"
      ? t("collaborationRuntimeHostOffline")
      : runtimeAvailability.kind === "unavailable" &&
          runtimeAvailability.reason === "content_out_of_sync"
        ? t("collaborationRuntimeContentOutOfSync")
        : runtimeAvailability.kind === "session_disconnected"
          ? t("peopleProjectSessionDisconnected")
          : t("collaborationRuntimeStatusUnavailable");
  const baseAutoRunNextAction = buildAutoRunNextActionDescriptor({
    labels: {
      copyManualCommand: t("copyManualCommand"),
      inspectRecord: t("inspectRecord"),
      retryRef: t("retryRef"),
      reviewStatus: t("reviewStatus"),
      resume: t("resume"),
      start: t("start"),
      wait: t("wait")
    },
    noCommandReason: t("manualCommandUnavailable"),
    noRecordReason: t("recordUnavailable"),
    noRefReason: t("retryRefUnavailable"),
    noRunReason: t("runUnavailable"),
    noScopeReason: t("selectBlockFirst"),
    retrospective: autoRunRetrospective,
    selectedScopeReady: Boolean(selectedAutoRunScope()),
    state: autoRunState
  });
  const availableAction =
    baseAutoRunNextAction &&
    !runtimeStartAllowed &&
    ["start", "resume", "retry_ref"].includes(baseAutoRunNextAction.command)
      ? {
          ...baseAutoRunNextAction,
          enabled: false,
          disabledReason: startDisabledReason
        }
      : baseAutoRunNextAction;
  const autoRunNextAction = availableAction && { ...availableAction, [actionOwner]: source };

  const unblockRetry = useCallback(
    async (ref: string, allowAlreadyReady = false) => {
      if (!bridge || !selectedProject) throw new Error(t("bridgeUnavailable"));
      const result = await bridge.unblockBlock(
        desktopCanvasReference(selectedProject, selectedCanvasId),
        ref,
        "Retry requested from Auto Run."
      );
      if (result?.kind === "already_ready" && !allowAlreadyReady) throw new Error(result.message);
    },
    [selectedCanvasId, selectedProject, t]
  );

  const canRetryBlockedRef = useCallback(
    (scope: DesktopAutoRunScope, ref: string) => {
      if (scope.kind === "block") return scope.blockRef === ref;
      if (!startAutoRunScope) return scope.kind === "project";
      const taskId = startAutoRunScope.blockTaskId?.(ref);
      return taskId !== undefined && (scope.kind === "project" || scope.taskId === taskId);
    },
    [startAutoRunScope]
  );

  const startLocalAutoRunWithScope = useCallback(
    async (
      scope: DesktopAutoRunScope,
      options?: { stepLimit?: number },
      pending?: PendingScope,
      retry: "implicit" | "explicit" | "already_unblocked" = "implicit"
    ) => {
      if (endpointScopeCancellation || stopRequest.current) return;
      if (!runtimeStartAllowed) {
        setError(runtimeUnavailableCode ?? "collaboration_runtime_unavailable");
        return null;
      }
      if (!bridge || !selectedProject) {
        return null;
      }
      const request = pending ?? captureSelection(retry === "explicit");
      if (!request.isCurrent() || pending?.cancelled) return null;
      if (pending) pending.local = true;
      const observation: PendingScope = pending ?? { ...request, local: true, cancelled: false };
      try {
        setMiniRunPanelOpen(true);
        if (autoRunState && ["running", "pausing"].includes(autoRunState.phase)) {
          return null;
        }
        if (retry === "explicit" && scope.kind === "block") {
          if (pending) pending.unblockingRetry = scope.blockRef;
          await unblockRetry(scope.blockRef);
          if (pending) pending.unblockingRetry = undefined;
        } else if (
          retry === "implicit" &&
          autoRunState?.phase === "blocked" &&
          autoRunState.currentRef &&
          request.matchesRun(autoRunState) &&
          canRetryBlockedRef(scope, autoRunState.currentRef)
        ) {
          const ref = autoRunState.currentRef;
          if (scope.kind === "block" || !startAutoRunScope) {
            await unblockRetry(ref, scope.kind !== "block");
          } else {
            const detail = await bridge.getBlockDetail(
              desktopCanvasReference(selectedProject, selectedCanvasId),
              ref
            );
            if (!request.isCurrent() || pending?.cancelled || !canRetryBlockedRef(scope, ref))
              return null;
            if (detail.ref !== ref || (scope.kind === "task" && detail.taskId !== scope.taskId))
              throw new Error("auto_run_scope_mismatch");
            if (detail.status === "blocked") await unblockRetry(ref, true);
          }
        }
        if (!request.isCurrent() || pending?.cancelled) return null;
        localStart.current = observation;
        const started = await bridge.startAutoRun(
          desktopCanvasReference(selectedProject, selectedCanvasId),
          scope,
          options?.stepLimit ?? 20,
          { tmuxEnabled: tmuxMonitoringEnabled }
        );
        if (pending?.cancelled) {
          if (
            !started.runId ||
            !started.statePath ||
            !started.eventLogPath ||
            !request.matchesRun(started) ||
            !sameAutoRunScope(scope, started.scope)
          )
            throw new Error("auto_run_scope_mismatch");
          await controlExistingAutoRun("stop", started, pending);
          return null;
        }
        if (!request.isCurrent()) return null;
        const latest = observation.receivedRunEvent;
        if (latest && sameAutoRunOwner(started, latest)) return latest;
        const terminal = terminalEvent(observation.terminalEvents, started);
        if (terminal) return terminal;
        if (localStart.current !== observation || (latest && latest.startedAt > started.startedAt))
          return started;
        await applyAutoRunState(started);
        return started;
      } catch (caught) {
        if (request.isCurrent())
          setError(caught instanceof Error ? caught.message : String(caught));
        return null;
      } finally {
        if (localStart.current === observation) localStart.current = null;
      }
    },
    [
      applyAutoRunState,
      captureSelection,
      controlExistingAutoRun,
      autoRunState,
      selectedCanvasId,
      selectedProject,
      endpointScopeCancellation,
      runtimeStartAllowed,
      runtimeUnavailableCode,
      setError,
      tmuxMonitoringEnabled,
      canRetryBlockedRef,
      startAutoRunScope,
      unblockRetry
    ]
  );

  const startAutoRunWithScope = useCallback(
    async (scope: DesktopAutoRunScope, retry = false) => {
      const selection = captureSelection();
      if (!selection.isCurrent()) return;
      const pending = pendingScope.current;
      const replacesRetry =
        !retry &&
        scope.kind === "block" &&
        pending?.isCurrent() &&
        !pending.cancelled &&
        pending.unblockingRetry &&
        pending.unblockingRetry !== scope.blockRef;
      if (scopeBusy() && !replacesRetry) {
        if (currentScopePhase.current === "running" || currentScopePhase.current === "preparing")
          setError("agent_endpoint_scope_run_already_active");
        return;
      }
      if (autoRunState && selection.matchesRun(autoRunState) && isActiveAutoRunState(autoRunState))
        return;
      if (!runtimeStartAllowed) {
        setError(runtimeUnavailableCode ?? "collaboration_runtime_unavailable");
        return;
      }
      if (startAutoRunScope) {
        const request = { ...captureSelection(true), local: false, cancelled: false };
        pendingScope.current = request;
        setEndpointScopeRunPhase("preparing");
        let lifecycleReported = false;
        const startLocal: LocalAutoRunScopeStarter = (localScope, options) =>
          startLocalAutoRunWithScope(
            localScope,
            options,
            lifecycleReported ? undefined : request,
            retry ? (lifecycleReported ? "already_unblocked" : "explicit") : "implicit"
          );
        try {
          await startAutoRunScope(scope, startLocal, {
            beforeRemoteRetry:
              retry && scope.kind === "block"
                ? async () => {
                    if (!request.isCurrent() || request.cancelled) return false;
                    await unblockRetry(scope.blockRef);
                    return request.isCurrent() && !request.cancelled;
                  }
                : undefined,
            onStarted: () => {
              if (!request.isCurrent()) return;
              lifecycleReported = true;
              setAutoRunState(null);
              setEndpointScopeRunPhase("preparing");
            },
            onCompleted: () => {
              if (!request.isCurrent()) return;
              lifecycleReported = true;
              setEndpointScopeRunPhase("completed");
            },
            onFailed: () => {
              if (!request.isCurrent()) return;
              lifecycleReported = true;
              setEndpointScopeRunPhase("failed");
            },
            onCancellationChanged: (state) => {
              if (!request.isCurrent()) return;
              lifecycleReported = true;
              setEndpointScopeRunPhase(state.phase === "failed" ? "cancel_failed" : "cancelling");
              setMiniRunPanelOpen(true);
            },
            onCancelled: () => {
              if (!request.isCurrent()) return;
              lifecycleReported = true;
              setEndpointScopeRunPhase(null);
            }
          });
          if (request.isCurrent() && !lifecycleReported) setEndpointScopeRunPhase(null);
        } catch (caught) {
          if (request.isCurrent()) {
            setEndpointScopeRunPhase("failed");
            throw caught;
          }
        } finally {
          if (pendingScope.current === request) pendingScope.current = null;
        }
        return;
      }
      await startLocalAutoRunWithScope(
        scope,
        undefined,
        undefined,
        retry ? "explicit" : "implicit"
      );
    },
    [
      autoRunState,
      scopeBusy,
      runtimeStartAllowed,
      runtimeUnavailableCode,
      setError,
      startAutoRunScope,
      captureSelection,
      startLocalAutoRunWithScope,
      unblockRetry,
      setAutoRunState
    ]
  );

  const handleAutoRunClick = useCallback(async () => {
    if (!runtimeStartAllowed) {
      setError(runtimeUnavailableCode ?? "collaboration_runtime_unavailable");
      return;
    }
    try {
      setMiniRunPanelOpen(true);
      if (!captureSelection().isCurrent() || scopeBusy()) return;
      if (
        !autoRunState ||
        ["completed", "blocked", "failed", "stopped"].includes(autoRunState.phase)
      ) {
        const scope = selectedAutoRunScope();
        if (!scope) {
          setError(t("selectBlockFirst"));
          return;
        }
        await startAutoRunWithScope(scope);
        return;
      }
      if (!bridge || !selectedProject) {
        setError(t("bridgeUnavailable"));
        return;
      }
      if (autoRunState.phase === "running") {
        await controlExistingAutoRun("pause", autoRunState);
        return;
      }
      if (autoRunState.phase === "paused" || autoRunState.phase === "pausing") {
        await controlExistingAutoRun("resume", autoRunState);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [
    controlExistingAutoRun,
    autoRunState,
    captureSelection,
    scopeBusy,
    runtimeStartAllowed,
    runtimeUnavailableCode,
    selectedAutoRunScope,
    selectedProject,
    setError,
    startAutoRunWithScope,
    t
  ]);

  const openRecordOrRevealPath = useCallback(
    async (action: AutoRunNextActionDescriptor) => {
      if (action.recordId && autoRunState?.canvasId) {
        await openRunWorkspace({
          projectRoot: autoRunState.projectRoot,
          canvasId: autoRunState.canvasId,
          recordId: action.recordId
        });
        return;
      }
      if (bridge && action.targetPath) {
        await bridge.revealPathInFinder(action.targetPath);
      }
    },
    [autoRunState, openRunWorkspace]
  );

  const handleAutoRunNextAction = useCallback(
    async (action: AutoRunNextActionDescriptor) => {
      if (
        source !== currentSource.current.source ||
        (actionOwner in action && action[actionOwner] !== source)
      )
        return;
      if (!action.enabled) {
        return;
      }
      if (["start", "resume", "retry_ref"].includes(action.command) && scopeBusy()) return;
      const request = captureSelection();
      if (!request.isCurrent()) return;
      try {
        if (action.command === "start") {
          const scope = selectedAutoRunScope();
          if (!scope) {
            setError(t("selectBlockFirst"));
            return;
          }
          await startAutoRunWithScope(scope);
          return;
        }
        if (!bridge || !selectedProject) {
          setError(t("bridgeUnavailable"));
          return;
        }
        if (action.command === "wait") {
          return;
        }
        if (action.command === "resume") {
          if (!autoRunState) {
            setError(t("runUnavailable"));
            return;
          }
          await controlExistingAutoRun("resume", autoRunState);
          return;
        }
        if (action.command === "copy_manual_command") {
          if (!action.manualCommand) {
            setError(t("manualCommandUnavailable"));
            return;
          }
          if (!navigator.clipboard) {
            setError(`${t("manualCommandUnavailable")}: ${action.manualCommand}`);
            return;
          }
          await navigator.clipboard.writeText(action.manualCommand);
          return;
        }
        if (action.command === "inspect_record" || action.command === "review_status") {
          await openRecordOrRevealPath(action);
          return;
        }
        if (action.command === "retry_ref") {
          if (!action.ref || (autoRunState && !request.matchesRun(autoRunState))) {
            setError(t("retryRefUnavailable"));
            return;
          }
          await startAutoRunWithScope({ kind: "block", blockRef: action.ref }, true);
        }
      } catch (caught) {
        if (request.isCurrent())
          setError(caught instanceof Error ? caught.message : String(caught));
      }
    },
    [
      captureSelection,
      controlExistingAutoRun,
      autoRunState,
      openRecordOrRevealPath,
      scopeBusy,
      source,
      selectedAutoRunScope,
      selectedProject,
      setError,
      startAutoRunWithScope,
      t
    ]
  );

  useEffect(() => {
    stopRequest.current = null;
    if (captureSelection().isCurrent()) setEndpointScopeRunPhase(null);
  }, [captureSelection]);

  const stopAutoRunClick = useCallback(async () => {
    const request = captureSelection();
    if (!request.isCurrent()) return;
    if (scopeBusy()) {
      if (stopRequest.current || endpointScopeCancellation?.phase === "recovering") return;
      const pending = pendingScope.current;
      if (pending?.isCurrent()) {
        pending.cancelled = true;
        if (pending.local) {
          setEndpointScopeRunPhase("cancelling");
          setMiniRunPanelOpen(true);
          return;
        }
      }
      if (!stopAutoRunScope) return;
      const owner = {};
      stopRequest.current = owner;
      setEndpointScopeRunPhase("cancelling");
      setMiniRunPanelOpen(true);
      try {
        await stopAutoRunScope();
      } catch (caught) {
        if (request.isCurrent()) {
          setEndpointScopeRunPhase("cancel_failed");
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      } finally {
        if (stopRequest.current === owner) stopRequest.current = null;
      }
      return;
    }
    if (!runtimeOperationsAllowed) {
      setError(runtimeUnavailableCode ?? "collaboration_runtime_unavailable");
      return;
    }
    if (!bridge || !autoRunState) {
      return;
    }
    try {
      await controlExistingAutoRun("stop", autoRunState);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [
    controlExistingAutoRun,
    autoRunState,
    scopeBusy,
    runtimeOperationsAllowed,
    runtimeUnavailableCode,
    setError,
    stopAutoRunScope,
    endpointScopeCancellation,
    captureSelection
  ]);

  const resetRuntimeStateClick = useCallback(async () => {
    if (!captureSelection().isCurrent()) return;
    const workspaceReset = canvasLocator?.kind === "workspace";
    if (!workspaceReset && !runtimeOperationsAllowed) {
      setError(runtimeUnavailableCode ?? "collaboration_runtime_unavailable");
      return;
    }
    if (workspaceReset ? !resetWorkspaceRuntime : !bridge || !selectedProject) {
      return;
    }
    if (isActiveAutoRunState(autoRunState) || scopeBusy()) {
      setError(t("stopAutoRunBeforeReset"));
      return;
    }
    if (!window.confirm(t("resetRuntimeStateConfirm"))) {
      return;
    }
    const request = captureSelection(true);
    if (!request.isCurrent()) return;
    try {
      setMiniRunPanelOpen(true);
      if (workspaceReset) {
        await resetWorkspaceRuntime?.();
      } else if (bridge && selectedProject) {
        await bridge.resetRuntimeState(desktopCanvasReference(selectedProject, selectedCanvasId), {
          force: true,
          reason: "Desktop reset requested."
        });
      }
      if (!request.isCurrent()) return;
      setAutoRunState(null);
      setEndpointScopeRunPhase(null);
      setAutoRunRetrospective(null);
      if (!workspaceReset) {
        await onAutoRunDerivedStateRefresh?.();
      }
    } catch (caught) {
      if (request.isCurrent()) setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [
    captureSelection,
    autoRunState,
    canvasLocator,
    scopeBusy,
    onAutoRunDerivedStateRefresh,
    selectedCanvasId,
    selectedProject,
    runtimeOperationsAllowed,
    runtimeUnavailableCode,
    resetWorkspaceRuntime,
    setAutoRunState,
    setError,
    t
  ]);

  const startAutoRunControlDrag = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      const control = event.currentTarget.closest("[data-auto-run-control]");
      const surface = event.currentTarget.closest("[data-graph-surface]");
      if (!(control instanceof HTMLElement) || !(surface instanceof HTMLElement)) {
        return;
      }
      const controlBounds = control.getBoundingClientRect();
      const surfaceBounds = surface.getBoundingClientRect();
      const inset = floatingControlInset;
      const drag = {
        pointerId: event.pointerId,
        offsetX: event.clientX - controlBounds.left,
        offsetY: event.clientY - controlBounds.top,
        containerLeft: surfaceBounds.left,
        containerTop: surfaceBounds.top,
        minLeft: inset,
        minTop: inset,
        maxLeft: Math.max(inset, surfaceBounds.width - controlBounds.width - inset),
        maxTop: Math.max(inset, surfaceBounds.height - controlBounds.height - inset)
      };
      event.currentTarget.setPointerCapture(event.pointerId);
      setAutoRunControlDrag(drag);
      if (autoRunControlPosition) {
        setAutoRunControlPosition(clampControlPosition(autoRunControlPosition, drag));
      }
    },
    [autoRunControlPosition]
  );

  const commitAutoRunControlPosition = useCallback(
    (nextPosition: FloatingControlPosition) => {
      setAutoRunControlPosition(nextPosition);
      onPositionCommit?.(nextPosition);
    },
    [onPositionCommit]
  );

  const commitCurrentAutoRunControlPosition = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      if (!autoRunControlDrag || event.pointerId !== autoRunControlDrag.pointerId) {
        return;
      }
      commitAutoRunControlPosition(positionFromPointer(event, autoRunControlDrag));
    },
    [autoRunControlDrag, commitAutoRunControlPosition]
  );

  const moveAutoRunControl = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      if (!autoRunControlDrag || event.pointerId !== autoRunControlDrag.pointerId) {
        return;
      }
      setAutoRunControlPosition(positionFromPointer(event, autoRunControlDrag));
    },
    [autoRunControlDrag]
  );

  const stopAutoRunControlDrag = useCallback(
    (event: React.PointerEvent<HTMLButtonElement>) => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      commitCurrentAutoRunControlPosition(event);
      setAutoRunControlDrag(null);
    },
    [commitCurrentAutoRunControlPosition]
  );

  const measuredAutoRunControlPosition =
    autoRunControlPosition && autoRunControlViewport
      ? clampMeasuredControlPosition(autoRunControlPosition, autoRunControlViewport)
      : null;
  const autoRunControlStyle: React.CSSProperties = measuredAutoRunControlPosition
    ? {
        left: `${measuredAutoRunControlPosition.left}px`,
        top: `${measuredAutoRunControlPosition.top}px`
      }
    : autoRunControlPosition
      ? {
          left: `clamp(${floatingControlInset}px, ${autoRunControlPosition.left}px, calc(100% - ${floatingControlInset}px))`,
          top: `clamp(${floatingControlInset}px, ${autoRunControlPosition.top}px, calc(100% - ${floatingControlInset}px))`
        }
      : { right: 20, bottom: 20 };

  return {
    autoRunControlRef,
    autoRunControlStyle,
    autoRunNextAction,
    autoRunRetrospective,
    autoRunScopeMode,
    autoRunState,
    endpointScopeRunPhase,
    endpointScopeCancellation,
    selectedRemoteRunPhase,
    handleAutoRunClick,
    handleAutoRunNextAction,
    miniRunPanelOpen,
    moveAutoRunControl,
    setAutoRunScopeMode,
    setAutoRunState,
    setMiniRunPanelOpen,
    resetRuntimeStateClick,
    runtimeOperationsAllowed: runtimeStartAllowed,
    runtimeResetAllowed,
    startAutoRunWithScope,
    startAutoRunControlDrag,
    stopAutoRunClick,
    stopAutoRunControlDrag
  };
}
