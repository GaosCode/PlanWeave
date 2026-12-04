import { useCallback } from "react";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import { bridge, desktopCanvasReference } from "../bridge";
import type { DesktopSelectionReceipt } from "./useDesktopProjectSnapshot";

type OpenProjectInSession = (
  project: DesktopProjectSummary,
  canvasId?: string | null,
  options?: { recordCanvasSelection?: boolean }
) => Promise<void>;
type RefreshProjectDerivedState = (options?: { includeLayout?: boolean }) => Promise<void>;

export function useGraphHistoryActions({
  captureProjectSelection,
  openProjectInSession,
  refreshProjectDerivedState,
  selectedCanvasId,
  selectedProject,
  setError
}: {
  captureProjectSelection: () => DesktopSelectionReceipt;
  openProjectInSession: OpenProjectInSession;
  refreshProjectDerivedState: RefreshProjectDerivedState;
  selectedCanvasId: string | null;
  selectedProject: DesktopProjectSummary | null;
  setError: (message: string | null) => void;
}) {
  const runGraphHistoryCommand = useCallback(
    async (command: "undo" | "redo") => {
      if (!bridge || !selectedProject) {
        return;
      }
      let selection = captureProjectSelection();
      try {
        const canvas = desktopCanvasReference(selectedProject, selectedCanvasId);
        const result =
          command === "undo"
            ? await bridge.undoPlanGraphCommand(canvas)
            : await bridge.redoPlanGraphCommand(canvas);
        if (!selection.isCurrent()) return;
        if (!result.ok) {
          setError(result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
          return;
        }
        const overview = await bridge.getProjectOverview(selectedProject.rootPath);
        if (!selection.isCurrent()) return;
        if ((overview.activeCanvasId ?? null) !== selectedCanvasId) {
          const opening = openProjectInSession(overview, overview.activeCanvasId, {
            recordCanvasSelection: false
          });
          selection = captureProjectSelection();
          await opening;
          return;
        }
        await refreshProjectDerivedState({ includeLayout: true });
      } catch (caught) {
        if (selection.isCurrent())
          setError(caught instanceof Error ? caught.message : String(caught));
      }
    },
    [
      captureProjectSelection,
      openProjectInSession,
      refreshProjectDerivedState,
      selectedCanvasId,
      selectedProject,
      setError
    ]
  );

  const handleUndoGraph = useCallback(
    () => runGraphHistoryCommand("undo"),
    [runGraphHistoryCommand]
  );
  const handleRedoGraph = useCallback(
    () => runGraphHistoryCommand("redo"),
    [runGraphHistoryCommand]
  );

  return { handleRedoGraph, handleUndoGraph };
}
