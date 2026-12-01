import { MarkerType, type Edge, type EdgeTypes } from "@xyflow/react";
import type {
  DesktopBlockDetail,
  DesktopGraphViewModel,
  DesktopLayout
} from "@planweave-ai/runtime";
import type { AssigneeSurfaceIndex } from "../collaboration/assigneeSurfaceViewModels";
import {
  applyAgentEndpointRequirements,
  type AvailableAgentEndpoint
} from "../collaboration/agentEndpointViewModel";
import {
  lookupBlockAssigneeChip,
  lookupTaskCardAssigneeChip
} from "../collaboration/assigneeSurfaceViewModels";
import type { AppFlowNode, TaskFlowNode, TaskNodeData } from "../types";
import type { createTranslator } from "../i18n";
import { workItemKey } from "../../shared/collaborationReadModels.js";
import { defaultTaskNodePositions, type TaskLayoutNode } from "./defaultTaskLayout";
export { defaultTaskNodePositions } from "./defaultTaskLayout";
import { TaskNodeCard } from "./TaskNodeCard";
import { TaskDependencyEdge } from "./TaskDependencyEdge";
import {
  dependencyEdgeColorForSource,
  dependencyEdgeDefaultOpacity,
  dependencyEdgeSourceColors
} from "./dependencyEdgeVisual";
import { displayEdgeManifestData, executionFlowEndpoints } from "./dependencyEdges";
import type { CollaborationRuntimeAvailabilityView } from "../collaboration/runtimeAvailabilityView";
import {
  collaborationRuntimeStartAllowed,
  collaborationRuntimeStatusKnown
} from "../collaboration/runtimeAvailabilityView";

export const nodeTypes = {
  task: TaskNodeCard
};

export type GraphSharedResourceUiState = {
  activeResource: string | null;
  transitionEpochByResource: Record<string, number>;
  onResourceHover: TaskNodeData["onResourceHover"];
  onResourcePin: TaskNodeData["onResourcePin"];
};

export type GraphAssigneeUiState = {
  canvasId: string;
  index: AssigneeSurfaceIndex;
};

export type GraphCommentUiState = {
  canvasId: string;
  countsByWorkItem: Record<string, number>;
  t: ReturnType<typeof createTranslator>;
};

export type AppNodeTypes = typeof nodeTypes;

export const taskDependencyEdgeType = "taskDependency";

export const edgeTypes = {
  [taskDependencyEdgeType]: TaskDependencyEdge
} satisfies EdgeTypes;

export type AppEdgeTypes = typeof edgeTypes;

type GraphEdgeData = ReturnType<typeof displayEdgeManifestData> & {
  sourceTaskId: string;
  targetTaskId: string;
  sourceColor: string;
};

