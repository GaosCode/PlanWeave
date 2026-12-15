import { useEffect, useRef } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { Edge } from "@xyflow/react";
import type {
  DesktopBlockDetail,
  DesktopGraphViewModel,
  DesktopLayout
} from "@planweave-ai/runtime";
import {
  graphEdges,
  graphNodes,
  type GraphAssigneeUiState,
  type GraphCommentUiState,
  type GraphSharedResourceUiState
} from "../graph/flowModel";
import { taskNodeLabels } from "../graph/taskNodeLabels";
import type { createTranslator } from "../i18n";
import type { AppFlowNode, TaskNodeData } from "../types";
import type { AvailableAgentEndpoint } from "../collaboration/agentEndpointViewModel";
import { formatAgentEndpointFleetCatalogError } from "../collaboration/formatAgentEndpointFleetCatalogError";
import type { CollaborationRuntimeAvailabilityView } from "../collaboration/runtimeAvailabilityView";

type GraphFlowSource = {
  agentEndpointCatalogErrorCode?: string | null;
  agentEndpoints: AvailableAgentEndpoint[];
  selectedAgentEndpointIdForTask: (taskId: string, executorName: string) => string;
  graph: DesktopGraphViewModel | null;
  layout: DesktopLayout | null;
  selectedBlock: DesktopBlockDetail | null;
  t: ReturnType<typeof createTranslator>;
  resourceUi?: GraphSharedResourceUiState;
  assigneeUi?: GraphAssigneeUiState | null;
  commentUi?: GraphCommentUiState | null;
  runtimeAvailability: CollaborationRuntimeAvailabilityView;
};

type GraphFlowDrafts = {
  promptDrafts: Record<string, string>;
  promptConflicts?: ReadonlyArray<NonNullable<TaskNodeData["promptConflict"]>>;
  saveStates: Record<string, TaskNodeData["saveState"]>;
  titleDrafts: Record<string, string>;
  titleSaveErrors: Record<string, string>;
};

type GraphFlowTaskActions = {
  handleDeleteBlock: TaskNodeData["onBlockDelete"];
  handleDeleteTaskNode: TaskNodeData["onTaskDelete"];
  handleOpenBlockInspector: TaskNodeData["onBlockSelect"];
  handleOpenBlockWorkspace: TaskNodeData["onBlockWorkspaceOpen"];
  handleOpenRunRecord: TaskNodeData["onOpenRunRecord"];
  handleOpenTaskInspector: TaskNodeData["onTaskOpen"];
  handleOpenTaskWorkspace: TaskNodeData["onTaskWorkspaceOpen"];
  handleCopyAgentPrompt: TaskNodeData["onAgentPromptCopy"];
  handleRevealTaskInFinder: TaskNodeData["onRevealTaskInFinder"];
  handlePromptChange: TaskNodeData["onPromptChange"];
  handlePromptHistoryRedo: TaskNodeData["onPromptHistoryRedo"];
  handlePromptHistoryUndo: TaskNodeData["onPromptHistoryUndo"];
  handlePromptSave: TaskNodeData["onPromptSave"];
  handleTaskAgentEndpointChange: TaskNodeData["onAgentEndpointChange"];
  handleTitleChange: TaskNodeData["onTitleChange"];
  handleTitleSave: TaskNodeData["onTitleSave"];
  handleTitleRetry?: TaskNodeData["onTitleRetry"];
  startAutoRunWithScope: TaskNodeData["onAutoRunScopeStart"];
};

type GraphFlowBlockActions = {
  saveSelectedBlockPrompt: TaskNodeData["onBlockPromptSave"];
  saveSelectedBlockTitle: TaskNodeData["onBlockTitleSave"];
};

type GraphFlowState = {
  dragOwner?: object;
  setEdges: Dispatch<SetStateAction<Edge[]>>;
  setNodes: Dispatch<SetStateAction<AppFlowNode[]>>;
  setSelectedBlock: TaskNodeData["onSelectedBlockChange"];
};

type UseGraphFlowModelArgs = {
  blockActions: GraphFlowBlockActions;
  drafts: GraphFlowDrafts;
  flowState: GraphFlowState;
  source: GraphFlowSource;
  taskActions: GraphFlowTaskActions;
};

