import type {
  DesktopAutoRunActivityEvent,
  DesktopAutoRunEvent,
  DesktopBridgeApi,
  DesktopPackageFileChangeEvent,
  DesktopProjectSummary,
  DesktopRuntimeStateChangeEvent
} from "@planweave-ai/runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  exampleWorkspaceConnectionSelf,
  exampleWorkspaceConnectionMembersPage
} from "@planweave-ai/collaboration-protocol/fixtures/collaboration";
import { createDesktopBridgeInvokeApi } from "../preload/bridgeInvocation";
import {
  appUpdateChangedChannel,
  appUpdateInvokeChannels,
  type AppUpdateState
} from "../shared/appUpdate";
import {
  defaultDesktopSettings,
  desktopAgentHostChangedChannel,
  desktopSettingsInvokeChannels,
  type DesktopUiSettings,
  type PlanWeaveDesktopSettingsApi
} from "../shared/desktopSettings";
import {
  credentialStorageSettingsInvokeChannels,
  type CredentialStorageSettingsStatus
} from "../shared/credentialStorageSettings";
import {
  autoRunActivityChangedChannel,
  autoRunChangedChannel,
  desktopBridgeInvokeChannels,
  packageFileChangedChannel,
  runnerRecordEventChannel,
  runnerRecordSubscribeChannel,
  runnerRecordUnsubscribeChannel,
  runtimeStateChangedChannel,
  type DesktopBridgeInvokeMethod
} from "../shared/ipcChannels";
import {
  collaborationInvokeChannels,
  collaborationObserverSignalChannel,
  collaborationOperationDiagnosticsChangedChannel,
  collaborationStatusChangedChannel,
  workspaceCanvasProjectionSignalChannel,
  type CollaborationStatus,
  type PlanWeaveCollaborationApi
} from "../shared/collaboration";
import {
  mcpTunnelChangedChannel,
  mcpTunnelInvokeChannels,
  type McpTunnelStatus
} from "../shared/mcpTunnel";
import { operatorControlInvokeChannels } from "../shared/operatorControl";
import { windowAppearanceInvokeChannels } from "../shared/windowAppearance";
import { collaborationOperationScopeFixture } from "./helpers/collaborationOperationScopeFixture";

type IpcRendererListener = (event: unknown, payload: unknown) => void;
type InvokeForwarder = (...args: unknown[]) => Promise<unknown>;

const electronMock = vi.hoisted(() => {
  const exposed = new Map<string, unknown>();
  return {
    exposed,
    contextBridge: {
      exposeInMainWorld: vi.fn((key: string, api: unknown) => {
        exposed.set(key, api);
      })
    },
    ipcRenderer: {
      invoke: vi.fn(),
      on: vi.fn(),
      off: vi.fn()
    }
  };
});

vi.mock("electron", () => ({
  contextBridge: electronMock.contextBridge,
  ipcRenderer: electronMock.ipcRenderer
}));

