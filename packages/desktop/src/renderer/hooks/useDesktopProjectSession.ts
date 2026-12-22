import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { type AutoRunSummaryRead, createAutoRunCoordinator } from "../run/autoRunCoordinator";
import { useCurrentCanvasReload } from "./useCurrentCanvasReload";
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type SetStateAction
} from "react";
import type {
  DesktopAutoRunState,
  DesktopBlockDetail,
  DesktopProjectSnapshot,
  DesktopProjectSummary,
  DesktopRunRecord,
  DesktopLatestAutoRunSummary
} from "@planweave-ai/runtime";
import { bridge, desktopCanvasReference } from "../bridge";
import type { Language } from "../i18n";
import type { AppView } from "../types";
import type { RenameRequest, RenameResult } from "../renameResult";
import type { SelectedBlockSelection } from "./useSelectedBlock";
import { resolveProjectCanvasId, useDesktopProject } from "./useDesktopProject";

type DesktopProjectState = ReturnType<typeof useDesktopProject>;

export class DesktopCanvasSelectionError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

type UseDesktopProjectSessionArgs = {
  captureErrorClear: CaptureDesktopErrorClear;
  clearSelectedBlockRecords: () => void;
  language: Language;
  projectState: DesktopProjectState;
  selectBlock: (
    ref: string,
    canvasId?: string | null
  ) => Promise<SelectedBlockSelection | undefined>;
  setActiveView: (view: AppView) => void;
  setBlockInspectorOpen: (open: boolean) => void;
  setError: (message: string | null) => void;
  setSelectedBlock: (block: DesktopBlockDetail | null) => void;
  setSelectedRunRecord: (record: DesktopRunRecord | null) => void;
};

