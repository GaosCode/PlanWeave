import type { GraphNodeDragStart } from "../hooks/graphLayoutDrag";
import type { Dispatch, DragEvent, SetStateAction } from "react";
import type {
  Connection,
  Edge,
  OnEdgesChange,
  OnNodeDrag,
  OnNodesChange,
  ReactFlowInstance
} from "@xyflow/react";
import type {
  DesktopBlockDetail,
  DesktopGraphViewModel,
  DesktopProjectExecutionPlan
} from "@planweave-ai/runtime";
import type { AppFlowNode } from "../types";
import type { AppEdgeTypes, AppNodeTypes } from "../graph/flowModel";
import type { createTranslator } from "../i18n";
import { useVisibleGraphTasks } from "../hooks/useVisibleGraphTasks";
import type { CollaborationCanvasPresenceResult } from "../hooks/useCollaborationCanvasPresence";
import type { WorkspaceTabsGraphWorkspaceProps } from "../views/WorkspaceTabs";
import type { CollaborationRuntimeAvailabilityView } from "../collaboration/runtimeAvailabilityView";

export type GraphWorkspaceControllerInput = Omit<
  WorkspaceTabsGraphWorkspaceProps,
  "onAgentPromptCopied" | "selectedBlockPresent"
> & {
  selectedBlock: unknown | null;
  setSuccessMessage: (value: SetStateAction<string | null>) => void;
  t: ReturnType<typeof createTranslator>;
};

export type GraphWorkspaceController = WorkspaceTabsGraphWorkspaceProps;

export function createGraphWorkspaceController({
  selectedBlock,
  setSuccessMessage,
  t,
  ...props
}: GraphWorkspaceControllerInput): GraphWorkspaceController {
  return {
    ...props,
    onAgentPromptCopied: () => setSuccessMessage(t("agentPromptCopied")),
    selectedBlockPresent: Boolean(selectedBlock)
  };
}

export function useGraphWorkspaceController({
  edges,
  edgeTypes,
  executionPlan,
  graph,
  preserveSourceViewport,
  handleConnect,
  handleEdgesDelete,
  handleGraphDragOver,
  handleGraphDrop,
  handleOpenBlockInspector,
  handleOpenBlockWorkspace,
  handleOpenRunRecord,
  handleReconnectEdge,
  handleRedoGraph,
  handleTaskPanelSelect,
  handleUndoGraph,
  nodeTypes,
  nodes,
  onEdgesChange,
  dragOwner,
  onNodeDrag,
  onNodeDragStart,
  onNodeDragStop,
  onNodesChange,
  searchQuery,
  selectedBlock,
  setFlowInstance,
  setSuccessMessage,
  t,
  pinnedResource,
  onResourceHover,
  onResourcePin,
  clearPinnedResource,
  presence,
  workspaceCanvasOffline,
  workspaceCanvasCanEdit,
  onRefreshWorkspaceCanvas,
  workspaceCanvasRevision,
  onDownloadWorkspaceFork,
  workspaceForkDownloadPending,
  runtimeAvailability
}: {
  edges: Edge[];
  edgeTypes: AppEdgeTypes;
  executionPlan: DesktopProjectExecutionPlan | null;
  graph: DesktopGraphViewModel | null;
  preserveSourceViewport: boolean;
  handleConnect: (connection: Connection) => Promise<void>;
  handleEdgesDelete: (deletedEdges: Edge[]) => Promise<void>;
  handleGraphDragOver: (event: DragEvent) => void;
  handleGraphDrop: (event: DragEvent) => void;
  handleOpenBlockInspector: (ref: string, canvasId?: string | null) => Promise<void>;
  handleOpenBlockWorkspace: (ref: string) => void;
  handleOpenRunRecord: (
    recordId: string | null | undefined,
    canvasId?: string | null
  ) => Promise<void>;
  handleReconnectEdge: (oldEdge: Edge, connection: Connection) => Promise<void>;
  handleRedoGraph: () => Promise<void>;
  handleTaskPanelSelect: (taskId: string | null) => void;
  handleUndoGraph: () => Promise<void>;
  nodeTypes: AppNodeTypes;
  nodes: AppFlowNode[];
  onEdgesChange: OnEdgesChange<Edge>;
  dragOwner?: object;
  onNodeDrag?: OnNodeDrag;
  onNodeDragStart?: GraphNodeDragStart;
  onNodeDragStop: OnNodeDrag;
  onNodesChange: OnNodesChange<AppFlowNode>;
  searchQuery: string;
  selectedBlock: DesktopBlockDetail | null;
  setFlowInstance: Dispatch<SetStateAction<ReactFlowInstance<AppFlowNode, Edge> | null>>;
  setSuccessMessage: (value: SetStateAction<string | null>) => void;
  t: ReturnType<typeof createTranslator>;
  pinnedResource: string | null;
  onResourceHover: (name: string | null) => void;
  onResourcePin: (name: string | null) => void;
  clearPinnedResource: () => void;
  presence?: CollaborationCanvasPresenceResult;
  workspaceCanvasOffline: boolean;
  workspaceCanvasCanEdit?: boolean;
  onRefreshWorkspaceCanvas?: () => Promise<boolean>;
  workspaceCanvasRevision: number | null;
  onDownloadWorkspaceFork?: () => Promise<void>;
  workspaceForkDownloadPending: boolean;
  runtimeAvailability: CollaborationRuntimeAvailabilityView;
}): GraphWorkspaceController {
  const { visibleTaskIds, visibleTasks } = useVisibleGraphTasks(graph, searchQuery);

  return createGraphWorkspaceController({
    edges,
    edgeTypes,
    executionPlan,
    graph,
    preserveSourceViewport,
    handleConnect,
    handleEdgesDelete,
    handleGraphDragOver,
    handleGraphDrop,
    handleOpenBlockInspector,
    handleOpenBlockWorkspace,
    handleOpenRunRecord,
    handleReconnectEdge,
    handleRedoGraph,
    handleUndoGraph,
    nodeTypes,
    nodes,
    onEdgesChange,
    dragOwner,
    onNodeDrag,
    onNodeDragStart,
    onNodeDragStop,
    onNodesChange,
    onTaskPanelSelect: handleTaskPanelSelect,
    selectedBlock,
    setFlowInstance,
    setSuccessMessage,
    t,
    visibleTaskIds,
    visibleTasks,
    pinnedResource,
    onResourceHover,
    onResourcePin,
    clearPinnedResource,
    presence,
    workspaceCanvasOffline,
    workspaceCanvasCanEdit,
    onRefreshWorkspaceCanvas,
    workspaceCanvasRevision,
    onDownloadWorkspaceFork,
    workspaceForkDownloadPending,
    runtimeAvailability
  });
}
