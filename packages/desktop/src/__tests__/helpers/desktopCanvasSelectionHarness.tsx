import { act, renderHook } from "@testing-library/react";
import type { DesktopBridgeApi, DesktopProjectSummary } from "@planweave-ai/runtime";
import { useCallback } from "react";
import { expect, vi } from "vitest";
import { createDesktopBridgeMock } from "../desktopBridgeMock";
import {
  project,
  projectDiagnostics,
  projectSnapshot,
  successfulFileSync
} from "./desktopProjectFixtures";
import { autoRunState } from "./autoRunControlHarness";
import type { DesktopSettingsUpdate } from "../../renderer/types";
import { createTranslator } from "../../renderer/i18n";

export async function harness(autoSelectInitialProject = false) {
  const view = { version: 0 };
  const bridge = createDesktopBridgeMock({
    listProjects: vi.fn().mockResolvedValue([project]),
    refreshPackageFileChanges: vi
      .fn<DesktopBridgeApi["refreshPackageFileChanges"]>()
      .mockResolvedValue(successfulFileSync),
    getActiveTaskCanvasId: vi
      .fn<DesktopBridgeApi["getActiveTaskCanvasId"]>()
      .mockResolvedValue("canvas-main"),
    selectTaskCanvas: vi.fn<DesktopBridgeApi["selectTaskCanvas"]>(async (_root, id) => id),
    getDesktopProjectSnapshot: vi.fn<DesktopBridgeApi["getDesktopProjectSnapshot"]>(async (ref) => {
      const snapshot = projectSnapshot();
      return projectSnapshot({
        graph: snapshot.graph && {
          ...snapshot.graph,
          projectTitle: `${ref.projectRoot}:${ref.canvasId}`
        }
      });
    }),
    getDesktopGraphDiagnostics: vi.fn().mockResolvedValue(projectDiagnostics()),
    getLatestAutoRunSummaryWithDiagnostics: vi.fn<
      DesktopBridgeApi["getLatestAutoRunSummaryWithDiagnostics"]
    >(async (ref) => ({
      state: autoRunState({
        projectRoot: ref.projectRoot,
        canvasId: ref.canvasId ?? null,
        runId: `RUN-${ref.projectRoot}-${ref.canvasId}`
      }),
      diagnostics: [{ code: `summary-${ref.canvasId}`, message: "Current scope" }]
    }))
  });
  vi.stubGlobal("planweave", bridge);
  vi.resetModules();
  const { useDesktopErrorState } = await import("../../renderer/hooks/useDesktopErrorState");
  const { useDesktopProject } = await import("../../renderer/hooks/useDesktopProject");
  const { useDesktopProjectSession } = await import(
    "../../renderer/hooks/useDesktopProjectSession"
  );
  const { useLocalProjectActions } = await import("../../renderer/hooks/useLocalProjectActions");
  const setError = vi.fn();
  const clearSelectedBlockRecords = vi.fn();
  const updateSettings = vi.fn();
  const hook = renderHook(
    ({
      home,
      updateSettings
    }: {
      home: string;
      updateSettings: (update: DesktopSettingsUpdate) => void;
    }) => {
      const { error, setError: showError, captureErrorClear } = useDesktopErrorState();
      const reportError = useCallback(
        (message: string | null) => {
          setError(message);
          showError(message);
        },
        [showError]
      );
      const state = useDesktopProject({
        captureErrorClear,
        planweaveHome: home,
        autoSelectInitialProject,
        setError: reportError,
        t: createTranslator("en"),
        updateSettings
      });
      const session = useDesktopProjectSession({
        captureErrorClear,
        projectState: state,
        language: "en",
        setError: reportError,
        clearSelectedBlockRecords,
        selectBlock: vi.fn(),
        setActiveView: vi.fn(),
        setBlockInspectorOpen: vi.fn(),
        setSelectedBlock: vi.fn(),
        setSelectedRunRecord: vi.fn()
      });
      const local = useLocalProjectActions({
        desktopProject: state,
        clearRemoteWorkspace: vi.fn(),
        captureViewNavigation: () => {
          const version = view.version;
          return () => view.version === version;
        },
        getPendingCanvasWrites: session.getPendingCanvasWrites,
        invalidateCanvasReload: session.invalidateCanvasReload,
        openProjectInSession: session.openProject,
        setError: reportError
      });
      return { state, session, local, error, reportError };
    },
    { initialProps: { home: "/tmp/selection-home-a", updateSettings } }
  );
  await act(async () => {
    await hook.result.current.session.openProject(project, "canvas-main", {
      recordCanvasSelection: false
    });
  });
  return { ...hook, bridge, setError, clearSelectedBlockRecords, updateSettings, view };
}

export function otherProject(): DesktopProjectSummary {
  return {
    ...project,
    projectId: "P-B",
    rootPath: "/tmp/selection-project-b",
    workspaceRoot: "/tmp/selection-workspace-b"
  };
}

export function expectScope(
  h: Awaited<ReturnType<typeof harness>>,
  target: DesktopProjectSummary,
  canvasId: string
) {
  expect(h.result.current.state.selectedProject?.rootPath).toBe(target.rootPath);
  expect(h.result.current.state.selectedCanvasId).toBe(canvasId);
  expect(h.result.current.state.graph?.projectTitle).toBe(`${target.rootPath}:${canvasId}`);
  expect(h.result.current.session.autoRunState).toMatchObject({
    projectRoot: target.rootPath,
    canvasId
  });
  expect(h.result.current.session.autoRunDiagnostics).toEqual([
    { code: `summary-${canvasId}`, message: "Current scope" }
  ]);
  expect(h.result.current.state.projectLoading).toBe(false);
}
