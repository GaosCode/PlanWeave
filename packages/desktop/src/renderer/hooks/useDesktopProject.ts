import { useCallback, useLayoutEffect, useRef, useState, type SetStateAction } from "react";
import type {
  DesktopGraphViewModel,
  DesktopLayout,
  DesktopProjectExecutionPlan,
  DesktopProjectSummary,
  DesktopRuntimeRefreshSnapshot,
  DesktopStatistics,
  DesktopTodoGroups,
  PendingImportTransaction,
  ProjectPromptPolicy,
  ValidationIssue
} from "@planweave-ai/runtime";
import { bridge, desktopCanvasReference } from "../bridge";
import type { createTranslator } from "../i18n";
import type { DesktopSettingsUpdate } from "../types";
import {
  captureDesktopErrorPublisher,
  type CaptureDesktopErrorClear
} from "./useDesktopErrorState";
import { useDesktopImportRecovery } from "./useDesktopImportRecovery";
import { sameProjectInstance } from "@planweave-ai/runtime/browser";
import { useDesktopProjectLoader } from "./useDesktopProjectLoader";
import {
  recoverManagedProjectSelection,
  useDesktopProjectRenamePublication,
  type ManagedRenameSelectionRecovery
} from "./useDesktopRenameActions";
import { useProjectPinSettings, type DesktopProjectPinSettings } from "./useProjectPinSettings";
import {
  useDesktopProjectSnapshot,
  type DesktopSelectionReceipt
} from "./useDesktopProjectSnapshot";
import { controlState } from "../run/autoRunVerification";
import type { AutoRunCoordinator } from "../run/autoRunCoordinator";
import { useDesktopRuntimeSubscriptions } from "./useDesktopRuntimeSubscriptions";

export { resolveProjectCanvasId } from "./projectActiveCanvas";

export type PendingCanvasWrite = { isCurrent: () => boolean; result: Promise<string> };

export type UseDesktopProjectArgs = {
  captureErrorClear?: CaptureDesktopErrorClear;
  planweaveHome: string;
  autoSelectInitialProject?: boolean;
  initialProjectPath?: string;
  setError: (message: string | null) => void;
  settingsHydrated?: boolean;
  pinSettings?: DesktopProjectPinSettings;
  t: ReturnType<typeof createTranslator>;
  updateSettings: (update: DesktopSettingsUpdate) => void;
};

