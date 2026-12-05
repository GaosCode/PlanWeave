import { useCallback, useLayoutEffect, useRef } from "react";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import { bridge, desktopCanvasReference } from "../bridge";
import type {
  ApplyDesktopProjectSnapshotOptions,
  DesktopSelectionReceipt
} from "./useDesktopProjectSnapshot";

type OpenProjectInSession = (
  project: DesktopProjectSummary,
  canvasId?: string | null,
  options?: {
    recordCanvasSelection?: boolean;
    isOwnerCurrent?: () => boolean;
    throwOnErrors?: boolean;
    preserveError?: boolean;
    preserveNavigation?: boolean;
  }
) => Promise<void>;
type RefreshProjectDerivedState = (options?: ApplyDesktopProjectSnapshotOptions) => Promise<void>;

type PendingProjectCommit = {
  rootPath: string;
  reading?: DesktopSelectionReceipt;
};

type HistoryCommand = { synchronize?: () => Promise<void> };

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

type HistorySession = {
  selection: DesktopSelectionReceipt;
  canvasId: string | null;
  needsOpen: boolean;
  command: HistoryCommand;
  needsSync: boolean;
};

export function useGraphHistoryActions({
  beginProjectNavigation,
  captureProjectSelection,
  onHistoryCommit,
  openProjectInSession,
  projectLoading,
  refreshProjectDerivedState,
  selectedCanvasId,
  selectedProject,
  setError
}: {
  beginProjectNavigation: () => DesktopSelectionReceipt;
  captureProjectSelection: () => DesktopSelectionReceipt;
  onHistoryCommit: (workspaceRoot: string) => void;
  openProjectInSession: OpenProjectInSession;
  projectLoading: boolean;
  refreshProjectDerivedState: RefreshProjectDerivedState;
  selectedCanvasId: string | null;
  selectedProject: DesktopProjectSummary | null;
  setError: (message: string | null) => void;
}) {
  const history = useRef<HistorySession | null>(null);
  const pendingCommits = useRef(new Map<string, PendingProjectCommit>());
  const refreshSelectedProject = useRef<(() => Promise<void>) | null>(null);
  const runGraphHistoryCommand = useCallback(
    async (command: "undo" | "redo" | "synchronize") => {
      if (!bridge || !selectedProject) return;
      const api = bridge;
      if (command !== "synchronize") beginProjectNavigation();
      if (command === "synchronize" && history.current?.selection.isCurrent()) {
        history.current.needsSync = true;
        await history.current.command.synchronize?.();
        return;
      }
      const owner: HistoryCommand = {};
      if (!history.current?.selection.isCurrent()) {
        history.current = {
          selection: captureProjectSelection(),
          canvasId: selectedCanvasId,
          needsOpen: false,
          command: owner,
          needsSync: false
        };
      }
      const session = history.current;
      session.command = owner;
      const ownsCommand = () => session.command === owner;
      let commandError: string | null = null;
      let syncError: string | null = null;
      let openError: string | null = null;
      let syncId = 0;
      const publishErrors = () => {
        const errors = [commandError, syncError, openError].filter((error) => error !== null);
        if (errors.length) setError(errors.join("\n"));
      };
      const openCanvas = async (project: DesktopProjectSummary, canvasId: string | null) => {
        const loading = openProjectInSession(project, canvasId, {
          recordCanvasSelection: false,
          preserveNavigation: true,
          throwOnErrors: true,
          preserveError: command === "synchronize",
          isOwnerCurrent: ownsCommand
        });
        const receipt = captureProjectSelection();
        const ownsOpening = () => ownsCommand() && receipt.isCurrent();
        session.selection = receipt;
        session.canvasId = canvasId;
        session.needsOpen = true;
        openError = null;
        publishErrors();
        try {
          await loading;
        } catch (caught) {
          if (ownsOpening()) {
            openError = errorMessage(caught);
            publishErrors();
          }
          return false;
        }
        if (!ownsOpening()) return false;
        session.needsOpen = false;
        return true;
      };
      const synchronize = async () => {
        const request = ++syncId;
        const ownsRequest = () => ownsCommand() && syncId === request;
        const isCurrent = () => ownsRequest() && session.selection.isCurrent();
        try {
          const pending = pendingCommits.current.get(selectedProject.workspaceRoot);
          const overview = await api.getProjectOverview(selectedProject.rootPath);
          if (!isCurrent()) return;
          if (pending && pendingCommits.current.get(selectedProject.workspaceRoot) === pending) {
            pendingCommits.current.delete(selectedProject.workspaceRoot);
          }
          const previousSyncError = syncError;
          syncError = null;
          const canvasId = overview.activeCanvasId ?? null;
          if (canvasId !== selectedCanvasId || canvasId !== session.canvasId || session.needsOpen) {
            if (!(await openCanvas(overview, canvasId))) return;
          } else {
            await refreshProjectDerivedState({
              includeLayout: true,
              isOwnerCurrent: isCurrent,
              throwOnErrors: true
            });
          }
          if (!isCurrent()) return;
          session.needsSync = false;
          if (previousSyncError !== null && commandError === null) setError(null);
          else publishErrors();
        } catch (caught) {
          if (isCurrent()) {
            syncError = errorMessage(caught);
            publishErrors();
          }
        }
      };
      if (command === "synchronize") {
        session.needsSync = true;
        owner.synchronize = synchronize;
        await synchronize();
        return;
      }
      const canvas = desktopCanvasReference(selectedProject, session.canvasId);
      const mutation =
        command === "undo" ? api.undoPlanGraphCommand(canvas) : api.redoPlanGraphCommand(canvas);
      if (session.needsOpen) void openCanvas(selectedProject, session.canvasId);
      let committed = false;
      try {
        const result = await mutation;
        committed = result.ok || !!result.committed;
        if (!result.ok)
          commandError = result.diagnostics.map((diagnostic) => diagnostic.message).join("\n");
      } catch (caught) {
        commandError = errorMessage(caught);
      }
      if (committed) onHistoryCommit(selectedProject.workspaceRoot);
      if (!session.selection.isCurrent()) {
        if (committed) {
          pendingCommits.current.set(selectedProject.workspaceRoot, {
            rootPath: selectedProject.rootPath
          });
          await refreshSelectedProject.current?.();
        }
        return;
      }
      if (committed) session.needsSync = true;
      if (!ownsCommand()) {
        if (committed) await session.command.synchronize?.();
        return;
      }
      publishErrors();
      owner.synchronize = synchronize;
      if (session.needsSync) await synchronize();
    },
    [
      beginProjectNavigation,
      captureProjectSelection,
      onHistoryCommit,
      openProjectInSession,
      refreshProjectDerivedState,
      selectedCanvasId,
      selectedProject,
      setError
    ]
  );

  useLayoutEffect(() => {
    const selection = captureProjectSelection();
    const refresh = async () => {
      if (!selectedProject || projectLoading || !selection.isCurrent()) return;
      const pending = pendingCommits.current.get(selectedProject.workspaceRoot);
      if (!pending || pending.rootPath !== selectedProject.rootPath || pending.reading?.isCurrent())
        return;
      pending.reading = selection;
      await runGraphHistoryCommand("synchronize");
    };
    refreshSelectedProject.current = refresh;
    void refresh();
    return () => {
      refreshSelectedProject.current = null;
    };
  });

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
