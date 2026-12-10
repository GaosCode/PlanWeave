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
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";
import { useDesktopImportRecovery } from "./useDesktopImportRecovery";
import { useDesktopProjectLoader } from "./useDesktopProjectLoader";
import {
  matchesProjectIdentity,
  recoverManagedProjectSelection,
  resolveManagedRenameRecovery
} from "./useDesktopRenameActions";
import {
  useDesktopProjectSnapshot,
  type DesktopSelectionReceipt
} from "./useDesktopProjectSnapshot";
import { useDesktopRuntimeSubscriptions } from "./useDesktopRuntimeSubscriptions";

export { resolveProjectCanvasId } from "./useDesktopProjectLoader";

export type PendingCanvasWrite = { isCurrent: () => boolean; result: Promise<string> };

type PendingManagedRenameRecovery = {
  original: DesktopProjectSummary;
  target: DesktopProjectSummary;
  isCurrent: () => boolean;
};

export type UseDesktopProjectArgs = {
  captureErrorClear?: CaptureDesktopErrorClear;
  planweaveHome: string;
  autoSelectInitialProject?: boolean;
  initialProjectPath?: string;
  setError: (message: string | null) => void;
  settingsHydrated?: boolean;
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
  t,
  updateSettings
}: UseDesktopProjectArgs) {
  const [projects, setProjects] = useState<DesktopProjectSummary[]>([]);
  const catalogSession = useRef<Map<string, { sequence: number; name: string }> | null>(null);
  const pendingManagedRenames = useRef(new Set<(project: DesktopProjectSummary) => boolean>());
  const pendingManagedRenameRecovery = useRef<PendingManagedRenameRecovery | null>(null);
  const catalogPublication = useRef(0);
  const catalogReadPublication = useRef(0);
  const publishProjectCatalog = useCallback((items: DesktopProjectSummary[]) => {
    catalogReadPublication.current += 1;
    setProjects(items);
  }, []);
  const renameSequence = useRef(0);
  useLayoutEffect(() => {
    const pending = pendingManagedRenames.current;
    catalogSession.current = new Map();
    return () => {
      catalogSession.current = null;
      pending.clear();
      pendingManagedRenameRecovery.current = null;
    };
  }, []);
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
  const [projectRefreshing, setProjectRefreshing] = useState(false);
  const [selectedProject, setSelectedProjectState] = useState<DesktopProjectSummary | null>(null);
  const selectedProjectRef = useRef(selectedProject);
  useLayoutEffect(() => {
    selectedProjectRef.current = selectedProject;
  }, [selectedProject]);
  const [selectedCanvasId, setSelectedCanvasIdState] = useState<string | null>(null);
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
  const promptPublication = useRef(0);
  const setProjectPromptMarkdown = useCallback((value: string | null) => {
    promptPublication.current += 1;
    setPromptMarkdown(value);
  }, []);
  const [projectPromptPolicy, setProjectPromptPolicy] = useState<ProjectPromptPolicy | null>(null);
  const [pendingImportRecoveries, setPendingImportRecoveries] = useState<
    PendingImportTransaction[]
  >([]);

  const {
    beginProjectRequest,
    beginSnapshotRequest,
    beginProjectNavigation,
    beginProjectOpen,
    captureProjectNavigation,
    getPendingProjectOpen,
    beginSelectionIntent,
    captureProjectSelection,
    selectCanvas,
    applyDesktopProjectSnapshot,
    applyDesktopGraph,
    applyRuntimeRefreshSnapshot,
    clearProjectState,
    currentCanvasRef,
    refreshDesktopGraphDiagnostics
  } = useDesktopProjectSnapshot({
    planweaveHome,
    selectedCanvasId,
    selectedProjectRoot: selectedProject?.rootPath ?? null,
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
    return current?.rootPath === currentCanvasRef.current.projectRoot ? current : null;
  }, [currentCanvasRef]);
  const migratePinnedProject = useCallback(
    (originalId: string, targetId: string) => {
      updateSettings((current) => ({
        pinnedProjectIds: Array.from(
          new Set(current.pinnedProjectIds.map((id) => (id === originalId ? targetId : id)))
        )
      }));
    },
    [updateSettings]
  );
  const getRenameRecovery = useCallback(
    (project: DesktopProjectSummary, catalog: DesktopProjectSummary[]) => {
      if (Array.from(pendingManagedRenames.current).some((matches) => matches(project)))
        return { project: null };
      const recovery = pendingManagedRenameRecovery.current;
      if (!recovery?.isCurrent() || !matchesProjectIdentity(project, recovery.original))
        return null;
      return resolveManagedRenameRecovery(
        catalog,
        recovery.original,
        recovery.target,
        recovery.isCurrent,
        migratePinnedProject
      );
    },
    [migratePinnedProject]
  );
  const captureProjectRenamePublication = useCallback(
    (project: DesktopProjectSummary) => {
      const session = catalogSession.current;
      const sequence = ++renameSequence.current;
      const catalogReadAtStart = catalogReadPublication.current;
      const matchesProject = (item: DesktopProjectSummary) => matchesProjectIdentity(item, project);
      const pending = pendingManagedRenames.current;
      if (project.kind === "managed" && session !== null) pending.add(matchesProject);
      const publish = async (updated: DesktopProjectSummary) => {
        const api = bridge;
        if (!api || session === null || catalogSession.current !== session) return;
        const published = session.get(project.projectId);
        if (published && published.sequence > sequence) return;
        const receipt = { sequence, name: updated.name };
        session.set(project.projectId, receipt);
        catalogPublication.current += 1;
        const isRenameCurrent = () =>
          catalogSession.current === session && session.get(project.projectId) === receipt;
        const changedIdentity = updated.projectId !== project.projectId;
        const reconcile = catalogReadPublication.current !== catalogReadAtStart;
        const matchesUpdated = (item: DesktopProjectSummary) =>
          matchesProjectIdentity(item, updated);
        let confirmed = updated;
        if (reconcile) {
          while (isRenameCurrent()) {
            const catalogReadAtConfirmation = catalogReadPublication.current;
            const catalogVersionAtConfirmation = catalogPublication.current;
            const isConfirmationCurrent = () =>
              isRenameCurrent() && catalogReadPublication.current === catalogReadAtConfirmation;
            try {
              const catalog = await api.listProjects();
              if (isConfirmationCurrent()) {
                const current = catalog.find(matchesUpdated);
                if (!current) {
                  if (!changedIdentity || project.kind !== "managed") return;
                  if (catalogPublication.current !== catalogVersionAtConfirmation) continue;
                  const version = ++catalogPublication.current;
                  publishProjectCatalog(catalog);
                  const readVersion = catalogReadPublication.current;
                  return {
                    targetMissing: true as const,
                    project: catalog.find(matchesProject) ?? null,
                    isCurrent: () =>
                      isRenameCurrent() &&
                      catalogPublication.current === version &&
                      catalogReadPublication.current === readVersion
                  };
                }
                confirmed = current;
                break;
              }
            } catch (caught) {
              if (isConfirmationCurrent()) {
                const current = getSelectedProject();
                if (
                  changedIdentity &&
                  project.kind === "managed" &&
                  current &&
                  matchesProject(current)
                ) {
                  const selection = captureProjectSelection();
                  pendingManagedRenameRecovery.current = {
                    original: project,
                    target: updated,
                    isCurrent: () => isRenameCurrent() && selection.isCurrent()
                  };
                }
                throw caught;
              }
            }
            if (!changedIdentity) return;
          }
          if (!isRenameCurrent()) return;
          receipt.name = confirmed.name;
        }
        const matchesOriginal = (item: DesktopProjectSummary) =>
          matchesProject(item) &&
          (reconcile || item.name === project.name || item.name === published?.name);
        setProjects((items) => {
          if (changedIdentity && items.some(matchesUpdated)) {
            return items
              .filter((item) => !matchesOriginal(item))
              .map((item) => (matchesUpdated(item) ? confirmed : item));
          }
          return items.map((item) => {
            if (!matchesOriginal(item)) return item;
            return project.kind === "managed" ? confirmed : { ...item, name: confirmed.name };
          });
        });
        if (!changedIdentity) {
          setSelectedProjectState((current) =>
            current && matchesOriginal(current) && current.name !== confirmed.name
              ? { ...current, name: confirmed.name }
              : current
          );
        } else {
          migratePinnedProject(project.projectId, confirmed.projectId);
        }
        return { targetMissing: false as const, project: confirmed, isCurrent: isRenameCurrent };
      };
      return { publish, finish: () => pending.delete(matchesProject) };
    },
    [captureProjectSelection, getSelectedProject, migratePinnedProject, publishProjectCatalog]
  );
  const setSelectedProject = useCallback(
    (value: DesktopProjectSummary | null) => {
      if (currentCanvasRef.current.projectRoot !== (value?.rootPath ?? null)) clearProjectState();
      selectCanvas(value?.rootPath ?? null, currentCanvasRef.current.canvasId);
      setSelectedProjectState(value);
    },
    [clearProjectState, currentCanvasRef, selectCanvas]
  );
  const setSelectedCanvasId = useCallback(
    (value: SetStateAction<string | null>) => {
      const canvasId =
        typeof value === "function" ? value(currentCanvasRef.current.canvasId) : value;
      if (currentCanvasRef.current.canvasId !== canvasId) clearProjectState();
      selectCanvas(currentCanvasRef.current.projectRoot, canvasId);
      setSelectedCanvasIdState(canvasId);
    },
    [clearProjectState, currentCanvasRef, selectCanvas]
  );

  const clearProjectSelection = useCallback(() => {
    selectCanvas(null, null);
    clearProjectState();
    setSelectedProjectState(null);
    setSelectedCanvasIdState(null);
    setExpandedProjectId(null);
    selectionLoading.current = null;
    setProjectLoading(false);
    setProjectRefreshing(false);
  }, [clearProjectState, selectCanvas]);

  const beginProjectSelection = useCallback(
    (
      project: DesktopProjectSummary,
      canvasId: string | null,
      preserveError = false,
      preserveNavigation = false
    ) => {
      const previous = currentCanvasRef.current;
      if (
        previous.projectRoot !== project.rootPath ||
        previous.canvasId !== canvasId ||
        (canvasId === null && previous.hasGraph)
      )
        clearProjectState();
      const receipt = beginSelectionIntent(
        { projectRoot: project.rootPath, canvasId },
        preserveNavigation
      );
      setSelectedProjectState(project);
      setSelectedCanvasIdState(canvasId);
      setExpandedProjectId(project.projectId);
      selectionLoading.current = receipt;
      setProjectLoading(true);
      setProjectRefreshing(false);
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
    [beginSelectionIntent, clearProjectState, currentCanvasRef, setError]
  );
  const acceptEmptyProject = useCallback(
    (project: DesktopProjectSummary) => {
      const previous = currentCanvasRef.current;
      if (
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
          item.workspaceRoot === project.workspaceRoot
            ? { ...item, activeCanvasId: null, taskCanvases: [] }
            : item
        )
      );
    },
    [beginProjectSelection, currentCanvasRef]
  );
  const previousHome = useRef(planweaveHome);
  useLayoutEffect(() => {
    if (previousHome.current === planweaveHome) return;
    previousHome.current = planweaveHome;
    catalogSession.current = new Map();
    pendingManagedRenames.current.clear();
    pendingManagedRenameRecovery.current = null;
    setProjects([]);
    clearProjectSelection();
    setProjectLoading(Boolean(bridge));
  }, [clearProjectSelection, planweaveHome]);

  const {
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
    publishProjectCatalog,
    promptPublication,
    beginProjectSelection,
    beginSelectionIntent,
    captureErrorClear,
    captureProjectNavigation,
    captureProjectSelection,
    beginProjectRequest,
    beginSnapshotRequest,
    autoSelectInitialProject,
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
    setProjectPromptMarkdown,
    setProjectPromptPolicy,
    setProjectRefreshing,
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
      updated: DesktopProjectSummary | null,
      isRenameCurrent: () => boolean,
      reportError: (message: string) => void
    ) =>
      recoverManagedProjectSelection({
        original,
        updated,
        isRenameCurrent,
        getSelectedProject,
        getPendingProjectOpen,
        captureProjectNavigation,
        captureProjectSelection,
        clearSelection: clearProjectSelection,
        load: (project, canvasId) => {
          if (project.rootPath === original.rootPath) clearProjectState();
          const activation = beginProjectSelection(project, canvasId, true, true);
          return loadProject(project, canvasId, activation, { reportError });
        },
        reportError
      }),
    [
      beginProjectSelection,
      captureProjectNavigation,
      captureProjectSelection,
      clearProjectSelection,
      clearProjectState,
      getPendingProjectOpen,
      getSelectedProject,
      loadProject
    ]
  );

  const runtimeAutoRunOwner = useRef<() => boolean>(() => false);
  const isRuntimeAutoRunCurrent = useCallback(() => runtimeAutoRunOwner.current(), []);

  const refreshRuntimeState = useCallback(async () => {
    if (!bridge || !selectedProject || selectedCanvasId === null) {
      return;
    }
    const canvasRef = desktopCanvasReference(selectedProject, selectedCanvasId);
    const request = beginProjectRequest(canvasRef, "runtime");
    if (!request.isCurrent() || !request.isAutoRunCurrent()) return;
    try {
      const snapshot = await bridge.getDesktopRuntimeRefresh(canvasRef);
      if (!request.isCurrent() || !request.isAutoRunCurrent()) return;
      runtimeAutoRunOwner.current = request.isAutoRunCurrent;
      const errors = applyRuntimeRefreshSnapshot(snapshot);
      await refreshDesktopGraphDiagnostics(
        canvasRef,
        () => request.isCurrent() && request.isGraphCurrent()
      );
      if (!request.isCurrent() || !request.isAutoRunCurrent()) return;
      if (errors.length > 0) setError(errors.join("\n"));
    } catch (caught) {
      if (request.isCurrent() && request.isAutoRunCurrent()) throw caught;
    }
  }, [
    applyRuntimeRefreshSnapshot,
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

  return {
    acceptEmptyProject,
    beginProjectNavigation,
    beginProjectOpen,
    captureProjectNavigation,
    captureProjectRenamePublication,
    beginProjectSelection,
    captureProjectSelection,
    beginProjectRequest,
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
    updateProjectPrompt,
    updateProjectPromptPolicy
  };
}
