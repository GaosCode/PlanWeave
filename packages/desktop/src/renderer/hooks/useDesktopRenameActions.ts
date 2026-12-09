import { useCallback } from "react";
import { bridge } from "../bridge";
import type { createTranslator } from "../i18n";
import type { DesktopSettingsUpdate } from "../types";
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";
import type {
  ProjectRenameHandler,
  RenameRequest,
  RenameResult,
  TaskCanvasRenameHandler
} from "../renameResult";

type RenameActionsOptions = {
  captureErrorClear: CaptureDesktopErrorClear;
  captureProjectSelection: () => RenameRequest;
  refreshProjects: (options: {
    afterProjectRename: true;
    selectProjectId: string;
    throwOnErrors: boolean;
    updateError: (message: string | null) => void;
  }) => Promise<boolean>;
  updateSettings: (update: DesktopSettingsUpdate) => void;
  renameTaskCanvas: TaskCanvasRenameHandler;
  setError: (message: string | null) => void;
  t: ReturnType<typeof createTranslator>;
};

export function useDesktopRenameActions({
  captureErrorClear,
  captureProjectSelection,
  refreshProjects,
  updateSettings,
  renameTaskCanvas,
  setError,
  t
}: RenameActionsOptions) {
  const save = useCallback(
    async (
      name: string,
      request: RenameRequest,
      persist: (
        api: NonNullable<typeof bridge>,
        updateError: (message: string | null) => void
      ) => Promise<unknown>
    ): Promise<RenameResult> => {
      if (!request.isCurrent() || !name.trim()) return { status: "cancelled" };
      const publishIfCurrent = captureErrorClear();
      const updateError = (message: string | null) => {
        if (message === null) publishIfCurrent();
        else publishIfCurrent(() => setError(message));
      };
      try {
        if (!bridge) throw new Error(t("bridgeUnavailable"));
        await persist(bridge, updateError);
        if (!request.isCurrent()) return { status: "cancelled" };
        updateError(null);
        return { status: "saved" };
      } catch (caught) {
        if (!request.isCurrent()) return { status: "cancelled" };
        const error = caught instanceof Error ? caught.message : String(caught);
        updateError(error);
        return { status: "failed", error };
      }
    },
    [captureErrorClear, setError, t]
  );

  const handleRenameProject: ProjectRenameHandler = useCallback(
    async (project, name, request) => {
      const selection = captureProjectSelection();
      let isSaveOwnerCurrent = selection.isCurrent;
      const saveRequest = { isCurrent: () => request.isCurrent() && isSaveOwnerCurrent() };
      return save(name, saveRequest, async (api, updateError) => {
        const updated = await api.renameProject(project.projectId, name.trim());
        if (!request.isCurrent() || !selection.isCurrent()) return;
        if (updated.projectId !== project.projectId) {
          updateSettings((current) => ({
            pinnedProjectIds: Array.from(
              new Set(
                current.pinnedProjectIds.map((id) =>
                  id === project.projectId ? updated.projectId : id
                )
              )
            )
          }));
        }
        let refreshAccepted = false;
        isSaveOwnerCurrent = () => refreshAccepted;
        refreshAccepted = await refreshProjects({
          afterProjectRename: true,
          selectProjectId: updated.projectId,
          throwOnErrors: true,
          updateError
        });
      });
    },
    [captureProjectSelection, refreshProjects, save, updateSettings]
  );

  const handleRenameTaskCanvas: TaskCanvasRenameHandler = useCallback(
    async (project, canvasId, name, request) => {
      if (!request.isCurrent() || !name.trim()) return { status: "cancelled" };
      if (!bridge) {
        const error = t("bridgeUnavailable");
        setError(error);
        return { status: "failed", error };
      }
      return renameTaskCanvas(project, canvasId, name.trim(), request);
    },
    [renameTaskCanvas, setError, t]
  );
  return { handleRenameProject, handleRenameTaskCanvas };
}

export type { RenameActionsOptions };