export function useGraphFlowModel({
  blockActions,
  drafts,
  flowState,
  source,
  taskActions
}: UseGraphFlowModelArgs) {
  const {
    agentEndpointCatalogErrorCode = null,
    agentEndpoints,
    selectedAgentEndpointIdForTask,
    graph,
    layout,
    selectedBlock,
    t,
    resourceUi,
    assigneeUi,
    commentUi,
    runtimeAvailability
  } = source;
  const { promptConflicts, promptDrafts, saveStates, titleDrafts, titleSaveErrors } = drafts;
  const activeResource = resourceUi?.activeResource ?? null;
  const transitionEpochByResource = resourceUi?.transitionEpochByResource;
  const onResourceHover = resourceUi?.onResourceHover;
  const onResourcePin = resourceUi?.onResourcePin;
  const {
    handleDeleteBlock,
    handleDeleteTaskNode,
    handleOpenBlockInspector,
    handleOpenBlockWorkspace,
    handleOpenRunRecord,
    handleOpenTaskInspector,
    handleOpenTaskWorkspace,
    handleCopyAgentPrompt,
    handleRevealTaskInFinder,
    handlePromptChange,
    handlePromptHistoryRedo,
    handlePromptHistoryUndo,
    handlePromptSave,
    handleTaskAgentEndpointChange,
    handleTitleChange,
    handleTitleSave,
    handleTitleRetry,
    startAutoRunWithScope
  } = taskActions;
  const { saveSelectedBlockPrompt, saveSelectedBlockTitle } = blockActions;
  const { dragOwner, setEdges, setNodes, setSelectedBlock } = flowState;
  const projectionOwner = useRef<object | undefined>(undefined);
  const agentEndpointFleetCatalogError = formatAgentEndpointFleetCatalogError(
    agentEndpointCatalogErrorCode,
    t
  );

  useEffect(() => {
    const keepPreview = dragOwner && projectionOwner.current === dragOwner;
    projectionOwner.current = graph ? dragOwner : undefined;
    if (!graph) {
      setNodes([]);
      setEdges([]);
      return;
    }
    const resolvedResourceUi: GraphSharedResourceUiState = {
      activeResource,
      transitionEpochByResource: transitionEpochByResource ?? {},
      onResourceHover: onResourceHover ?? (() => undefined),
      onResourcePin: onResourcePin ?? (() => undefined)
    };
    setNodes((currentNodes) => {
      const nextNodes = graphNodes(
        graph,
        layout,
        agentEndpoints,
        agentEndpointFleetCatalogError,
        selectedAgentEndpointIdForTask,
        titleDrafts,
        titleSaveErrors,
        promptDrafts,
        saveStates,
        taskNodeLabels(t),
        selectedBlock,
        handleTitleChange,
        handleTitleSave,
        handleTaskAgentEndpointChange,
        handlePromptChange,
        handlePromptSave,
        handlePromptHistoryRedo,
        handlePromptHistoryUndo,
        handleOpenBlockInspector,
        handleOpenBlockInspector,
        handleOpenBlockWorkspace,
        handleOpenTaskInspector,
        handleOpenTaskWorkspace,
        handleCopyAgentPrompt,
        handleRevealTaskInFinder,
        startAutoRunWithScope,
        handleDeleteTaskNode,
        handleDeleteBlock,
        setSelectedBlock,
        saveSelectedBlockTitle,
        saveSelectedBlockPrompt,
        handleOpenRunRecord,
        resolvedResourceUi,
        assigneeUi ?? null,
        commentUi ?? null,
        runtimeAvailability,
        currentNodes,
        handleTitleRetry,
        promptConflicts
      );
      const currentById = new Map(currentNodes.map((node) => [node.id, node]));
      return nextNodes.map((node) => {
        const current = currentById.get(node.id);
        if (!current || current.type !== node.type) return node;
        if (keepPreview && current.dragging) {
          return {
            ...node,
            measured: current.measured,
            position: current.position,
            dragging: true
          };
        }
        return { ...node, measured: current.measured };
      });
    });
    setEdges(graphEdges(graph, { activeResource }));
  }, [
    dragOwner,
    activeResource,
    assigneeUi,
    commentUi,
    runtimeAvailability,
    transitionEpochByResource,
    onResourceHover,
    onResourcePin,
    agentEndpointFleetCatalogError,
    agentEndpoints,
    selectedAgentEndpointIdForTask,
    graph,
    handleDeleteBlock,
    handleDeleteTaskNode,
    handleOpenBlockInspector,
    handleOpenBlockWorkspace,
    handleCopyAgentPrompt,
    handleRevealTaskInFinder,
    handleOpenRunRecord,
    handleOpenTaskInspector,
    handleOpenTaskWorkspace,
    handlePromptChange,
    handlePromptHistoryRedo,
    handlePromptHistoryUndo,
    handlePromptSave,
    handleTaskAgentEndpointChange,
    handleTitleChange,
    handleTitleSave,
    handleTitleRetry,
    layout,
    promptConflicts,
    promptDrafts,
    saveSelectedBlockPrompt,
    saveSelectedBlockTitle,
    saveStates,
    selectedBlock,
    setEdges,
    setNodes,
    setSelectedBlock,
    startAutoRunWithScope,
    t,
    titleDrafts,
    titleSaveErrors
  ]);
}
