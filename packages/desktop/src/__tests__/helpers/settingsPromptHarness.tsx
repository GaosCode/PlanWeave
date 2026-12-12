import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { useDesktopErrorState } from "../../renderer/hooks/useDesktopErrorState";
import type { DesktopBridgeApi, DesktopProjectSummary } from "@planweave-ai/runtime";
import { expect, vi } from "vitest";
import { createDesktopBridgeMock } from "../desktopBridgeMock";
import { project, projectSnapshot } from "./desktopProjectFixtures";
import { defaultDesktopSettings } from "../../renderer/settings";
import { createTranslator } from "../../renderer/i18n";

export async function harness(
  globalBody = "global-base",
  onCommit?: (
    selection: DesktopProjectSummary | null,
    session: ReturnType<
      typeof import("../../renderer/hooks/useDesktopProjectSession").useDesktopProjectSession
    >,
    error: string | null
  ) => void
) {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  const policies = new Map<string, boolean>();
  const promptFiles = new Map<string, string>();
  const listeners = new Set<Parameters<DesktopBridgeApi["onPackageFileChanged"]>[0]>();
  const bridge = createDesktopBridgeMock({
    onPackageFileChanged: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    readProjectPrompt: vi.fn<DesktopBridgeApi["readProjectPrompt"]>(
      async (root) => promptFiles.get(root) ?? `base-${root}`
    ),
    listProjects: vi.fn().mockResolvedValue([]),
    readGlobalPrompt: vi.fn().mockResolvedValue(globalBody),
    updateGlobalPrompt: vi.fn<DesktopBridgeApi["updateGlobalPrompt"]>(async (text) => text),
    updateProjectPrompt: vi.fn<DesktopBridgeApi["updateProjectPrompt"]>(async (root, text) => {
      promptFiles.set(root, text);
      return text;
    }),
    updateProjectPromptPolicy: vi.fn<DesktopBridgeApi["updateProjectPromptPolicy"]>(
      async (root, patch) => {
        const includeGlobalPrompt = patch.includeGlobalPrompt !== false;
        policies.set(root, includeGlobalPrompt);
        return { includeGlobalPrompt };
      }
    ),
    readProjectPromptPolicy: vi.fn<DesktopBridgeApi["readProjectPromptPolicy"]>(async (root) => ({
      includeGlobalPrompt: policies.get(root) ?? true
    })),
    getDesktopProjectSnapshot: vi.fn<DesktopBridgeApi["getDesktopProjectSnapshot"]>(async (ref) =>
      projectSnapshot({
        projectPromptMarkdown: `base-${ref.projectRoot}`,
        projectPromptPolicy: { includeGlobalPrompt: true }
      })
    )
  });
  vi.stubGlobal("planweave", bridge);
  vi.resetModules();
  const { useGlobalPrompt } = await import("../../renderer/hooks/useGlobalPrompt");
  const { useDesktopProject } = await import("../../renderer/hooks/useDesktopProject");
  const { useDesktopProjectSession } = await import(
    "../../renderer/hooks/useDesktopProjectSession"
  );
  const { useLocalProjectActions } = await import("../../renderer/hooks/useLocalProjectActions");
  const { SettingsView } = await import("../../renderer/views/SettingsView");
  const setError = vi.fn();
  const updateSettings = vi.fn();
  const t = createTranslator("en");
  const noop = () => undefined;
  const sessionActions = {
    captureErrorClear: () => noop,
    clearSelectedBlockRecords: noop,
    language: "en" as const,
    selectBlock: async () => undefined,
    setActiveView: noop,
    setBlockInspectorOpen: noop,
    setError,
    setSelectedBlock: noop,
    setSelectedRunRecord: noop
  };
  let actions!: ReturnType<typeof useLocalProjectActions>;
  let current!: ReturnType<typeof useDesktopProjectSession> & ReturnType<typeof useGlobalPrompt>;
  let currentError: string | null = null;
  function App({ home }: { home: string }) {
    const errorState = useDesktopErrorState();
    currentError = errorState.error;
    setError.mockImplementation(errorState.setError);
    const local = useDesktopProject({
      captureErrorClear: errorState.captureErrorClear,
      planweaveHome: home,
      setError,
      t,
      updateSettings,
      autoSelectInitialProject: false
    });
    const session = useDesktopProjectSession({ ...sessionActions, projectState: local });
    actions = useLocalProjectActions({
      desktopProject: local,
      clearRemoteWorkspace: noop,
      captureViewNavigation: () => () => true,
      getPendingCanvasWrites: session.getPendingCanvasWrites,
      invalidateCanvasReload: session.invalidateCanvasReload,
      openProjectInSession: session.openProject,
      setError
    });
    const global = useGlobalPrompt(setError, home, errorState.captureErrorClear);
    current = { ...session, ...global };
    return (
      <SettingsView
        agentDetectionRefreshing={false}
        agents={[]}
        graph={local.graph}
        language="en"
        refreshAgentDetections={async () => undefined}
        refreshRuntimeTools={async () => undefined}
        runtimeTools={{ tmux: { available: true, command: "tmux" } }}
        projects={local.projects.length ? local.projects : [project]}
        selectedProject={local.selectedProject}
        selectedCanvasId={local.selectedCanvasId}
        loadProject={actions.openLocalProject}
        setActiveView={vi.fn()}
        setError={setError}
        settings={{ ...defaultDesktopSettings, planweaveHome: home }}
        t={t}
        updateSettings={updateSettings}
        updateSettingsAndWait={async () => undefined}
        globalPromptMarkdown={global.globalPromptMarkdown}
        updateGlobalPrompt={global.updateGlobalPrompt}
        awaitingReplacementPrompt={local.awaitingReplacementPrompt}
        projectPromptSaveReady={local.projectPromptSaveReady}
        projectPromptMarkdown={local.projectPromptMarkdown}
        projectPromptPolicy={local.projectPromptPolicy}
        updateProjectPrompt={local.updateProjectPrompt}
        updateProjectPromptPolicy={local.updateProjectPromptPolicy}
      />
    );
  }
  const view = render(<App home="home-a" />, {
    wrapper: ({ children }) =>
      onCommit ? (
        <Profiler
          id="settings"
          onRender={() => onCommit(current.selectedProject, current, currentError)}
        >
          {children}
        </Profiler>
      ) : (
        children
      )
  });
  await waitFor(() => expect(current.globalPromptMarkdown).toBe(globalBody));
  await act(async () => {
    await current.loadProject(project);
  });
  setError.mockClear();
  return {
    bridge,
    promptFiles,
    view,
    setError,
    async publishProjectBody(markdown: string) {
      vi.mocked(bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(
        projectSnapshot({ projectPromptMarkdown: markdown })
      );
      await act(async () => current.refreshProjectDerivedState({ includePrompt: true }));
    },
    notifyFileChange(
      registration: Parameters<DesktopBridgeApi["watchPackageFiles"]>[0],
      path: string
    ) {
      for (const listener of listeners)
        listener({
          ...registration,
          canvasId: registration.canvasId ?? null,
          paths: [path],
          triggeredAt: new Date().toISOString()
        });
    },
    get openLocalProject() {
      return actions.openLocalProject;
    },
    async openFromCatalog(id: string, canvasId?: string) {
      const entry = current.projects.find((item) => item.projectId === id);
      if (!entry) throw new Error(`Missing project ${id}`);
      await act(async () => actions.openLocalProject(entry, canvasId));
    },
    get error() {
      return currentError;
    },
    get current() {
      return current;
    },
    setHome(home: string) {
      view.rerender(<App home={home} />);
    },
    async selectProjectInHome(home: string) {
      const registeredProject = { ...project, workspaceRoot: `/${home}/workspace` };
      vi.mocked(bridge.listProjects).mockResolvedValueOnce([registeredProject]);
      view.rerender(<App home={home} />);
      await waitFor(() => expect(current.projects).toEqual([registeredProject]));
      expect(current.selectedProject).toBeNull();
      expect(current.projectPromptMarkdown).toBeNull();
      await act(async () => {
        await current.loadProject(registeredProject);
      });
    }
  };
}
export function textbox(kind: "Global" | "Project") {
  return screen.getByRole("textbox", { name: `${kind} Prompt` });
}
export function save(kind: "Global" | "Project") {
  fireEvent.click(screen.getByRole("button", { name: `Save ${kind} Prompt` }));
}