export function useDesktopProjectSession({
  captureErrorClear,
  clearSelectedBlockRecords,
  language,
  projectState,
  selectBlock,
  setActiveView,
  setBlockInspectorOpen,
  setError,
  setSelectedBlock,
  setSelectedRunRecord
}: UseDesktopProjectSessionArgs) {
  const { getPendingCanvasWrites, trackCanvasWrite } = projectState;
  const renameErrorClear = useRef<{
    projectRoot: string;
    canvasId: string;
    isCurrent: () => boolean;
    clear: () => void;
  } | null>(null);
  const { isRenderedSelectionCurrent, selectedCanvasId } = projectState;
  const projectRoot = projectState.selectedProject?.rootPath;
  const instance =
    projectState.selectedProject &&
    JSON.stringify(projectInstanceIdentity(projectState.selectedProject));
  const autoRunCoordinator = useMemo(
    () =>
      createAutoRunCoordinator(() =>
        Boolean(
          instance && projectRoot && selectedCanvasId !== null && isRenderedSelectionCurrent()
        )
      ),
    [instance, projectRoot, selectedCanvasId, isRenderedSelectionCurrent]
  );
  const { bindRuntimeSummaryReader } = projectState;
  useLayoutEffect(
    () => bindRuntimeSummaryReader(autoRunCoordinator.captureSummaryRead),
    [bindRuntimeSummaryReader, autoRunCoordinator]
  );
  const summaryState = useSyncExternalStore(
    autoRunCoordinator.subscribe,
    autoRunCoordinator.snapshot
  );
  const publishSummary = useCallback(
    (summary: DesktopLatestAutoRunSummary, current?: AutoRunSummaryRead) =>
      autoRunCoordinator.publish({ kind: "summary", summary, current }),
    [autoRunCoordinator]
  );
  const initialSelectionEffectSkipped = useRef(false);
  const summaryError = useRef(setError);
  useEffect(() => {
    summaryError.current = setError;
  }, [setError]);
  const [taskFocusRequest, setTaskFocusRequest] = useState<{
    taskId: string;
    version: number;
  } | null>(null);
  const [selectedTaskPanelId, setSelectedTaskPanelId] = useState<string | null>(null);
  const taskPanelSelectionVersion = useRef(0);
  const captureTaskPanelSelection = useCallback(() => {
    const scope = projectState.captureProjectSelection();
    const version = taskPanelSelectionVersion.current;
    return {
      isCurrent: () => scope.isCurrent() && taskPanelSelectionVersion.current === version
    };
  }, [projectState.captureProjectSelection]);

  const clearTaskPanelSelection = useCallback(() => {
    taskPanelSelectionVersion.current += 1;
    setSelectedTaskPanelId(null);
    setTaskFocusRequest(null);
  }, []);

  const clearSelectionForCanvasChange = useCallback(() => {
    setSelectedBlock(null);
    clearTaskPanelSelection();
    setSelectedRunRecord(null);
    setBlockInspectorOpen(false);
    clearSelectedBlockRecords();
  }, [
    clearSelectedBlockRecords,
    clearTaskPanelSelection,
    setBlockInspectorOpen,
    setSelectedBlock,
    setSelectedRunRecord
  ]);

  const setAutoRunStateFromControl = useCallback(
    (nextState: SetStateAction<DesktopAutoRunState | null>) => {
      const state =
        typeof nextState === "function" ? nextState(autoRunCoordinator.current) : nextState;
      autoRunCoordinator.publish(
        state ? { kind: "verified", summary: { state, diagnostics: [] } } : { kind: "reset" }
      );
    },
    [autoRunCoordinator]
  );

  const refreshLatestAutoRunSummary = useCallback(
    async (
      projectRoot = projectState.selectedProject?.rootPath,
      canvasId = projectState.selectedCanvasId,
      isOwnerCurrent: () => boolean = () => true,
      reportError: (message: string) => void = summaryError.current
    ) => {
      if (!isRenderedSelectionCurrent() || !isOwnerCurrent()) return null;
      if (!bridge || !projectRoot || canvasId === null) {
        publishSummary({ state: null, diagnostics: [] });
        return null;
      }
      const request = projectState.beginProjectRequest({ projectRoot, canvasId }, "autoRun");
      const current = autoRunCoordinator.captureSummaryRead(
        () => request.isCurrent() && isOwnerCurrent(),
        "project"
      );
      if (!current()) return null;
      try {
        const summary = await bridge.getLatestAutoRunSummaryWithDiagnostics({
          projectRoot,
          canvasId
        });
        return publishSummary(summary, current) === "published" ? autoRunCoordinator.current : null;
      } catch (error) {
        const result = autoRunCoordinator.publish({ kind: "summaryError", current, error });
        if (typeof result === "object" && "error" in result)
          reportError(result.error instanceof Error ? result.error.message : String(result.error));
        return null;
      }
    },
    [
      publishSummary,
      autoRunCoordinator,
      isRenderedSelectionCurrent,
      projectState.beginProjectRequest,
      projectState.selectedCanvasId,
      projectState.selectedProject?.rootPath
    ]
  );

  const committedSummaryRefresh = useRef(refreshLatestAutoRunSummary);
  useLayoutEffect(() => {
    committedSummaryRefresh.current = refreshLatestAutoRunSummary;
  }, [refreshLatestAutoRunSummary]);

  const selectTaskPanel = useCallback(
    (taskId: string | null) => {
      taskPanelSelectionVersion.current += 1;
      setSelectedTaskPanelId(taskId);
      setTaskFocusRequest((current) =>
        taskId ? { taskId, version: (current?.version ?? 0) + 1 } : null
      );
      setActiveView("graph");
    },
    [setActiveView]
  );

  const restoreTaskPanelSelection = useCallback((taskId: string | null) => {
    taskPanelSelectionVersion.current += 1;
    setSelectedTaskPanelId(taskId);
    setTaskFocusRequest(null);
  }, []);

  const openTaskInspector = useCallback(
    async (taskId: string, canvasIdOverride?: string | null) => {
      const canvasId =
        canvasIdOverride === undefined ? projectState.selectedCanvasId : canvasIdOverride;
      try {
        selectTaskPanel(taskId);
        if (!bridge || !projectState.selectedProject) {
          return;
        }
        await bridge.openTaskInspectorWindow({
          taskId,
          canvas: desktopCanvasReference(projectState.selectedProject, canvasId),
          language
        });
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    },
    [
      language,
      projectState.selectedCanvasId,
      projectState.selectedProject,
      selectTaskPanel,
      setError
    ]
  );

  const openBlockInspector = useCallback(
    async (ref: string, canvasIdOverride?: string | null) => {
      const canvasId =
        canvasIdOverride === undefined ? projectState.selectedCanvasId : canvasIdOverride;
      const scope = projectState.captureProjectSelection();
      let accepted: SelectedBlockSelection | undefined;
      try {
        accepted = await selectBlock(ref, canvasId);
        if (!scope.isCurrent() || !accepted?.isCurrent()) return;
        selectTaskPanel(accepted.block.taskId);
        if (!bridge || !projectState.selectedProject) return;
        await bridge.openBlockInspectorWindow({
          blockRef: ref,
          canvas: desktopCanvasReference(projectState.selectedProject, canvasId),
          language
        });
      } catch (caught) {
        if (scope.isCurrent() && (!accepted || accepted.isCurrent()))
          setError(caught instanceof Error ? caught.message : String(caught));
      }
    },
    [
      language,
      projectState.captureProjectSelection,
      projectState.selectedCanvasId,
      projectState.selectedProject,
      selectBlock,
      selectTaskPanel,
      setError
    ]
  );

  const openProject = useCallback(
    async (
      project: DesktopProjectSummary,
      canvasId?: string | null,
      options: {
        preparedSnapshot?: DesktopProjectSnapshot;
        preserveError?: boolean;
        preserveNavigation?: boolean;
        reportError?: (message: string) => void;
        recordCanvasSelection?: boolean;
        isOwnerCurrent?: () => boolean;
        throwOnErrors?: boolean;
      } = {}
    ) => {
      if (options.isOwnerCurrent?.() === false) return;
      const nextCanvasId = resolveProjectCanvasId(project, canvasId);
      const selection = projectState.beginProjectSelection(
        project,
        nextCanvasId,
        options.preserveError,
        options.preserveNavigation
      );
      try {
        if (
          bridge &&
          canvasId !== undefined &&
          nextCanvasId &&
          options.recordCanvasSelection !== false
        ) {
          const write = {
            isCurrent: selection.isCurrent,
            result: bridge.selectTaskCanvas(
              project.rootPath,
              nextCanvasId,
              projectInstanceIdentity(project)
            )
          };
          const finishWrite = trackCanvasWrite(project.workspaceRoot, write);
          try {
            await write.result;
          } catch (caught) {
            throw new DesktopCanvasSelectionError(caught);
          } finally {
            finishWrite();
          }
          if (!selection.isCurrent() || options.isOwnerCurrent?.() === false) return;
        }
        if (!selection.isCurrent() || options.isOwnerCurrent?.() === false) return;
        clearSelectionForCanvasChange();
        const loading = projectState.loadProject(project, nextCanvasId, selection, options);
        const request = projectState.beginProjectRequest(
          { projectRoot: project.rootPath, canvasId: nextCanvasId },
          "autoRun"
        );
        await loading;
        if (!selection.isCurrent() || !request.isCurrent() || options.isOwnerCurrent?.() === false)
          return;
        await committedSummaryRefresh.current(
          project.rootPath,
          nextCanvasId,
          options.isOwnerCurrent,
          options.reportError
        );
      } catch (caught) {
        if (selection.isCurrent() && options.isOwnerCurrent?.() !== false) throw caught;
      } finally {
        selection.finishLoading();
      }
    },
    [
      clearSelectionForCanvasChange,
      projectState.beginProjectRequest,
      projectState.beginProjectSelection,
      projectState.loadProject,
      trackCanvasWrite
    ]
  );

  const { invalidateCanvasReload, reloadCurrentCanvas } = useCurrentCanvasReload(
    projectState,
    openProject,
    getPendingCanvasWrites,
    setError
  );

  const createTaskCanvas = useCallback(
    async (project: DesktopProjectSummary) => {
      if (!bridge) {
        return null;
      }
      const selection = projectState.captureProjectSelection();
      try {
        const canvas = await bridge.createTaskCanvas(
          project.rootPath,
          undefined,
          projectInstanceIdentity(project)
        );
        if (!selection.isCurrent()) return canvas;
        const refreshed = await projectState.refreshProjectSummary(project.rootPath);
        if (!selection.isCurrent()) return canvas;
        await openProject(refreshed ?? project, canvas.canvasId);
        return canvas;
      } catch (caught) {
        if (selection.isCurrent()) throw caught;
        return null;
      }
    },
    [openProject, projectState.captureProjectSelection, projectState.refreshProjectSummary]
  );

  const duplicateTaskCanvas = useCallback(
    async (project: DesktopProjectSummary, canvasId: string) => {
      if (!bridge) {
        return null;
      }
      const selection = projectState.captureProjectSelection();
      try {
        const canvas = await bridge.duplicateTaskCanvas(
          project.rootPath,
          canvasId,
          undefined,
          projectInstanceIdentity(project)
        );
        if (!selection.isCurrent()) return canvas;
        const refreshed = await projectState.refreshProjectSummary(project.rootPath);
        if (!selection.isCurrent()) return canvas;
        await openProject(refreshed ?? project, canvas.canvasId);
        return canvas;
      } catch (caught) {
        if (selection.isCurrent()) throw caught;
        return null;
      }
    },
    [openProject, projectState.captureProjectSelection, projectState.refreshProjectSummary]
  );

  const createProjectFromTaskCanvas = useCallback(
    async (project: DesktopProjectSummary, canvasId: string) => {
      if (!bridge) {
        return null;
      }
      const selection = projectState.captureProjectSelection();
      try {
        const createdProject = await bridge.createProjectFromTaskCanvas(
          project.rootPath,
          canvasId,
          undefined,
          projectInstanceIdentity(project)
        );
        if (!selection.isCurrent()) return createdProject;
        await projectState.refreshProjects({ selectProjectId: createdProject.projectId });
        return createdProject;
      } catch (caught) {
        if (selection.isCurrent()) throw caught;
        return null;
      }
    },
    [projectState.captureProjectSelection, projectState.refreshProjects]
  );

  const deleteTaskCanvas = useCallback(
    async (project: DesktopProjectSummary, canvasId: string) => {
      if (!bridge) {
        return;
      }
      const selection = projectState.captureProjectSelection();
      try {
        const canvases = await bridge.removeTaskCanvas(
          project.rootPath,
          canvasId,
          projectInstanceIdentity(project)
        );
        if (!selection.isCurrent()) return;
        const nextCanvasId = canvases[0]?.canvasId ?? null;
        const refreshed = await projectState.refreshProjectSummary(project.rootPath);
        if (!selection.isCurrent()) return;
        if (projectState.selectedProject?.projectId === project.projectId && refreshed) {
          await openProject(refreshed, nextCanvasId);
        }
      } catch (caught) {
        if (selection.isCurrent()) throw caught;
      }
    },
    [
      openProject,
      projectState.captureProjectSelection,
      projectState.refreshProjectSummary,
      projectState.selectedProject?.projectId
    ]
  );

  const renameTaskCanvas = useCallback(
    async (
      project: DesktopProjectSummary,
      canvasId: string,
      name: string,
      request: RenameRequest
    ): Promise<RenameResult> => {
      const previousError = renameErrorClear.current;
      renameErrorClear.current = null;
      const clearSavedError =
        previousError?.projectRoot === project.rootPath &&
        previousError.canvasId === canvasId &&
        previousError.isCurrent()
          ? previousError.clear
          : null;
      const selection = projectState.captureProjectSelection();
      let isSaveOwnerCurrent = selection.isCurrent;
      const isCurrent = () => request.isCurrent() && isSaveOwnerCurrent();
      if (!isCurrent() || !name.trim()) return { status: "cancelled" };
      try {
        if (!bridge) throw new Error("Desktop bridge is unavailable");
        await bridge.renameTaskCanvas(
          project.rootPath,
          canvasId,
          name.trim(),
          projectInstanceIdentity(project)
        );
        if (!isCurrent()) return { status: "cancelled" };
        const refreshed = await projectState.refreshProjectSummary(
          project.rootPath,
          projectState.selectedCanvasId
        );
        if (!isCurrent()) return { status: "cancelled" };
        if (projectState.selectedProject?.projectId === project.projectId && refreshed) {
          const loading = openProject(refreshed, projectState.selectedCanvasId, {
            throwOnErrors: true
          });
          const refresh = projectState.captureProjectSelection("projects");
          isSaveOwnerCurrent = refresh.isCurrent;
          await loading;
        }
        if (!isCurrent()) return { status: "cancelled" };
        clearSavedError?.();
        return { status: "saved" };
      } catch (caught) {
        if (!isCurrent()) return { status: "cancelled" };
        const error = caught instanceof Error ? caught.message : String(caught);
        setError(error);
        renameErrorClear.current = {
          projectRoot: project.rootPath,
          canvasId,
          isCurrent: isSaveOwnerCurrent,
          clear: captureErrorClear()
        };
        return { status: "failed", error };
      }
    },
    [
      captureErrorClear,
      openProject,
      projectState.captureProjectSelection,
      projectState.refreshProjectSummary,
      projectState.selectedCanvasId,
      projectState.selectedProject?.projectId,
      setError
    ]
  );

  useEffect(() => {
    void projectState.selectedCanvasId;
    void projectState.selectedProject?.projectId;
    if (!initialSelectionEffectSkipped.current) {
      initialSelectionEffectSkipped.current = true;
      return;
    }
    clearSelectionForCanvasChange();
  }, [
    clearSelectionForCanvasChange,
    projectState.selectedCanvasId,
    projectState.selectedProject?.projectId
  ]);

  useEffect(() => {
    void refreshLatestAutoRunSummary();
  }, [refreshLatestAutoRunSummary]);

  useEffect(() => {
    if (!projectState.runtimeRefreshSnapshot) {
      return;
    }
    publishSummary(
      {
        state: projectState.runtimeRefreshSnapshot.latestAutoRun,
        controlOwner: projectState.runtimeRefreshSnapshot.controlOwner,
        diagnostics: projectState.runtimeRefreshSnapshot.diagnostics
      },
      projectState.isRuntimeAutoRunCurrent
    );
  }, [projectState.runtimeRefreshSnapshot, projectState.isRuntimeAutoRunCurrent, publishSummary]);

  return {
    ...projectState,
    autoRunCoordinator,
    autoRunDiagnostics: summaryState.diagnostics,
    autoRunState: summaryState.state,
    captureTaskPanelSelection,
    clearSelectionForCanvasChange,
    clearTaskPanelSelection,
    createTaskCanvas,
    createProjectFromTaskCanvas,
    deleteTaskCanvas,
    duplicateTaskCanvas,
    getPendingCanvasWrites,
    openBlockInspector,
    openProject,
    openTaskInspector,
    refreshLatestAutoRunSummary,
    restoreTaskPanelSelection,
    renameTaskCanvas,
    invalidateCanvasReload,
    reloadCurrentCanvas,
    selectedTaskPanelId,
    setAutoRunState: setAutoRunStateFromControl,
    taskFocusRequest,
    selectTaskPanel
  };
}
