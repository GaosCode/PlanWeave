import type { EndpointScopeCancellationState } from "../hooks/useWorkspaceAgentEndpointRun";
import { useCallback, useMemo, useState } from "react";
import type {
  DesktopAutoRunState,
  DesktopBlockDetail,
  DesktopCanvasReference,
  DesktopLayout,
  DesktopPackageFileChangeEvent,
  DesktopPackageFileSyncResult,
  DesktopProjectSummary,
  ValidationIssue
} from "@planweave-ai/runtime";
import { desktopWatchScopeKey } from "../desktopWatchRegistration";
import { bridge, desktopCanvasReference } from "../bridge";
import type { createTranslator } from "../i18n";
import type { FloatingControlPosition } from "../types";
import { useAutoRunControl } from "../hooks/useAutoRunControl";
import type { WorkspaceAgentEndpointScopeStarter } from "../hooks/useWorkspaceAgentEndpointRun";
import type { ApplyDesktopProjectSnapshotOptions } from "../hooks/useDesktopProjectSnapshot";
import { usePackageFileSync, type PackageFileSyncCompletion } from "../hooks/usePackageFileSync";
import type { WorkspaceTabsAutoRunProps, WorkspaceTabsFileSyncProps } from "../views/WorkspaceTabs";
import type { CollaborationRuntimeAvailabilityView } from "../collaboration/runtimeAvailabilityView";
import type { CanvasLocator } from "../../shared/canvasLocator";
import type { CaptureDesktopErrorClear } from "../hooks/useDesktopErrorState";

export type AutoRunController = WorkspaceTabsAutoRunProps & {
  startAutoRunWithScope: ReturnType<typeof useAutoRunControl>["startAutoRunWithScope"];
};
export type FileSyncController = WorkspaceTabsFileSyncProps & {
  fileSyncDiagnostics: string[];
  lastFileChange: DesktopPackageFileChangeEvent | null;
};

export function createAutoRunController(props: AutoRunController): AutoRunController {
  return props;
}

export function createFileSyncController(props: FileSyncController): FileSyncController {
  return props;
}

export function useAutoRunController({
  autoRunCoordinator,
  autoRunState,
  captureErrorClear,
  openRunWorkspace,
  onAutoRunDerivedStateRefresh,
  onPositionCommit,
  position,
  selectedBlock,
  selectedCanvasId,
  selectedProject,
  selectedTaskPanelId,
  setAutoRunState,
  setError,
  t,
  tmuxMonitoringEnabled,
  startAutoRunScope,
  stopAutoRunScope,
  endpointScopeCancellation,
  runtimeAvailability,
  canvasLocator,
  resetWorkspaceRuntime
}: {
  autoRunCoordinator?: import("../run/autoRunCoordinator").AutoRunCoordinator;
  autoRunState: DesktopAutoRunState | null;
  captureErrorClear: CaptureDesktopErrorClear;
  openRunWorkspace: (locator: {
    projectRoot: string;
    canvasId: string;
    recordId: string;
  }) => Promise<void>;
  onAutoRunDerivedStateRefresh: () => Promise<void>;
  onPositionCommit: (position: FloatingControlPosition) => void;
  position: FloatingControlPosition | null;
  selectedBlock: DesktopBlockDetail | null;
  selectedCanvasId: string | null;
  selectedProject: DesktopProjectSummary | null;
  selectedTaskPanelId: string | null;
  setAutoRunState: (state: DesktopAutoRunState | null) => void;
  setError: (message: string | null) => void;
  t: ReturnType<typeof createTranslator>;
  tmuxMonitoringEnabled: boolean;
  startAutoRunScope?: WorkspaceAgentEndpointScopeStarter;
  stopAutoRunScope?: () => Promise<void>;
  endpointScopeCancellation?: EndpointScopeCancellationState | null;
  runtimeAvailability: CollaborationRuntimeAvailabilityView;
  canvasLocator?: CanvasLocator | null;
  resetWorkspaceRuntime?: () => Promise<void>;
}): AutoRunController {
  const {
    autoRunControlRef,
    autoRunControlStyle,
    autoRunNextAction,
    autoRunRetrospective,
    autoRunScopeMode,
    autoRunState: currentAutoRunState,
    endpointScopeRunPhase,
    selectedRemoteRunPhase,
    handleAutoRunClick,
    handleAutoRunNextAction,
    miniRunPanelOpen,
    moveAutoRunControl,
    resetRuntimeStateClick,
    runtimeOperationsAllowed,
    runtimeResetAllowed,
    setAutoRunScopeMode,
    setMiniRunPanelOpen,
    startAutoRunControlDrag,
    startAutoRunWithScope,
    stopAutoRunClick,
    stopAutoRunControlDrag
  } = useAutoRunControl({
    autoRunCoordinator,
    autoRunState,
    captureErrorClear,
    onAutoRunDerivedStateRefresh,
    selectedCanvasId,
    selectedBlock,
    selectedProject,
    selectedTaskPanelId,
    openRunWorkspace,
    setAutoRunState,
    setError,
    t,
    tmuxMonitoringEnabled,
    position,
    onPositionCommit,
    startAutoRunScope,
    stopAutoRunScope,
    endpointScopeCancellation,
    runtimeAvailability,
    canvasLocator,
    resetWorkspaceRuntime
  });

  return useMemo(
    () =>
      createAutoRunController({
        autoRunControlRef,
        autoRunControlStyle,
        autoRunNextAction,
        autoRunRetrospective,
        autoRunScopeMode,
        autoRunState: currentAutoRunState,
        endpointScopeRunPhase,
        endpointScopeCancellation,
        selectedRemoteRunPhase,
        handleAutoRunClick,
        handleAutoRunNextAction,
        miniRunPanelOpen,
        moveAutoRunControl,
        resetRuntimeStateClick,
        runtimeOperationsAllowed,
        runtimeResetAllowed,
        setAutoRunScopeMode,
        setMiniRunPanelOpen,
        startAutoRunControlDrag,
        startAutoRunWithScope,
        stopAutoRunClick,
        stopAutoRunControlDrag
      }),
    [
      autoRunControlRef,
      autoRunControlStyle,
      autoRunNextAction,
      autoRunRetrospective,
      autoRunScopeMode,
      currentAutoRunState,
      endpointScopeRunPhase,
      endpointScopeCancellation,
      selectedRemoteRunPhase,
      handleAutoRunClick,
      handleAutoRunNextAction,
      miniRunPanelOpen,
      moveAutoRunControl,
      resetRuntimeStateClick,
      runtimeOperationsAllowed,
      runtimeResetAllowed,
      setAutoRunScopeMode,
      setMiniRunPanelOpen,
      startAutoRunControlDrag,
      startAutoRunWithScope,
      stopAutoRunClick,
      stopAutoRunControlDrag
    ]
  );
}

