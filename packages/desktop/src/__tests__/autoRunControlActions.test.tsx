/* @vitest-environment jsdom */

import { autoRunCommand, projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { act, renderHook } from "@testing-library/react";
import { useState } from "react";
import type { DesktopAutoRunState } from "@planweave-ai/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";
import { workspaceIdSchema } from "@planweave-ai/collaboration-protocol/core/primitives";
import type { WorkspaceAgentEndpointScopeStarter } from "../renderer/hooks/useWorkspaceAgentEndpointRun";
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

afterEach(() => {
  cleanupAutoRunControlTestEnvironment();
});

describe("auto run control hook actions", () => {
  it("routes the Project play control through the configured Endpoint starter", async () => {
    const bridge = createDesktopBridgeMock({
      startAutoRun: vi.fn()
    });
    stubAutoRunControlBridge(bridge);
    const startAutoRunScope = vi.fn().mockResolvedValue(undefined);
    const { useAutoRunControl } = await loadAutoRunControl();
    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: null,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError: vi.fn(),
        t: createTranslator("zh-CN"),
        tmuxMonitoringEnabled: true,
        startAutoRunScope
      })
    );

    await act(async () => {
      await result.current.handleAutoRunClick();
    });

    expect(startAutoRunScope).toHaveBeenCalledWith(
      { kind: "project" },
      expect.any(Function),
      expect.objectContaining({
        onStarted: expect.any(Function),
        onCompleted: expect.any(Function),
        onFailed: expect.any(Function)
      })
    );
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
  });

  it("starts a remote-only Workspace block without a local project binding", async () => {
    const bridge = createDesktopBridgeMock({ startAutoRun: vi.fn() });
    stubAutoRunControlBridge(bridge);
    const startAutoRunScope = vi.fn().mockResolvedValue(undefined);
    const { useAutoRunControl } = await loadAutoRunControl();
    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: null,
        canvasLocator: {
          kind: "workspace",
          connectionProfileId: "profile-1",
          workspaceId: workspaceIdSchema.parse("workspace-1"),
          projectId: "project-server",
          canvasId: "canvas-main"
        },
        openRunWorkspace: vi.fn(),
        runtimeAvailability: { kind: "available" },
        selectedCanvasId: "canvas-main",
        selectedBlock,
        selectedProject: null,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError: vi.fn(),
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false,
        startAutoRunScope
      })
    );

    await act(async () => {
      result.current.setAutoRunScopeMode("selectedBlock");
    });
    await act(async () => {
      await result.current.handleAutoRunClick();
    });

    expect(startAutoRunScope).toHaveBeenCalledWith(
      { kind: "block", blockRef: selectedBlock.ref },
      expect.any(Function),
      expect.objectContaining({
        onStarted: expect.any(Function),
        onCompleted: expect.any(Function),
        onFailed: expect.any(Function)
      })
    );
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
  });

  it("starts a remote-only Workspace block from the next-action control", async () => {
    stubAutoRunControlBridge(createDesktopBridgeMock({ startAutoRun: vi.fn() }));
    const startAutoRunScope = vi.fn().mockResolvedValue(undefined);
    const { useAutoRunControl } = await loadAutoRunControl();
    const completedState = autoRunState({
      phase: "completed",
      explanation: {
        phase: "completed",
        currentRef: null,
        currentExecutor: null,
        latestRecordId: null,
        latestRecordPath: null,
        latestOutputSummary: "Remote block completed.",
        error: null,
        nextAction: {
          kind: "start",
          message: "Start another scope.",
          command: null,
          targetPath: null,
          ref: null
        }
      }
    });
    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: completedState,
        canvasLocator: {
          kind: "workspace",
          connectionProfileId: "profile-1",
          workspaceId: workspaceIdSchema.parse("workspace-1"),
          projectId: "project-server",
          canvasId: "canvas-main"
        },
        openRunWorkspace: vi.fn(),
        runtimeAvailability: { kind: "available" },
        selectedCanvasId: "canvas-main",
        selectedBlock,
        selectedProject: null,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError: vi.fn(),
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false,
        startAutoRunScope
      })
    );

    await act(async () => {
      result.current.setAutoRunScopeMode("selectedBlock");
    });
    await act(async () => {
      await result.current.handleAutoRunNextAction(result.current.autoRunNextAction!);
    });

    expect(startAutoRunScope).toHaveBeenCalledWith(
      { kind: "block", blockRef: selectedBlock.ref },
      expect.any(Function),
      expect.any(Object)
    );
  });

  it("replaces a stale local Auto Run badge with coordinated Endpoint lifecycle", async () => {
    const bridge = createDesktopBridgeMock();
    stubAutoRunControlBridge(bridge);
    let lifecycle:
      | {
          onStarted: () => void;
          onCompleted: () => void;
          onFailed: (message: string) => void;
        }
      | undefined;
    const startAutoRunScope = vi.fn<WorkspaceAgentEndpointScopeStarter>(
      async (_scope, _startLocal, callbacks) => {
        lifecycle = callbacks;
        callbacks?.onStarted();
      }
    );
    const { useAutoRunControl } = await loadAutoRunControl();
    const stale = autoRunState({ phase: "blocked", error: "Old local failure" });
    const { result } = renderHook(() => {
      const [state, setState] = useState<DesktopAutoRunState | null>(stale);
      return useAutoRunControl({
        autoRunState: state,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState: setState,
        setError: vi.fn(),
        t: createTranslator("zh-CN"),
        tmuxMonitoringEnabled: true,
        startAutoRunScope
      });
    });

    await act(() => result.current.handleAutoRunClick());
    expect(result.current.autoRunState).toBeNull();
    expect(result.current.endpointScopeRunPhase).toBe("preparing");
    expect(result.current.selectedRemoteRunPhase).toBeNull();
    act(() => lifecycle?.onCompleted());
    expect(result.current.endpointScopeRunPhase).toBe("completed");
  });

  it("shows preparing before coordinated Endpoint startup reports lifecycle progress", async () => {
    stubAutoRunControlBridge(createDesktopBridgeMock());
    let finishStartup: (() => void) | undefined;
    const startupFinished = new Promise<void>((resolve) => {
      finishStartup = resolve;
    });
    const startAutoRunScope = vi.fn<WorkspaceAgentEndpointScopeStarter>(async () => {
      await startupFinished;
    });
    const { useAutoRunControl } = await loadAutoRunControl();
    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: null,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError: vi.fn(),
        t: createTranslator("en"),
        tmuxMonitoringEnabled: true,
        startAutoRunScope
      })
    );

    let startPromise: Promise<void> | undefined;
    act(() => {
      startPromise = result.current.handleAutoRunClick();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.endpointScopeRunPhase).toBe("preparing");

    finishStartup?.();
    await act(async () => {
      await startPromise;
    });
    expect(result.current.endpointScopeRunPhase).toBeNull();
  });

  it("restores the prior badge when coordinated startup resolves without starting", async () => {
    stubAutoRunControlBridge(createDesktopBridgeMock());
    const stale = autoRunState({ phase: "failed", error: "Previous failure" });
    const startAutoRunScope = vi.fn<WorkspaceAgentEndpointScopeStarter>(async () => undefined);
    const { useAutoRunControl } = await loadAutoRunControl();
    const { result } = renderHook(() => {
      const [state, setState] = useState<DesktopAutoRunState | null>(stale);
      return useAutoRunControl({
        autoRunState: state,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState: setState,
        setError: vi.fn(),
        t: createTranslator("en"),
        tmuxMonitoringEnabled: true,
        startAutoRunScope
      });
    });

    await act(async () => {
      await result.current.handleAutoRunClick();
    });

    expect(result.current.endpointScopeRunPhase).toBeNull();
    expect(result.current.autoRunState).toEqual(stale);
  });

  it("enters failed feedback when coordinated Endpoint startup rejects", async () => {
    stubAutoRunControlBridge(createDesktopBridgeMock());
    const setError = vi.fn();
    const startAutoRunScope = vi.fn<WorkspaceAgentEndpointScopeStarter>(async () => {
      throw new Error("Endpoint startup failed");
    });
    const { useAutoRunControl } = await loadAutoRunControl();
    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: null,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError,
        t: createTranslator("en"),
        tmuxMonitoringEnabled: true,
        startAutoRunScope
      })
    );

    await act(async () => {
      await result.current.handleAutoRunClick();
    });

    expect(result.current.endpointScopeRunPhase).toBe("failed");
    expect(setError).toHaveBeenCalledWith("Endpoint startup failed");
  });

  it("keeps selected block auto-run scope narrow", async () => {
    const runningState = autoRunState({ scope: { kind: "block", blockRef: selectedBlock.ref } });
    const bridge = createDesktopBridgeMock({
      startAutoRun: vi.fn().mockResolvedValue(runningState)
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();

    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: null,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError: vi.fn(),
        t: createTranslator("zh-CN"),
        tmuxMonitoringEnabled: true
      })
    );

    await act(async () => {
      result.current.setAutoRunScopeMode("selectedBlock");
    });
    await act(async () => {
      await result.current.handleAutoRunClick();
    });

    expect(bridge.startAutoRun).toHaveBeenCalledWith(
      {
        expectedIdentity: projectInstanceIdentity(project),
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      },
      { kind: "block", blockRef: selectedBlock.ref },
      20,
      { tmuxEnabled: true }
    );
  });

  it("unblocks the current blocked block before retrying auto-run", async () => {
    const blockedState = autoRunState({
      phase: "blocked",
      stepCount: 1,
      currentRef: selectedBlock.ref,
      retryBlockVersion: "test",
      retryBlock: { ref: selectedBlock.ref, reason: "Executor failed", eligible: true },
      latestOutputSummary: "Executor failed",
      error: "Executor failed",
      updatedAt: "2026-05-23T00:00:01.000Z"
    });
    const runningState = autoRunState({
      runId: "DESKTOP-RUN-0002",
      startedAt: "2026-05-23T00:00:02.000Z",
      updatedAt: "2026-05-23T00:00:02.000Z"
    });
    const calls: string[] = [];
    const bridge = createDesktopBridgeMock({
      preflightAutoRunRetry: vi.fn().mockImplementation(async () => {
        calls.push("unblock");
      }),
      startAutoRun: vi.fn().mockImplementation(async () => {
        calls.push("start");
        return runningState;
      })
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();

    const { result } = renderHook(() => {
      const [autoRunStateValue, setAutoRunState] = useState<DesktopAutoRunState | null>(null);
      return useAutoRunControl({
        autoRunState: autoRunStateValue,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState,
        setError: vi.fn(),
        t: createTranslator("zh-CN"),
        tmuxMonitoringEnabled: false
      });
    });

    await act(async () => {
      result.current.setAutoRunState(blockedState);
    });
    await act(async () => {
      await result.current.handleAutoRunClick();
    });

    expect(bridge.preflightAutoRunRetry).toHaveBeenCalledWith(
      {
        expectedIdentity: projectInstanceIdentity(project),
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      },
      expect.objectContaining({
        scope: { kind: "project" },
        blockRef: selectedBlock.ref,
        version: "test",
        runVersion: "test"
      })
    );
    expect(bridge.startAutoRun).toHaveBeenCalledWith(
      {
        expectedIdentity: projectInstanceIdentity(project),
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      },
      { kind: "project" },
      20,
      { tmuxEnabled: false },
      expect.objectContaining({
        scope: { kind: "project" },
        blockRef: selectedBlock.ref,
        version: "test",
        runVersion: "test"
      })
    );
    expect(calls).toEqual(["unblock", "start"]);
    expect(result.current.autoRunState).toEqual(runningState);
  });

  it("keeps manual Auto Run state waiting for manual submission instead of starting a new run", async () => {
    const manualState = autoRunState({
      phase: "manual",
      currentRef: selectedBlock.ref,
      currentExecutor: "manual",
      error: "Manual result required.",
      explanation: {
        phase: "manual",
        currentRef: selectedBlock.ref,
        currentExecutor: "manual",
        latestRecordId: null,
        latestRecordPath: null,
        latestOutputSummary: "planweave submit-result T-ALPHA#B-001 --report <report.md>",
        error: "Manual result required.",
        nextAction: {
          kind: "submit_manual_result",
          message: "Complete the manual step, then submit the result.",
          command: "planweave submit-result T-ALPHA#B-001 --report <report.md>",
          targetPath: null,
          ref: selectedBlock.ref
        }
      }
    });
    const bridge = createDesktopBridgeMock({
      startAutoRun: vi.fn()
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();

    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: manualState,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError: vi.fn(),
        t: createTranslator("zh-CN"),
        tmuxMonitoringEnabled: false
      })
    );

    await act(async () => {
      await result.current.handleAutoRunClick();
    });

    expect(bridge.startAutoRun).not.toHaveBeenCalled();
    expect(result.current.autoRunState).toEqual(manualState);
  });

  it("copies manual submit commands from the next action without submitting", async () => {
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) };
    Object.assign(navigator, { clipboard });
    const manualState = autoRunState({
      phase: "manual",
      currentRef: selectedBlock.ref,
      currentExecutor: "manual",
      latestOutputSummary: "planweave submit-result T-ALPHA#B-001 --report report.md",
      explanation: {
        phase: "manual",
        currentRef: selectedBlock.ref,
        currentExecutor: "manual",
        latestRecordId: null,
        latestRecordPath: null,
        latestOutputSummary: "planweave submit-result T-ALPHA#B-001 --report report.md",
        error: "Manual result required.",
        nextAction: {
          kind: "submit_manual_result",
          message: "Complete the manual step, then submit the result.",
          command: "planweave submit-result T-ALPHA#B-001 --report report.md",
          targetPath: null,
          ref: selectedBlock.ref
        }
      }
    });
    const bridge = createDesktopBridgeMock({
      startAutoRun: vi.fn()
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();

    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: manualState,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError: vi.fn(),
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false
      })
    );

    expect(result.current.autoRunNextAction).toMatchObject({
      command: "copy_manual_command",
      enabled: true,
      manualCommand: "planweave submit-result T-ALPHA#B-001 --report report.md"
    });
    await act(async () => {
      await result.current.handleAutoRunNextAction(result.current.autoRunNextAction!);
    });

    expect(clipboard.writeText).toHaveBeenCalledWith(
      "planweave submit-result T-ALPHA#B-001 --report report.md"
    );
    expect(bridge.startAutoRun).not.toHaveBeenCalled();
  });

  it("resumes paused auto-run from the next action descriptor", async () => {
    const pausedState = autoRunState({
      phase: "paused",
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
      }
    });
    const runningState = autoRunState({ phase: "running" });
    const bridge = createDesktopBridgeMock({
      getAutoRunState: vi.fn().mockResolvedValue(pausedState),
      resumeAutoRun: vi.fn().mockResolvedValue(runningState)
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();

    const { result } = renderHook(() => {
      const [autoRunStateValue, setAutoRunState] = useState<DesktopAutoRunState | null>(
        pausedState
      );
      return useAutoRunControl({
        autoRunState: autoRunStateValue,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState,
        setError: vi.fn(),
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false
      });
    });

    await act(async () => {
      await result.current.handleAutoRunNextAction(result.current.autoRunNextAction!);
    });

    expect(bridge.resumeAutoRun).toHaveBeenCalledWith(pausedState.runId, pausedState.statePath, {
      ...projectInstanceIdentity(project),
      command: autoRunCommand(pausedState)
    });
    expect(result.current.autoRunState).toEqual(runningState);
  });

  it("resets runtime state through the desktop bridge after confirmation", async () => {
    const pausedState = autoRunState({
      phase: "manual",
      currentRef: selectedBlock.ref,
      currentExecutor: "manual"
    });
    const resetRuntimeState = vi.fn().mockResolvedValue({
      session: { sessionId: "SESSION-0001" },
      stoppedAutoRunIds: [pausedState.runId]
    });
    const bridge = createDesktopBridgeMock({ resetRuntimeState });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();
    const onAutoRunDerivedStateRefresh = vi.fn().mockResolvedValue(undefined);

    const { result } = renderHook(() => {
      const [autoRunStateValue, setAutoRunState] = useState<DesktopAutoRunState | null>(
        pausedState
      );
      return useAutoRunControl({
        autoRunState: autoRunStateValue,
        openRunWorkspace: vi.fn(),
        onAutoRunDerivedStateRefresh,
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState,
        setError: vi.fn(),
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false
      });
    });

    await act(async () => {
      await result.current.resetRuntimeStateClick();
    });

    expect(confirm).toHaveBeenCalledWith(
      "Reset runtime state for this canvas? This clears current claims, feedback, and review progress. Existing records stay on disk."
    );
    expect(resetRuntimeState).toHaveBeenCalledWith(
      {
        expectedIdentity: projectInstanceIdentity(project),
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      },
      { force: true, reason: "Desktop reset requested." }
    );
    expect(result.current.autoRunState).toBeNull();
    expect(onAutoRunDerivedStateRefresh).toHaveBeenCalledTimes(1);
  });

  it("starts an uninitialized Workspace canvas and leaves preparation to Server dispatch", async () => {
    stubAutoRunControlBridge(createDesktopBridgeMock());
    const { useAutoRunControl } = await loadAutoRunControl();
    const resetWorkspaceRuntime = vi.fn().mockResolvedValue(undefined);
    const startAutoRunScope = vi.fn<WorkspaceAgentEndpointScopeStarter>(
      async (_scope, _startLocal, lifecycle) => {
        lifecycle?.onStarted();
        lifecycle?.onCompleted();
      }
    );

    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: null,
        canvasLocator: {
          kind: "workspace",
          connectionProfileId: "profile-1",
          workspaceId: workspaceIdSchema.parse("workspace-1"),
          projectId: "project-1",
          canvasId: "canvas-main"
        },
        openRunWorkspace: vi.fn(),
        resetWorkspaceRuntime,
        runtimeAvailability: { kind: "state_uninitialized" },
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: null,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError: vi.fn(),
        startAutoRunScope,
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false
      })
    );

    expect(result.current.runtimeOperationsAllowed).toBe(true);
    expect(result.current.runtimeResetAllowed).toBe(true);

    await act(async () => {
      await result.current.handleAutoRunClick();
    });

    expect(startAutoRunScope).toHaveBeenCalledWith(
      { kind: "project" },
      expect.any(Function),
      expect.any(Object)
    );
    expect(resetWorkspaceRuntime).not.toHaveBeenCalled();
  });

  it("does not enable Workspace Reset when a legacy runtime view has no reset capability", async () => {
    stubAutoRunControlBridge(createDesktopBridgeMock());
    const { useAutoRunControl } = await loadAutoRunControl();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: null,
        canvasLocator: {
          kind: "workspace",
          connectionProfileId: "profile-1",
          workspaceId: workspaceIdSchema.parse("workspace-1"),
          projectId: "project-1",
          canvasId: "canvas-main"
        },
        openRunWorkspace: vi.fn(),
        runtimeAvailability: { kind: "state_uninitialized" },
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: null,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError: vi.fn(),
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false
      })
    );

    expect(result.current.runtimeResetAllowed).toBe(false);
    await act(async () => {
      await result.current.resetRuntimeStateClick();
    });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("projects the selected Block Server phase independently from scope lifecycle", async () => {
    stubAutoRunControlBridge(createDesktopBridgeMock());
    const { useAutoRunControl } = await loadAutoRunControl();
    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: null,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: {
          ...selectedBlock,
          remoteExecution: {
            identity: { operationId: "operation-1" },
            controlPlane: "collaboration",
            phase: "active",
            status: "owned",
            actionRequired: false,
            source: { revision: "revision-1", graphFingerprint: "fingerprint-1" },
            dispatchAttempt: {
              dispatchId: "dispatch-1",
              executionAttemptId: "attempt-1"
            }
          }
        },
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError: vi.fn(),
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false
      })
    );

    expect(result.current.endpointScopeRunPhase).toBeNull();
    expect(result.current.selectedRemoteRunPhase).toBe("running");
  });

  it("does not refresh the unrelated local graph after a Workspace runtime reset", async () => {
    stubAutoRunControlBridge(createDesktopBridgeMock());
    const { useAutoRunControl } = await loadAutoRunControl();
    const resetWorkspaceRuntime = vi.fn().mockResolvedValue(undefined);
    const onAutoRunDerivedStateRefresh = vi.fn().mockResolvedValue(undefined);
    const startAutoRunScope = vi.fn<WorkspaceAgentEndpointScopeStarter>(
      async (_scope, _startLocal, lifecycle) => {
        lifecycle?.onStarted();
        lifecycle?.onCompleted();
      }
    );
    vi.spyOn(window, "confirm").mockReturnValue(true);

    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: null,
        canvasLocator: {
          kind: "workspace",
          connectionProfileId: "profile-1",
          workspaceId: workspaceIdSchema.parse("workspace-1"),
          projectId: "project-1",
          canvasId: "canvas-main"
        },
        onAutoRunDerivedStateRefresh,
        openRunWorkspace: vi.fn(),
        resetWorkspaceRuntime,
        runtimeAvailability: { kind: "available" },
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: null,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError: vi.fn(),
        startAutoRunScope,
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false
      })
    );

    await act(async () => {
      await result.current.handleAutoRunClick();
    });
    expect(result.current.endpointScopeRunPhase).toBe("completed");

    await act(async () => {
      await result.current.resetRuntimeStateClick();
    });

    expect(resetWorkspaceRuntime).toHaveBeenCalledOnce();
    expect(onAutoRunDerivedStateRefresh).not.toHaveBeenCalled();
    expect(result.current.endpointScopeRunPhase).toBeNull();

    await act(async () => {
      await result.current.handleAutoRunClick();
    });
    expect(startAutoRunScope).toHaveBeenCalledTimes(2);
    expect(result.current.endpointScopeRunPhase).toBe("completed");
  });

  it("blocks runtime reset while an Auto Run step is active", async () => {
    const runningState = autoRunState({ phase: "running" });
    const resetRuntimeState = vi.fn();
    const bridge = createDesktopBridgeMock({ resetRuntimeState });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const setError = vi.fn();
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();

    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: runningState,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError,
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false
      })
    );

    await act(async () => {
      await result.current.resetRuntimeStateClick();
    });

    expect(setError).toHaveBeenCalledWith(
      "Stop Auto Run and wait for the current step to settle before resetting runtime state."
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(resetRuntimeState).not.toHaveBeenCalled();
  });

  it.each([
    { kind: "state_uninitialized" } as const,
    { kind: "unavailable", reason: "runtime_not_attached", statusKnown: true } as const
  ])("blocks Workspace runtime reset and permits Endpoint scope stop when Runtime is $kind", async (runtimeAvailability) => {
    stubAutoRunControlBridge(createDesktopBridgeMock());
    const { useAutoRunControl } = await loadAutoRunControl();
    const resetWorkspaceRuntime = vi.fn().mockResolvedValue(undefined);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const setError = vi.fn();
    let finishRun: (() => void) | undefined;
    const runFinished = new Promise<void>((resolve) => {
      finishRun = resolve;
    });
    let endpointLifecycle: Parameters<WorkspaceAgentEndpointScopeStarter>[2] | undefined;
    const startAutoRunScope = vi.fn<WorkspaceAgentEndpointScopeStarter>(
      async (_scope, _startLocal, lifecycle) => {
        endpointLifecycle = lifecycle;
        lifecycle?.onStarted();
        await runFinished;
      }
    );
    const stopAutoRunScope = vi.fn(async () => {
      endpointLifecycle?.onCancelled?.();
      finishRun?.();
    });

    const { result } = renderHook(() =>
      useAutoRunControl({
        autoRunState: null,
        canvasLocator: {
          kind: "workspace",
          connectionProfileId: "profile-1",
          workspaceId: workspaceIdSchema.parse("workspace-1"),
          projectId: "project-1",
          canvasId: "canvas-main"
        },
        openRunWorkspace: vi.fn(),
        resetWorkspaceRuntime,
        runtimeAvailability,
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: null,
        selectedTaskPanelId: null,
        setAutoRunState: vi.fn(),
        setError,
        startAutoRunScope,
        stopAutoRunScope,
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false
      })
    );

    let runPromise: Promise<void> | undefined;
    act(() => {
      runPromise = result.current.handleAutoRunClick();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.endpointScopeRunPhase).toBe("preparing");

    await act(async () => {
      await result.current.resetRuntimeStateClick();
    });

    expect(setError).toHaveBeenCalledWith(
      "Stop Auto Run and wait for the current step to settle before resetting runtime state."
    );
    expect(confirm).not.toHaveBeenCalled();
    expect(resetWorkspaceRuntime).not.toHaveBeenCalled();
    expect(result.current.endpointScopeRunPhase).toBe("preparing");

    await act(async () => {
      await result.current.stopAutoRunClick();
      await runPromise;
    });
    expect(stopAutoRunScope).toHaveBeenCalledOnce();
    expect(result.current.endpointScopeRunPhase).toBeNull();
  });

  it("opens an internal run record before falling back to revealing the record path", async () => {
    const failedState = autoRunState({
      projectRoot: "/tmp/authority-project",
      canvasId: "canvas-authority",
      phase: "failed",
      latestRecordId: "T-ALPHA#B-001::RUN-FAILED",
      latestRecordPath: "/tmp/record.json",
      explanation: {
        phase: "failed",
        currentRef: selectedBlock.ref,
        currentExecutor: "codex",
        latestRecordId: "T-ALPHA#B-001::RUN-FAILED",
        latestRecordPath: "/tmp/record.json",
        latestOutputSummary: "failed",
        error: "failed",
        nextAction: {
          kind: "inspect_record",
          message: "Inspect the latest run record.",
          command: null,
          targetPath: "/tmp/record.json",
          ref: selectedBlock.ref
        }
      }
    });
    const openRunWorkspace = vi.fn().mockResolvedValue(undefined);
    const bridge = createDesktopBridgeMock({
      revealPathInFinder: vi.fn().mockResolvedValue(undefined)
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();

    const { result, rerender } = renderHook(
      ({ state }) =>
        useAutoRunControl({
          autoRunState: state,
          openRunWorkspace,
          selectedCanvasId: "canvas-main",
          selectedBlock: null,
          selectedProject: project,
          selectedTaskPanelId: null,
          setAutoRunState: vi.fn(),
          setError: vi.fn(),
          t: createTranslator("en"),
          tmuxMonitoringEnabled: false
        }),
      { initialProps: { state: failedState } }
    );

    await act(async () => {
      await result.current.handleAutoRunNextAction(result.current.autoRunNextAction!);
    });
    expect(openRunWorkspace).toHaveBeenCalledWith({
      projectRoot: "/tmp/authority-project",
      canvasId: "canvas-authority",
      recordId: "T-ALPHA#B-001::RUN-FAILED"
    });
    expect(bridge.revealPathInFinder).not.toHaveBeenCalled();

    const rootCanvasState = autoRunState({
      canvasId: null,
      phase: "failed",
      latestRecordId: "T-ALPHA#B-001::RUN-ROOT",
      latestRecordPath: "/tmp/root-record.json",
      explanation: {
        phase: "failed",
        currentRef: selectedBlock.ref,
        currentExecutor: "codex",
        latestRecordId: "T-ALPHA#B-001::RUN-ROOT",
        latestRecordPath: "/tmp/root-record.json",
        latestOutputSummary: "failed",
        error: "failed",
        nextAction: {
          kind: "inspect_record",
          message: "Inspect the latest run record.",
          command: null,
          targetPath: "/tmp/root-record.json",
          ref: selectedBlock.ref
        }
      }
    });
    rerender({ state: rootCanvasState });
    await act(async () => {
      await result.current.handleAutoRunNextAction(result.current.autoRunNextAction!);
    });
    expect(bridge.revealPathInFinder).toHaveBeenCalledWith("/tmp/root-record.json");
    expect(openRunWorkspace).toHaveBeenCalledTimes(1);

    const pathOnlyState = autoRunState({
      phase: "failed",
      latestRecordId: null,
      latestRecordPath: "/tmp/record.json",
      explanation: {
        phase: "failed",
        currentRef: selectedBlock.ref,
        currentExecutor: "codex",
        latestRecordId: null,
        latestRecordPath: "/tmp/record.json",
        latestOutputSummary: "failed",
        error: "failed",
        nextAction: {
          kind: "inspect_record",
          message: "Inspect the latest run record.",
          command: null,
          targetPath: "/tmp/record.json",
          ref: selectedBlock.ref
        }
      }
    });
    rerender({ state: pathOnlyState });

    await act(async () => {
      await result.current.handleAutoRunNextAction(result.current.autoRunNextAction!);
    });
    expect(bridge.revealPathInFinder).toHaveBeenCalledWith("/tmp/record.json");
  });

  it("retries a blocked ref from resolve_error by unblocking and starting that block", async () => {
    const blockedState = autoRunState({
      phase: "blocked",
      currentRef: selectedBlock.ref,
      retryBlockVersion: "test",
      retryBlock: { ref: selectedBlock.ref, reason: "blocked", eligible: true },
      explanation: {
        phase: "blocked",
        currentRef: selectedBlock.ref,
        currentExecutor: "codex",
        latestRecordId: null,
        latestRecordPath: null,
        latestOutputSummary: null,
        error: "blocked",
        nextAction: {
          kind: "resolve_error",
          message: "Resolve the reported Auto Run error before retrying.",
          command: null,
          targetPath: null,
          ref: selectedBlock.ref
        }
      }
    });
    const runningState = autoRunState({
      phase: "running",
      scope: { kind: "block", blockRef: selectedBlock.ref }
    });
    const calls: string[] = [];
    const bridge = createDesktopBridgeMock({
      preflightAutoRunRetry: vi.fn().mockImplementation(async () => {
        calls.push("unblock");
      }),
      startAutoRun: vi.fn().mockImplementation(async () => {
        calls.push("start");
        return runningState;
      })
    });
    stubAutoRunControlBridge(bridge);
    const { useAutoRunControl } = await loadAutoRunControl();

    const { result } = renderHook(() => {
      const [autoRunStateValue, setAutoRunState] = useState<DesktopAutoRunState | null>(
        blockedState
      );
      return useAutoRunControl({
        autoRunState: autoRunStateValue,
        openRunWorkspace: vi.fn(),
        selectedCanvasId: "canvas-main",
        selectedBlock: null,
        selectedProject: project,
        selectedTaskPanelId: null,
        setAutoRunState,
        setError: vi.fn(),
        t: createTranslator("en"),
        tmuxMonitoringEnabled: false
      });
    });

    await act(async () => {
      await result.current.handleAutoRunNextAction(result.current.autoRunNextAction!);
    });

    expect(bridge.preflightAutoRunRetry).toHaveBeenCalledWith(
      {
        expectedIdentity: projectInstanceIdentity(project),
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      },
      expect.objectContaining({
        scope: { kind: "block", blockRef: selectedBlock.ref },
        blockRef: selectedBlock.ref,
        version: "test",
        runVersion: "test"
      })
    );
    expect(bridge.startAutoRun).toHaveBeenCalledWith(
      {
        expectedIdentity: projectInstanceIdentity(project),
        projectRoot: project.rootPath,
        canvasId: "canvas-main"
      },
      { kind: "block", blockRef: selectedBlock.ref },
      20,
      { tmuxEnabled: false },
      expect.objectContaining({
        scope: { kind: "block", blockRef: selectedBlock.ref },
        blockRef: selectedBlock.ref,
        version: "test",
        runVersion: "test"
      })
    );
    expect(calls).toEqual(["unblock", "start"]);
    expect(result.current.autoRunState).toEqual(runningState);
  });
});
