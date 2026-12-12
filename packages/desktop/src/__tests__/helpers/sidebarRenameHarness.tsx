import { useDesktopErrorState } from "../../renderer/hooks/useDesktopErrorState";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useCallback, useEffect, useRef, useState } from "react";
import { expect, vi } from "vitest";
import type { DesktopBridgeApi, DesktopProjectSummary } from "@planweave-ai/runtime";
import { useDesktopProject } from "../../renderer/hooks/useDesktopProject";
import { useDesktopProjectSession } from "../../renderer/hooks/useDesktopProjectSession";
import { useDesktopProjectActions } from "../../renderer/hooks/useDesktopProjectActions";
import { useLocalProjectActions } from "../../renderer/hooks/useLocalProjectActions";
import { usePackageFileSync } from "../../renderer/hooks/usePackageFileSync";
import { ProjectSidebar } from "../../renderer/sidebar/ProjectSidebar";
import { createTranslator } from "../../renderer/i18n";
import type { AppView, DesktopSettingsUpdate, PersistDesktopSettings } from "../../renderer/types";
import {
  defaultDesktopSettings,
  mergeDesktopSettings,
  type PlanWeaveDesktopSettingsApi
} from "../../shared/desktopSettings";
import type { DesktopProjectPin } from "../../shared/desktopProjectPins";
import { useDesktopSettingsBridge } from "../../renderer/hooks/useDesktopSettingsBridge";
import { project } from "./desktopProjectFixtures";

export type RenameKind = "project" | "canvas";
const t = createTranslator("en");
const ignore = () => undefined;
const captureViewNavigation = () => () => true;
export const secondProject = {
  ...project,
  projectId: "P-002",
  name: "Other project",
  rootPath: "/tmp/other",
  workspaceRoot: "/tmp/other"
};
export const thirdProject = {
  ...secondProject,
  projectId: "P-003",
  name: "Third project",
  rootPath: "/tmp/third",
  workspaceRoot: "/tmp/third"
};
const secondCanvas = { ...project.taskCanvases[0], canvasId: "canvas-other", name: "Other canvas" };
export const initialProject = { ...project, taskCanvases: [...project.taskCanvases, secondCanvas] };

export function projectRenameArguments(
  project: DesktopProjectSummary,
  name: string
): Parameters<DesktopBridgeApi["renameProject"]> {
  return [
    project.projectId,
    name,
    {
      createdAt: project.createdAt,
      kind: project.kind,
      rootPath: project.rootPath,
      workspaceRoot: project.workspaceRoot,
      ...(project.managedDirectoryIdentity
        ? { managedDirectoryIdentity: project.managedDirectoryIdentity }
        : {}),
      ...(project.workspaceDirectoryIdentity
        ? { workspaceDirectoryIdentity: project.workspaceDirectoryIdentity }
        : {})
    }
  ];
}

type RenameSidebarProps = {
  targetProjectId?: string;
  targetCanvasId?: string;
  activeView?: AppView;
  collapsed?: boolean;
  sidebarVisible?: boolean;
  onError: (error: string | null) => void;
  initialSelection?: DesktopProjectSummary;
  initialPinnedProjectIds?: string[];
  initialProjectPins?: DesktopProjectPin[];
  settingsApi?: PlanWeaveDesktopSettingsApi;
  home?: string;
  syncFiles?: boolean;
};

function SidebarFileSync({
  home,
  state,
  session,
  setError
}: {
  home: string;
  state: ReturnType<typeof useDesktopProject>;
  session: ReturnType<typeof useDesktopProjectSession>;
  setError: (message: string | null) => void;
}) {
  usePackageFileSync({
    planweaveHome: home,
    reloadCurrentCanvas: session.reloadCurrentCanvas,
    refreshProjectDerivedState: state.refreshProjectDerivedState,
    selectedCanvasId: state.selectedCanvasId,
    selectedProject: state.selectedProject,
    setError,
    setFileSyncDiagnostics: ignore,
    setLastFileChange: ignore
  });
  return null;
}

