import { projectInstanceIdentity, sameProjectInstance } from "@planweave-ai/runtime/browser";
import { useCallback, useRef } from "react";
import type { DesktopProjectSnapshot, DesktopProjectSummary } from "@planweave-ai/runtime";
import { bridge, desktopCanvasReference } from "../bridge";
import type { PendingCanvasWrite, useDesktopProject } from "./useDesktopProject";
import { preparePersistedCanvas } from "./preparePersistedCanvas";

type OpenPersistedCanvas = (
  project: DesktopProjectSummary,
  canvasId: string,
  options: {
    preparedSnapshot: DesktopProjectSnapshot;
    isOwnerCurrent: () => boolean;
    preserveError: boolean;
    preserveNavigation: boolean;
    recordCanvasSelection: boolean;
    reportError: (message: string) => void;
  }
) => Promise<void>;

export function useCurrentCanvasReload(
  {
    acceptEmptyProject,
    captureProjectNavigation,
    captureProjectSelection,
    refreshProjectDerivedState,
    selectedProject,
    selectedCanvasId
  }: ReturnType<typeof useDesktopProject>,
  openProject: OpenPersistedCanvas,
  getPendingCanvasWrites: (workspaceRoot: string) => readonly PendingCanvasWrite[],
  setError: (message: string) => void
) {
  const owner = useRef<ReturnType<typeof captureProjectSelection> | null>(null);
  if (!owner.current?.isCurrent()) owner.current = captureProjectSelection();
  const source = owner.current;
  const pending = useRef<{ project: DesktopProjectSummary; invalidated: boolean } | null>(null);
  const invalidateCanvasReload = useCallback((project: DesktopProjectSummary) => {
    if (pending.current && sameProjectInstance(pending.current.project, project))
      pending.current.invalidated = true;
  }, []);

  const reloadCurrentCanvas = useCallback(
    async (reportError?: (message: string) => void) => {
      if (!bridge || !selectedProject || !source.isCurrent()) return;
      const navigation = captureProjectNavigation();
      let selection = source;
      const read = { project: selectedProject, invalidated: false };
      pending.current = read;
      const ownsReload = () => pending.current === read && navigation.isCurrent();
      const isCurrent = () => ownsReload() && selection.isCurrent();
      const canAdopt = () => ownsReload() && !read.invalidated;
      try {
        const write = getPendingCanvasWrites(selectedProject.workspaceRoot).find((pendingWrite) =>
          pendingWrite.isCurrent()
        );
        if (write) {
          try {
            await write.result;
          } catch (error) {
            if (isCurrent()) throw error;
            return;
          }
          if (!isCurrent()) return;
        }
        do {
          read.invalidated = false;
          try {
            const activeId = await bridge.getActiveTaskCanvasId(
              selectedProject.rootPath,
              projectInstanceIdentity(selectedProject)
            );
            if (!isCurrent()) return;
            if (read.invalidated) continue;
            if (activeId === null) {
              acceptEmptyProject(selectedProject);
              return;
            }
            if (activeId === selectedCanvasId && source.isCurrent()) {
              await refreshProjectDerivedState({
                reportError,
                includeLayout: true,
                includePrompt: true,
                requireGraph: true,
                isOwnerCurrent: () => isCurrent() && !read.invalidated
              });
            } else {
              const ref = desktopCanvasReference(selectedProject, activeId);
              const snapshot = await preparePersistedCanvas(
                bridge,
                selectedProject,
                ref,
                () => isCurrent() && !read.invalidated
              );
              if (!snapshot || !isCurrent() || read.invalidated) continue;
              const loading = openProject(
                { ...selectedProject, activeCanvasId: activeId },
                activeId,
                {
                  preparedSnapshot: snapshot,
                  isOwnerCurrent: canAdopt,
                  recordCanvasSelection: false,
                  preserveNavigation: true,
                  preserveError: true,
                  reportError: (message) => {
                    if (isCurrent() && !read.invalidated) (reportError ?? setError)(message);
                  }
                }
              );
              selection = captureProjectSelection();
              await loading;
            }
          } catch (caught) {
            if (isCurrent() && !read.invalidated) throw caught;
          }
        } while (isCurrent() && read.invalidated);
      } finally {
        if (pending.current === read) pending.current = null;
      }
    },
    [
      acceptEmptyProject,
      captureProjectNavigation,
      captureProjectSelection,
      openProject,
      getPendingCanvasWrites,
      source,
      refreshProjectDerivedState,
      selectedCanvasId,
      selectedProject,
      setError
    ]
  );

  return { invalidateCanvasReload, reloadCurrentCanvas };
}
