import type { DesktopBridgeApi, DesktopProjectSummary } from "@planweave-ai/runtime";
import { vi } from "vitest";
import { successfulFileSync } from "./helpers/desktopProjectFixtures";

export function createDesktopBridgeMock(
  overrides: Partial<DesktopBridgeApi> = {}
): DesktopBridgeApi {
  const defaults: Partial<DesktopBridgeApi> = {
    cancelPendingAutoRunRetry: vi.fn(async () => undefined),
    preflightAutoRunRetry: vi.fn<DesktopBridgeApi["preflightAutoRunRetry"]>(async () => undefined),
    captureAutoRunRetry: vi.fn<DesktopBridgeApi["captureAutoRunRetry"]>(
      async (_ref, scope, blockRef, owner) => ({
        scope,
        blockRef,
        owner,
        requestId: "test",
        version: "test",
        runVersion: "test"
      })
    ),
    readProjectPrompt: vi.fn().mockResolvedValue(""),
    refreshPackageFileChanges: vi.fn().mockResolvedValue(successfulFileSync),
    detectAgentTools: vi.fn().mockResolvedValue([]),
    detectRuntimeTools: vi.fn().mockResolvedValue({ tmux: { available: false, command: "tmux" } }),
    getDesktopGraphDiagnostics: vi.fn().mockResolvedValue({
      graphQuality: { ok: true, diagnostics: [] },
      executionReadiness: { ok: true, diagnostics: [] },
      diagnostics: []
    }),
    getDesktopRuntimeRefresh: vi
      .fn()
      .mockResolvedValue({ latestAutoRun: null, diagnostics: [], errors: [] }),
    getLatestAutoRunSummaryWithDiagnostics: vi
      .fn()
      .mockResolvedValue({ state: null, controlOwner: null, diagnostics: [] }),
    listActiveAutoRunBlockRefs: vi.fn().mockResolvedValue([]),
    getAutoRunActivity: vi.fn().mockResolvedValue({
      scope: { projectId: "project", canvasKey: "state.json" },
      activeBlockRefs: []
    }),
    // Match DesktopBridgeApi contract (non-null pipeline). Proxy null defaults break App load.
    getReviewPipeline: vi.fn().mockResolvedValue({
      taskId: "",
      taskTitle: "",
      packageDefaults: {
        maxFeedbackCycles: 1,
        completionPolicy: "strict" as const
      },
      steps: []
    }),
    getRunTerminalAvailability: vi.fn().mockResolvedValue([]),
    listPendingImportRecoveries: vi.fn().mockResolvedValue([]),
    onAutoRunChanged: () => () => undefined,
    onAutoRunActivityChanged: () => () => undefined,
    onPackageFileChanged: () => () => undefined,
    onRuntimeStateChanged: () => () => undefined
  };

  return new Proxy({ ...defaults, ...overrides } as Record<PropertyKey, unknown>, {
    get(target, property) {
      if (!(property in target)) {
        target[property] = vi.fn().mockResolvedValue(null);
      }
      return target[property];
    }
  }) as DesktopBridgeApi;
}

export function projectOverviewMock(catalog: () => DesktopProjectSummary[]) {
  return vi.fn<DesktopBridgeApi["getProjectOverview"]>(async (reference) => {
    const item = catalog().find((entry) =>
      typeof reference === "string"
        ? entry.rootPath === reference
        : entry.projectId === reference.projectId
    );
    if (!item) throw new Error("Missing registered project");
    return item;
  });
}
