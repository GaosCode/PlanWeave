import { captureDesktopErrorPublisher } from "./useDesktopErrorState";
import { projectInstanceIdentity, sameProjectInstance } from "@planweave-ai/runtime/browser";
import { useCallback, useRef } from "react";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import { bridge } from "../bridge";
import type { useDesktopProject } from "./useDesktopProject";
import {
  DesktopCanvasSelectionError,
  type useDesktopProjectSession
} from "./useDesktopProjectSession";
import { readProjectForOpen } from "./projectActiveCanvas";
import { useGraphHistoryActions } from "./useGraphHistoryActions";

type OpenProject = ReturnType<typeof useDesktopProjectSession>["openProject"];
type OpenOptions = NonNullable<Parameters<OpenProject>[2]> & { onOpened?: () => void };
type PendingCanvasRead = { project: DesktopProjectSummary; invalidated: boolean };

export function useLocalProjectActions({
  desktopProject,
  clearRemoteWorkspace,
  captureViewNavigation,
  getPendingCanvasWrites,
  invalidateCanvasReload,
  openProjectInSession,
  setError
}: {
  desktopProject: ReturnType<typeof useDesktopProject>;
  clearRemoteWorkspace: () => void;
  captureViewNavigation: () => () => boolean;
  getPendingCanvasWrites: ReturnType<typeof useDesktopProjectSession>["getPendingCanvasWrites"];
  invalidateCanvasReload: ReturnType<typeof useDesktopProjectSession>["invalidateCanvasReload"];
  openProjectInSession: OpenProject;
  setError: (message: string | null) => void;
}) {
  const { beginProjectNavigation, beginProjectOpen, captureProjectSelection, handleOpenProject } =
    desktopProject;
  const pendingReads = useRef(new Set<PendingCanvasRead>());
  const onHistoryCommit = useCallback(
    (project: DesktopProjectSummary) => {
      invalidateCanvasReload(project);
      for (const read of pendingReads.current) {
        if (sameProjectInstance(read.project, project)) read.invalidated = true;
      }
    },
    [invalidateCanvasReload]
  );
  const history = useGraphHistoryActions({
    acceptEmptyProject: desktopProject.acceptEmptyProject,
    beginProjectNavigation,
    captureProjectSelection,
    captureErrorClear: desktopProject.captureErrorClear,
    isRenderedSelectionCurrent: desktopProject.isRenderedSelectionCurrent,
    onHistoryCommit,
    openProjectInSession,
    projectLoading: desktopProject.projectLoading,
    refreshProjectDerivedState: desktopProject.refreshProjectDerivedState,
    selectedCanvasId: desktopProject.selectedCanvasId,
    selectedProject: desktopProject.selectedProject,
    setError
  });
  const openLocalProject = useCallback(
    async (project: DesktopProjectSummary, canvasId?: string | null, options?: OpenOptions) => {
      const projectIntent = beginProjectOpen();
      const reportError = captureDesktopErrorPublisher(
        desktopProject.captureErrorClear,
        setError,
        "foreground"
      );
      const viewIsCurrent = captureViewNavigation();
      const hasExternalOwner = () => options?.isOwnerCurrent?.() !== false;
      const ownsNavigation = () => projectIntent.isCurrent() && hasExternalOwner();
      const isCurrent = () => ownsNavigation() && viewIsCurrent();
      const api = bridge;
      const read =
        api &&
        (canvasId === undefined ||
          project.managedDirectoryIdentity ||
          project.workspaceDirectoryIdentity)
          ? { project, invalidated: false }
          : null;
      if (read) pendingReads.current.add(read);
      try {
        let attempts = 0;
        while (isCurrent()) {
          if (++attempts > 3) {
            reportError("The active canvas keeps changing. Reopen the project.");
            return;
          }
          let selectedProject = project;
          let selectedCanvasId = canvasId;
          if (read && api) {
            const writes = getPendingCanvasWrites(project.workspaceRoot);
            if (writes.length > 0) {
              await Promise.allSettled(writes.map((write) => write.result));
              if (!isCurrent()) return;
            }
            read.invalidated = false;
            try {
              const resolved = await readProjectForOpen(
                api,
                project,
                () => isCurrent() && !read.invalidated,
                canvasId
              );
              if (read.invalidated) continue;
              if (!resolved || !projectIntent.accept(project, resolved)) return;
              selectedProject = resolved;
              if (canvasId === undefined) selectedCanvasId = resolved.activeCanvasId;
            } catch (caught) {
              if (read.invalidated) continue;
              if (isCurrent())
                reportError(
                  caught && typeof caught === "object" && "message" in caught
                    ? String(caught.message)
                    : String(caught)
                );
              return;
            }
            if (!isCurrent()) return;
            if (read.invalidated) continue;
          }
          if (read && canvasId !== undefined) pendingReads.current.delete(read);
          clearRemoteWorkspace();
          if (!options?.preserveError) reportError(null);
          const loading = openProjectInSession(selectedProject, selectedCanvasId, {
            ...options,
            preserveError: true,
            reportError: (message) => {
              if (isCurrent() && !read?.invalidated) reportError(message);
            },
            isOwnerCurrent: hasExternalOwner,
            preserveNavigation: true,
            recordCanvasSelection: canvasId === undefined ? false : options?.recordCanvasSelection
          });
          projectIntent.finish();
          let selection = captureProjectSelection();
          try {
            await loading;
          } catch (caught) {
            const ownsSelection = () => hasExternalOwner() && selection.isCurrent();
            if (!ownsSelection()) return;
            if (read?.invalidated) continue;
            if (
              !(caught instanceof DesktopCanvasSelectionError) ||
              !api ||
              desktopProject.selectedProject?.rootPath !== project.rootPath
            ) {
              if (isCurrent()) throw caught;
              return;
            }

            const recovery = { project: selectedProject, invalidated: false };
            pendingReads.current.add(recovery);
            const reportRecoveryError = (message: string) => {
              if (ownsSelection() && projectIntent.isCurrent() && !recovery.invalidated)
                reportError(`${caught.message}\n${message}`);
            };
            if (projectIntent.isCurrent()) reportError(caught.message);
            try {
              do {
                recovery.invalidated = false;
                try {
                  const activeCanvasId = await api.getActiveTaskCanvasId(
                    project.rootPath,
                    projectInstanceIdentity(selectedProject)
                  );
                  if (!ownsSelection() || recovery.invalidated) continue;
                  const restoring = openProjectInSession(
                    { ...selectedProject, activeCanvasId },
                    activeCanvasId,
                    {
                      isOwnerCurrent: () => hasExternalOwner() && !recovery.invalidated,
                      preserveError: true,
                      preserveNavigation: true,
                      recordCanvasSelection: false,
                      reportError: reportRecoveryError
                    }
                  );
                  selection = captureProjectSelection();
                  await restoring;
                } catch (recoveryError) {
                  reportRecoveryError(
                    recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
                  );
                }
              } while (ownsSelection() && recovery.invalidated && ++attempts <= 3);
            } finally {
              pendingReads.current.delete(recovery);
            }
            if (options?.throwOnErrors && ownsSelection() && projectIntent.isCurrent())
              throw caught;
            return;
          }
          if (read?.invalidated) continue;
          if (isCurrent() && selection.isCurrent()) await options?.onOpened?.();
          return;
        }
      } finally {
        if (read) pendingReads.current.delete(read);
        projectIntent.finish();
      }
    },
    [
      beginProjectOpen,
      captureProjectSelection,
      captureViewNavigation,
      clearRemoteWorkspace,
      desktopProject.captureErrorClear,
      desktopProject.selectedProject?.rootPath,
      getPendingCanvasWrites,
      openProjectInSession,
      setError
    ]
  );
  const handleOpenLocalProject = useCallback(async () => {
    if (await handleOpenProject()) clearRemoteWorkspace();
  }, [handleOpenProject, clearRemoteWorkspace]);
  return { ...history, handleOpenLocalProject, openLocalProject };
}
