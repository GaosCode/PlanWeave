/* @vitest-environment jsdom */
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";

import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type {
  DesktopAutoRunState,
  DesktopBlockDetail,
  ValidationIssue
} from "@planweave-ai/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopBridgeMock } from "./desktopBridgeMock";
import { deferred, project, projectSnapshot } from "./helpers/desktopProjectFixtures";
import { useState } from "react";
import type { AppView } from "../renderer/types";
import { createTranslator } from "../renderer/i18n";
import { cleanupRendererTestEnvironment } from "./helpers/rendererTestEnvironment";
import {
  expectScope,
  harness as selectApp,
  otherProject
} from "./helpers/desktopCanvasSelectionHarness";
import { harness, save, textbox } from "./helpers/settingsPromptHarness";
import type { useDesktopProject } from "../renderer/hooks/useDesktopProject";

afterEach(cleanupRendererTestEnvironment);

type DesktopProjectState = ReturnType<typeof useDesktopProject>;

const owner = projectInstanceIdentity(project);
describe("local project navigation while another project is reading", () => {
  const nextCanvas = "canvas-branch";
  const newerProject = otherProject();
  const newerError = new Error("cannot read newer project");

  it.each([
    "failed",
    "cancelled by settings",
    "adopted"
  ] as const)("settles the selection when navigation is %s", async (outcome) => {
    const h = await selectApp();
    const write = deferred<string>();
    const read = deferred<string>();
    const openedA = vi.fn();
    const openedB = vi.fn();
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(write.promise);
    vi.mocked(h.bridge.getActiveTaskCanvasId).mockReturnValueOnce(read.promise);
    let first!: Promise<void>;
    let next!: Promise<void>;
    act(() => {
      first = h.result.current.local.openLocalProject(project, nextCanvas, { onOpened: openedA });
    });
    act(() => {
      next = h.result.current.local.openLocalProject(newerProject, undefined, {
        onOpened: openedB
      });
    });
    await waitFor(() =>
      expect(h.bridge.getActiveTaskCanvasId).toHaveBeenCalledWith(
        newerProject.rootPath,
        projectInstanceIdentity(newerProject)
      )
    );
    if (outcome === "cancelled by settings") h.view.version += 1;
    await act(async () => {
      if (outcome === "failed") read.reject(newerError);
      else read.resolve("canvas-newer");
      await next;
    });
    const lastError = h.setError.mock.lastCall;
    const newestWatch = vi.mocked(h.bridge.watchPackageFiles).mock.lastCall;
    await act(async () => {
      write.resolve(nextCanvas);
      await first;
    });
    if (outcome === "adopted") {
      expectScope(h, newerProject, "canvas-newer");
      expect(vi.mocked(h.bridge.watchPackageFiles).mock.lastCall).toBe(newestWatch);
      expect(openedB).toHaveBeenCalledOnce();
    } else {
      expectScope(h, project, nextCanvas);
      expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
        expect.objectContaining({
          projectRoot: project.rootPath,
          canvasId: nextCanvas
        })
      );
      expect(openedB).not.toHaveBeenCalled();
    }
    expect(openedA).not.toHaveBeenCalled();
    expect(h.setError.mock.lastCall).toBe(lastError);
    if (outcome === "failed") expect(h.setError).toHaveBeenLastCalledWith(newerError.message);
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      nextCanvas,
      owner
    );
  });

  it.each([
    "before the newer opening",
    "after the newer failure"
  ] as const)("recovers the current canvas when selection fails %s", async (timing) => {
    const h = await selectApp();
    const write = deferred<string>();
    const restore = deferred<string>();
    const read = vi.mocked(h.bridge.getActiveTaskCanvasId);
    read.mockImplementation((root) =>
      root === project.rootPath ? restore.promise : Promise.reject(newerError)
    );
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(write.promise);
    const onOpened = vi.fn();
    let first!: Promise<void>;
    act(() => {
      first = h.result.current.local.openLocalProject(project, nextCanvas, { onOpened });
    });
    if (timing === "before the newer opening") {
      await act(async () => write.reject(new Error("old selection timed out")));
      await waitFor(() => expect(read).toHaveBeenCalledWith(project.rootPath, owner));
    }
    await act(async () => h.result.current.local.openLocalProject(newerProject));
    expect(h.setError).toHaveBeenLastCalledWith(newerError.message);
    await act(async () => {
      if (timing === "after the newer failure") write.reject(new Error("old selection timed out"));
      restore.resolve("canvas-main");
      await first;
    });
    expectScope(h, project, "canvas-main");
    expect(h.bridge.watchPackageFiles).toHaveBeenLastCalledWith(
      expect.objectContaining({
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      })
    );
    expect(h.setError).toHaveBeenLastCalledWith(newerError.message);
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      nextCanvas,
      owner
    );
    expect(onOpened).not.toHaveBeenCalled();
  });
});

