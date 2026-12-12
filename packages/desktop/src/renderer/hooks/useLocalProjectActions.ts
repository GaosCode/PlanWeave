import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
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
type PendingCanvasRead = { workspaceRoot: string; invalidated: boolean };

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
  invalidateCanvasReload: (workspaceRoot: string) => void;
  openProjectInSession: OpenProject;
  setError: (message: string | null) => void;
}) {
  const { beginProjectNavigation, beginProjectOpen, captureProjectSelection, handleOpenProject } =
    desktopProject;
  const pendingReads = useRef(new Set<PendingCanvasRead>());
  const onHistoryCommit = useCallback(
    (workspaceRoot: string) => {
      invalidateCanvasReload(workspaceRoot);
      for (const read of pendingReads.current) {
        if (read.workspaceRoot === workspaceRoot) read.invalidated = true;
      }
    },
    [invalidateCanvasReload]
  );
  const history = useGraphHistoryActions({
    acceptEmptyProject: desktopProject.acceptEmptyProject,
    beginProjectNavigation,
    captureProjectSelection,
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
          ? { workspaceRoot: project.workspaceRoot, invalidated: false }
          : null;
      if (read) pendingReads.current.add(read);
      try {
        let attempts = 0;
        while (isCurrent()) {
          if (++attempts > 3) {
            setError("The active canvas keeps changing. Reopen the project.");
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
                setError(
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
          const loading = openProjectInSession(selectedProject, selectedCanvasId, {
            ...options,
            reportError: (message) => {
              if (isCurrent() && !read?.invalidated) setError(message);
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

            const recovery = { workspaceRoot: project.workspaceRoot, invalidated: false };
            pendingReads.current.add(recovery);
            const reportRecoveryError = (message: string) => {
              if (ownsSelection() && projectIntent.isCurrent() && !recovery.invalidated)
                setError(`${caught.message}\n${message}`);
            };
            if (projectIntent.isCurrent()) setError(caught.message);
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
