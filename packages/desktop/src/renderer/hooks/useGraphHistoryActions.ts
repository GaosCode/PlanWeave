import { useCallback, useRef } from "react";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import { bridge, desktopCanvasReference } from "../bridge";
import type {
  ApplyDesktopProjectSnapshotOptions,
  DesktopSelectionReceipt
} from "./useDesktopProjectSnapshot";

type OpenProjectInSession = (
  project: DesktopProjectSummary,
  canvasId?: string | null,
  options?: { recordCanvasSelection?: boolean; isOwnerCurrent?: () => boolean }
) => Promise<void>;
type RefreshProjectDerivedState = (options?: ApplyDesktopProjectSnapshotOptions) => Promise<void>;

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
  const latestCommand = useRef(0);
  const openingSelection = useRef<DesktopSelectionReceipt | null>(null);
  const runGraphHistoryCommand = useCallback(
    async (command: "undo" | "redo") => {
      if (!bridge || !selectedProject) {
        return;
      }
      const commandId = ++latestCommand.current;
      const isLatestCommand = () => latestCommand.current === commandId;
      let selection = captureProjectSelection();
      const canPublish = () => isLatestCommand() && selection.isCurrent();
      const openCanvas = async (project: DesktopProjectSummary, canvasId: string | null) => {
        const opening = openProjectInSession(project, canvasId, {
          recordCanvasSelection: false,
          isOwnerCurrent: isLatestCommand
        });
        const receipt = captureProjectSelection();
        selection = receipt;
        openingSelection.current = receipt;
        try {
          await opening;
        } finally {
          if (openingSelection.current === receipt) openingSelection.current = null;
        }
      };
      try {
        const canvas = desktopCanvasReference(selectedProject, selectedCanvasId);
        const mutation =
          command === "undo"
            ? bridge.undoPlanGraphCommand(canvas)
            : bridge.redoPlanGraphCommand(canvas);
        const [execution, loading] = await Promise.allSettled([
          mutation,
          openingSelection.current?.isCurrent()
            ? openCanvas(selectedProject, selectedCanvasId)
            : undefined
        ]);
        if (!canPublish()) return;
        if (execution.status === "rejected") throw execution.reason;
        const result = execution.value;
        if (!result.ok) {
          setError(result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
          return;
        }
        if (loading.status === "rejected") throw loading.reason;
        const overview = await bridge.getProjectOverview(selectedProject.rootPath);
        if (!canPublish()) return;
        if ((overview.activeCanvasId ?? null) !== selectedCanvasId) {
          await openCanvas(overview, overview.activeCanvasId ?? null);
          return;
        }
        await refreshProjectDerivedState({ includeLayout: true, isOwnerCurrent: canPublish });
      } catch (caught) {
        if (canPublish()) setError(caught instanceof Error ? caught.message : String(caught));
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
