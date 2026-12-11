import type { NotificationScope } from "../notificationIdentity";
import { useCallback, useEffect, useMemo, type Dispatch, type SetStateAction } from "react";
import {
  parsePersistedWorkspaceCanvasLocator,
  type CanvasLocator,
  type WorkspaceCanvasLocator
} from "../../shared/canvasLocator";
import { collaborationBridge } from "../bridge";
import { canvasReplicaProjectionToDesktopGraph } from "../collaboration/canvasReplicaGraphAdapter";
import { workspaceCanvasAuthorityKey } from "../collaboration/workspaceCanvasAuthority";
import { collaborationSurfaceCanvasIdForView } from "../collaboration/workspaceCollaborationScope";
import type { createTranslator } from "../i18n";
import type {
  AppView,
  DesktopSettingsUpdate,
  DesktopUiSettings,
  PersistDesktopSettings
} from "../types";
import { useCollaborationSurface } from "./useCollaborationSurface";
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";
import { useDesktopProject } from "./useDesktopProject";
import { useRemoteCanvasWorkspace } from "./useRemoteCanvasWorkspace";
import { useWorkspaceCanvasCommands } from "./useWorkspaceCanvasCommands";
import { useWorkspaceRuntime } from "./useWorkspaceRuntime";

type UseProjectWorkspaceAuthorityInput = {
  activeView: AppView;
  captureErrorClear: CaptureDesktopErrorClear;
  settings: Pick<
    DesktopUiSettings,
    | "lastOpenedWorkspaceLocator"
    | "runtimePath"
    | "planweaveHome"
    | "projectPins"
    | "pinnedProjectIds"
  >;
  settingsHydrated: boolean;
  setActiveView: Dispatch<SetStateAction<AppView>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setSuccessMessage: Dispatch<SetStateAction<string | null>>;
  t: ReturnType<typeof createTranslator>;
  updateSettings: (update: DesktopSettingsUpdate) => void;
  updateSettingsAndWait: PersistDesktopSettings;
};