export function graphNodes(
  graph: DesktopGraphViewModel,
  layout: DesktopLayout | null,
  agentEndpoints: readonly AvailableAgentEndpoint[],
  agentEndpointFleetCatalogError: string | null,
  selectedAgentEndpointIdForTask: (taskId: string, executorName: string) => string,
  titleDrafts: Record<string, string>,
  titleSaveErrors: Record<string, string>,
  promptDrafts: Record<string, string>,
  saveStates: Record<string, TaskNodeData["saveState"]>,
  labels: TaskNodeData["labels"],
  selectedBlock: DesktopBlockDetail | null,
  onTitleChange: TaskNodeData["onTitleChange"],
  onTitleSave: TaskNodeData["onTitleSave"],
  onAgentEndpointChange: TaskNodeData["onAgentEndpointChange"],
  onPromptChange: TaskNodeData["onPromptChange"],
  onPromptSave: TaskNodeData["onPromptSave"],
  onPromptHistoryRedo: TaskNodeData["onPromptHistoryRedo"],
  onPromptHistoryUndo: TaskNodeData["onPromptHistoryUndo"],
  onBlockSelect: TaskNodeData["onBlockSelect"],
  onOverflowBlockSelect: TaskNodeData["onOverflowBlockSelect"],
  onBlockWorkspaceOpen: TaskNodeData["onBlockWorkspaceOpen"],
  onTaskOpen: TaskNodeData["onTaskOpen"],
  onTaskWorkspaceOpen: TaskNodeData["onTaskWorkspaceOpen"],
  onAgentPromptCopy: TaskNodeData["onAgentPromptCopy"],
  onRevealTaskInFinder: TaskNodeData["onRevealTaskInFinder"],
  onAutoRunScopeStart: TaskNodeData["onAutoRunScopeStart"],
  onTaskDelete: TaskNodeData["onTaskDelete"],
  onBlockDelete: TaskNodeData["onBlockDelete"],
  onSelectedBlockChange: TaskNodeData["onSelectedBlockChange"],
  onBlockTitleSave: TaskNodeData["onBlockTitleSave"],
  onBlockPromptSave: TaskNodeData["onBlockPromptSave"],
  onOpenRunRecord: TaskNodeData["onOpenRunRecord"],
  resourceUi: GraphSharedResourceUiState = {
    activeResource: null,
    transitionEpochByResource: {},
    onResourceHover: () => undefined,
    onResourcePin: () => undefined
  },
  assigneeUi: GraphAssigneeUiState | null = null,
  commentUi: GraphCommentUiState | null = null,
  runtimeAvailability: CollaborationRuntimeAvailabilityView = { kind: "not_applicable" },
  layoutNodes: readonly TaskLayoutNode[] = [],
  onTitleRetry?: TaskNodeData["onTitleRetry"],
  promptConflicts?: ReadonlyArray<NonNullable<TaskNodeData["promptConflict"]>>
): AppFlowNode[] {
  const conflicts = new Map(promptConflicts?.map((conflict) => [conflict.taskId, conflict]));
  const layoutByNode = new Map(layout?.nodes.map((node) => [node.nodeId, node]) ?? []);
  const defaultPositions = defaultTaskNodePositions(graph, layoutNodes);
  const resourceGroups = graph.sharedResourceGroups;
  const activeGroup = resourceUi.activeResource
    ? resourceGroups.find((group) => group.name === resourceUi.activeResource)
    : null;
  const activeMembers = new Set(activeGroup?.memberTaskIds ?? []);
  const activeResourceNames = new Set(
    resourceGroups.filter((group) => group.activeBlockRefs.length > 0).map((group) => group.name)
  );
  const canvasId = assigneeUi?.canvasId ?? "default";
  const assigneeIndex = assigneeUi?.index ?? null;
  const taskNodes: TaskFlowNode[] = graph.tasks.map((task) => {
    const saved = layoutByNode.get(task.taskId);
    const defaultPosition = defaultPositions.get(task.taskId)!;
    const sharedResources = task.sharedResources;
    const resourceHighlighted = resourceUi.activeResource != null && activeMembers.has(task.taskId);
    const dimmed = resourceUi.activeResource != null && !activeMembers.has(task.taskId);
    const blockRefs = task.blocks.map((block) => block.ref);
    const requiredCapabilities = Array.from(
      new Set(
        task.blocks
          .filter((block) => block.executor === null)
          .flatMap((block) => block.requiredCapabilities)
      )
    );
    const blockAssigneeChips: TaskNodeData["blockAssigneeChips"] = {};
    if (assigneeIndex) {
      for (const block of task.blocks) {
        blockAssigneeChips[block.ref] = lookupBlockAssigneeChip(assigneeIndex, canvasId, block.ref);
      }
    }
    return {
      id: task.taskId,
      type: "task",
      position: saved ? { x: saved.x, y: saved.y } : defaultPosition,
      data: {
        task,
        titleDraft: titleDrafts[task.taskId] ?? task.title,
        titleSaveError: titleSaveErrors[task.taskId],
        promptConflict: conflicts.get(task.taskId),
        promptDraft: promptDrafts[task.taskId] ?? task.promptMarkdown,
        saveState: saveStates[task.taskId] ?? "idle",
        agentEndpoints: applyAgentEndpointRequirements(agentEndpoints, requiredCapabilities),
        agentEndpointFleetCatalogError,
        selectedAgentEndpointId:
          task.executorLabel === "__custom"
            ? "__custom"
            : selectedAgentEndpointIdForTask(task.taskId, task.executorLabel),
        labels,
        selectedBlock,
        sharedResources,
        activeSharedResources: new Set(
          sharedResources.filter((name) => activeResourceNames.has(name))
        ),
        highlightedResource: resourceUi.activeResource,
        resourceHighlighted,
        dimmed,
        transitionEpochByResource: resourceUi.transitionEpochByResource,
        assigneeChip: assigneeIndex
          ? lookupTaskCardAssigneeChip(assigneeIndex, canvasId, task.taskId, blockRefs)
          : null,
        blockAssigneeChips,
        commentUi: commentUi
          ? {
              canvasId: commentUi.canvasId,
              taskCommentCount:
                commentUi.countsByWorkItem[
                  workItemKey({
                    kind: "task",
                    canvasId: commentUi.canvasId,
                    taskId: task.taskId
                  })
                ] ?? null,
              blockCommentCounts: Object.fromEntries(
                task.blocks.map((block) => [
                  block.ref,
                  commentUi.countsByWorkItem[
                    workItemKey({
                      kind: "block",
                      canvasId: commentUi.canvasId,
                      blockRef: block.ref
                    })
                  ] ?? null
                ])
              ),
              t: commentUi.t
            }
          : null,
        runtimeOperationsAllowed: collaborationRuntimeStartAllowed(runtimeAvailability),
        runtimeStatusKnown: collaborationRuntimeStatusKnown(runtimeAvailability),
        onTitleChange,
        onTitleSave,
        onTitleRetry,
        onAgentEndpointChange,
        onPromptChange,
        onPromptSave,
        onPromptHistoryRedo,
        onPromptHistoryUndo,
        onBlockSelect,
        onOverflowBlockSelect,
        onBlockWorkspaceOpen,
        onTaskOpen,
        onTaskWorkspaceOpen,
        onAgentPromptCopy,
        onRevealTaskInFinder,
        onAutoRunScopeStart,
        onTaskDelete,
        onBlockDelete,
        onSelectedBlockChange,
        onBlockTitleSave,
        onBlockPromptSave,
        onOpenRunRecord,
        onResourceHover: resourceUi.onResourceHover,
        onResourcePin: resourceUi.onResourcePin
      }
    };
  });
  return taskNodes;
}