describe("project prompt while selecting a canvas", () => {
  const original = "Project A instructions\r\nDo not discard.";
  const visibleOriginal = "Project A instructions\nDo not discard.";
  const secondCanvasId = "canvas-second";
  const thirdCanvasId = "canvas-third";

  function editPrompt(value: string) {
    fireEvent.change(textbox("Project"), { target: { value } });
  }

  it.each([
    "notice",
    "refresh"
  ] as const)("keeps an external workspace draft isolated across a late %s", async (stage) => {
    const h = await harness();
    const owner = {
      ...project,
      workspaceRoot: "/home/projects/registered",
      workspaceDirectoryIdentity: { dev: 1, ino: 2, birthtimeMs: 10 }
    };
    const copy = {
      ...owner,
      workspaceDirectoryIdentity: { ...owner.workspaceDirectoryIdentity, ino: 3 }
    };
    await act(async () => h.current.loadProject(owner));
    editPrompt("original only");
    const write = vi.mocked(h.bridge.updateProjectPrompt);
    h.promptFiles.set(owner.rootPath, "backup");
    if (stage === "notice") {
      await h.publishProjectBody("backup");
      write.mockRejectedValueOnce(new Error("replaced"));
      await act(async () => save("Project"));
      expect(write).toHaveBeenCalledWith(
        owner.rootPath,
        "original only",
        expect.objectContaining({ workspaceDirectoryIdentity: owner.workspaceDirectoryIdentity })
      );
      expect(textbox("Project")).toHaveValue("original only");
      expect(h.setError).toHaveBeenCalledWith("replaced");
    } else {
      vi.mocked(h.bridge.listProjects).mockResolvedValue([copy]);
      vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue(copy.activeCanvasId);
      await act(async () => {
        await h.current.refreshProjects();
      });
      await act(async () => save("Project"));
      expect(write).not.toHaveBeenCalled();
      expect(screen.getByRole("textbox", { name: /unsaved project prompt/i })).toHaveValue(
        "original only"
      );
      expect(textbox("Project")).toHaveValue("backup");
    }
    await act(async () => h.current.loadProject(copy));
    editPrompt("fresh");
    await act(async () => save("Project"));
    expect(write).toHaveBeenLastCalledWith(
      copy.rootPath,
      "fresh",
      expect.objectContaining({ workspaceDirectoryIdentity: copy.workspaceDirectoryIdentity })
    );
  });

  it.each([
    "conflict",
    "refresh",
    "relocation",
    "failed read"
  ] as const)("binds a draft to its managed directory during %s", async (stage) => {
    const h = await harness();
    const owner = {
      ...project,
      kind: "managed" as const,
      projectId: "demo",
      managedDirectoryIdentity: { dev: 1, ino: 2, birthtimeMs: 10 }
    };
    const copy = {
      ...owner,
      managedDirectoryIdentity: { ...owner.managedDirectoryIdentity, ino: 3 }
    };
    if (stage === "failed read")
      vi.mocked(h.bridge.getDesktopProjectSnapshot).mockRejectedValueOnce(new Error("ENOENT"));
    await act(async () => h.current.loadProject(owner));
    editPrompt("for owner only");
    const write = vi.mocked(h.bridge.updateProjectPrompt);
    if (stage === "refresh" || stage === "relocation") {
      const moved = {
        ...owner,
        projectId: "moved",
        rootPath: "/tmp/moved",
        workspaceRoot: "/tmp/moved"
      };
      const catalog = stage === "refresh" ? [copy] : [copy, moved];
      vi.mocked(h.bridge.listProjects).mockResolvedValue(catalog);
      vi.mocked(h.bridge.getActiveTaskCanvasId).mockResolvedValue(owner.activeCanvasId);
      await act(async () => {
        await h.current.refreshProjects();
      });
      await act(async () => save("Project"));
      expect(write).not.toHaveBeenCalled();
      expect(h.current.selectedProject).toEqual(stage === "refresh" ? null : moved);
      expect(screen.getByRole("textbox", { name: /unsaved project prompt/i })).toHaveValue(
        "for owner only"
      );
    } else {
      write.mockRejectedValueOnce(new Error("project replaced"));
      await act(async () => save("Project"));
      expect(write).toHaveBeenCalledExactlyOnceWith(
        owner.rootPath,
        "for owner only",
        expect.objectContaining({
          projectId: owner.projectId,
          managedDirectoryIdentity: owner.managedDirectoryIdentity
        })
      );
      expect(h.setError).toHaveBeenCalledWith("project replaced");
      expect(textbox("Project")).toHaveValue("for owner only");
    }
    await act(async () => h.current.loadProject(copy));
    expect(textbox("Project")).not.toHaveValue("for owner only");
    editPrompt("new copy draft");
    await act(async () => save("Project"));
    expect(write).toHaveBeenLastCalledWith(
      copy.rootPath,
      "new copy draft",
      expect.objectContaining({ managedDirectoryIdentity: copy.managedDirectoryIdentity })
    );
  });

  it.each([
    "during selection",
    "after the snapshot"
  ])("keeps the same project's prompt on disk when saving %s after withdrawing input", async (timing) => {
    const h = await harness();
    h.promptFiles.set(project.rootPath, original);
    await h.publishProjectBody(original);
    const selection = deferred<string>();
    const snapshot = deferred<ReturnType<typeof projectSnapshot>>();
    vi.mocked(h.bridge.selectTaskCanvas).mockReturnValueOnce(selection.promise);
    const read = vi.mocked(h.bridge.getDesktopProjectSnapshot).mockClear();
    read.mockReturnValueOnce(snapshot.promise);
    let opening!: Promise<void>;
    act(() => {
      opening = h.current.openProject(project, secondCanvasId);
    });
    expect(h.bridge.selectTaskCanvas).toHaveBeenCalledWith(project.rootPath, secondCanvasId, owner);
    expect(textbox("Project")).toHaveValue("");
    expect(read).not.toHaveBeenCalled();
    editPrompt("x");
    editPrompt("");
    const button = screen.getByRole("button", { name: "Save Project Prompt" });
    if (timing === "during selection") {
      save("Project");
      expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
      expect(button).toBeDisabled();
    }
    await act(async () => selection.resolve(secondCanvasId));
    expect(read).toHaveBeenCalledWith(
      { projectRoot: project.rootPath, canvasId: secondCanvasId },
      owner
    );
    await act(async () => {
      snapshot.resolve(projectSnapshot({ projectPromptMarkdown: original }));
      await opening;
    });
    expect(h.current.selectedCanvasId).toBe(secondCanvasId);
    expect(textbox("Project")).toHaveValue(visibleOriginal);
    expect(button).toBeEnabled();
    save("Project");
    expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
    expect(h.promptFiles.get(project.rootPath)).toBe(original);
  });

  it.each([
    ["selection", "resolve"],
    ["selection", "reject"],
    ["snapshot", "resolve"],
    ["snapshot", "reject"]
  ] as const)("keeps the latest canvas pending when the old %s handlers %s", async (phase, outcome) => {
    const h = await harness();
    const oldSelection = deferred<string>();
    const oldSnapshot = deferred<ReturnType<typeof projectSnapshot>>();
    const currentSelection = deferred<string>();
    const select = vi.mocked(h.bridge.selectTaskCanvas);
    select.mockReturnValueOnce(oldSelection.promise).mockReturnValueOnce(currentSelection.promise);
    if (phase === "snapshot")
      vi.mocked(h.bridge.getDesktopProjectSnapshot).mockReturnValueOnce(oldSnapshot.promise);
    h.promptFiles.set(project.rootPath, original);
    let oldOpen!: Promise<void>;
    act(() => {
      oldOpen = h.current.openProject(project, secondCanvasId);
    });
    if (phase === "snapshot") await act(async () => oldSelection.resolve(secondCanvasId));
    let currentOpen!: Promise<void>;
    act(() => {
      currentOpen = h.current.openProject(project, thirdCanvasId);
    });
    await act(async () => {
      if (phase === "selection" && outcome === "resolve") oldSelection.resolve(secondCanvasId);
      if (phase === "snapshot" && outcome === "resolve")
        oldSnapshot.resolve(projectSnapshot({ projectPromptMarkdown: "old prompt" }));
      if (outcome === "reject") {
        const previous = phase === "selection" ? oldSelection : oldSnapshot;
        previous.reject(new Error("old canvas failed"));
      }
      await oldOpen;
    });
    expect(h.current.selectedCanvasId).toBe(thirdCanvasId);
    expect(h.setError).not.toHaveBeenCalledWith("old canvas failed");
    expect(textbox("Project")).toHaveValue("");
    editPrompt("x");
    save("Project");
    expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
    editPrompt("");
    await act(async () => {
      currentSelection.resolve(thirdCanvasId);
      await currentOpen;
    });
    expect(textbox("Project")).toHaveValue(visibleOriginal);
    expect(h.promptFiles.get(project.rootPath)).toBe(original);
  });

  it.each([
    "selection",
    "prompt read"
  ])("discards withdrawal after a current %s failure and saves a manual repair", async (phase) => {
    const h = await harness();
    h.promptFiles.set(project.rootPath, original);
    await h.publishProjectBody(original);
    if (phase === "selection") {
      vi.mocked(h.bridge.selectTaskCanvas).mockRejectedValueOnce(new Error("cannot select canvas"));
      await act(async () => {
        await expect(h.current.openProject(project, secondCanvasId)).rejects.toThrow(
          "cannot select canvas"
        );
      });
    } else {
      vi.mocked(h.bridge.selectTaskCanvas).mockResolvedValueOnce(secondCanvasId);
      vi.mocked(h.bridge.getDesktopProjectSnapshot).mockResolvedValueOnce(projectSnapshot());
      vi.mocked(h.bridge.readProjectPrompt).mockRejectedValueOnce(new Error("cannot read prompt"));
      await act(async () => h.current.openProject(project, secondCanvasId));
      expect(h.setError).toHaveBeenCalledWith("cannot read prompt");
    }
    const button = screen.getByRole("button", { name: "Save Project Prompt" });
    expect(h.current.projectLoading).toBe(false);
    expect(textbox("Project")).toHaveValue("");
    editPrompt("x");
    editPrompt("");
    await act(async () => save("Project"));
    expect(h.bridge.updateProjectPrompt).not.toHaveBeenCalled();
    expect(h.promptFiles.get(project.rootPath)).toBe(original);
    expect(button).toBeDisabled();
    editPrompt("repaired project prompt");
    expect(button).toBeEnabled();
    await act(async () => save("Project"));
    expect(h.bridge.updateProjectPrompt).toHaveBeenCalledExactlyOnceWith(
      project.rootPath,
      "repaired project prompt",
      expect.objectContaining({ projectId: project.projectId })
    );
    expect(h.promptFiles.get(project.rootPath)).toBe("repaired project prompt");
  });

  it.each([
    "",
    original
  ])("treats confirmed text %j as project content when editing to empty", async (body) => {
    const h = await harness();
    h.promptFiles.set(project.rootPath, body);
    await h.publishProjectBody(body);
    expect(textbox("Project")).toHaveValue(body ? visibleOriginal : "");
    if (!body) editPrompt("x");
    editPrompt("");
    await act(async () => save("Project"));
    expect(h.bridge.updateProjectPrompt).toHaveBeenCalledTimes(body ? 1 : 0);
    expect(h.promptFiles.get(project.rootPath)).toBe("");
  });
});

