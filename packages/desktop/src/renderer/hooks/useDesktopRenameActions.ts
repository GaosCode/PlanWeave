import { useCallback } from "react";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import { bridge } from "../bridge";
import type { createTranslator } from "../i18n";
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";
import type { useDesktopProject } from "./useDesktopProject";
import type { DesktopSelectionReceipt } from "./useDesktopProjectSnapshot";
import type {
  ProjectRenameHandler,
  RenameRequest,
  RenameResult,
  TaskCanvasRenameHandler
} from "../renameResult";

export function matchesProjectIdentity(left: DesktopProjectSummary, right: DesktopProjectSummary) {
  return (
    left.projectId === right.projectId &&
    left.rootPath === right.rootPath &&
    left.workspaceRoot === right.workspaceRoot
  );
}

export function resolveManagedRenameRecovery(
  catalog: DesktopProjectSummary[],
  original: DesktopProjectSummary,
  target: DesktopProjectSummary,
  isCurrent: () => boolean,
  migratePinnedProject: (originalId: string, targetId: string) => void
) {
  const confirmedTarget = catalog.find((item) => matchesProjectIdentity(item, target));
  return {
    project:
      confirmedTarget ?? catalog.find((item) => matchesProjectIdentity(item, original)) ?? null,
    accept: () => {
      if (!isCurrent()) return false;
      if (confirmedTarget) migratePinnedProject(original.projectId, confirmedTarget.projectId);
      return true;
    }
  };
}

export async function recoverManagedProjectSelection({
  original,
  updated,
  isRenameCurrent,
  getSelectedProject,
  getPendingProjectOpen,
  captureProjectNavigation,
  captureProjectSelection,
  clearSelection,
  load,
  reportError
}: {
  original: DesktopProjectSummary;
  updated: DesktopProjectSummary | null;
  isRenameCurrent: () => boolean;
  getSelectedProject: () => DesktopProjectSummary | null;
  getPendingProjectOpen: () => Promise<void> | undefined;
  captureProjectNavigation: () => DesktopSelectionReceipt;
  captureProjectSelection: () => DesktopSelectionReceipt;
  clearSelection: () => void;
  load: (project: DesktopProjectSummary, canvasId: string | null) => Promise<void>;
  reportError: (message: string) => void;
}) {
  const api = bridge;
  if (!api || original.kind !== "managed") return;
  const stillShowsOriginal = () => {
    const current = getSelectedProject();
    return isRenameCurrent() && current !== null && matchesProjectIdentity(current, original);
  };
  while (stillShowsOriginal()) {
    const pending = getPendingProjectOpen();
    if (pending) {
      await pending;
      continue;
    }
    if (!updated) {
      clearSelection();
      return;
    }
    const navigation = captureProjectNavigation();
    const selection = captureProjectSelection();
    const readIsCurrent = () => navigation.isCurrent() && selection.isCurrent();
    let canvasId: string | null;
    try {
      canvasId = await api.getActiveTaskCanvasId(updated.rootPath);
    } catch (caught) {
      if (!readIsCurrent()) continue;
      if (stillShowsOriginal())
        reportError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    if (!readIsCurrent()) continue;
    if (!stillShowsOriginal()) return;
    await load({ ...updated, activeCanvasId: canvasId }, canvasId);
    return;
  }
}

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
          let publication = await rename.publish(updated);
          while (publication?.targetMissing) {
            const missing = publication;
            await recoverRenamedProjectSelection(
              project,
              missing.project,
              () => selection.isCurrent() && missing.isCurrent(),
              updateError
            );
            if (missing.isCurrent() || !selection.isCurrent()) return;
            publication = await rename.publish(updated);
          }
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
          if (!refreshAccepted && publication.project.rootPath !== project.rootPath)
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