export function graphEdges(
  graph: DesktopGraphViewModel,
  options: { activeResource?: string | null } = {}
): Edge[] {
  const nodeIds = new Set(graph.tasks.map((task) => task.taskId));
  const dependencyLinks = graph.edges
    .map(executionFlowEndpoints)
    .filter((link) => nodeIds.has(link.source) && nodeIds.has(link.target));
  const sourceColors = dependencyEdgeSourceColors(
    graph.tasks.map((task) => task.taskId),
    dependencyLinks
  );
  const resourceGroups = graph.sharedResourceGroups;
  const activeGroup = options.activeResource
    ? resourceGroups.find((group) => group.name === options.activeResource)
    : null;
  const activeMembers = new Set(activeGroup?.memberTaskIds ?? []);
  const dimEdges = options.activeResource != null;
  return graph.edges
    .filter((edge) => nodeIds.has(edge.from) && nodeIds.has(edge.to))
    .map((edge) => {
      const isTaskDependency = edge.type === "depends_on";
      const endpoints = executionFlowEndpoints(edge);
      const edgeId = `${edge.from}-${edge.type}-${edge.to}`;
      const color =
        sourceColors.get(endpoints.source) ?? dependencyEdgeColorForSource(endpoints.source);
      const edgeTouchesGroup =
        activeMembers.has(endpoints.source) && activeMembers.has(endpoints.target);
      const opacity = dimEdges && !edgeTouchesGroup ? 0.4 : dependencyEdgeDefaultOpacity;
      return {
        id: edgeId,
        source: endpoints.source,
        target: endpoints.target,
        data: {
          ...displayEdgeManifestData(edge),
          sourceTaskId: endpoints.source,
          targetTaskId: endpoints.target,
          sourceColor: color,
          dimmed: dimEdges && !edgeTouchesGroup
        } satisfies GraphEdgeData & { dimmed: boolean },
        animated: false,
        type: isTaskDependency ? taskDependencyEdgeType : "default",
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color,
          width: 18,
          height: 18
        },
        style: {
          stroke: color,
          strokeWidth: isTaskDependency ? 2.2 : 1.9,
          opacity,
          transition: "opacity 120ms ease, stroke-width 120ms ease"
        }
      } satisfies Edge;
    });
}