/** Selects exactly one startup Canvas authority and composes its renderer session. */
export function useProjectWorkspaceAuthority(input: UseProjectWorkspaceAuthorityInput) {
  const persistedWorkspaceLocator = useMemo(
    () => parsePersistedWorkspaceCanvasLocator(input.settings.lastOpenedWorkspaceLocator),
    [input.settings.lastOpenedWorkspaceLocator]
  );
  const desktopProject = useDesktopProject({
    captureErrorClear: input.captureErrorClear,
    planweaveHome: input.settings.planweaveHome,
    autoSelectInitialProject: persistedWorkspaceLocator === null,
    initialProjectPath: input.settings.runtimePath,
    setError: input.setError,
    settingsHydrated: input.settingsHydrated,
    pinSettings: { settings: input.settings, persist: input.updateSettingsAndWait },
    t: input.t,
    updateSettings: input.updateSettings
  });
  const {
    beginProjectNavigation,
    graph: localGraph,
    layout: localLayout,
    projectLoading,
    selectedCanvasId,
    selectedProject,
    setSelectedCanvasId,
    setSelectedProject
  } = desktopProject;

  const persistWorkspaceLocator = useCallback(
    (locator: WorkspaceCanvasLocator) => {
      input.updateSettings({ lastOpenedWorkspaceLocator: locator });
    },
    [input.updateSettings]
  );
  const clearPersistedWorkspaceLocator = useCallback(() => {
    input.updateSettings({ lastOpenedWorkspaceLocator: null });
  }, [input.updateSettings]);
  const remoteWorkspace = useRemoteCanvasWorkspace({
    lastOpenedWorkspaceLocator: persistedWorkspaceLocator,
    localProjectId: selectedProject?.projectId,
    onWorkspaceLocatorCleared: clearPersistedWorkspaceLocator,
    onWorkspaceLocatorOpened: persistWorkspaceLocator
  });
  const selectRemoteCanvas = useCallback(
    (canvas: Parameters<typeof remoteWorkspace.select>[0]) => {
      beginProjectNavigation();
      setSelectedProject(null);
      setSelectedCanvasId(null);
      remoteWorkspace.select(canvas);
      input.setActiveView("graph");
    },
    [
      beginProjectNavigation,
      input.setActiveView,
      remoteWorkspace.select,
      setSelectedCanvasId,
      setSelectedProject
    ]
  );
  const openWorkspaceCanvasLocator = useCallback(
    (locator: WorkspaceCanvasLocator) => {
      beginProjectNavigation();
      setSelectedProject(null);
      setSelectedCanvasId(null);
      remoteWorkspace.openLocator(locator);
      input.setActiveView("graph");
    },
    [
      beginProjectNavigation,
      input.setActiveView,
      remoteWorkspace.openLocator,
      setSelectedCanvasId,
      setSelectedProject
    ]
  );
  const canvasLocator = useMemo<CanvasLocator | null>(
    () =>
      remoteWorkspace.locator ??
      (selectedProject && selectedCanvasId
        ? {
            kind: "local",
            projectId: selectedProject.projectId,
            canvasId: selectedCanvasId
          }
        : null),
    [remoteWorkspace.locator, selectedCanvasId, selectedProject]
  );
  const canvasBinding = useMemo(
    () =>
      canvasLocator?.kind === "workspace"
        ? {
            kind: "remote" as const,
            workspaceId: canvasLocator.workspaceId,
            projectId: canvasLocator.projectId,
            canvasId: canvasLocator.canvasId
          }
        : null,
    [canvasLocator]
  );
  const activeCanvasId = canvasLocator?.canvasId ?? selectedCanvasId;
  const projectLoadingForAuthority = canvasLocator?.kind === "workspace" ? false : projectLoading;
  const collaborationSurface = useCollaborationSurface({
    binding: canvasBinding,
    canvasId: collaborationSurfaceCanvasIdForView(input.activeView, activeCanvasId),
    localProjectId: selectedProject?.projectId ?? null,
    t: input.t
  });
  const workspaceCanvasCommands = useWorkspaceCanvasCommands({
    api: collaborationBridge,
    authorityKey: workspaceCanvasAuthorityKey(
      input.settings.planweaveHome,
      collaborationSurface.status
    ),
    locator:
      canvasLocator?.kind === "workspace" &&
      (!collaborationSurface.activeProfileId ||
        (collaborationSurface.activeProfileId === canvasLocator.connectionProfileId &&
          collaborationSurface.activeProjectId === canvasLocator.projectId))
        ? canvasLocator
        : null,
    sessionConnected: collaborationSurface.sessionConnected,
    t: input.t
  });
  useEffect(() => {
    const message = workspaceCanvasCommands.snapshot.lastError;
    if (canvasLocator?.kind !== "workspace" || !message) return;
    input.setError(message);
    return () => input.setError((current) => (current === message ? null : current));
  }, [canvasLocator, input.setError, workspaceCanvasCommands.snapshot.lastError]);
  const graph = useMemo(
    () =>
      workspaceCanvasCommands.projection
        ? canvasReplicaProjectionToDesktopGraph(workspaceCanvasCommands.projection, localGraph)
        : remoteWorkspace.binding
          ? null
          : localGraph,
    [localGraph, remoteWorkspace.binding, workspaceCanvasCommands.projection]
  );
  const layout = workspaceCanvasCommands.layout ?? (remoteWorkspace.binding ? null : localLayout);
  const collaborationRuntime = useWorkspaceRuntime({
    activeProfileId: collaborationSurface.activeProfileId,
    activeProjectId: collaborationSurface.activeProjectId,
    graph,
    sessionConnected:
      collaborationSurface.status === null ? null : collaborationSurface.sessionConnected,
    binding: canvasBinding,
    initialRuntimeAvailability: workspaceCanvasCommands.initialRuntimeAvailability,
    locator: canvasLocator,
    setError: input.setError,
    setSuccessMessage: input.setSuccessMessage,
    t: input.t
  });

  const graphNotificationScope: NotificationScope | null = collaborationRuntime.graph
    ? canvasLocator?.kind === "workspace"
      ? canvasLocator
      : selectedProject && selectedCanvasId
        ? { projectRoot: selectedProject.rootPath, canvasId: selectedCanvasId }
        : null
    : null;

  return {
    graphNotificationScope,
    activeCanvasId,
    canvasBinding,
    canvasLocator,
    collaborationRuntime,
    collaborationSurface,
    desktopProject,
    graph: collaborationRuntime.graph,
    layout,
    openWorkspaceCanvasLocator,
    projectLoadingForAuthority,
    remoteWorkspace,
    selectRemoteCanvas,
    workspaceCanvasCommands: workspaceCanvasCommands
  };
}
