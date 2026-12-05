import { useCallback } from "react";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import { bridge } from "../bridge";
import type { useDesktopProjectSession } from "./useDesktopProjectSession";
import type { DesktopSelectionReceipt } from "./useDesktopProjectSnapshot";

type OpenProject = ReturnType<typeof useDesktopProjectSession>["openProject"];
type OpenOptions = NonNullable<Parameters<OpenProject>[2]> & { onOpened?: () => void };

export function useOpenLocalProject({
  beginProjectNavigation,
  captureProjectSelection,
  clearRemoteWorkspace,
  openProjectInSession,
  setError
}: {
  beginProjectNavigation: () => DesktopSelectionReceipt;
  captureProjectSelection: () => DesktopSelectionReceipt;
  clearRemoteWorkspace: () => void;
  openProjectInSession: OpenProject;
  setError: (message: string) => void;
}) {
  return useCallback(
    async (project: DesktopProjectSummary, canvasId?: string | null, options?: OpenOptions) => {
      const intent = beginProjectNavigation();
      let selectedProject = project;
      let selectedCanvasId = canvasId;
      if (bridge && canvasId === undefined) {
        try {
          selectedCanvasId = await bridge.getActiveTaskCanvasId(project.rootPath);
        } catch (caught) {
          if (intent.isCurrent())
            setError(caught instanceof Error ? caught.message : String(caught));
          return;
        }
        if (!intent.isCurrent()) return;
        selectedProject = { ...project, activeCanvasId: selectedCanvasId };
      }
      clearRemoteWorkspace();
      const loading = openProjectInSession(selectedProject, selectedCanvasId, {
        ...options,
        preserveNavigation: true,
        recordCanvasSelection: canvasId === undefined ? false : options?.recordCanvasSelection
      });
      const selection = captureProjectSelection();
      await loading;
      if (intent.isCurrent() && selection.isCurrent()) options?.onOpened?.();
    },
    [
      beginProjectNavigation,
      captureProjectSelection,
      clearRemoteWorkspace,
      openProjectInSession,
      setError
    ]
  );
}
