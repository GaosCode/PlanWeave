/* @vitest-environment jsdom */

import type {
  DesktopAutoRunRetrospectiveSummary,
  DesktopProjectSummary
} from "@planweave-ai/runtime";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  autoRunState,
  cleanupAutoRunControlTestEnvironment,
  createDesktopBridgeMock,
  createTranslator,
  loadAutoRunControl,
  project,
  selectedBlock,
  stubAutoRunControlBridge
} from "./helpers/autoRunControlHarness";
import { deferred } from "./helpers/desktopProjectFixtures";

afterEach(() => {
  cleanupAutoRunControlTestEnvironment();
});

describe("auto run control hook retrospective", () => {
  it.each([
    ["getAutoRunRetrospective", "refresh first"],
    ["getAutoRunRetrospective", "retrospective first"],
    ["getLatestAutoRunRetrospective", "refresh first"],
    ["getLatestAutoRunRetrospective", "retrospective first"]
  ] as const)("keeps the manual refresh error for %s with %s", async (method, order) => {
    const run =
      method === "getAutoRunRetrospective"
        ? autoRunState({ phase: "blocked", stepCount: 1 })
        : null;
    const retrospective = deferred<DesktopAutoRunRetrospectiveSummary | null>();
    const projectList = deferred<DesktopProjectSummary[]>();
    const refreshError = "EACCES: permission denied, scandir '/tmp/home/projects'";
    const retrospectiveError = "EACCES: permission denied, open '/tmp/demo/auto-runs/state.json'";
    const bridge = stubAutoRunControlBridge(
      createDesktopBridgeMock({
        listProjects: vi.fn().mockReturnValue(projectList.promise),
        [method]: vi.fn().mockReturnValue(retrospective.promise)
      })
    );
    vi.resetModules();
    const { useAutoRunController } = await import("../renderer/controllers/AutoRunController");
    const { useDesktopErrorState } = await import("../renderer/hooks/useDesktopErrorState");
    const { useDesktopProject } = await import("../renderer/hooks/useDesktopProject");
    const t = createTranslator("en");
    const updateSettings = vi.fn();
    const setAutoRunState = vi.fn();
    const { result } = renderHook(() => {
      const { error, setError, captureErrorClear } = useDesktopErrorState();
      const { refreshProjects } = useDesktopProject({
        captureErrorClear,
        planweaveHome: "/tmp/home",
        setError,
        settingsHydrated: false,
        t,
        updateSettings
      });
      useAutoRunController({
        autoRunState: run,
        captureErrorClear,
        onAutoRunDerivedStateRefresh: vi.fn(),
        onPositionCommit: vi.fn(),
        openRunWorkspace: vi.fn(),
        position: null,
        runtimeAvailability: { kind: "not_applicable" },
        selectedBlock: null,
        selectedCanvasId: "canvas-main",
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState,
        setError,
        t,
        tmuxMonitoringEnabled: false
      });
      return { refreshProjects, error };
    });

    const ref = { projectRoot: project.rootPath, canvasId: "canvas-main" };
    expect(bridge[method]).toHaveBeenCalledExactlyOnceWith(...(run ? [ref, run.runId] : [ref]));
    expect(
      run ? bridge.getLatestAutoRunRetrospective : bridge.getAutoRunRetrospective
    ).not.toHaveBeenCalled();

    let refresh = Promise.resolve(false);
    act(() => {
      refresh = result.current.refreshProjects();
    });
    expect(bridge.listProjects).toHaveBeenCalledTimes(1);

    const failRefresh = async () => {
      await act(async () => {
        projectList.reject(new Error(refreshError));
        expect(await refresh).toBe(false);
      });
      expect(result.current.error).toBe(refreshError);
    };
    const failRetrospective = async () => {
      await act(async () => {
        retrospective.reject(new Error(retrospectiveError));
      });
    };

    if (order === "refresh first") {
      await failRefresh();
      await failRetrospective();
    } else {
      await failRetrospective();
      expect(result.current.error).toBe(retrospectiveError);
      await failRefresh();
    }

    expect(result.current.error).toBe(refreshError);
    expect(setAutoRunState).not.toHaveBeenCalled();
  });

  it("loads retrospective only for non-active auto-run states", async () => {
    const runningState = autoRunState({ phase: "running", runId: "DESKTOP-RUN-ACTIVE" });
    const blockedState = autoRunState({
      phase: "blocked",
      runId: "DESKTOP-RUN-BLOCKED",
      currentRef: selectedBlock.ref
    });
    const getAutoRunRetrospective = vi.fn().mockResolvedValue({
      runId: blockedState.runId,
      projectRoot: project.rootPath,
      canvasId: "canvas-main",
      phase: "blocked",
      scope: { kind: "project" },
      startedAt: blockedState.startedAt,
      updatedAt: blockedState.updatedAt,
      elapsedMs: 0,
      stepCount: 1,
      completedBlockRefs: [],
      blockedRef: selectedBlock.ref,
      failedReason: "blocked",
      reviewVerdicts: [],
      latestRecordId: null,
      latestRecordPath: null,
      latestReportPath: null,
      nextAction: blockedState.explanation.nextAction,
      diagnostics: []
    });
    const bridge = createDesktopBridgeMock({
      getAutoRunRetrospective,
      getLatestAutoRunRetrospective: vi.fn()
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();

    const { rerender, result } = renderHook(
      ({ state }) =>
        useAutoRunControl({
          autoRunState: state,
          openRunWorkspace: vi.fn(),
          selectedCanvasId: "canvas-main",
          selectedBlock: null,
          selectedProject: project,
          selectedTaskPanelId: null,
          setAutoRunState: vi.fn(),
          setError: vi.fn(),
          t: createTranslator("en"),
          tmuxMonitoringEnabled: false
        }),
      { initialProps: { state: runningState } }
    );

    expect(getAutoRunRetrospective).not.toHaveBeenCalled();
    expect(result.current.autoRunRetrospective).toBeNull();

    rerender({ state: blockedState });

    await waitFor(() => {
      expect(getAutoRunRetrospective).toHaveBeenCalledWith(
        { projectRoot: project.rootPath, canvasId: "canvas-main" },
        blockedState.runId
      );
      expect(result.current.autoRunRetrospective?.runId).toBe(blockedState.runId);
    });
  });

  it("treats a deleted retrospective state as unavailable without clearing the current run", async () => {
    const blockedState = autoRunState({
      phase: "blocked",
      runId: "DESKTOP-RUN-0008",
      currentRef: selectedBlock.ref
    });
    const getAutoRunRetrospective = vi.fn().mockResolvedValue(null);
    const bridge = createDesktopBridgeMock({
      getAutoRunRetrospective,
      getLatestAutoRunRetrospective: vi.fn()
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();
    const setAutoRunState = vi.fn();
    const setError = vi.fn();

    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: blockedState,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState,
        setError,
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false
      })
    );

    await waitFor(() =>
      expect(getAutoRunRetrospective).toHaveBeenCalledWith(
        { projectRoot: project.rootPath, canvasId: "canvas-main" },
        blockedState.runId
      )
    );
    expect(result.current.autoRunRetrospective).toBeNull();
    expect(setAutoRunState).not.toHaveBeenCalled();
    expect(setError).not.toHaveBeenCalled();
  });

  it("loads the latest effective retrospective after a completed no-work run", async () => {
    const noWorkState = autoRunState({
      phase: "completed",
      runId: "DESKTOP-RUN-0002",
      runSessionId: "SESSION-0002",
      stepCount: 0,
      latestOutputSummary: "no_claimable_blocks"
    });
    const effectiveRetrospective = {
      runId: "DESKTOP-RUN-0001",
      runSessionId: "SESSION-0001",
      projectRoot: project.rootPath,
      canvasId: "canvas-main",
      phase: "completed" as const,
      scope: { kind: "project" as const },
      startedAt: noWorkState.startedAt,
      updatedAt: noWorkState.updatedAt,
      elapsedMs: 164_000,
      stepCount: 4,
      completedBlockRefs: [selectedBlock.ref],
      blockedRef: null,
      failedReason: null,
      reviewVerdicts: [],
      latestRecordId: "T-ALPHA#B-001::RUN-001",
      latestRecordPath: "/tmp/metadata.json",
      latestReportPath: "/tmp/report.md",
      nextAction: noWorkState.explanation.nextAction,
      diagnostics: []
    };
    const getAutoRunRetrospective = vi.fn();
    const getLatestAutoRunRetrospective = vi.fn().mockResolvedValue(effectiveRetrospective);
    stubAutoRunControlBridge(
      createDesktopBridgeMock({
        getAutoRunRetrospective,
        getLatestAutoRunRetrospective
      })
    );
    const { useAutoRunControl } = await loadAutoRunControl();

    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: noWorkState,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError: vi.fn(),
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false
      })
    );

    await waitFor(() =>
      expect(result.current.autoRunRetrospective).toEqual(effectiveRetrospective)
    );
    expect(getLatestAutoRunRetrospective).toHaveBeenCalledWith({
      projectRoot: project.rootPath,
      canvasId: "canvas-main"
    });
    expect(getAutoRunRetrospective).not.toHaveBeenCalled();
  });
});
