import type { DesktopBlockDetail } from "@planweave-ai/runtime";
import { vi } from "vitest";
import { nextDesktopSelection } from "../../renderer/hooks/desktopSelection";
import type { useDesktopProject } from "../../renderer/hooks/useDesktopProject";
import { project } from "./desktopProjectFixtures";

type DesktopProjectState = ReturnType<typeof useDesktopProject>;

const currentProjectRequest: DesktopProjectState["beginProjectRequest"] = () => ({
  graphSequence: 0,
  isCurrent: () => true,
  isSelectionCurrent: () => true,
  isGraphCurrent: () => true,
  isAutoRunCurrent: () => true
});
const isRenderedSelectionCurrent = () => true;
const isRuntimeAutoRunCurrent = () => true;

export function projectStateFixture(
  overrides: Partial<DesktopProjectState> = {}
): DesktopProjectState {
  const { selectedProject = project, selectedCanvasId = "canvas-main" } = overrides;
  const selection = nextDesktopSelection(null, "", selectedProject, selectedCanvasId);
  return {
    captureErrorClear: undefined,
    isRenderedSelectionCurrent,
    awaitingReplacementPrompt: false,
    beginProjectOpen: () => ({ isCurrent: () => true, finish: vi.fn(), accept: () => true }),
    captureProjectRenamePublication:
      vi.fn<DesktopProjectState["captureProjectRenamePublication"]>(),
    orderedProjects: [project],
    pinnedProjectIds: new Set<string>(),
    setProjectPinned: vi.fn(),
    graphReadSequence: 0,
    projectPromptSaveReady: false,
    recoverRenamedProjectSelection: vi.fn<DesktopProjectState["recoverRenamedProjectSelection"]>(),
    acceptEmptyProject: vi.fn(),
    beginProjectNavigation: () => ({ isCurrent: () => true }),
    captureProjectNavigation: () => ({ isCurrent: () => true }),
    beginProjectRequest: currentProjectRequest,
    beginProjectSelection: (target, canvasId) => ({
      selection: nextDesktopSelection(selection, selection.home, target, canvasId),
      isCurrent: () => true,
      finishLoading: () => undefined
    }),
    captureProjectSelection: () => ({ selection, isCurrent: () => true }),
    bindRuntimeSummaryReader: () => () => undefined,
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
    selectedCanvasId,
    selectedProject,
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

export const alpha: DesktopBlockDetail = {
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
  reviewGate: null,
  remoteDispatchable: false,
  remoteExecution: null
};