export function useDesktopProject({
  captureErrorClear,
  planweaveHome,
  autoSelectInitialProject = true,
  initialProjectPath = "",
  setError,
  settingsHydrated = true,
  pinSettings,
  t,
  updateSettings
}: UseDesktopProjectArgs) {
  const previousHome = useRef(planweaveHome);
  const retiringHome = previousHome.current !== planweaveHome;
  const [projects, setProjects] = useState<DesktopProjectSummary[]>([]);
  const [projectLoading, setProjectLoading] = useState(Boolean(bridge));
  const selectionLoading = useRef<DesktopSelectionReceipt | null>(null);
  const isSelectionLoading = useCallback(() => selectionLoading.current?.isCurrent() === true, []);
  const pendingCanvasWrites = useRef(new Map<string, Set<PendingCanvasWrite>>());
  const getPendingCanvasWrites = useCallback(
    (workspaceRoot: string) => Array.from(pendingCanvasWrites.current.get(workspaceRoot) ?? []),
    []
  );
  const trackCanvasWrite = useCallback((workspaceRoot: string, write: PendingCanvasWrite) => {
    const writes = pendingCanvasWrites.current.get(workspaceRoot) ?? new Set<PendingCanvasWrite>();
    writes.add(write);
    pendingCanvasWrites.current.set(workspaceRoot, writes);
    return () => {
      writes.delete(write);
      if (writes.size === 0) pendingCanvasWrites.current.delete(workspaceRoot);
    };
  }, []);
  const [projectState, setSelectedProjectState] = useState<DesktopProjectSummary | null>(null);
  const selectedProject = retiringHome ? null : projectState;
  const selectedProjectRef = useRef(selectedProject);
  useLayoutEffect(() => {
    selectedProjectRef.current = selectedProject;
  }, [selectedProject]);
  const [canvasState, setSelectedCanvasIdState] = useState<string | null>(null);
  const selectedCanvasId = retiringHome ? null : canvasState;
  const [expandedProjectId, setExpandedProjectId] = useState<string | null>(null);
  const [{ graph, graphReadSequence }, setGraphPublication] = useState<{
    graph: DesktopGraphViewModel | null;
    graphReadSequence: number;
  }>({ graph: null, graphReadSequence: 0 });
  const setGraph = useCallback((nextGraph: DesktopGraphViewModel | null, readSequence: number) => {
    setGraphPublication({ graph: nextGraph, graphReadSequence: readSequence });
  }, []);
  const [layout, setLayout] = useState<DesktopLayout | null>(null);
  const [todoGroups, setTodoGroups] = useState<DesktopTodoGroups | null>(null);
  const [executionPlan, setExecutionPlan] = useState<DesktopProjectExecutionPlan | null>(null);
  const [statistics, setStatistics] = useState<DesktopStatistics | null>(null);
  const [projectDiagnostics, setProjectDiagnostics] = useState<ValidationIssue[]>([]);
  const [graphDiagnostics, setGraphDiagnostics] = useState<ValidationIssue[]>([]);
  const [runtimeDiagnostics, setRuntimeDiagnostics] = useState<ValidationIssue[]>([]);
  const [runtimeRefreshSnapshot, setRuntimeRefreshSnapshot] =
    useState<DesktopRuntimeRefreshSnapshot | null>(null);
  const [projectPromptMarkdown, setPromptMarkdown] = useState<string | null>(null);
  const [replacementWorkspace, setReplacementWorkspace] = useState(false);
  const awaitingReplacementPrompt = replacementWorkspace && projectPromptMarkdown === null;
  const promptPublication = useRef(0);
  const setProjectPromptMarkdown = useCallback((value: string | null, missing = false) => {
    promptPublication.current += 1;
    setPromptMarkdown(missing ? "" : value);
  }, []);
  const [projectPromptPolicy, setProjectPromptPolicy] = useState<ProjectPromptPolicy | null>(null);
  const [pendingImportRecoveries, setPendingImportRecoveries] = useState<
    PendingImportTransaction[]
  >([]);

  const {
    beginProjectRequest,
    isRenderedSelectionCurrent,
    beginSnapshotRequest,
    beginProjectNavigation,
    beginProjectOpen: beginSnapshotOpen,
    captureProjectNavigation,
    getPendingProjectOpen,
    beginSelectionIntent,
    captureProjectSelection,
    selectCanvas,
    reportProjectReadErrors,
    applyDesktopProjectSnapshot,
    applyDesktopGraph,
    publishProjectPrompt,
    applyRuntimeRefreshSnapshot,
    clearProjectState,
    currentCanvasRef,
    refreshDesktopGraphDiagnostics
  } = useDesktopProjectSnapshot({
    captureErrorClear,
    planweaveHome,
    selectedCanvasId,
    selectedProject,
    setExecutionPlan,
    setGraph,
    setGraphDiagnostics,
    setLayout,
    setPendingImportRecoveries,
    setProjectDiagnostics,
    setProjectPromptMarkdown,
    setProjectPromptPolicy,
    setRuntimeDiagnostics,
    setRuntimeRefreshSnapshot,
    setStatistics,
    setTodoGroups
  });

  const getSelectedProject = useCallback(() => {
    const current = selectedProjectRef.current;
    const owner = currentCanvasRef.current.selection.project;
    return owner && current && sameProjectInstance(current, owner) ? current : null;
  }, [currentCanvasRef]);
  const {
    orderedProjects,
    pinnedProjectIds,
    publishProjectPinCatalog,
    setProjectPinned,
    waitForProjectPinSave
  } = useProjectPinSettings({ home: planweaveHome, projects, pinSettings, setError });
  const {
    catalogPublication,
    catalogReadPublication,
    captureRenameCatalog,
    publishProjectCatalog,
    getRenameRecovery,
    captureProjectRenamePublication,
    resetRenamePublication
  } = useDesktopProjectRenamePublication({
    setProjects,
    setSelectedProjectState,
    getSelectedProject,
    captureProjectSelection,
    publishProjectPinCatalog,
    waitForProjectPinSave
  });
  const beginProjectOpen = useCallback(() => {
    const navigation = beginSnapshotOpen();
    const catalog = catalogReadPublication.current;
    const accept = (cached: DesktopProjectSummary, confirmed: DesktopProjectSummary) => {
      if (!navigation.isCurrent()) return false;
      const latest = catalogReadPublication.current;
      const matches = latest.projects.filter((item) => item.projectId === cached.projectId);
      if (
        matches.length > 1 ||
        (catalog !== latest && (!matches[0] || !sameProjectInstance(matches[0], confirmed)))
      )
        throw new Error("The project registration changed. Refresh projects and try again.");
      if (!sameProjectInstance(cached, confirmed)) catalogPublication.current += 1;
      setProjects((items) =>
        items.map((item) => (sameProjectInstance(item, cached) ? confirmed : item))
      );
      return true;
    };
    return { ...navigation, accept };
  }, [beginSnapshotOpen, catalogPublication, catalogReadPublication]);
  const adoptProject = useCallback(
    (next: DesktopProjectSummary | null) => {
      const previous = selectedProjectRef.current;
      const changed = !previous || !next || !sameProjectInstance(previous, next);
      if (changed) {
        setReplacementWorkspace(
          Boolean(
            previous && next && previous.kind === next.kind && previous.rootPath === next.rootPath
          )
        );
        clearProjectState();
        selectionLoading.current = null;
        setProjectLoading(false);
      }
      selectedProjectRef.current = next;
      setSelectedProjectState(next);
      return changed;
    },
    [clearProjectState]
  );
  const setSelectedProject = useCallback(
    (value: DesktopProjectSummary | null) => {
      adoptProject(value);
      selectCanvas(value, currentCanvasRef.current.canvasId);
    },
    [adoptProject, currentCanvasRef, selectCanvas]
  );
  const setSelectedCanvasId = useCallback(
    (value: SetStateAction<string | null>) => {
      const canvasId =
        typeof value === "function" ? value(currentCanvasRef.current.canvasId) : value;
      if (currentCanvasRef.current.canvasId !== canvasId) {
        clearProjectState();
        selectionLoading.current = null;
        setProjectLoading(false);
      }
      selectCanvas(currentCanvasRef.current.selection.project, canvasId);
      setSelectedCanvasIdState(canvasId);
    },
    [clearProjectState, currentCanvasRef, selectCanvas]
  );

  const clearProjectSelection = useCallback(() => {
    selectCanvas(null, null, false, true);
    adoptProject(null);
    setSelectedCanvasIdState(null);
    setExpandedProjectId(null);
  }, [adoptProject, selectCanvas]);

  const beginProjectSelection = useCallback(
    (
      project: DesktopProjectSummary,
      canvasId: string | null,
      preserveError = false,
      preserveNavigation = false
    ) => {
      const previous = currentCanvasRef.current;
      const changed = adoptProject(project);
      if (!changed && (previous.canvasId !== canvasId || (canvasId === null && previous.hasGraph)))
        clearProjectState();
      const receipt = beginSelectionIntent(project, canvasId, preserveNavigation);
      setSelectedCanvasIdState(canvasId);
      setExpandedProjectId(project.projectId);
      selectionLoading.current = receipt;
      setProjectLoading(true);
      if (!preserveError) setError(null);
      return {
        ...receipt,
        finishLoading: () => {
          if (!receipt.isCurrent()) return;
          selectionLoading.current = null;
          setProjectLoading(false);
        }
      };
    },
    [adoptProject, beginSelectionIntent, clearProjectState, currentCanvasRef, setError]
  );
  const acceptEmptyProject = useCallback(
    (project: DesktopProjectSummary) => {
      const previous = currentCanvasRef.current;
      if (
        selectedProjectRef.current &&
        sameProjectInstance(selectedProjectRef.current, project) &&
        previous.canvasId === null &&
        !previous.hasGraph &&
        project.activeCanvasId === null &&
        project.taskCanvases.length === 0
      )
        return;
      const emptyProject = { ...project, activeCanvasId: null, taskCanvases: [] };
      beginProjectSelection(emptyProject, null, true, true).finishLoading();
      setProjects((items) =>
        items.map((item) =>
          sameProjectInstance(item, project)
            ? { ...item, activeCanvasId: null, taskCanvases: [] }
            : item
        )
      );
    },
    [beginProjectSelection, currentCanvasRef]
  );
  useLayoutEffect(() => {
    if (previousHome.current === planweaveHome) return;
    previousHome.current = planweaveHome;
    resetRenamePublication();
    setProjects([]);
    clearProjectSelection();
    setProjectLoading(Boolean(bridge));
  }, [clearProjectSelection, planweaveHome, resetRenamePublication]);

  const {
    clearInvalidRenameSelection,
    projectRefreshing,
    promptReadPending,
    promptIsWatched,
    handleOpenProject,
    loadProject,
    refreshGraph,
    refreshGraphAndLayout,
    refreshProjectDerivedState,
    refreshProjects,
    refreshProjectSummary,
    removeProject,
    updateProjectPrompt,
    updateProjectPromptPolicy
  } = useDesktopProjectLoader({
    planweaveHome,
    catalogPublication,
    captureRenameCatalog,
    publishProjectCatalog,
    promptPublication,
    beginProjectSelection,
    beginProjectNavigation,
    captureErrorClear,
    captureProjectNavigation,
    captureProjectSelection,
    beginProjectRequest,
    isRenderedSelectionCurrent,
    beginSnapshotRequest,
    autoSelectInitialProject,
    reportProjectReadErrors,
    applyDesktopProjectSnapshot,
    clearProjectSelection,
    currentCanvasRef,
    getRenameRecovery,
    getPendingCanvasWrites,
    getPendingProjectOpen,
    initialProjectPath,
    isSelectionLoading,
    refreshDesktopGraphDiagnostics,
    selectedCanvasId,
    selectedProject,
    setError,
    setExpandedProjectId,
    setGraph: applyDesktopGraph,
    setGraphDiagnostics,
    setProjectLoading,
    setProjectPromptMarkdown: publishProjectPrompt,
    setProjectPromptPolicy,
    setProjects,
    setSelectedCanvasId,
    setSelectedProject,
    settingsHydrated,
    t,
    updateSettings
  });

  const recoverRenamedProjectSelection = useCallback(
    (
      original: DesktopProjectSummary,
      recovery: ManagedRenameSelectionRecovery,
      reportError: (message: string) => void
    ) =>
      recoverManagedProjectSelection({
        original,
        recovery,
        captureRenameCatalog,
        catalogReadPublication,
        getSelectedProject,
        getPendingProjectOpen,
        captureProjectNavigation,
        captureProjectSelection,
        clearSelection: clearInvalidRenameSelection,
        load: (project, canvasId) => {
          if (project.rootPath === original.rootPath) clearProjectState();
          const activation = beginProjectSelection(project, canvasId, true, true);
          return loadProject(project, canvasId, activation, {
            afterProjectRename: true,
            reportError
          });
        },
        reportError
      }),
    [
      beginProjectSelection,
      captureProjectNavigation,
      captureProjectSelection,
      catalogReadPublication,
      clearInvalidRenameSelection,
      clearProjectState,
      getPendingProjectOpen,
      getSelectedProject,
      captureRenameCatalog,
      loadProject
    ]
  );

  type CaptureSummary = AutoRunCoordinator["captureSummaryRead"];
  const runtimeSummaryReader = useRef<CaptureSummary | null>(null);
  const runtimeAutoRunOwner = useRef<ReturnType<CaptureSummary>>(() => false);
  const bindRuntimeSummaryReader = useCallback((capture: CaptureSummary) => {
    runtimeSummaryReader.current = capture;
    return () => {
      if (runtimeSummaryReader.current === capture) {
        runtimeSummaryReader.current = null;
        runtimeAutoRunOwner.current = () => false;
      }
    };
  }, []);
  const isRuntimeAutoRunCurrent = useCallback<ReturnType<CaptureSummary>>(
    (state) => runtimeAutoRunOwner.current(state),
    []
  );

  const refreshRuntimeState = useCallback(async () => {
    if (!bridge || !selectedProject || selectedCanvasId === null || !isRenderedSelectionCurrent()) {
      return;
    }
    const canvasRef = desktopCanvasReference(selectedProject, selectedCanvasId);
    const reportError = captureDesktopErrorPublisher(captureErrorClear, setError);
    const request = beginProjectRequest(canvasRef, "runtime");
    const capture = runtimeSummaryReader.current;
    const current = () =>
      capture === runtimeSummaryReader.current && request.isCurrent() && request.isAutoRunCurrent();
    if (!current()) return;
    const accepts: ReturnType<CaptureSummary> = capture?.(current) ?? current;
    try {
      const snapshot = await bridge.getDesktopRuntimeRefresh(canvasRef);
      const owner = controlState(snapshot.latestAutoRun, snapshot.controlOwner);
      if (!accepts(owner)) return;
      runtimeAutoRunOwner.current = accepts;
      const graphCurrent = !accepts() && capture ? capture(current) : accepts;
      const errors = applyRuntimeRefreshSnapshot(snapshot);
      await refreshDesktopGraphDiagnostics(
        canvasRef,
        () => graphCurrent() && request.isGraphCurrent()
      );
      if (graphCurrent() && errors.length > 0) reportError(errors.join("\n"));
    } catch (caught) {
      if (accepts()) throw caught;
    }
  }, [
    applyRuntimeRefreshSnapshot,
    captureErrorClear,
    isRenderedSelectionCurrent,
    beginProjectRequest,
    refreshDesktopGraphDiagnostics,
    selectedCanvasId,
    selectedProject,
    setError
  ]);

  const rollbackPendingImportRecovery = useDesktopImportRecovery({
    captureProjectSelection,
    refreshProjects,
    refreshProjectDerivedState,
    selectedProject,
    setError
  });

  useDesktopRuntimeSubscriptions({
    captureErrorClear,
    currentCanvasRef,
    planweaveHome,
    captureProjectSelection,
    graph,
    refreshGraph,
    refreshRuntimeState,
    selectedCanvasId,
    selectedProject,
    setError
  });

  const promptSelection = captureProjectSelection();
  const state = {
    captureErrorClear,
    isRenderedSelectionCurrent,
    acceptEmptyProject,
    awaitingReplacementPrompt,
    beginProjectNavigation,
    beginProjectOpen,
    captureProjectNavigation,
    captureProjectRenamePublication,
    orderedProjects,
    pinnedProjectIds,
    setProjectPinned,
    beginProjectSelection,
    captureProjectSelection,
    beginProjectRequest,
    bindRuntimeSummaryReader,
    isRuntimeAutoRunCurrent,
    expandedProjectId,
    executionPlan,
    graph,
    graphDiagnostics,
    graphReadSequence,
    getPendingCanvasWrites,
    handleOpenProject,
    layout,
    loadProject,
    pendingImportRecoveries,
    projectLoading,
    projects,
    projectDiagnostics,
    projectPromptSaveReady: Boolean(
      promptIsWatched && graph && !projectLoading && projectPromptMarkdown !== null
    ),
    projectPromptMarkdown:
      projectPromptMarkdown === null &&
      ((selectedProject !== null && projectLoading) || promptReadPending)
        ? undefined
        : projectPromptMarkdown,
    projectPromptPolicy,
    projectRefreshing,
    recoverRenamedProjectSelection,
    refreshProjects,
    refreshProjectSummary,
    refreshGraph,
    refreshGraphAndLayout,
    refreshProjectDerivedState,
    refreshRuntimeState,
    rollbackPendingImportRecovery,
    runtimeDiagnostics,
    runtimeRefreshSnapshot,
    removeProject,
    selectedCanvasId,
    selectedProject,
    setSelectedCanvasId,
    setSelectedProject,
    setLayout,
    statistics,
    todoGroups,
    trackCanvasWrite,
    updateProjectPrompt: async (markdown: string) => {
      if (retiringHome || !promptSelection.isCurrent() || awaitingReplacementPrompt) return false;
      return updateProjectPrompt(markdown);
    },
    updateProjectPromptPolicy: async (patch: Partial<ProjectPromptPolicy>) => {
      if (retiringHome || !promptSelection.isCurrent() || !projectPromptPolicy) return;
      await updateProjectPromptPolicy(patch);
    }
  };
  if (!retiringHome) return state;
  return {
    ...state,
    orderedProjects: [],
    pinnedProjectIds: new Set<string>(),
    projects: [],
    expandedProjectId: null,
    executionPlan: null,
    graph: null,
    graphDiagnostics: [],
    graphReadSequence: 0,
    layout: null,
    pendingImportRecoveries: [],
    projectDiagnostics: [],
    projectPromptSaveReady: false,
    projectPromptMarkdown: null,
    projectPromptPolicy: null,
    runtimeDiagnostics: [],
    runtimeRefreshSnapshot: null,
    statistics: null,
    todoGroups: null
  };
}