export function useFileSyncController({
  captureErrorClear,
  layout,
  onFileSyncComplete,
  planweaveHome,
  projectDiagnostics,
  refreshProjectDerivedState,
  reloadCurrentCanvas,
  selectedCanvasId,
  selectedProject,
  setError,
  t
}: {
  captureErrorClear?: CaptureDesktopErrorClear;
  layout?: DesktopLayout | null;
  onFileSyncComplete?: PackageFileSyncCompletion;
  planweaveHome?: string;
  projectDiagnostics: ValidationIssue[];
  refreshProjectDerivedState: (options?: ApplyDesktopProjectSnapshotOptions) => Promise<void>;
  reloadCurrentCanvas: (reportError?: (message: string) => void) => Promise<void>;
  selectedCanvasId: string | null;
  selectedProject: DesktopProjectSummary | null;
  setError: (message: string | null) => void;
  t: ReturnType<typeof createTranslator>;
}): FileSyncController {
  const scopeKey = desktopWatchScopeKey(planweaveHome, selectedProject, selectedCanvasId);
  const [lastChange, setLastChange] = useState<{
    scopeKey: string;
    event: DesktopPackageFileChangeEvent | null;
  } | null>(null);
  const setLastFileChange = useCallback(
    (event: DesktopPackageFileChangeEvent | null) => setLastChange({ scopeKey, event }),
    [scopeKey]
  );
  const lastFileChange = lastChange?.scopeKey === scopeKey ? lastChange.event : null;
  const [diagnosticsSnapshot, setDiagnosticsSnapshot] = useState<{
    scopeKey: string;
    diagnostics: string[];
  } | null>(null);
  const [resultSnapshot, setResultSnapshot] = useState<{
    scopeKey: string;
    result: DesktopPackageFileSyncResult | null;
  } | null>(null);
  const setFileSyncDiagnostics = useCallback(
    (diagnostics: string[]) => {
      setDiagnosticsSnapshot({ scopeKey, diagnostics });
    },
    [scopeKey]
  );
  const setFileSyncResult = useCallback(
    (result: DesktopPackageFileSyncResult | null) => {
      setResultSnapshot({ scopeKey, result });
    },
    [scopeKey]
  );
  const fileSyncDiagnostics =
    diagnosticsSnapshot?.scopeKey === scopeKey ? diagnosticsSnapshot.diagnostics : [];
  const fileSyncResult = resultSnapshot?.scopeKey === scopeKey ? resultSnapshot.result : null;
  const { refreshPackageFiles } = usePackageFileSync({
    captureErrorClear,
    onFileSyncComplete,
    planweaveHome,
    refreshProjectDerivedState,
    reloadCurrentCanvas,
    selectedCanvasId,
    selectedProject,
    setError,
    setFileSyncDiagnostics,
    setFileSyncResult,
    setLastFileChange
  });

  return useMemo(
    () =>
      createFileSyncController({
        applyCanvasLaneLayout: async (ref: DesktopCanvasReference) => {
          if (!bridge) {
            throw new Error(t("bridgeUnavailable"));
          }
          if (
            !selectedProject ||
            ref.projectRoot !== selectedProject.rootPath ||
            ref.canvasId !== selectedCanvasId
          )
            throw new Error("Project selection changed.");
          if (!layout) throw new Error("Reload the canvas before changing its layout.");
          await bridge.applyCanvasLaneLayout(
            desktopCanvasReference(selectedProject, ref.canvasId),
            { base: layout, full: true }
          );
        },
        copyText: async (text: string) => {
          if (!navigator.clipboard?.writeText) {
            throw new Error(t("manualCommandUnavailable"));
          }
          await navigator.clipboard.writeText(text);
        },
        fileSyncDiagnostics,
        fileSyncResult,
        lastFileChange,
        projectDiagnostics,
        refreshPackageFiles,
        refreshProjectDerivedState: async () => refreshProjectDerivedState({ includeLayout: true }),
        setError
      }),
    [
      selectedProject,
      selectedCanvasId,
      layout,
      fileSyncDiagnostics,
      fileSyncResult,
      lastFileChange,
      projectDiagnostics,
      refreshPackageFiles,
      refreshProjectDerivedState,
      setError,
      t
    ]
  );
}