describe("preload bridge invocation", () => {
  beforeEach(() => {
    vi.resetModules();
    delete process.env.PLANWEAVE_DESKTOP_SMOKE;
    electronMock.exposed.clear();
    electronMock.contextBridge.exposeInMainWorld.mockClear();
    electronMock.ipcRenderer.invoke.mockClear();
    electronMock.ipcRenderer.on.mockClear();
    electronMock.ipcRenderer.off.mockClear();
  });

  it("maps every invoke bridge method to its channel and forwards raw args", async () => {
    const invoke = vi.fn<Parameters<typeof createDesktopBridgeInvokeApi>[0]>(
      async (channel: string, ...args: unknown[]) => ({
        channel,
        args
      })
    );
    const api = createDesktopBridgeInvokeApi(invoke);
    const ref = { projectRoot: "/tmp/project", canvasId: "canvas-a" };
    const apiMethods = Object.keys(api).sort();
    const channelMethods = Object.keys(desktopBridgeInvokeChannels).sort();

    expect(apiMethods).toEqual(channelMethods);

    for (const [method, channel] of Object.entries(desktopBridgeInvokeChannels)) {
      invoke.mockClear();
      const bridgeMethod = api[method as DesktopBridgeInvokeMethod] as InvokeForwarder;

      const args = ["pauseAutoRun", "resumeAutoRun", "stopAutoRun"].includes(method)
        ? [
            "DESKTOP-RUN-0001",
            "/home-a/run/state.json",
            { command: { phase: "running", runSessionId: "session-a", source: "control" } }
          ]
        : [ref, "arg-1", { nested: true }];
      await bridgeMethod(...args);

      expect(invoke).toHaveBeenCalledTimes(1);
      expect(invoke).toHaveBeenCalledWith(channel, ...args);
    }
  });

  it("passes through typed call results", async () => {
    const projects: DesktopProjectSummary[] = [
      {
        id: "project-a",
        title: "Project A",
        rootPath: "/tmp/project-a",
        taskCount: 1,
        blockCount: 2,
        reviewCount: 0,
        lastOpenedAt: null
      }
    ];
    const invoke = vi.fn<Parameters<typeof createDesktopBridgeInvokeApi>[0]>(async () => projects);
    const api = createDesktopBridgeInvokeApi(invoke);

    await expect(api.listProjects()).resolves.toBe(projects);
    expect(invoke).toHaveBeenCalledWith(desktopBridgeInvokeChannels.listProjects);
  });

  it("exposes Task Workspace query, retry, and ACP recovery with exact identity and audit inputs", async () => {
    const result = { version: "planweave.task-workspace/v1" };
    const invoke = vi.fn<Parameters<typeof createDesktopBridgeInvokeApi>[0]>(async () => result);
    const api = createDesktopBridgeInvokeApi(invoke);
    const input = {
      projectRoot: "/tmp/project",
      canvasId: "canvas-a",
      taskId: "T-001",
      selectedRecordId: "T-001#B-001::RUN-001"
    };

    await expect(api.getTaskWorkspace(input)).resolves.toBe(result);
    expect(invoke).toHaveBeenCalledWith(desktopBridgeInvokeChannels.getTaskWorkspace, input);
    const retryIdentity = {
      version: "planweave.task-workspace-retry/v1" as const,
      targetVersion: "test-generation",
      projectId: "project-1",
      projectRoot: "/tmp/project",
      canvasId: "canvas-a" as const,
      taskId: "T-001" as const,
      blockId: "B-001",
      claimRef: "T-001#B-001",
      recordId: "T-001#B-001::RUN-001",
      runId: "RUN-001",
      executorRunId: "RUN-001"
    };
    await api.retryTaskWorkspaceRun(retryIdentity);
    expect(invoke).toHaveBeenLastCalledWith(
      desktopBridgeInvokeChannels.retryTaskWorkspaceRun,
      retryIdentity
    );
    const recoveryIdentity = {
      version: "planweave.task-workspace-acp-recovery/v1" as const,
      targetVersion: "test-generation",
      projectId: "project-1",
      projectRoot: "/tmp/project",
      canvasId: "canvas-a" as const,
      taskId: "T-001" as const,
      blockId: "B-001",
      claimRef: "T-001#B-001",
      recordId: "T-001#B-001::RUN-001",
      runId: "RUN-001",
      sessionId: "session-1",
      terminalEventSequence: 9,
      agentId: "codex" as const,
      profileId: "codex-acp",
      profileFingerprint: "a".repeat(64),
      executorProfile: "codex-acp"
    };
    const audit = { source: "desktop", reason: "owner process exited" };
    await api.recoverTaskWorkspaceAcpRun(recoveryIdentity, audit);
    expect(invoke).toHaveBeenLastCalledWith(
      desktopBridgeInvokeChannels.recoverTaskWorkspaceAcpRun,
      recoveryIdentity,
      audit
    );
    expect(Object.keys(api).filter((method) => method.includes("TaskWorkspace"))).toEqual([
      "getTaskWorkspace",
      "listTaskWorkspaceRuns",
      "getTaskWorkspaceRunDetail",
      "retryTaskWorkspaceRun",
      "recoverTaskWorkspaceAcpRun"
    ]);
  });

  it("exposes ACP prompt continuation through the invoke bridge", async () => {
    electronMock.ipcRenderer.invoke.mockResolvedValue(undefined);
    await import("../preload/preload");
    const api = electronMock.exposed.get("planweave") as DesktopBridgeApi;
    const identity = {
      version: "planweave.agent-prompt-turn/v1" as const,
      ref: { projectRoot: "/tmp/project", canvasId: "canvas-a" },
      recordId: "T-001#B-001::RUN-001",
      executorRunId: "RUN-001",
      claimRef: "T-001#B-001",
      sessionId: "session-1",
      turnId: "11111111-1111-4111-8111-111111111111"
    };
    const request = {
      version: "planweave.send-agent-prompt/v1" as const,
      identity,
      text: "continue"
    };

    await api.sendAgentPrompt(request);
    await api.getCurrentAgentPromptTurn({
      ref: identity.ref,
      recordId: identity.recordId,
      executorRunId: identity.executorRunId,
      claimRef: identity.claimRef,
      sessionId: identity.sessionId
    });
    await api.getAgentPromptTurn(identity);
    await api.cancelAgentPromptTurn(identity);

    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      desktopBridgeInvokeChannels.sendAgentPrompt,
      request
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      desktopBridgeInvokeChannels.getCurrentAgentPromptTurn,
      {
        ref: identity.ref,
        recordId: identity.recordId,
        executorRunId: identity.executorRunId,
        claimRef: identity.claimRef,
        sessionId: identity.sessionId
      }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      desktopBridgeInvokeChannels.getAgentPromptTurn,
      identity
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      desktopBridgeInvokeChannels.cancelAgentPromptTurn,
      identity
    );
  });

  it("forwards only the redacted Host bootstrap handoff action", async () => {
    electronMock.ipcRenderer.invoke.mockResolvedValue({ state: "ready" });
    await import("../preload/preload");
    const operator = electronMock.exposed.get("planweaveOperatorControl") as {
      copyOperatorHostBootstrapHandoff: (input: unknown) => Promise<unknown>;
      copyOperatorMemberSetupCode: (input: unknown) => Promise<unknown>;
      renewOperatorHostCredential: (input: unknown) => Promise<unknown>;
      getOperatorLocalAgentHostStatus: (input: unknown) => Promise<unknown>;
      registerOperatorLocalAgentHost: (input: unknown) => Promise<unknown>;
      repairOperatorLocalAgentHost: (input: unknown) => Promise<unknown>;
      enrollOperatorLocalAgentHost: (input: unknown) => Promise<unknown>;
    };
    const input = {
      profileId: "profile-a",
      request: {
        expiresAt: "2030-01-01T00:15:00.000Z",
        credentialPolicy: { lifetimeDays: 180, renewal: "automatic" }
      }
    };

    await operator.copyOperatorHostBootstrapHandoff(input);

    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      operatorControlInvokeChannels.copyHostBootstrapHandoff,
      input
    );

    await operator.copyOperatorMemberSetupCode({
      profileId: "profile-a",
      workspaceId: "workspace-a",
      serverBaseUrl: "https://server.example/"
    });
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      operatorControlInvokeChannels.copyMemberSetupCode,
      {
        profileId: "profile-a",
        workspaceId: "workspace-a",
        serverBaseUrl: "https://server.example/"
      }
    );

    await operator.renewOperatorHostCredential({ profileId: "profile-a", hostId: "host-1" });
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      operatorControlInvokeChannels.renewHostCredential,
      { profileId: "profile-a", hostId: "host-1" }
    );

    await operator.getOperatorLocalAgentHostStatus({ profileId: "profile-a" });
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      operatorControlInvokeChannels.getLocalAgentHostStatus,
      { profileId: "profile-a" }
    );

    const localInput = { ...input, exposedProfileIds: ["codex-acp"] };
    await operator.registerOperatorLocalAgentHost(localInput);
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      operatorControlInvokeChannels.registerLocalAgentHost,
      localInput
    );

    await operator.repairOperatorLocalAgentHost({
      profileId: "profile-a",
      exposedProfileIds: ["codex-acp", "pi-acp"]
    });
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      operatorControlInvokeChannels.repairLocalAgentHost,
      { profileId: "profile-a", exposedProfileIds: ["codex-acp", "pi-acp"] }
    );

    const enrollmentInput = {
      handoff: "planweave-agent-host-setup:example",
      exposedProfileIds: ["codex-acp"]
    };
    await operator.enrollOperatorLocalAgentHost(enrollmentInput);
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      operatorControlInvokeChannels.enrollLocalAgentHost,
      enrollmentInput
    );
  });

  it("forwards refreshPackageFileChanges options through the invoke bridge", async () => {
    const invoke = vi.fn<Parameters<typeof createDesktopBridgeInvokeApi>[0]>(async () => ({
      ok: true
    }));
    const api = createDesktopBridgeInvokeApi(invoke);
    const ref = { projectRoot: "/tmp/project", canvasId: "canvas-a" };
    const options = { changedPaths: ["package/nodes/T-001/prompt.md"] };

    await api.refreshPackageFileChanges(ref, options);

    expect(invoke).toHaveBeenCalledWith(
      desktopBridgeInvokeChannels.refreshPackageFileChanges,
      ref,
      options
    );
  });

  it("forwards executor preflight requests through the invoke bridge", async () => {
    const invoke = vi.fn<Parameters<typeof createDesktopBridgeInvokeApi>[0]>(async () => ({
      name: "codex",
      adapter: "codex-exec",
      profileAdapter: "agent",
      executionIntegration: "codex-exec",
      ok: true,
      message: "executor preflight passed",
      checks: []
    }));
    const api = createDesktopBridgeInvokeApi(invoke);
    const ref = { projectRoot: "/tmp/project", canvasId: "canvas-a" };

    await api.testExecutorProfile(ref, "codex");

    expect(invoke).toHaveBeenCalledWith(
      desktopBridgeInvokeChannels.testExecutorProfile,
      ref,
      "codex"
    );
  });

  it("forwards dedicated agent capability probes through the invoke bridge", async () => {
    const invoke = vi.fn<Parameters<typeof createDesktopBridgeInvokeApi>[0]>(async () => ({
      agentKind: "codex",
      executionHost: { kind: "native" },
      ok: true,
      message: "ACP capability probe passed.",
      failureCode: null,
      agentInfo: null,
      authentication: { status: "not_advertised" },
      capabilities: ["session"],
      sessionConfig: null,
      checks: [{ check: "acp_initialized", status: "passed", message: "ACP initialize completed." }]
    }));
    const api = createDesktopBridgeInvokeApi(invoke);
    const input = { agentKind: "codex" as const, projectRoot: null };

    await api.probeDesktopAgentCapabilities(input);

    expect(invoke).toHaveBeenCalledWith(
      desktopBridgeInvokeChannels.probeDesktopAgentCapabilities,
      input
    );
  });

  it("exposes package file change subscription with unsubscribe", async () => {
    await import("../preload/preload");
    const api = electronMock.exposed.get("planweave") as {
      onPackageFileChanged(callback: (event: DesktopPackageFileChangeEvent) => void): () => void;
    };
    const callback = vi.fn();

    const unsubscribe = api.onPackageFileChanged(callback);

    expect(electronMock.ipcRenderer.on).toHaveBeenCalledTimes(1);
    const [channel, listener] = electronMock.ipcRenderer.on.mock.calls[0] as [
      string,
      IpcRendererListener
    ];
    expect(channel).toBe(packageFileChangedChannel);
    const event: DesktopPackageFileChangeEvent = {
      projectRoot: "/tmp/project",
      workspaceRoot: "/tmp/project",
      registrationId: "preload-package-watch",
      canvasId: "canvas-a",
      paths: ["package/manifest.json"],
      triggeredAt: "2026-06-16T00:00:00.000Z"
    };
    listener({}, event);

    expect(callback).toHaveBeenCalledWith(event);
    unsubscribe();
    expect(electronMock.ipcRenderer.off).toHaveBeenCalledWith(packageFileChangedChannel, listener);
  });

  it("delivers phase and activity notifications to their own Auto Run subscriptions", async () => {
    await import("../preload/preload");
    const api = electronMock.exposed.get("planweave") as {
      onAutoRunChanged(callback: (event: DesktopAutoRunEvent) => void): () => void;
      onAutoRunActivityChanged(callback: (event: DesktopAutoRunActivityEvent) => void): () => void;
    };
    const callback = vi.fn();
    const activityCallback = vi.fn();

    const unsubscribe = api.onAutoRunChanged(callback);
    const unsubscribeActivity = api.onAutoRunActivityChanged(activityCallback);

    expect(electronMock.ipcRenderer.on).toHaveBeenCalledTimes(2);
    const [channel, listener] = electronMock.ipcRenderer.on.mock.calls[0] as [
      string,
      IpcRendererListener
    ];
    const [activityChannel, activityListener] = electronMock.ipcRenderer.on.mock.calls[1] as [
      string,
      IpcRendererListener
    ];
    expect(channel).toBe(autoRunChangedChannel);
    expect(activityChannel).toBe(autoRunActivityChangedChannel);
    const event: DesktopAutoRunEvent = {
      projectRoot: "/tmp/project",
      workspaceRoot: "/tmp/home/projects/project",
      planweaveHome: "/tmp/home",
      canvasId: "canvas-a",
      runId: "RUN-001",
      phase: "running",
      state: {
        runId: "RUN-001",
        projectRoot: "/tmp/project",
        canvasId: "canvas-a",
        scope: { kind: "project" },
        phase: "running",
        stepCount: 1,
        stepLimit: 10,
        currentRef: "T-001#B-001",
        currentExecutor: null,
        elapsedMs: 100,
        latestOutputSummary: null,
        latestRecordId: null,
        latestRecordPath: null,
        explanation: {
          phase: "running",
          currentRef: "T-001#B-001",
          currentExecutor: null,
          latestRecordId: null,
          latestRecordPath: null,
          latestOutputSummary: null,
          error: null,
          nextAction: {
            kind: "wait",
            message: "Wait for the current Auto Run step to finish.",
            command: null,
            targetPath: null,
            ref: "T-001#B-001"
          }
        },
        statePath: "/tmp/project/.planweave/auto-run/RUN-001/state.json",
        eventLogPath: "/tmp/project/.planweave/auto-run/RUN-001/events.jsonl",
        options: { tmuxEnabled: false },
        error: null,
        startedAt: "2026-06-16T00:00:00.000Z",
        updatedAt: "2026-06-16T00:00:01.000Z"
      },
      currentRef: "T-001#B-001",
      latestRecordId: null,
      latestRecordPath: null,
      eventType: "step_started",
      triggeredAt: "2026-06-16T00:00:01.000Z"
    };
    listener({}, event);
    const activityEvent = {
      scope: { projectId: "project", canvasKey: "canvases/canvas-a/state.json" },
      planweaveHome: "/tmp/home"
    };
    activityListener({}, activityEvent);

    expect(callback).toHaveBeenCalledExactlyOnceWith(event);
    expect(activityCallback).toHaveBeenCalledExactlyOnceWith(activityEvent);
    unsubscribe();
    unsubscribeActivity();
    expect(electronMock.ipcRenderer.off).toHaveBeenCalledWith(autoRunChangedChannel, listener);
    expect(electronMock.ipcRenderer.off).toHaveBeenCalledWith(
      autoRunActivityChangedChannel,
      activityListener
    );
  });

  it("exposes runtime state change subscription with unsubscribe", async () => {
    await import("../preload/preload");
    const api = electronMock.exposed.get("planweave") as {
      onRuntimeStateChanged(callback: (event: DesktopRuntimeStateChangeEvent) => void): () => void;
    };
    const callback = vi.fn();

    const unsubscribe = api.onRuntimeStateChanged(callback);

    expect(electronMock.ipcRenderer.on).toHaveBeenCalledTimes(1);
    const [channel, listener] = electronMock.ipcRenderer.on.mock.calls[0] as [
      string,
      IpcRendererListener
    ];
    expect(channel).toBe(runtimeStateChangedChannel);
    const event: DesktopRuntimeStateChangeEvent = {
      projectRoot: "/tmp/project",
      workspaceRoot: "/tmp/project",
      registrationId: "preload-runtime-watch",
      canvasId: "canvas-a",
      stateFile: "/tmp/project/.planweave/canvases/canvas-a/state.json",
      changedAt: "2026-06-16T00:00:01.000Z"
    };
    listener({}, event);

    expect(callback).toHaveBeenCalledWith(event);
    unsubscribe();
    expect(electronMock.ipcRenderer.off).toHaveBeenCalledWith(runtimeStateChangedChannel, listener);
  });

  it("subscribes before replay invoke and tears down runner listeners deterministically", async () => {
    electronMock.ipcRenderer.invoke.mockImplementation(
      async (channel: string, payload?: unknown) => {
        if (channel === runnerRecordSubscribeChannel) {
          const subscriptionId = (payload as { subscriptionId: string }).subscriptionId;
          return {
            subscriptionId,
            updateSequence: 0,
            snapshot: { terminal: false, events: [] }
          };
        }
        return undefined;
      }
    );
    await import("../preload/preload");
    const api = electronMock.exposed.get("planweave") as DesktopBridgeApi;
    const callback = vi.fn();

    const startPromise = api.subscribeRunnerRecord(
      {
        ref: { projectRoot: "/tmp/project", canvasId: "canvas-a" },
        recordId: "T-001#B-001::RUN-001"
      },
      callback
    );

    expect(electronMock.ipcRenderer.on).toHaveBeenCalledWith(
      runnerRecordEventChannel,
      expect.any(Function)
    );
    const request = electronMock.ipcRenderer.invoke.mock.calls[0]?.[1] as {
      subscriptionId: string;
    };
    const start = await startPromise;
    const listener = electronMock.ipcRenderer.on.mock.calls[0]?.[1] as IpcRendererListener;
    const update = {
      kind: "snapshot" as const,
      updateSequence: 1,
      snapshot: { terminal: false, events: [{ sequence: 2 }] }
    };
    listener({}, { subscriptionId: request.subscriptionId, ...update });
    listener({}, { subscriptionId: "foreign", ...update });

    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(update);
    await start.unsubscribe();
    await start.unsubscribe();
    expect(electronMock.ipcRenderer.off).toHaveBeenCalledTimes(1);
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      runnerRecordUnsubscribeChannel,
      request.subscriptionId
    );
  });

  it("exposes the window appearance API through a separate preload surface", async () => {
    electronMock.ipcRenderer.invoke.mockImplementation(async (channel: string) => {
      if (channel === windowAppearanceInvokeChannels.getWindowMaterialCapabilities) {
        return {
          platform: "darwin",
          reason: "supported",
          supported: true
        };
      }
      return undefined;
    });

    await import("../preload/preload");
    const api = electronMock.exposed.get("planweaveWindow") as {
      getWindowMaterialCapabilities(): Promise<{
        platform: string;
        reason: "supported";
        supported: boolean;
      }>;
      setWindowMaterial(settings: {
        enabled: boolean;
        appearance: "system" | "light" | "dark";
      }): Promise<void>;
    };

    await expect(api.getWindowMaterialCapabilities()).resolves.toEqual({
      platform: "darwin",
      reason: "supported",
      supported: true
    });
    await api.setWindowMaterial({ appearance: "dark", enabled: true });

    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      windowAppearanceInvokeChannels.getWindowMaterialCapabilities
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      windowAppearanceInvokeChannels.setWindowMaterial,
      {
        appearance: "dark",
        enabled: true
      }
    );
  });

  it("exposes the app update API through a separate preload surface", async () => {
    const state: AppUpdateState = {
      status: "available",
      checkedAt: "2026-06-19T00:00:00.000Z",
      currentVersion: "0.1.1",
      delivery: "in-app",
      error: null,
      progress: null,
      update: { version: "0.1.2", releaseDate: null, releaseName: null },
      updatedAt: "2026-06-19T00:00:01.000Z",
      workspaceConnection: {
        schemaVersion: "workspace-setup/v1",
        status: "local_only",
        profile: null,
        workspaceId: null,
        workspaceDisplayName: null,
        connectedAt: null,
        error: null
      },
      workspacePicker: { schemaVersion: "workspace-setup/v1", items: [], nextCursor: null }
    };
    electronMock.ipcRenderer.invoke.mockResolvedValue(state);

    await import("../preload/preload");
    const api = electronMock.exposed.get("planweaveAppUpdate") as {
      checkForAppUpdate(): Promise<AppUpdateState>;
      downloadAppUpdate(): Promise<AppUpdateState>;
      getAppUpdateState(): Promise<AppUpdateState>;
      installAppUpdate(): Promise<AppUpdateState>;
      onAppUpdateChanged(callback: (state: AppUpdateState) => void): () => void;
    };
    const callback = vi.fn();

    await expect(api.getAppUpdateState()).resolves.toBe(state);
    await api.checkForAppUpdate();
    await api.downloadAppUpdate();
    await api.installAppUpdate();
    const unsubscribe = api.onAppUpdateChanged(callback);

    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      appUpdateInvokeChannels.getAppUpdateState
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      appUpdateInvokeChannels.checkForAppUpdate
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      appUpdateInvokeChannels.downloadAppUpdate
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      appUpdateInvokeChannels.installAppUpdate
    );

    const [channel, listener] = electronMock.ipcRenderer.on.mock.calls[0] as [
      string,
      IpcRendererListener
    ];
    expect(channel).toBe(appUpdateChangedChannel);
    listener({}, state);
    expect(callback).toHaveBeenCalledWith(state);
    unsubscribe();
    expect(electronMock.ipcRenderer.off).toHaveBeenCalledWith(appUpdateChangedChannel, listener);
  });

  it("exposes the desktop settings API through a separate preload surface", async () => {
    const settings: DesktopUiSettings = {
      ...defaultDesktopSettings,
      appearance: "dark"
    };
    electronMock.ipcRenderer.invoke.mockResolvedValue(settings);

    await import("../preload/preload");
    const api = electronMock.exposed.get("planweaveDesktopSettings") as PlanWeaveDesktopSettingsApi;

    await expect(api.getDesktopSettings()).resolves.toBe(settings);
    await api.saveDesktopSettings({ appearance: "dark" });
    const agentHost = { kind: "wsl", distribution: "Ubuntu" } as const;
    const acpChoice = { agents: { codex: { acp: { modeId: "review" } } } };
    await api.saveDesktopSettings(acpChoice, agentHost);
    await api.migrateLegacyDesktopSettings('{"appearance":"dark"}');

    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      desktopSettingsInvokeChannels.getDesktopSettings
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      desktopSettingsInvokeChannels.saveDesktopSettings,
      { appearance: "dark" }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      desktopSettingsInvokeChannels.saveDesktopSettings,
      acpChoice,
      agentHost
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      desktopSettingsInvokeChannels.migrateLegacyDesktopSettings,
      '{"appearance":"dark"}'
    );
    const receiveHost = vi.fn();
    const unsubscribe = api.onAgentHostChanged(receiveHost);
    const [channel, listener] = electronMock.ipcRenderer.on.mock.lastCall ?? [];
    expect(channel).toBe(desktopAgentHostChangedChannel);
    listener({ sender: "private" }, agentHost);
    expect(receiveHost).toHaveBeenCalledExactlyOnceWith(agentHost);
    unsubscribe();
    expect(electronMock.ipcRenderer.off).toHaveBeenCalledWith(channel, listener);
  });

  it("exposes credential storage settings without sending credential material", async () => {
    const status: CredentialStorageSettingsStatus = {
      activeMode: "application",
      configuredMode: "application",
      restartRequired: false
    };
    electronMock.ipcRenderer.invoke.mockResolvedValue(status);

    await import("../preload/preload");
    const api = electronMock.exposed.get("planweaveCredentialStorageSettings") as {
      getCredentialStorageSettings(): Promise<CredentialStorageSettingsStatus>;
      configureCredentialStorage(input: {
        mode: "system";
      }): Promise<CredentialStorageSettingsStatus>;
    };

    await expect(api.getCredentialStorageSettings()).resolves.toBe(status);
    await expect(api.configureCredentialStorage({ mode: "system" })).resolves.toBe(status);
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      credentialStorageSettingsInvokeChannels.getStatus
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      credentialStorageSettingsInvokeChannels.configure,
      { mode: "system" }
    );
  });

  it("exposes the MCP tunnel API through a separate preload surface", async () => {
    const status: McpTunnelStatus = {
      binary: {
        path: "/usr/local/bin/tunnel-client",
        available: true,
        source: "managed",
        assetName: "tunnel-client-test-darwin-arm64.zip",
        assetSha256: "1".repeat(64),
        sha256: "0".repeat(64),
        version: "tunnel-client test",
        verified: true,
        error: null
      },
      download: {
        phase: "ready",
        assetName: "tunnel-client-test-darwin-arm64.zip",
        error: null
      },
      localMcp: {
        phase: "running",
        endpoint: "http://127.0.0.1:8787/mcp",
        host: "127.0.0.1",
        port: 8787,
        pid: 123,
        planweaveHome: "/Users/example/.planweave",
        planweaveHomeFromEnv: false,
        healthy: true,
        error: null
      },
      tunnel: {
        phase: "stopped",
        profile: "planweave-local-http",
        tunnelId: null,
        pid: null,
        healthUrl: null,
        ready: false,
        error: null
      },
      config: {
        tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
        hasRuntimeApiKey: true,
        runtimeApiKeyPersistence: "persisted",
        runtimeApiKeyStorage: "available",
        autoStart: true
      },
      downloadUrl: "https://github.com/openai/tunnel-client/releases/latest",
      updatedAt: "2026-06-19T00:00:00.000Z",
      workspaceConnection: {
        schemaVersion: "workspace-setup/v1",
        status: "local_only",
        profile: null,
        workspaceId: null,
        workspaceDisplayName: null,
        connectedAt: null,
        error: null
      },
      workspacePicker: { schemaVersion: "workspace-setup/v1", items: [], nextCursor: null }
    };
    electronMock.ipcRenderer.invoke.mockResolvedValue(status);

    await import("../preload/preload");
    const api = electronMock.exposed.get("planweaveMcpTunnel") as {
      getMcpTunnelStatus(): Promise<McpTunnelStatus>;
      downloadTunnelClient(): Promise<McpTunnelStatus>;
      setTunnelClientPath(path: string | null): Promise<McpTunnelStatus>;
      setTunnelAutoStart(enabled: boolean): Promise<McpTunnelStatus>;
      startLocalMcp(input?: { port?: number | null }): Promise<McpTunnelStatus>;
      stopLocalMcp(): Promise<McpTunnelStatus>;
      startTunnel(input: { tunnelId: string; runtimeApiKey: string }): Promise<McpTunnelStatus>;
      stopTunnel(): Promise<McpTunnelStatus>;
      onMcpTunnelChanged(callback: (status: McpTunnelStatus) => void): () => void;
    };
    const callback = vi.fn();

    await api.getMcpTunnelStatus();
    await api.downloadTunnelClient();
    await api.setTunnelClientPath("/usr/local/bin/tunnel-client");
    await api.setTunnelAutoStart(true);
    await api.startLocalMcp({ port: 8788 });
    await api.stopLocalMcp();
    await api.startTunnel({
      tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
      runtimeApiKey: "secret-key"
    });
    await api.stopTunnel();
    const unsubscribe = api.onMcpTunnelChanged(callback);

    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      mcpTunnelInvokeChannels.getMcpTunnelStatus
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      mcpTunnelInvokeChannels.downloadTunnelClient
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      mcpTunnelInvokeChannels.setTunnelClientPath,
      "/usr/local/bin/tunnel-client"
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      mcpTunnelInvokeChannels.setTunnelAutoStart,
      true
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      mcpTunnelInvokeChannels.startLocalMcp,
      { port: 8788 }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      mcpTunnelInvokeChannels.stopLocalMcp
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      mcpTunnelInvokeChannels.startTunnel,
      {
        tunnelId: "tunnel_0123456789abcdef0123456789abcdef",
        runtimeApiKey: "secret-key"
      }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      mcpTunnelInvokeChannels.stopTunnel
    );

    const [channel, listener] = electronMock.ipcRenderer.on.mock.calls[0] as [
      string,
      IpcRendererListener
    ];
    expect(channel).toBe(mcpTunnelChangedChannel);
    listener({}, status);
    expect(callback).toHaveBeenCalledWith(status);
    unsubscribe();
    expect(electronMock.ipcRenderer.off).toHaveBeenCalledWith(mcpTunnelChangedChannel, listener);
  });

  it("rejects Workspace identity and member IPC errors before they reach the People view", async () => {
    electronMock.ipcRenderer.invoke.mockResolvedValue({
      ok: false,
      error: {
        kind: "forbidden",
        code: "human_cross_project_forbidden",
        message: "Workspace access denied",
        httpStatus: 403,
        retryable: false
      }
    });
    await import("../preload/preload");
    const api = electronMock.exposed.get("planweaveCollaboration") as PlanWeaveCollaborationApi;
    for (const request of [
      () => api.getWorkspaceConnectionSelf(),
      () => api.updateWorkspaceConnectionSelf({ displayName: "Ada Member" }),
      () => api.listWorkspaceConnectionMembers({ cursor: 0, limit: 50 })
    ]) {
      await expect(request()).rejects.toMatchObject({
        kind: "forbidden",
        code: "human_cross_project_forbidden",
        httpStatus: 403
      });
    }
  });

  it("exposes the collaboration API through a separate preload surface", async () => {
    const operationScope = {
      ...collaborationOperationScopeFixture(),
      serverBaseUrl: "https://collab.example.com/"
    };
    const status: CollaborationStatus = {
      profiles: [],
      activeProfileId: null,
      credentialStorage: "available",
      nonPersistenceWarning: null,
      session: {
        operationScope: null,
        phase: "idle",
        activeProfileId: null,
        detail: null,
        lastErrorCode: null,
        lastErrorMessage: null
      },
      updatedAt: "2026-07-25T00:00:00.000Z",
      workspaceConnection: {
        schemaVersion: "workspace-setup/v1",
        status: "local_only",
        profile: null,
        workspaceId: null,
        workspaceDisplayName: null,
        connectedAt: null,
        error: null
      },
      workspacePicker: { schemaVersion: "workspace-setup/v1", items: [], nextCursor: null }
    };
    const invitation = {
      invitationId: "invitation-1",
      projectId: "project-1",
      role: "member" as const,
      createdByHumanPrincipalId: "human-1",
      createdAt: "2026-07-25T00:00:00.000Z",
      expiresAt: "2026-07-26T00:00:00.000Z"
    };
    electronMock.ipcRenderer.invoke.mockImplementation(async (channel: string) => {
      if (
        channel === collaborationInvokeChannels.openWorkspaceCanvasSession ||
        channel === collaborationInvokeChannels.submitWorkspaceCanvasCommand ||
        channel === collaborationInvokeChannels.reconnectWorkspaceCanvasSession
      ) {
        return {
          locator: {
            kind: "workspace",
            connectionProfileId: "profile-1",
            workspaceId: "workspace-1",
            projectId: "project-1",
            canvasId: "default"
          },
          status: "accepted",
          authorityMode: "server_authoritative",
          readOnly: false,
          cachedAt: null,
          initialRuntimeAvailability: null,
          conflict: null,
          rejectCode: null,
          replica: {
            bindingKind: "remote",
            authorityId: "authority-1",
            workspaceId: "workspace-1",
            projectId: "project-1",
            canvasId: "default",
            revision: 1,
            contentDigest: "a".repeat(64),
            canEdit: true,
            optimisticOperationIds: [],
            rejections: [],
            content: {
              projectTitle: "Shared",
              graphVersion: "1",
              packageFingerprint: `pkg-${"b".repeat(64)}`,
              tasks: [],
              edges: [],
              sharedResourceGroups: [],
              diagnostics: [],
              layout: {
                version: "desktop-layout/v1",
                projectId: "project-1",
                nodes: [],
                updatedAt: "2026-08-02T00:00:00.000Z"
              },
              blockDependenciesByRef: {},
              taskOpenFeedbackCountByTaskId: {},
              blockPromptMarkdownByRef: {}
            }
          }
        };
      }
      if (channel === collaborationInvokeChannels.getWorkspaceCanvasProjection) {
        return null;
      }
      if (channel === collaborationInvokeChannels.listWorkspaceCanvasSharingCandidates) {
        return { ok: true, value: [] };
      }
      if (channel === collaborationInvokeChannels.publishWorkspaceCanvas) {
        return {
          ok: true,
          value: {
            outcome: "published",
            operationId: "publish-operation-1",
            recoveryToken: "wp-publish-operation-1",
            locator: {
              kind: "workspace",
              connectionProfileId: "profile-1",
              workspaceId: "workspace-1",
              projectId: "project-1",
              canvasId: "default"
            },
            revision: 1,
            content: {
              versionId: `version-${"a".repeat(64)}`,
              canonicalDigest: "a".repeat(64),
              verification: "complete"
            },
            visibility: "private",
            authoritySwitch: "opened",
            localSourceRetained: true,
            candidate: {
              localProjectId: "project-1",
              projectName: "Project",
              canvasId: "default",
              canvasName: "Default",
              state: "published_private",
              workspaceCanvasId: "default",
              visibility: "private"
            }
          }
        };
      }
      if (channel === collaborationInvokeChannels.downloadWorkspaceCanvasFork) {
        return {
          ok: true,
          value: {
            locator: { kind: "local", projectId: "fork-project", canvasId: "default" },
            localProjectId: "fork-project",
            localCanvasId: "default",
            lineage: {
              schemaVersion: "workspace-fork-lineage/v1",
              writeback: false,
              source: {
                scope: {
                  workspaceId: "workspace-1",
                  projectId: "project-1",
                  canvasId: "default"
                },
                revision: 1,
                content: {
                  versionId: `version-${"a".repeat(64)}`,
                  canonicalDigest: "a".repeat(64),
                  verification: "complete"
                }
              }
            },
            writeback: false
          }
        };
      }
      if (channel === collaborationInvokeChannels.listCollaborationMembers) {
        return { ok: true, value: { items: [], nextCursor: null } };
      }
      if (channel === collaborationInvokeChannels.updateOwnCollaborationDisplayName) {
        return {
          ok: true,
          value: {
            humanPrincipalId: "human-1",
            displayName: "Ada Lovelace",
            createdAt: "2026-07-25T00:00:00.000Z"
          }
        };
      }
      if (channel === collaborationInvokeChannels.listCollaborationDevices) {
        return { ok: true, value: { items: [], nextCursor: null } };
      }
      if (channel === collaborationInvokeChannels.listCollaborationInvitations) {
        return { ok: true, value: { items: [], nextCursor: null } };
      }
      if (channel === collaborationInvokeChannels.createCollaborationInvitation) {
        return {
          ok: true,
          value: {
            invitation,
            invitationToken: `pw_inv_${"A".repeat(43)}`
          }
        };
      }
      if (
        channel === collaborationInvokeChannels.createCollaborationInvitationHandoff ||
        channel === collaborationInvokeChannels.getCollaborationInvitationHandoff
      ) {
        return {
          ok: true,
          value: {
            invitation,
            invitationToken: `pw_inv_${"A".repeat(43)}`,
            handoff: `planweave-collaboration-invitation/v2:${JSON.stringify({
              endpoint: {
                topology: "private_https",
                serverOrigin: "https://planweave.example.ts.net/",
                allowedClientOrigins: ["https://planweave.example.ts.net/"],
                tlsTrust: "system_ca"
              },
              projectId: "project-1",
              invitationToken: `pw_inv_${"A".repeat(43)}`
            })}`
          }
        };
      }
      if (
        channel === collaborationInvokeChannels.getDesktopServerExposure ||
        channel === collaborationInvokeChannels.setDesktopServerExposureMode
      ) {
        return {
          mode: "private_https",
          topology: "private_https",
          provider: { id: "tailscale", displayName: "Tailscale" },
          lifecycle: "ready",
          advertisedOrigin: "https://planweave.example.ts.net/",
          errorCode: null,
          canActivate: true,
          canInvite: true
        };
      }
      if (channel === collaborationInvokeChannels.revokeCollaborationInvitation) {
        return { ok: true, value: { ...invitation, revokedAt: "2026-07-25T00:01:00.000Z" } };
      }
      if (channel === collaborationInvokeChannels.revokeCollaborationInvitations) {
        return { ok: true, value: { items: [] } };
      }
      if (
        channel === collaborationInvokeChannels.removeCollaborationMember ||
        channel === collaborationInvokeChannels.promoteCollaborationOwner ||
        channel === collaborationInvokeChannels.demoteCollaborationOwner ||
        channel === collaborationInvokeChannels.revokeCollaborationDevice
      ) {
        return { ok: true, value: undefined };
      }
      if (
        channel === collaborationInvokeChannels.readCollaborationCanvasBindingRuntimeAvailability
      ) {
        return {
          schemaVersion: "canvas-runtime-view/v1",
          state: { kind: "uninitialized" },
          execution: {
            schemaVersion: "canvas-runtime-availability/v1",
            kind: "unavailable",
            reason: "runtime_not_attached"
          }
        };
      }
      if (channel === collaborationInvokeChannels.resetWorkspaceCanvasRuntime) {
        return {
          type: "canvas.runtime.reset.rejected",
          operationId: "reset-1",
          code: "host_offline"
        };
      }
      if (channel === collaborationInvokeChannels.initializeWorkspaceCanvasRuntime) {
        return {
          type: "canvas.runtime.initialize.rejected",
          operationId: "initialize-1",
          code: "host_offline"
        };
      }
      if (channel === collaborationInvokeChannels.getCollaborationOperationDiagnostics) {
        return {
          schemaVersion: "planweave.collaboration.operations/v1",
          capturedAt: "2026-08-24T00:00:00.000Z",
          startup: {
            phase: "ready",
            startedAt: "2026-08-24T00:00:00.000Z",
            settledAt: "2026-08-24T00:00:01.000Z",
            errorCode: null
          },
          coordinationQueue: { active: null, queued: [], recent: [], depth: 0 }
        };
      }
      if (
        channel === collaborationInvokeChannels.getWorkspaceConnectionSelf ||
        channel === collaborationInvokeChannels.updateWorkspaceConnectionSelf
      ) {
        return { ok: true, value: exampleWorkspaceConnectionSelf };
      }
      if (channel === collaborationInvokeChannels.listWorkspaceConnectionMembers) {
        return { ok: true, value: exampleWorkspaceConnectionMembersPage };
      }
      return status;
    });

    await import("../preload/preload");
    const api = electronMock.exposed.get("planweaveCollaboration") as PlanWeaveCollaborationApi;
    const callback = vi.fn();

    await api.getCollaborationStatus();
    const operationDiagnostics = await api.getCollaborationOperationDiagnostics();
    expect(operationDiagnostics.startup.phase).toBe("ready");
    await api.upsertCollaborationProfile({
      profileId: "profile-1",
      displayName: "Demo",
      serverBaseUrl: "https://collab.example.com/",
      projectId: "project-1",
      allowInsecureTransport: false
    });
    await api.removeCollaborationProfile({ profileId: "profile-1" });
    await api.setActiveCollaborationProfile({ profileId: "profile-1" });
    await api.clearActiveCollaborationProfile();
    await api.importDeviceCredential({
      profileId: "profile-1",
      deviceToken: `pw_hdev_${"A".repeat(43)}`
    });
    await api.clearDeviceCredential({ profileId: "profile-1" });
    await api.bootstrapCollaborationOwner({
      profileId: "profile-1",
      request: { displayName: "Owner" }
    });
    await api.consumeCollaborationInvitation({
      profileId: "profile-1",
      request: {
        invitationToken: `pw_inv_${"A".repeat(43)}`,
        displayName: "Member"
      }
    });
    await api.connectCollaborationSession({ profileId: "profile-1" });
    await api.disconnectCollaborationSession();
    await api.redeemCollaborationSetupCode({
      serverBaseUrl: "https://collab.example.com/",
      allowInsecureTransport: false,
      setupCode: `pw_setup_${"A".repeat(43)}`,
      displayName: "Demo"
    });
    await api.connectExistingServerByOrigin({
      serverBaseUrl: "https://collab.example.com/"
    });
    await api.getActiveWorkspaceConnection();
    await api.listRememberedServerConnections();
    await api.forgetRememberedServerConnection({ profileId: "profile-workspace-001" });
    await api.listWorkspacePicker({ cursor: 0, limit: 20 });
    await expect(api.getWorkspaceConnectionSelf()).resolves.toEqual(exampleWorkspaceConnectionSelf);
    await expect(api.updateWorkspaceConnectionSelf({ displayName: "Ada Member" })).resolves.toEqual(
      exampleWorkspaceConnectionSelf
    );
    await expect(api.listWorkspaceConnectionMembers({ cursor: 0, limit: 50 })).resolves.toEqual(
      exampleWorkspaceConnectionMembersPage
    );
    await api.selectWorkspaceConnection({ workspaceId: "workspace-1" });
    await api.connectWorkspaceConnection();
    await api.disconnectWorkspaceConnection();
    await api.retryWorkspaceConnection();
    await api.getCurrentCanvasAccess({ canvasId: "default" });
    await api.listWorkspaceCanvasSharingCandidates();
    await api.publishWorkspaceCanvas({
      localProjectId: "project-1",
      canvasId: "default"
    });
    await api.downloadWorkspaceCanvasFork({
      workspaceId: "workspace-1",
      projectId: "project-1",
      canvasId: "default"
    });
    await api.mutateCurrentCanvasAccess({
      canvasId: "default",
      request: {
        operation: "visibility",
        scope: {
          scopeKind: "canvas",
          workspaceId: "workspace-1",
          projectId: "project-1",
          canvasId: "default"
        },
        expectedAclRevision: 1,
        visibility: "shared"
      }
    });
    await api.getLocalCollaborationServerStatus();
    await api.getLocalCollaborationScopeCatalog();
    await api.setLocalCollaborationTrustedScopes({
      scopes: [{ projectId: "project-1", canvasId: "default" }]
    });
    await api.startLocalCollaborationServer();
    await api.stopLocalCollaborationServer();
    await api.setLocalCollaborationLanSharing({ enabled: true });
    await api.getDesktopServerExposure();
    await api.setDesktopServerExposureMode({ mode: "private_https" });
    await api.listServerDataExportSources();
    await api.exportServerDataArchive({ sourceId: "this_computer" });
    await api.restoreServerDataArchive({ overwrite: true });
    await api.listLocalCollaborationTrustedScopes();
    await api.registerLocalCollaborationCurrentProject({ ownerDisplayName: "Local owner" });
    await api.startCollaborationPresence({ canvasId: "default" });
    await api.publishCollaborationPresence({ pointer: { x: 1, y: 2 }, selectionIds: [] });
    await api.stopCollaborationPresence();
    await api.openWorkspaceCanvasSession({
      kind: "workspace",
      connectionProfileId: "profile-1",
      workspaceId: "workspace-1",
      projectId: "project-1",
      canvasId: "default"
    });
    await api.submitWorkspaceCanvasCommand({
      locator: {
        kind: "workspace",
        connectionProfileId: "profile-1",
        workspaceId: "workspace-1",
        projectId: "project-1",
        canvasId: "default"
      },
      intent: {
        kind: "update_layout",
        nodes: [{ nodeId: "T-001", x: 1, y: 2 }],
        updatedAt: "2026-08-02T00:00:00.000Z"
      }
    });
    await api.reconnectWorkspaceCanvasSession({
      kind: "workspace",
      connectionProfileId: "profile-1",
      workspaceId: "workspace-1",
      projectId: "project-1",
      canvasId: "default"
    });
    await api.closeWorkspaceCanvasSession();
    await api.getWorkspaceCanvasProjection();
    await api.readCollaborationCanvasBindingRuntimeAvailability({
      kind: "remote",
      workspaceId: "workspace-1",
      projectId: "project-1",
      canvasId: "default",
      remoteProjectId: "project-1",
      remoteCanvasId: "default"
    });
    const workspaceResetInput = {
      locator: {
        kind: "workspace" as const,
        connectionProfileId: "profile-1",
        workspaceId: "workspace-1",
        projectId: "project-1",
        canvasId: "default"
      },
      operationId: "reset-1",
      expectedSourceRevision: `snapshot:${"b".repeat(64)}`,
      expectedGraphFingerprint: `pkg-${"a".repeat(64)}`
    };
    await expect(api.resetWorkspaceCanvasRuntime(workspaceResetInput)).resolves.toMatchObject({
      type: "canvas.runtime.reset.rejected",
      code: "host_offline"
    });
    const workspaceInitializeInput = {
      ...workspaceResetInput,
      operationId: "initialize-1"
    };
    await expect(
      api.initializeWorkspaceCanvasRuntime(workspaceInitializeInput)
    ).resolves.toMatchObject({
      type: "canvas.runtime.initialize.rejected",
      code: "host_offline"
    });
    await api.listCollaborationMembers({ cursor: 0, limit: 20 });
    await api.updateOwnCollaborationDisplayName({ displayName: "Ada Lovelace" });
    await api.createCollaborationInvitation({});
    await api.createCollaborationInvitationHandoff({});
    await api.getCollaborationInvitationHandoff({ invitationId: "invitation-1" });
    await api.revokeCollaborationInvitation({ invitationId: "inv-1" });
    await api.revokeCollaborationInvitations({ invitationIds: ["inv-1", "inv-2"] });
    await api.removeCollaborationMember({ humanPrincipalId: "human-1" });
    await api.promoteCollaborationOwner({ humanPrincipalId: "human-2" });
    await api.demoteCollaborationOwner({ humanPrincipalId: "human-2" });
    await api.revokeCollaborationDevice({ deviceCredentialId: "device-1" });
    await api.listCollaborationAssignments({ operationScope, cursor: 0, limit: 20 });
    await api.listCollaborationActivity({ operationScope, limit: 20 });
    await api.readCollaborationPendingAttachment({
      operationScope,
      pendingUploadId: "pending-1",
      digestSha256: "a".repeat(64)
    });
    await api.readCollaborationCommentAttachment({
      operationScope,
      commentId: "comment-1",
      digestSha256: "a".repeat(64)
    });
    const unsubscribe = api.onCollaborationStatusChanged(callback);
    const operationDiagnosticsCallback = vi.fn();
    const unsubscribeOperationDiagnostics = api.onCollaborationOperationDiagnosticsChanged(
      operationDiagnosticsCallback
    );
    const signalCallback = vi.fn();
    const unsubscribeSignal = api.onCollaborationObserverSignal(signalCallback);
    const presenceSignalCallback = vi.fn();
    const unsubscribePresenceSignal = api.onCollaborationPresenceSignal(presenceSignalCallback);
    const workspaceProjectionCallback = vi.fn();
    const unsubscribeWorkspaceProjection = api.onWorkspaceCanvasProjectionSignal(
      workspaceProjectionCallback
    );

    expect(Object.keys(api).sort()).toEqual(
      [
        ...Object.keys(collaborationInvokeChannels).filter(
          (key) =>
            ![
              "submitCollaborationCanvasCommand",
              "reconnectCollaborationCanvas",
              "bindCollaborationCanvasBindingSession",
              "getCollaborationCanvasCommandSession",
              "flushCollaborationCanvasReplicaMaterialization",
              "resolveCollaborationCanvasBindingScope",
              "importCollaborationLocalRuntimeStatus",
              "getCollaborationCanvasBindingReplicaProjection",
              "bindCollaborationCanvasBindingContentAuthority",
              "getCollaborationContentAuthority",
              "refreshCollaborationContentAuthority",
              "publishCollaborationInitialContent",
              "materializeCollaborationContentHead",
              "listCollaborationContentBootstrapCandidates",
              "bootstrapCollaborationContent",
              "setCollaborationCurrentSelection",
              "clearCollaborationCurrentSelection"
            ].includes(key)
        ),
        "onCollaborationStatusChanged",
        "onCollaborationOperationDiagnosticsChanged",
        "onCollaborationObserverSignal",
        "onCollaborationPresenceSignal",
        "onWorkspaceCanvasProjectionSignal"
      ].sort()
    );
    expect(electronMock.ipcRenderer.on).toHaveBeenCalledWith(
      workspaceCanvasProjectionSignalChannel,
      expect.any(Function)
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.getCollaborationStatus
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.getCollaborationOperationDiagnostics
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.upsertCollaborationProfile,
      expect.objectContaining({ profileId: "profile-1" })
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.importDeviceCredential,
      expect.objectContaining({ profileId: "profile-1" })
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.disconnectCollaborationSession
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.redeemCollaborationSetupCode,
      expect.objectContaining({ displayName: "Demo" })
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.connectExistingServerByOrigin,
      { serverBaseUrl: "https://collab.example.com/" }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.getActiveWorkspaceConnection
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.listRememberedServerConnections
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.forgetRememberedServerConnection,
      { profileId: "profile-workspace-001" }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.selectWorkspaceConnection,
      { workspaceId: "workspace-1" }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.retryWorkspaceConnection
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.getCurrentCanvasAccess,
      { canvasId: "default" }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.listWorkspaceCanvasSharingCandidates
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.publishWorkspaceCanvas,
      { localProjectId: "project-1", canvasId: "default" }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.downloadWorkspaceCanvasFork,
      {
        workspaceId: "workspace-1",
        projectId: "project-1",
        canvasId: "default"
      }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.mutateCurrentCanvasAccess,
      expect.objectContaining({
        canvasId: "default",
        request: expect.objectContaining({ operation: "visibility" })
      })
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.getLocalCollaborationServerStatus
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.getLocalCollaborationScopeCatalog
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.setLocalCollaborationTrustedScopes,
      { scopes: [{ projectId: "project-1", canvasId: "default" }] }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.startLocalCollaborationServer
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.stopLocalCollaborationServer
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.setLocalCollaborationLanSharing,
      { enabled: true }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.setDesktopServerExposureMode,
      { mode: "private_https" }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.listServerDataExportSources
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.exportServerDataArchive,
      { sourceId: "this_computer" }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.restoreServerDataArchive,
      { overwrite: true }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.createCollaborationInvitationHandoff,
      {}
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.listLocalCollaborationTrustedScopes
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.registerLocalCollaborationCurrentProject,
      { ownerDisplayName: "Local owner" }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.listCollaborationMembers,
      { cursor: 0, limit: 20 }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.updateOwnCollaborationDisplayName,
      { displayName: "Ada Lovelace" }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.listCollaborationAssignments,
      { operationScope, cursor: 0, limit: 20 }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.listCollaborationActivity,
      { operationScope, limit: 20 }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.readCollaborationPendingAttachment,
      { operationScope, pendingUploadId: "pending-1", digestSha256: "a".repeat(64) }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.readCollaborationCommentAttachment,
      { operationScope, commentId: "comment-1", digestSha256: "a".repeat(64) }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.readCollaborationCanvasBindingRuntimeAvailability,
      {
        kind: "remote",
        workspaceId: "workspace-1",
        projectId: "project-1",
        canvasId: "default",
        remoteProjectId: "project-1",
        remoteCanvasId: "default"
      }
    );
    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      collaborationInvokeChannels.resetWorkspaceCanvasRuntime,
      workspaceResetInput
    );

    const statusCall = electronMock.ipcRenderer.on.mock.calls.find(
      (call) => call[0] === collaborationStatusChangedChannel
    ) as [string, IpcRendererListener] | undefined;
    expect(statusCall?.[0]).toBe(collaborationStatusChangedChannel);
    statusCall?.[1]({}, status);
    expect(callback).toHaveBeenCalledWith(status);
    unsubscribe();
    expect(electronMock.ipcRenderer.off).toHaveBeenCalledWith(
      collaborationStatusChangedChannel,
      statusCall?.[1]
    );

    const operationDiagnosticsCall = electronMock.ipcRenderer.on.mock.calls.find(
      (call) => call[0] === collaborationOperationDiagnosticsChangedChannel
    ) as [string, IpcRendererListener] | undefined;
    operationDiagnosticsCall?.[1]({}, operationDiagnostics);
    expect(operationDiagnosticsCallback).toHaveBeenCalledWith(operationDiagnostics);
    unsubscribeOperationDiagnostics();
    expect(electronMock.ipcRenderer.off).toHaveBeenCalledWith(
      collaborationOperationDiagnosticsChangedChannel,
      operationDiagnosticsCall?.[1]
    );

    const signalCall = electronMock.ipcRenderer.on.mock.calls.find(
      (call) => call[0] === collaborationObserverSignalChannel
    ) as [string, IpcRendererListener] | undefined;
    expect(signalCall?.[0]).toBe(collaborationObserverSignalChannel);
    signalCall?.[1](
      {},
      {
        type: "human.observer.cursor",
        profileId: "profile-1",
        projectId: "project-1",
        cursor: 3
      }
    );
    expect(signalCallback).toHaveBeenCalledWith(
      expect.objectContaining({ type: "human.observer.cursor", cursor: 3 })
    );
    unsubscribeSignal();
    unsubscribePresenceSignal();
    unsubscribeWorkspaceProjection();
    expect(electronMock.ipcRenderer.off).toHaveBeenCalledWith(
      collaborationObserverSignalChannel,
      signalCall?.[1]
    );
  });

  it("records smoke reveal requests without invoking the system file manager", async () => {
    process.env.PLANWEAVE_DESKTOP_SMOKE = "1";
    electronMock.ipcRenderer.invoke.mockResolvedValue(undefined);

    await import("../preload/preload");
    const api = electronMock.exposed.get("planweave") as {
      revealPathInFinder(path: string): Promise<void>;
    };
    const smokeApi = electronMock.exposed.get("planweaveSmoke") as {
      clearLastRevealPath(): void;
      getLastRevealPath(): string | null;
    };

    expect(smokeApi.getLastRevealPath()).toBeNull();
    await api.revealPathInFinder("/tmp/record/metadata.json");

    expect(electronMock.ipcRenderer.invoke).not.toHaveBeenCalledWith(
      desktopBridgeInvokeChannels.revealPathInFinder,
      "/tmp/record/metadata.json"
    );
    expect(smokeApi.getLastRevealPath()).toBe("/tmp/record/metadata.json");

    smokeApi.clearLastRevealPath();
    expect(smokeApi.getLastRevealPath()).toBeNull();
  });

  it("invokes reveal path IPC outside smoke mode", async () => {
    electronMock.ipcRenderer.invoke.mockResolvedValue(undefined);

    await import("../preload/preload");
    const api = electronMock.exposed.get("planweave") as {
      revealPathInFinder(path: string): Promise<void>;
    };

    await api.revealPathInFinder("/tmp/record/metadata.json");

    expect(electronMock.ipcRenderer.invoke).toHaveBeenCalledWith(
      desktopBridgeInvokeChannels.revealPathInFinder,
      "/tmp/record/metadata.json"
    );
  });

  it("does not expose the smoke reveal path signal outside smoke mode", async () => {
    await import("../preload/preload");

    expect(electronMock.exposed.has("planweaveSmoke")).toBe(false);
  });
});