export function RenameSidebar({
  targetProjectId = project.projectId,
  targetCanvasId = "canvas-main",
  activeView = "graph",
  collapsed = false,
  sidebarVisible = true,
  onError,
  initialSelection = initialProject,
  initialPinnedProjectIds,
  initialProjectPins,
  settingsApi,
  home = "/tmp/sidebar-rename-test",
  syncFiles = false
}: RenameSidebarProps) {
  const { error, setError, captureErrorClear } = useDesktopErrorState();
  const [localSettings, setSettings] = useState(() =>
    mergeDesktopSettings(defaultDesktopSettings, {
      planweaveHome: home,
      pinnedProjectIds: initialPinnedProjectIds ?? [],
      projectPins: initialProjectPins
    })
  );
  const settingsRef = useRef(localSettings);
  const homeRef = useRef(home);
  homeRef.current = home;
  const persistSettings = useCallback<PersistDesktopSettings>((update) => {
    const current = settingsRef.current;
    const inHome =
      current.planweaveHome === homeRef.current
        ? current
        : mergeDesktopSettings(current, { planweaveHome: homeRef.current });
    const next = mergeDesktopSettings(
      inHome,
      typeof update === "function" ? update(inHome) : update
    );
    settingsRef.current = next;
    setSettings(next);
    return Promise.resolve();
  }, []);
  const updateLocalSettings = useCallback(
    (update: DesktopSettingsUpdate) => {
      void persistSettings(update);
    },
    [persistSettings]
  );
  const publishError = useCallback(
    (message: string | null) => {
      setError(message);
      onError(message);
    },
    [onError, setError]
  );
  const liveSettings = useDesktopSettingsBridge({
    settingsApi: settingsApi ?? null,
    allowInMemoryFallback: true,
    setError: publishError
  });
  const settings = settingsApi ? liveSettings.settings : localSettings;
  const updateSettings = settingsApi ? liveSettings.updateSettings : updateLocalSettings;
  const state = useDesktopProject({
    captureErrorClear,
    planweaveHome: home,
    autoSelectInitialProject: false,
    settingsHydrated: !settingsApi || liveSettings.settingsHydrated,
    pinSettings: {
      settings,
      persist: settingsApi ? liveSettings.updateSettingsAndWait : persistSettings
    },
    setError: publishError,
    t,
    updateSettings
  });
  const session = useDesktopProjectSession({
    captureErrorClear,
    projectState: state,
    language: "en",
    setError: publishError,
    clearSelectedBlockRecords: ignore,
    selectBlock: vi.fn(),
    setActiveView: ignore,
    setBlockInspectorOpen: ignore,
    setSelectedBlock: ignore,
    setSelectedRunRecord: ignore
  });
  const { openLocalProject } = useLocalProjectActions({
    desktopProject: state,
    clearRemoteWorkspace: ignore,
    captureViewNavigation,
    getPendingCanvasWrites: state.getPendingCanvasWrites,
    invalidateCanvasReload: session.invalidateCanvasReload,
    openProjectInSession: session.openProject,
    setError: publishError
  });
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const hasProjects = state.projects.length > 0;
  useEffect(() => {
    if (!hasProjects) return;
    void sessionRef.current.openProject(
      targetProjectId === project.projectId
        ? initialSelection
        : targetProjectId === secondProject.projectId
          ? secondProject
          : thirdProject,
      targetCanvasId,
      { recordCanvasSelection: false }
    );
  }, [hasProjects, initialSelection, targetProjectId, targetCanvasId]);
  const actions = useDesktopProjectActions({
    captureErrorClear,
    clearReviewTaskSelection: ignore,
    createTaskCanvas: session.createTaskCanvas,
    createProjectFromTaskCanvas: session.createProjectFromTaskCanvas,
    deleteTaskCanvas: session.deleteTaskCanvas,
    duplicateTaskCanvas: session.duplicateTaskCanvas,
    renameTaskCanvas: session.renameTaskCanvas,
    projectState: state,
    refreshProjectSummary: state.refreshProjectSummary,
    removeProject: state.removeProject,
    setActiveView: ignore,
    setError: publishError,
    t
  });
  return (
    <>
      {syncFiles ? (
        <SidebarFileSync home={home} state={state} session={session} setError={publishError} />
      ) : null}
      {error ? <div role="alert">{error}</div> : null}
      <button
        type="button"
        onClick={() =>
          void state.refreshProjectDerivedState({ includeLayout: true, includePrompt: true })
        }
      >
        Refresh canvas data
      </button>
      <output data-testid="rename-project-state">
        {JSON.stringify({
          selected: state.selectedProject?.projectId,
          canvas: state.selectedCanvasId,
          graph: state.graph?.projectTitle ?? null,
          task: state.graph?.tasks[0]?.title ?? null,
          layout: state.layout?.projectId ?? null,
          layoutUpdatedAt: state.layout?.updatedAt ?? null,
          prompt: state.projectPromptMarkdown,
          loading: state.projectLoading,
          refreshing: state.projectRefreshing,
          pinned: settings.pinnedProjectIds,
          projectPins: settings.projectPins
        })}
      </output>
      {sidebarVisible ? (
        <ProjectSidebar
          {...actions}
          activeView={activeView}
          collapsed={collapsed}
          expandedProjectId={state.selectedProject?.projectId ?? null}
          graph={null}
          handleDeleteTaskNode={vi.fn()}
          handleOpenProject={state.handleOpenProject}
          handleRefreshProjects={state.refreshProjects}
          handleRevealTaskNode={ignore}
          handleTaskPanelSelect={ignore}
          loadProject={openLocalProject}
          notificationItems={[]}
          onToggleSidebar={ignore}
          onTogglePinnedProject={state.setProjectPinned}
          pinnedProjectIds={state.pinnedProjectIds}
          projectRefreshing={state.projectRefreshing}
          projects={state.orderedProjects}
          resetLayout={vi.fn()}
          selectedProject={state.selectedProject}
          selectedCanvasId={state.selectedCanvasId}
          selectedTaskPanelId={null}
          setActiveView={ignore}
          t={t}
        />
      ) : null}
    </>
  );
}

export async function openRename(kind: RenameKind, target = "main") {
  const label = kind === "project" ? "Project name" : "Task canvas name";
  const name =
    kind === "project"
      ? target === "main"
        ? "Demo project"
        : "Other project"
      : target === "main"
        ? /Main canvas\s*2/
        : /Other canvas\s*2/;
  fireEvent.contextMenu(await screen.findByRole("button", { name }));
  await userEvent.click(
    await screen.findByText(kind === "project" ? "Rename project" : "Rename task canvas")
  );
  const input = screen.getByRole("textbox", { name: label });
  await waitFor(() => expect(input).toHaveFocus());
  return input;
}