function latestAutoRunState(patch: Partial<DesktopAutoRunState> = {}): DesktopAutoRunState {
  const base: DesktopAutoRunState = {
    runId: "RUN-001",
    projectRoot: project.rootPath,
    canvasId: "canvas-main",
    phase: "paused",
    scope: { kind: "project" },
    currentRef: null,
    currentExecutor: null,
    stepCount: 1,
    stepLimit: 20,
    elapsedMs: 10,
    latestRecordId: null,
    latestRecordPath: null,
    latestOutputSummary: null,
    explanation: {
      phase: "paused",
      currentRef: null,
      currentExecutor: null,
      latestRecordId: null,
      latestRecordPath: null,
      latestOutputSummary: null,
      error: null,
      nextAction: {
        kind: "resume",
        message: "Resume Auto Run or inspect the latest record before continuing.",
        command: null,
        targetPath: null,
        ref: null
      }
    },
    statePath: "/tmp/project/.planweave/results/auto-runs/RUN-001/state.json",
    eventLogPath: "/tmp/project/.planweave/results/auto-runs/RUN-001/events.ndjson",
    options: { tmuxEnabled: true, acpRecovery: null, executorOverride: null },
    error: null,
    startedAt: "2026-05-23T00:00:00.000Z",
    updatedAt: "2026-05-23T00:00:01.000Z"
  };
  return { ...base, ...patch };
}

