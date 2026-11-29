import type { DesktopGraphViewModel } from "@planweave-ai/runtime";
import { vi } from "vitest";
import { taskNodeLabels } from "../../renderer/graph/taskNodeLabels";
import { createTranslator } from "../../renderer/i18n";
import type { TaskNodeData } from "../../renderer/types";

export function task(promptMarkdown: string): DesktopGraphViewModel["tasks"][number] {
  return {
    taskId: "T-001",
    title: "Task",
    status: "ready",
    executor: null,
    executorLabel: "manual",
    promptMarkdown,
    promptPreview: "Prompt",
    sharedResources: [],
    blocks: [],
    blockPreview: [],
    hiddenBlockRefs: [],
    overflowBlockCount: 0,
    exceptions: []
  };
}

export function nodeData(patch: Partial<TaskNodeData> = {}): TaskNodeData {
  return {
    task: task("# Prompt"),
    titleDraft: "Task",
    promptDraft: "# Prompt",
    saveState: "idle",
    agentEndpoints: [
      {
        id: "local:manual",
        source: "local",
        executorName: "manual",
        displayName: "Manual",
        locationName: "",
        capabilities: [],
        available: true,
        unavailableReason: null,
        localExecutorName: "manual"
      }
    ],
    selectedAgentEndpointId: "local:manual",
    agentEndpointFleetCatalogError: null,
    runtimeOperationsAllowed: true,
    runtimeStatusKnown: true,
    labels: taskNodeLabels(createTranslator("en")),
    selectedBlock: null,
    sharedResources: [],
    activeSharedResources: new Set(),
    highlightedResource: null,
    resourceHighlighted: false,
    dimmed: false,
    transitionEpochByResource: {},
    assigneeChip: null,
    blockAssigneeChips: {},
    commentUi: null,
    onTitleChange: vi.fn(),
    onTitleSave: vi.fn(),
    onAgentEndpointChange: vi.fn(),
    onPromptChange: vi.fn(),
    onPromptSave: vi.fn(),
    onPromptHistoryRedo: vi.fn().mockResolvedValue(undefined),
    onPromptHistoryUndo: vi.fn().mockResolvedValue(undefined),
    onBlockSelect: vi.fn(),
    onBlockWorkspaceOpen: vi.fn(),
    onOverflowBlockSelect: vi.fn(),
    onTaskOpen: vi.fn(),
    onTaskWorkspaceOpen: vi.fn(),
    onAgentPromptCopy: vi.fn(),
    onRevealTaskInFinder: vi.fn(),
    onAutoRunScopeStart: vi.fn().mockResolvedValue(undefined),
    onTaskDelete: vi.fn(),
    onBlockDelete: vi.fn(),
    onSelectedBlockChange: vi.fn(),
    onBlockTitleSave: vi.fn(),
    onBlockPromptSave: vi.fn(),
    onOpenRunRecord: vi.fn(),
    ...patch
  };
}

export function graphTaskActions(data: TaskNodeData) {
  return {
    handleDeleteBlock: data.onBlockDelete,
    handleDeleteTaskNode: data.onTaskDelete,
    handleOpenBlockInspector: data.onBlockSelect,
    handleOpenBlockWorkspace: data.onBlockWorkspaceOpen,
    handleOpenRunRecord: data.onOpenRunRecord,
    handleOpenTaskInspector: data.onTaskOpen,
    handleOpenTaskWorkspace: data.onTaskWorkspaceOpen,
    handleCopyAgentPrompt: data.onAgentPromptCopy,
    handleRevealTaskInFinder: data.onRevealTaskInFinder,
    handlePromptChange: data.onPromptChange,
    handlePromptHistoryRedo: data.onPromptHistoryRedo,
    handlePromptHistoryUndo: data.onPromptHistoryUndo,
    handlePromptSave: data.onPromptSave,
    handleTaskAgentEndpointChange: data.onAgentEndpointChange,
    handleTitleChange: data.onTitleChange,
    handleTitleSave: data.onTitleSave,
    startAutoRunWithScope: data.onAutoRunScopeStart
  };
}
