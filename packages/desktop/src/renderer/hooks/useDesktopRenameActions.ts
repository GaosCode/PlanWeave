import { useCallback } from "react";
import { bridge } from "../bridge";
import type { createTranslator } from "../i18n";
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";
import type { useDesktopProject } from "./useDesktopProject";
import type {
  ProjectRenameHandler,
  RenameRequest,
  RenameResult,
  TaskCanvasRenameHandler
} from "../renameResult";

type RenameActionsOptions = {
  captureErrorClear: CaptureDesktopErrorClear;
  projectState: Pick<
    ReturnType<typeof useDesktopProject>,
    | "captureProjectNavigation"
    | "captureProjectRenamePublication"
    | "captureProjectSelection"
    | "recoverRenamedProjectSelection"
    | "refreshProjects"
  >;
  renameTaskCanvas: TaskCanvasRenameHandler;
  setError: (message: string | null) => void;
  t: ReturnType<typeof createTranslator>;
};

export function useDesktopRenameActions({
  captureErrorClear,
  projectState,
  renameTaskCanvas,
  setError,
  t
}: RenameActionsOptions) {
  const {
    captureProjectNavigation,
    captureProjectRenamePublication,
    captureProjectSelection,
    recoverRenamedProjectSelection,
    refreshProjects
  } = projectState;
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
      const navigation = captureProjectNavigation();
      let isSaveOwnerCurrent = () => selection.isCurrent() && navigation.isCurrent();
      const saveRequest = { isCurrent: () => request.isCurrent() && isSaveOwnerCurrent() };
      return save(name, saveRequest, async (api, updateError) => {
        const rename = captureProjectRenamePublication(project);
        try {
          const updated = await api.renameProject(project.projectId, name.trim());
          const publication = await rename.publish(updated);
          if (!publication?.isCurrent()) return;
          let refreshAccepted = false;
          if (saveRequest.isCurrent()) {
            isSaveOwnerCurrent = () => refreshAccepted;
            refreshAccepted = await refreshProjects({
              afterProjectRename: true,
              selectProjectId: publication.project.projectId,
              isCurrent: publication.isCurrent,
              throwOnErrors: true,
              updateError
            });
          }
          if (!refreshAccepted)
            await recoverRenamedProjectSelection(
              project,
              publication.project,
              publication.isCurrent,
              updateError
            );
        } finally {
          rename.finish();
        }
      });
    },
    [
      captureProjectNavigation,
      captureProjectRenamePublication,
      captureProjectSelection,
      recoverRenamedProjectSelection,
      refreshProjects,
      save
    ]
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