const currentProjectRequest: DesktopProjectState["beginProjectRequest"] = () => ({
  isCurrent: () => true,
  isSelectionCurrent: () => true,
  isGraphCurrent: () => true,
  isAutoRunCurrent: () => true
});
const isRuntimeAutoRunCurrent = () => true;

function projectStateFixture(overrides: Partial<DesktopProjectState> = {}): DesktopProjectState {
  return {
    acceptEmptyProject: vi.fn(),
    beginProjectNavigation: () => ({ isCurrent: () => true }),
    captureProjectNavigation: () => ({ isCurrent: () => true }),
    beginProjectRequest: currentProjectRequest,
    beginProjectSelection: () => ({ isCurrent: () => true, finishLoading: () => undefined }),
    captureProjectSelection: () => ({ isCurrent: () => true }),
    isRuntimeAutoRunCurrent,
    expandedProjectId: null,
    executionPlan: null,
    getPendingCanvasWrites: () => [],
    graph: null,
    graphDiagnostics: [],
    handleOpenProject: vi.fn().mockResolvedValue(undefined),
    layout: null,
    loadProject: vi.fn().mockResolvedValue(undefined),
    pendingImportRecoveries: [],
    projectLoading: false,
    projects: [project],
    projectDiagnostics: [],
    projectPromptMarkdown: null,
    projectPromptPolicy: null,
    projectRefreshing: false,
    refreshProjects: vi.fn().mockResolvedValue(true),
    refreshProjectSummary: vi.fn().mockResolvedValue(project),
    refreshGraph: vi.fn().mockResolvedValue(undefined),
    refreshGraphAndLayout: vi.fn().mockResolvedValue(undefined),
    refreshProjectDerivedState: vi.fn().mockResolvedValue(undefined),
    refreshRuntimeState: vi.fn().mockResolvedValue(undefined),
    rollbackPendingImportRecovery: vi.fn().mockResolvedValue(undefined),
    runtimeDiagnostics: [],
    runtimeRefreshSnapshot: null,
    removeProject: vi.fn().mockResolvedValue(undefined),
    selectedCanvasId: "canvas-main",
    selectedProject: project,
    setLayout: vi.fn(),
    setSelectedCanvasId: vi.fn(),
    setSelectedProject: vi.fn(),
    statistics: null,
    todoGroups: null,
    trackCanvasWrite: () => vi.fn(),
    updateProjectPrompt: vi.fn().mockResolvedValue(true),
    updateProjectPromptPolicy: vi.fn().mockResolvedValue(undefined),
    ...overrides
  };
}

describe("desktop project session hook", () => {
  it("clears and reloads the run when a project instance replaces the same path", async () => {
    const next = deferred<{ state: null; diagnostics: [] }>();
    const load = vi
      .fn()
      .mockResolvedValueOnce({ diagnostics: [], state: latestAutoRunState() })
      .mockReturnValueOnce(next.promise);
    vi.stubGlobal(
      "planweave",
      createDesktopBridgeMock({ getLatestAutoRunSummaryWithDiagnostics: load })
    );
    vi.resetModules();
    const { useDesktopProjectSession } = await import("../renderer/hooks/useDesktopProjectSession");
    const projectState = projectStateFixture();
    const { result, rerender } = renderHook(
      (selectedProject) =>
        useDesktopProjectSession({
          captureErrorClear: () => vi.fn(),
          clearSelectedBlockRecords: vi.fn(),
          language: "zh-CN",
          projectState: { ...projectState, selectedProject },
          selectBlock: vi.fn(),
          setActiveView: vi.fn(),
          setBlockInspectorOpen: vi.fn(),
          setError: vi.fn(),
          setSelectedBlock: vi.fn(),
          setSelectedRunRecord: vi.fn()
        }),
      { initialProps: project }
    );
    await act(async () => undefined);
    expect(result.current.autoRunState?.runId).toBe("RUN-001");
    rerender({ ...project, createdAt: "2026-05-24T00:00:00.000Z" });
    expect(result.current.autoRunState).toBeNull();
    expect(load).toHaveBeenCalledTimes(2);
    await act(async () => next.resolve({ state: null, diagnostics: [] }));
    expect(result.current.autoRunState).toBeNull();
  });

  it("coordinates project/canvas switching through Desktop Project Session actions", async () => {
    const bridge = createDesktopBridgeMock({
      getLatestAutoRunSummaryWithDiagnostics: vi.fn().mockResolvedValue({
        diagnostics: [],
        state: latestAutoRunState()
      })
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const { useDesktopProjectSession } = await import("../renderer/hooks/useDesktopProjectSession");

    const clearSelectedBlockRecords = vi.fn();
    const loadProject = vi.fn().mockResolvedValue(undefined);
    const setActiveView = vi.fn();
    const setBlockInspectorOpen = vi.fn();
    const setSelectedBlock = vi.fn();
    const setSelectedRunRecord = vi.fn();
    const projectState = projectStateFixture({ loadProject });

    const { result } = renderHook(() =>
      useDesktopProjectSession({
        captureErrorClear: () => vi.fn(),
        clearSelectedBlockRecords,
        language: "zh-CN",
        projectState,
        selectBlock: vi.fn().mockResolvedValue(undefined),
        setActiveView,
        setBlockInspectorOpen,
        setError: vi.fn(),
        setSelectedBlock,
        setSelectedRunRecord
      })
    );

    await act(async () => {
      await result.current.openProject(project, "canvas-main");
    });

    expect(setSelectedBlock).toHaveBeenCalledWith(null);
    expect(setSelectedRunRecord).toHaveBeenCalledWith(null);
    expect(setBlockInspectorOpen).toHaveBeenCalledWith(false);
    expect(clearSelectedBlockRecords).toHaveBeenCalled();
    expect(loadProject).toHaveBeenCalledWith(
      project,
      "canvas-main",
      expect.objectContaining({
        isCurrent: expect.any(Function),
        finishLoading: expect.any(Function)
      }),
      {}
    );
    expect(bridge.getLatestAutoRunSummaryWithDiagnostics).toHaveBeenCalledWith({
      projectRoot: project.rootPath,
      canvasId: "canvas-main"
    });
    expect(result.current.autoRunState).toEqual(expect.objectContaining({ runId: "RUN-001" }));
  });

  it("duplicates a canvas and opens the duplicated canvas in the desktop session", async () => {
    const duplicatedCanvas = {
      canvasId: "canvas-copy",
      name: "Main canvas copy",
      taskCount: 2,
      createdAt: "2026-05-23T00:00:00.000Z",
      updatedAt: "2026-05-23T00:00:00.000Z"
    };
    const refreshedProject = {
      ...project,
      activeCanvasId: duplicatedCanvas.canvasId,
      taskCanvases: [...project.taskCanvases, duplicatedCanvas]
    };
    const bridge = createDesktopBridgeMock({
      duplicateTaskCanvas: vi.fn().mockResolvedValue(duplicatedCanvas),
      getLatestAutoRunSummaryWithDiagnostics: vi
        .fn()
        .mockResolvedValue({ state: null, diagnostics: [] }),
      selectTaskCanvas: vi.fn().mockResolvedValue(duplicatedCanvas.canvasId)
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const { useDesktopProjectSession } = await import("../renderer/hooks/useDesktopProjectSession");

    const loadProject = vi.fn().mockResolvedValue(undefined);
    const refreshProjectSummary = vi.fn().mockResolvedValue(refreshedProject);
    const projectState = projectStateFixture({ loadProject, refreshProjectSummary });

    const { result } = renderHook(() =>
      useDesktopProjectSession({
        captureErrorClear: () => vi.fn(),
        clearSelectedBlockRecords: vi.fn(),
        language: "zh-CN",
        projectState,
        selectBlock: vi.fn().mockResolvedValue(undefined),
        setActiveView: vi.fn(),
        setBlockInspectorOpen: vi.fn(),
        setError: vi.fn(),
        setSelectedBlock: vi.fn(),
        setSelectedRunRecord: vi.fn()
      })
    );

    await act(async () => {
      await result.current.duplicateTaskCanvas(project, "canvas-main");
    });

    expect(bridge.duplicateTaskCanvas).toHaveBeenCalledWith(
      project.rootPath,
      "canvas-main",
      undefined,
      projectInstanceIdentity(project)
    );
    expect(refreshProjectSummary).toHaveBeenCalledWith(project.rootPath);
    expect(bridge.selectTaskCanvas).toHaveBeenCalledWith(project.rootPath, "canvas-copy", owner);
    expect(loadProject).toHaveBeenCalledWith(
      refreshedProject,
      "canvas-copy",
      expect.objectContaining({
        isCurrent: expect.any(Function),
        finishLoading: expect.any(Function)
      }),
      {}
    );
    expect(bridge.getLatestAutoRunSummaryWithDiagnostics).toHaveBeenCalledWith({
      projectRoot: project.rootPath,
      canvasId: "canvas-copy"
    });
  });

  it("keeps latest Auto Run summary diagnostics for the desktop diagnostics popover", async () => {
    const autoRunDiagnostics: ValidationIssue[] = [
      {
        code: "auto_run_state_invalid_json",
        message: "Auto Run state could not be parsed.",
        path: "/tmp/demo/.planweave/results/auto-runs/DESKTOP-RUN-0002/state.json"
      }
    ];
    const bridge = createDesktopBridgeMock({
      getLatestAutoRunSummaryWithDiagnostics: vi.fn().mockResolvedValue({
        state: null,
        diagnostics: autoRunDiagnostics
      })
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const { useDesktopProjectSession } = await import("../renderer/hooks/useDesktopProjectSession");

    const { result } = renderHook(() =>
      useDesktopProjectSession({
        captureErrorClear: () => vi.fn(),
        clearSelectedBlockRecords: vi.fn(),
        language: "zh-CN",
        projectState: projectStateFixture(),
        selectBlock: vi.fn().mockResolvedValue(undefined),
        setActiveView: vi.fn(),
        setBlockInspectorOpen: vi.fn(),
        setError: vi.fn(),
        setSelectedBlock: vi.fn(),
        setSelectedRunRecord: vi.fn()
      })
    );

    await act(async () => {
      await result.current.refreshLatestAutoRunSummary(project.rootPath, "canvas-main");
    });

    expect(bridge.getLatestAutoRunSummaryWithDiagnostics).toHaveBeenCalledWith({
      projectRoot: project.rootPath,
      canvasId: "canvas-main"
    });
    expect(result.current.autoRunState).toBeNull();
    expect(result.current.autoRunDiagnostics).toEqual(autoRunDiagnostics);
  });

  it("coordinates task and inspector opening through Desktop Project Session actions", async () => {
    const bridge = createDesktopBridgeMock({
      getLatestAutoRunSummary: vi.fn().mockResolvedValue(null),
      openBlockInspectorWindow: vi.fn().mockResolvedValue(undefined),
      openTaskInspectorWindow: vi.fn().mockResolvedValue(undefined)
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const { useDesktopProjectSession } = await import("../renderer/hooks/useDesktopProjectSession");

    const setActiveView = vi.fn();
    const selectBlock = vi.fn().mockResolvedValue({
      block: { taskId: "T-ALPHA" } as DesktopBlockDetail,
      isCurrent: () => true
    });
    const clearSelectedBlockRecords = vi.fn();
    const setBlockInspectorOpen = vi.fn();
    const setError = vi.fn();
    const setSelectedBlock = vi.fn();
    const setSelectedRunRecord = vi.fn();
    const projectState = projectStateFixture();

    const { result } = renderHook(() =>
      useDesktopProjectSession({
        captureErrorClear: () => vi.fn(),
        clearSelectedBlockRecords,
        language: "zh-CN",
        projectState,
        selectBlock,
        setActiveView,
        setBlockInspectorOpen,
        setError,
        setSelectedBlock,
        setSelectedRunRecord
      })
    );

    act(() => {
      result.current.selectTaskPanel("T-ALPHA");
    });

    await waitFor(() => expect(result.current.selectedTaskPanelId).toBe("T-ALPHA"));
    expect(result.current.taskFocusRequest).toEqual({ taskId: "T-ALPHA", version: 1 });
    expect(setActiveView).toHaveBeenCalledWith("graph");

    await act(async () => {
      await result.current.openTaskInspector("T-BETA", "canvas-alt");
      await result.current.openBlockInspector("T-ALPHA#B-001", "canvas-main");
    });

    expect(bridge.openTaskInspectorWindow).toHaveBeenCalledWith({
      taskId: "T-BETA",
      canvas: {
        expectedIdentity: projectInstanceIdentity(project),
        projectRoot: project.rootPath,
        canvasId: "canvas-alt"
      },
      language: "zh-CN"
    });
    expect(selectBlock).toHaveBeenCalledWith("T-ALPHA#B-001", "canvas-main");
    expect(bridge.openBlockInspectorWindow).toHaveBeenCalledWith({
      blockRef: "T-ALPHA#B-001",
      canvas: {
        expectedIdentity: projectInstanceIdentity(project),
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      },
      language: "zh-CN"
    });
    expect(result.current.selectedTaskPanelId).toBe("T-ALPHA");
    expect(setError).not.toHaveBeenCalled();
  });
});

describe("desktop session selection consumers", () => {
  const alpha: DesktopBlockDetail = {
    ref: "T-ALPHA#B-001",
    taskId: "T-ALPHA",
    blockId: "B-001",
    type: "implementation",
    title: "Alpha Inspector",
    status: "ready",
    executor: null,
    effectiveExecutor: "codex",
    promptMarkdown: "# Alpha",
    promptMissing: false,
    promptSurfaceMarkdown: "# Alpha",
    promptSources: [],
    dependencies: [],
    latestRunId: null,
    latestReviewAttemptId: null,
    activeFeedbackId: null,
    exceptionReason: null,
    reviewGate: null
  };
  const beta = { ...alpha, ref: "T-BETA#B-001", taskId: "T-BETA", title: "Beta Inspector" };

  it("opens and displays the latest Inspector and dispatches its Block after an older open returns", async () => {
    const pending = deferred<DesktopBlockDetail>();
    const bridge = createDesktopBridgeMock({
      getBlockDetail: vi.fn((_canvas, ref) =>
        ref === alpha.ref ? pending.promise : Promise.resolve(beta)
      ),
      listBlockRunRecords: vi.fn().mockResolvedValue([]),
      getReviewAttempts: vi.fn().mockResolvedValue([]),
      getFeedbackRecords: vi.fn().mockResolvedValue([]),
      openBlockInspectorWindow: vi.fn().mockResolvedValue(undefined),
      startAutoRun: vi.fn().mockResolvedValue(undefined)
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const { useSelectedBlock } = await import("../renderer/hooks/useSelectedBlock");
    const { useDesktopProjectSession } = await import("../renderer/hooks/useDesktopProjectSession");
    const { BlockInspector } = await import("../renderer/inspector/BlockInspector");
    const setError = vi.fn();
    const setActiveView = vi.fn();
    const setBlockInspectorOpen = vi.fn();
    const state = projectStateFixture();
    let openingAlpha: Promise<void> | undefined;
    let openingBeta: Promise<void> | undefined;
    function SessionInspector() {
      const selection = useSelectedBlock({
        captureSelectionScope: state.captureProjectSelection,
        selectedProject: project,
        selectedCanvasId: "canvas-main",
        refreshGraph: state.refreshGraph,
        setActiveView,
        setError
      });
      const session = useDesktopProjectSession({
        captureErrorClear: () => vi.fn(),
        clearSelectedBlockRecords: selection.clearSelectedBlockRecords,
        language: "en",
        projectState: state,
        selectBlock: selection.handleBlockSelect,
        setActiveView,
        setBlockInspectorOpen,
        setError,
        setSelectedBlock: selection.setSelectedBlock,
        setSelectedRunRecord: selection.setSelectedRunRecord
      });
      return (
        <>
          <button
            type="button"
            onClick={() => {
              openingAlpha = session.openBlockInspector(alpha.ref);
            }}
          >
            Open Alpha
          </button>
          <button
            type="button"
            onClick={() => {
              openingBeta = session.openBlockInspector(beta.ref);
            }}
          >
            Open Beta
          </button>
          <output data-testid="selected-task">{session.selectedTaskPanelId}</output>
          <BlockInspector
            {...selection}
            selectedAgentEndpointId="local:test-agent"
            agentEndpoints={[
              {
                id: "local:test-agent",
                source: "local",
                executorName: "test-agent",
                localExecutorName: "test-agent",
                displayName: "Test agent",
                locationName: "This device",
                capabilities: [],
                available: true,
                unavailableReason: null
              }
            ]}
            canvasRef={{
              expectedIdentity: projectInstanceIdentity(project),
              projectRoot: project.rootPath,
              canvasId: "canvas-main"
            }}
            error={null}
            executorOptions={["codex"]}
            graph={null}
            onBlockSelect={async (ref) => {
              await session.openBlockInspector(ref);
            }}
            onClose={() => undefined}
            t={createTranslator("en")}
          />
        </>
      );
    }
    render(<SessionInspector />);
    fireEvent.click(screen.getByRole("button", { name: "Open Alpha" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open Beta" }));
      await openingBeta;
    });
    expect(screen.getByDisplayValue("Beta Inspector")).toBeTruthy();
    await act(async () => {
      pending.resolve(alpha);
      await openingAlpha;
    });
    expect(screen.getByDisplayValue("Beta Inspector")).toBeTruthy();
    expect(screen.queryByDisplayValue("Alpha Inspector")).toBeNull();
    expect(screen.getByTestId("selected-task").textContent).toBe(beta.taskId);
    expect(bridge.openBlockInspectorWindow).toHaveBeenCalledTimes(1);
    expect(bridge.openBlockInspectorWindow).toHaveBeenCalledWith({
      blockRef: beta.ref,
      canvas: {
        expectedIdentity: projectInstanceIdentity(project),
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      },
      language: "en"
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("remote-run-action-dispatch"));
    });
    expect(bridge.startAutoRun).toHaveBeenCalledWith(
      {
        expectedIdentity: projectInstanceIdentity(project),
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      },
      { kind: "block", blockRef: beta.ref },
      20,
      { executorOverride: "test-agent" }
    );
    expect(setError).not.toHaveBeenCalled();
  });

  it("retires an Inspector read when the same project and canvas are reopened", async () => {
    const pending = deferred<DesktopBlockDetail>();
    const bridge = createDesktopBridgeMock({
      getDesktopProjectSnapshot: vi.fn().mockResolvedValue(projectSnapshot()),
      getBlockDetail: vi
        .fn()
        .mockImplementationOnce(() => pending.promise)
        .mockResolvedValue(beta),
      listBlockRunRecords: vi.fn().mockResolvedValue([]),
      getReviewAttempts: vi.fn().mockResolvedValue([]),
      getFeedbackRecords: vi.fn().mockResolvedValue([]),
      openBlockInspectorWindow: vi.fn().mockResolvedValue(undefined)
    });
    vi.stubGlobal("planweave", bridge);
    vi.resetModules();
    const { useDesktopProject } = await import("../renderer/hooks/useDesktopProject");
    const { useSelectedBlock } = await import("../renderer/hooks/useSelectedBlock");
    const { useDesktopProjectSession } = await import("../renderer/hooks/useDesktopProjectSession");
    const setError = vi.fn();
    const updateSettings = vi.fn();
    const setBlockInspectorOpen = vi.fn();
    const t = createTranslator("en");
    const { result } = renderHook(() => {
      const [, setView] = useState<AppView>("graph");
      const projectState = useDesktopProject({
        planweaveHome: "/tmp/test-home",
        settingsHydrated: false,
        autoSelectInitialProject: false,
        setError,
        t,
        updateSettings
      });
      const selection = useSelectedBlock({
        captureSelectionScope: projectState.captureProjectSelection,
        selectedProject: projectState.selectedProject,
        selectedCanvasId: projectState.selectedCanvasId,
        refreshGraph: projectState.refreshGraph,
        setActiveView: setView,
        setError
      });
      const session = useDesktopProjectSession({
        captureErrorClear: () => vi.fn(),
        clearSelectedBlockRecords: selection.clearSelectedBlockRecords,
        language: "en",
        projectState,
        selectBlock: selection.handleBlockSelect,
        setActiveView: setView,
        setBlockInspectorOpen,
        setError,
        setSelectedBlock: selection.setSelectedBlock,
        setSelectedRunRecord: selection.setSelectedRunRecord
      });
      return { session, selection };
    });
    await act(async () => {
      await result.current.session.openProject(project, "canvas-main");
    });
    let opening!: Promise<void>;
    act(() => {
      opening = result.current.session.openBlockInspector(alpha.ref);
    });
    await act(async () => {
      await result.current.session.openProject(project, "canvas-main");
    });
    await act(async () => {
      await result.current.session.openBlockInspector(beta.ref);
    });
    await act(async () => {
      pending.resolve(alpha);
      await opening;
    });
    expect(result.current.selection.selectedBlock).toEqual(beta);
    expect(result.current.session.selectedTaskPanelId).toBe(beta.taskId);
    expect(bridge.openBlockInspectorWindow).toHaveBeenCalledTimes(1);
    expect(setError.mock.calls.filter(([error]) => error !== null)).toEqual([]);
  });
});

describe("canvas rename error ownership outside the selected project", () => {
  it.each([
    "retry",
    "same-message",
    "different-message",
    "unowned-existing",
    "other-canvas",
    "other-project"
  ] as const)("clears only its captured error after %s", async (mode) => {
    const other = { ...project, projectId: "P-OTHER", rootPath: "/tmp/other-canvas-project" };
    const pending = deferred<void>();
    const api = createDesktopBridgeMock({
      listProjects: vi.fn(async () => [project, other]),
      renameTaskCanvas: vi
        .fn()
        .mockRejectedValueOnce(new Error("Canvas write unavailable"))
        .mockImplementationOnce(async () => {
          await pending.promise;
          return other.taskCanvases[0];
        })
    });
    vi.stubGlobal("planweave", api);
    vi.resetModules();
    const { useDesktopProject } = await import("../renderer/hooks/useDesktopProject");
    const { useDesktopProjectSession } = await import("../renderer/hooks/useDesktopProjectSession");
    const { useDesktopErrorState } = await import("../renderer/hooks/useDesktopErrorState");
    const { result } = renderHook(() => {
      const errors = useDesktopErrorState();
      const state = useDesktopProject({
        planweaveHome: "/tmp/rename-error-owner",
        settingsHydrated: false,
        setError: errors.setError,
        t: createTranslator("en"),
        updateSettings: vi.fn()
      });
      const session = useDesktopProjectSession({
        captureErrorClear: errors.captureErrorClear,
        projectState: state,
        language: "en",
        setError: errors.setError,
        clearSelectedBlockRecords: vi.fn(),
        selectBlock: vi.fn(),
        setActiveView: vi.fn(),
        setBlockInspectorOpen: vi.fn(),
        setSelectedBlock: vi.fn(),
        setSelectedRunRecord: vi.fn()
      });
      return { errors, state, session };
    });
    act(() => result.current.state.setSelectedProject(project));
    if (mode === "unowned-existing") {
      vi.mocked(api.renameTaskCanvas)
        .mockReset()
        .mockImplementationOnce(async () => {
          await pending.promise;
          return other.taskCanvases[0];
        });
      act(() => result.current.errors.setError("Parallel layout unavailable"));
    } else {
      await act(async () => {
        expect(
          await result.current.session.renameTaskCanvas(other, "canvas-main", "Retried", {
            isCurrent: () => true
          })
        ).toEqual({ status: "failed", error: "Canvas write unavailable" });
      });
      expect(result.current.errors.error).toBe("Canvas write unavailable");
    }
    let saving!: ReturnType<typeof result.current.session.renameTaskCanvas>;
    act(() => {
      saving = result.current.session.renameTaskCanvas(
        mode === "other-project" ? { ...other, rootPath: "/tmp/third-project" } : other,
        mode === "other-canvas" ? "another-canvas" : "canvas-main",
        "Retried",
        {
          isCurrent: () => true
        }
      );
    });
    const newerError =
      mode === "different-message" || mode === "unowned-existing"
        ? "Parallel layout unavailable"
        : "Canvas write unavailable";
    if (mode === "same-message" || mode === "different-message")
      act(() => result.current.errors.setError(newerError));
    expect(result.current.errors.error).toBe(newerError);
    await act(async () => {
      pending.resolve();
      expect(await saving).toEqual({ status: "saved" });
    });
    expect(result.current.errors.error).toBe(mode === "retry" ? null : newerError);
    expect(result.current.state.selectedProject?.projectId).toBe(project.projectId);
    expect(api.getDesktopProjectSnapshot).not.toHaveBeenCalled();
  });
});
