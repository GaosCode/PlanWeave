import type { GraphNodeDragStart } from "../hooks/graphLayoutDrag";
import type { EndpointScopeCancellationState } from "../hooks/useWorkspaceAgentEndpointRun";
import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
  type Dispatch,
  type DragEvent,
  type MouseEvent,
  type PointerEvent,
  type Ref,
  type SetStateAction
} from "react";
import {
  Background,
  type Connection,
  Controls,
  type Edge,
  MiniMap,
  ReactFlow,
  type ReactFlowInstance,
  type OnEdgesChange,
  type OnNodeDrag,
  type OnNodesChange
} from "@xyflow/react";
import type {
  DesktopAutoRunRetrospectiveSummary,
  DesktopAutoRunState,
  DesktopCanvasReference,
  DesktopGraphViewModel,
  DesktopPackageFileSyncResult,
  DesktopProjectSummary,
  ValidationIssue
} from "@planweave-ai/runtime";
import { ChevronRightIcon, NetworkIcon, Redo2Icon, Undo2Icon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { styleDependencyEdgesForInteraction } from "../graph/dependencyEdgeVisual";
import { CanvasPresenceOverlay } from "../graph/CanvasPresenceOverlay";
import type { AppEdgeTypes, AppNodeTypes } from "../graph/flowModel";
import { sharedResourceColor } from "../graph/sharedResourceColors";
import { GraphDragLifecycle, useGraphViewportLifecycle } from "../hooks/useGraphViewportLifecycle";
import { useEdgeReconnect } from "../hooks/useEdgeReconnect";
import { ResourceInspector } from "../inspector/ResourceInspector";
import type { AppView } from "../types";
import type { createTranslator } from "../i18n";
import { GraphEmptyState } from "./GraphEmptyState";
import { FloatingAutoRunControl } from "../run/FloatingAutoRunControl";
import type { AutoRunNextActionDescriptor } from "../run/autoRunNextActions";
import type { AppFlowNode, AutoRunScopeMode } from "../types";
import type { CollaborationCanvasPresenceResult } from "../hooks/useCollaborationCanvasPresence";
import type { CollaborationRuntimeAvailabilityView } from "../collaboration/runtimeAvailabilityView";
import type { RemoteRunLifecyclePhase } from "../collaboration/remoteRunViewModels";
import type { EndpointScopeRunPhase } from "../hooks/useAutoRunControl";
import { CollaborationOperationDiagnosticsPopover } from "../collaboration/CollaborationOperationDiagnosticsPopover";

type GraphViewProps = {
  developerMode?: boolean;
  autoRunControlStyle: CSSProperties;
  autoRunControlRef: Ref<HTMLDivElement>;
  autoRunNextAction: AutoRunNextActionDescriptor | null;
  autoRunRetrospective: DesktopAutoRunRetrospectiveSummary | null;
  autoRunScopeMode: AutoRunScopeMode;
  autoRunState: DesktopAutoRunState | null;
  endpointScopeRunPhase: EndpointScopeRunPhase | null;
  endpointScopeCancellation?: EndpointScopeCancellationState | null;
  selectedRemoteRunPhase?: RemoteRunLifecyclePhase | null;
  edges: Edge[];
  fileSyncResult: DesktopPackageFileSyncResult | null;
  graph: DesktopGraphViewModel | null;
  projectDiagnostics: ValidationIssue[];
  applyCanvasLaneLayout: (ref: DesktopCanvasReference) => Promise<void>;
  copyText: (text: string) => Promise<void>;
  handleAutoRunClick: () => Promise<void>;
  handleAutoRunNextAction: (action: AutoRunNextActionDescriptor) => Promise<void>;
  handleOpenBlockInspector: (ref: string, canvasId?: string | null) => Promise<void>;
  handleOpenBlockWorkspace: (ref: string) => void;
  handleConnect: (connection: Connection) => Promise<void>;
  handleEdgesDelete: (deletedEdges: Edge[]) => Promise<void>;
  handleReconnectEdge: (oldEdge: Edge, connection: Connection) => Promise<void>;
  handleGraphDragOver: (event: DragEvent) => void;
  handleGraphDrop: (event: DragEvent) => void;
  handleOpenProject: () => Promise<void>;
  handleRedoGraph: () => Promise<void>;
  handleRevealPathInFinder: (path: string | null | undefined) => Promise<void>;
  resetRuntimeStateClick: () => Promise<void>;
  runtimeOperationsAllowed: boolean;
  runtimeResetAllowed: boolean;
  handleUndoGraph: () => Promise<void>;
  miniRunPanelOpen: boolean;
  moveAutoRunControl: (event: PointerEvent<HTMLButtonElement>) => void;
  edgeTypes: AppEdgeTypes;
  nodeTypes: AppNodeTypes;
  nodes: AppFlowNode[];
  projectLoading: boolean;
  preserveSourceViewport: boolean;
  onEdgesChange: OnEdgesChange<Edge>;
  onNodesChange: OnNodesChange<AppFlowNode>;
  onTaskPanelSelect: (taskId: string | null) => void;
  refreshPackageFiles: () => Promise<void>;
  refreshProjectDerivedState: () => Promise<void>;
  selectedBlockPresent: boolean;
  selectedCanvasId: string | null;
  selectedProject: DesktopProjectSummary | null;
  selectedTaskPanelId: string | null;
  setAutoRunScopeMode: Dispatch<SetStateAction<AutoRunScopeMode>>;
  setFlowInstance: Dispatch<SetStateAction<ReactFlowInstance<AppFlowNode, Edge> | null>>;
  setError: (message: string | null) => void;
  setMiniRunPanelOpen: Dispatch<SetStateAction<boolean>>;
  setActiveView: Dispatch<SetStateAction<AppView>>;
  startAutoRunControlDrag: (event: PointerEvent<HTMLButtonElement>) => void;
  stopAutoRunClick: () => Promise<void>;
  stopAutoRunControlDrag: (event: PointerEvent<HTMLButtonElement>) => void;
  t: ReturnType<typeof createTranslator>;
  visibleTaskIds: Set<string>;
  visibleTasks: DesktopGraphViewModel["tasks"] | undefined;
  dragOwner?: object;
  onNodeDrag?: OnNodeDrag;
  onNodeDragStart?: GraphNodeDragStart;
  onNodeDragStop: OnNodeDrag;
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
};

function runtimeAvailabilityBanner(
  availability: CollaborationRuntimeAvailabilityView,
  t: ReturnType<typeof createTranslator>
): string | null {
  switch (availability.kind) {
    case "not_applicable":
    case "available":
      return null;
    case "session_disconnected":
      return t("peopleProjectSessionDisconnected");
    case "checking":
      return null;
    case "state_uninitialized":
      return null;
    case "error":
      return t("collaborationRuntimeError").replace("{message}", availability.message);
    case "unavailable":
      if (availability.reason === "runtime_not_attached") {
        return null;
      }
      return t(
        availability.reason === "host_offline"
          ? "collaborationRuntimeHostOffline"
          : "collaborationRuntimeContentOutOfSync"
      );
  }
}

export function GraphView({
  developerMode = false,
  autoRunControlStyle,
  autoRunControlRef,
  autoRunNextAction,
  autoRunRetrospective,
  autoRunScopeMode,
  autoRunState,
  endpointScopeRunPhase,
  endpointScopeCancellation,
  selectedRemoteRunPhase = null,
  edges,
  fileSyncResult,
  graph,
  projectDiagnostics,
  applyCanvasLaneLayout,
  copyText,
  handleAutoRunClick,
  handleAutoRunNextAction,
  handleOpenBlockInspector,
  handleOpenBlockWorkspace,
  handleConnect,
  handleEdgesDelete,
  handleReconnectEdge,
  handleGraphDragOver,
  handleGraphDrop,
  handleOpenProject,
  handleRedoGraph,
  handleRevealPathInFinder,
  resetRuntimeStateClick,
  runtimeOperationsAllowed,
  runtimeResetAllowed,
  handleUndoGraph,
  miniRunPanelOpen,
  moveAutoRunControl,
  edgeTypes,
  nodeTypes,
  nodes,
  projectLoading,
  preserveSourceViewport,
  onEdgesChange,
  dragOwner,
  onNodeDrag,
  onNodeDragStart,
  onNodeDragStop,
  onNodesChange,
  onTaskPanelSelect,
  refreshPackageFiles,
  refreshProjectDerivedState,
  selectedBlockPresent,
  selectedCanvasId,
  selectedProject,
  selectedTaskPanelId,
  setActiveView,
  setAutoRunScopeMode,
  setError,
  setFlowInstance,
  setMiniRunPanelOpen,
  startAutoRunControlDrag,
  stopAutoRunClick,
  stopAutoRunControlDrag,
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
}: GraphViewProps) {
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const dirtyPromptRefs = graph?.dirtyPromptRefs ?? [];
  const dirtyPromptCount = dirtyPromptRefs.length;
  const runtimeBanner = runtimeAvailabilityBanner(runtimeAvailability, t);
  const downloadPendingLabel = workspaceForkDownloadPending ? t("downloadingWorkspaceFork") : "";
  const visibleNodes = visibleTasks
    ? nodes.filter((node) => node.type !== "task" || visibleTaskIds.has(node.id))
    : nodes;
  const visibleNodeIds = new Set(visibleNodes.map((node) => node.id));
  const visibleEdges = visibleTasks
    ? edges.filter((edge) => visibleNodeIds.has(edge.source) && visibleNodeIds.has(edge.target))
    : edges;
  const styledVisibleEdges = useMemo(
    () => styleDependencyEdgesForInteraction(visibleEdges, { hoveredEdgeId, hoveredNodeId }),
    [hoveredEdgeId, hoveredNodeId, visibleEdges]
  );
  const currentCanvasName =
    selectedProject?.taskCanvases.find((canvas) => canvas.canvasId === selectedCanvasId)?.name ??
    t("taskCanvas");
  const graphScopeId = useMemo(() => {
    if (!graph) {
      return null;
    }
    return `${graph.projectId}:${selectedCanvasId ?? "default"}`;
  }, [graph, selectedCanvasId]);
  const {
    handleFlowInit,
    localFlowInstance,
    surfaceKey,
    defaultViewport,
    onMouseDownCapture,
    readViewport,
    handleNodeDragStart,
    onTouchStartCapture
  } = useGraphViewportLifecycle({
    dragOwner,
    graphScopeId,
    preserveSourceViewport,
    selectedTaskPanelId,
    setFlowInstance,
    visibleNodeIds,
    onNodeDragStart,
    visibleNodeCount: visibleNodes.length
  });
  /**
   * Presence cursors must track the full graph surface, including task nodes and edges.
   * React Flow's onPaneMouseMove/Leave only cover empty pane background — moving onto a
   * node used to fire leave (null pointer) and stop updates, so peers saw cursors vanish.
   */
  const handleGraphPointerMove = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!presence || !localFlowInstance) return;
      presence.onPointerMove(
        localFlowInstance.screenToFlowPosition({ x: event.clientX, y: event.clientY })
      );
    },
    [localFlowInstance, presence]
  );
  const handleGraphPointerLeave = useCallback(() => {
    presence?.onPointerLeave();
  }, [presence]);
  const { handleReconnect, handleReconnectEnd, handleReconnectStart } = useEdgeReconnect({
    handleEdgesDelete,
    handleReconnectEdge
  });
  const handleOpenFileSyncRef = useCallback(
    (ref: string) => {
      setActiveView("graph");
      if (ref.includes("#")) {
        if (
          onDownloadWorkspaceFork &&
          endpointScopeCancellation?.sessions.some((session) => session.blockRef === ref)
        ) {
          handleOpenBlockWorkspace(ref);
          return;
        }
        void handleOpenBlockInspector(ref, selectedCanvasId);
        return;
      }
      onTaskPanelSelect(ref);
    },
    [
      endpointScopeCancellation,
      handleOpenBlockInspector,
      handleOpenBlockWorkspace,
      onDownloadWorkspaceFork,
      onTaskPanelSelect,
      selectedCanvasId,
      setActiveView
    ]
  );
  useEffect(() => {
    if (!graph || workspaceCanvasCanEdit === false) {
      return undefined;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement ||
          target instanceof HTMLSelectElement)
      ) {
        return;
      }
      const isUndo =
        (event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "z";
      const isRedo =
        ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "z") ||
        (event.ctrlKey && !event.metaKey && event.key.toLowerCase() === "y");
      if (!isUndo && !isRedo) {
        return;
      }
      event.preventDefault();
      void (isUndo ? handleUndoGraph() : handleRedoGraph());
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [graph, handleRedoGraph, handleUndoGraph, workspaceCanvasCanEdit]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: This div is a pointer drop target; keyboard graph interaction is owned by React Flow.
    <div
      className="relative h-full min-h-0 bg-app-canvas text-text"
      data-graph-surface
      data-project-loading={projectLoading ? "true" : "false"}
      onDragOver={handleGraphDragOver}
      onDrop={workspaceCanvasCanEdit === false ? undefined : handleGraphDrop}
      onMouseMove={graph ? handleGraphPointerMove : undefined}
      onMouseLeave={graph ? handleGraphPointerLeave : undefined}
    >
      <CollaborationOperationDiagnosticsPopover enabled={developerMode} />
      {workspaceCanvasCanEdit === false && !workspaceCanvasOffline ? (
        <div
          className="absolute left-1/2 top-12 z-20 flex -translate-x-1/2 items-center gap-2 rounded-lg border border-border bg-surface/95 px-3 py-1 text-xs text-text-muted shadow-sm"
          data-testid="workspace-canvas-readonly"
        >
          {t("workspaceCanvasReadOnly")}
          {onRefreshWorkspaceCanvas ? (
            <Button size="sm" variant="ghost" onClick={() => void onRefreshWorkspaceCanvas()}>
              {t("workspaceCanvasRefreshAccess")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {runtimeBanner ? (
        <div
          className="absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-border bg-surface/95 px-3 py-1 text-xs text-text-muted shadow-sm"
          data-runtime-availability={runtimeAvailability.kind}
          data-testid="collaboration-runtime-availability"
        >
          {runtimeBanner}
        </div>
      ) : workspaceCanvasOffline ? (
        <div
          className="pointer-events-none absolute left-1/2 top-3 z-20 -translate-x-1/2 rounded-full border border-border bg-surface/95 px-3 py-1 text-xs text-text-muted shadow-sm"
          data-testid="workspace-canvas-offline-cache"
        >
          {workspaceCanvasRevision === null
            ? t("workspaceCanvasOfflineCache")
            : t("workspaceCanvasOfflineCacheRevision").replace(
                "{revision}",
                String(workspaceCanvasRevision)
              )}
        </div>
      ) : null}
      {onDownloadWorkspaceFork || workspaceForkDownloadPending ? (
        <div className="absolute right-3 top-3 z-20">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-8 bg-surface/95 text-xs shadow-sm"
            disabled={workspaceCanvasOffline || workspaceForkDownloadPending}
            title={
              workspaceCanvasOffline
                ? t("downloadWorkspaceForkUnavailable")
                : t("downloadWorkspaceForkDescription")
            }
            data-testid="download-workspace-local-fork"
            onClick={onDownloadWorkspaceFork ? () => void onDownloadWorkspaceFork() : undefined}
          >
            {workspaceForkDownloadPending ? downloadPendingLabel : t("downloadWorkspaceFork")}
          </Button>
          <span className="sr-only" role="status">
            {downloadPendingLabel}
          </span>
        </div>
      ) : null}
      {!graph ? (
        <div className="flex h-full items-center justify-center p-6">
          <GraphEmptyState
            handleOpenProject={handleOpenProject}
            projectLoading={projectLoading}
            t={t}
          />
        </div>
      ) : (
        <ReactFlow
          key={surfaceKey}
          defaultViewport={defaultViewport}
          onMouseDownCapture={onMouseDownCapture}
          onTouchStartCapture={onTouchStartCapture}
          nodes={visibleNodes}
          edges={styledVisibleEdges}
          edgeTypes={edgeTypes}
          nodeTypes={nodeTypes}
          onlyRenderVisibleElements
          onConnect={(connection) => void handleConnect(connection)}
          onEdgesDelete={(deletedEdges) => void handleEdgesDelete(deletedEdges)}
          onReconnect={handleReconnect}
          onReconnectStart={handleReconnectStart}
          onReconnectEnd={handleReconnectEnd}
          nodesDraggable={workspaceCanvasCanEdit !== false}
          nodesConnectable={workspaceCanvasCanEdit !== false}
          edgesReconnectable={workspaceCanvasCanEdit !== false}
          deleteKeyCode={workspaceCanvasCanEdit === false ? null : "Backspace"}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeClick={(_event, node) => {
            if (node.type === "task") {
              onTaskPanelSelect(node.id);
            }
          }}
          onNodeDoubleClick={(event, node) => {
            const target = event.target;
            const isInteractiveTarget =
              target instanceof HTMLElement &&
              target.closest(
                "button, input, textarea, select, a, [role='combobox'], [role='menuitem'], [data-graph-interaction]"
              );
            if (node.type === "task" && !isInteractiveTarget) {
              node.data.onTaskWorkspaceOpen(node.id);
            }
          }}
          onNodeMouseEnter={(_event, node) => setHoveredNodeId(node.id)}
          onNodeMouseLeave={(_event, node) =>
            setHoveredNodeId((current) => (current === node.id ? null : current))
          }
          onEdgeMouseEnter={(_event, edge) => setHoveredEdgeId(edge.id)}
          onEdgeMouseLeave={(_event, edge) =>
            setHoveredEdgeId((current) => (current === edge.id ? null : current))
          }
          onPaneMouseEnter={() => {
            setHoveredEdgeId(null);
            setHoveredNodeId(null);
          }}
          onPaneClick={() => {
            clearPinnedResource();
            setMiniRunPanelOpen(false);
          }}
          onSelectionChange={presence?.onSelectionChange}
          onNodeDragStart={handleNodeDragStart}
          onNodeDrag={onNodeDrag}
          onNodeDragStop={onNodeDragStop}
          onInit={handleFlowInit}
          proOptions={{ hideAttribution: true }}
          minZoom={0.1}
        >
          <GraphDragLifecycle readViewport={readViewport} />
          <Background color="var(--border)" gap={24} />
          <Controls />
          <MiniMap pannable zoomable />
          {presence && presence.remoteSessions.length > 0 ? (
            <CanvasPresenceOverlay
              edges={visibleEdges}
              nodes={visibleNodes}
              sessions={presence.remoteSessions}
              t={t}
            />
          ) : null}
        </ReactFlow>
      )}
      {graph ? (
        <div className="pointer-events-none absolute left-3 top-3 z-10 flex h-9 items-center overflow-hidden rounded-md border border-border/80 bg-surface-overlay/95 text-sm text-text shadow-sm">
          <Button
            className="pointer-events-auto h-full rounded-none border-0 px-2.5 text-xs text-text-muted shadow-none hover:bg-surface-muted hover:text-text-strong"
            variant="ghost"
            onClick={() => setActiveView("canvas-map")}
          >
            <NetworkIcon data-icon="inline-start" />
            {t("canvasMap")}
          </Button>
          <ChevronRightIcon className="size-4 text-text-faint" aria-hidden="true" />
          <span className="max-w-[220px] truncate border-l border-border/70 px-2 text-xs font-medium text-text-strong">
            {currentCanvasName}
          </span>
          <div className="flex h-full border-l border-border/70">
            <Button
              aria-label={t("undoGraphCommand")}
              className="pointer-events-auto h-full rounded-none border-0 px-2 text-text-muted shadow-none hover:bg-surface-muted hover:text-text-strong"
              title={t("undoGraphCommand")}
              variant="ghost"
              onClick={() => void handleUndoGraph()}
              disabled={workspaceCanvasCanEdit === false}
            >
              <Undo2Icon />
            </Button>
            <Button
              aria-label={t("redoGraphCommand")}
              className="pointer-events-auto h-full rounded-none border-0 px-2 text-text-muted shadow-none hover:bg-surface-muted hover:text-text-strong"
              title={t("redoGraphCommand")}
              variant="ghost"
              onClick={() => void handleRedoGraph()}
              disabled={workspaceCanvasCanEdit === false}
            >
              <Redo2Icon />
            </Button>
          </div>
          {graph.sharedResourceGroups.length > 0 ? (
            <div className="flex h-full border-l border-border/70">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    className="pointer-events-auto h-full rounded-none border-0 px-2.5 text-xs text-text-muted shadow-none hover:bg-surface-muted hover:text-text-strong"
                    data-testid="graph-resources-legend"
                    variant="ghost"
                  >
                    {t("resources")}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="min-w-[220px]">
                  {graph.sharedResourceGroups.map((group) => {
                    const color = sharedResourceColor(group.name);
                    return (
                      <DropdownMenuItem
                        key={group.name}
                        data-testid="graph-resources-legend-item"
                        data-resource-name={group.name}
                        onMouseEnter={() => onResourceHover(group.name)}
                        onMouseLeave={() => onResourceHover(null)}
                        onSelect={() => onResourcePin(group.name)}
                      >
                        <span
                          aria-hidden="true"
                          className="mr-2 inline-block size-2.5 rounded-full"
                          style={{ backgroundColor: color.dot }}
                        />
                        <span className="flex-1 truncate">{group.name}</span>
                        <span className="ml-2 text-xs text-text-faint">
                          {group.memberTaskIds.length}
                          {group.activeBlockRefs.length > 0
                            ? ` · ${group.activeBlockRefs.length} ${t("inProgress")}`
                            : ""}
                        </span>
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          ) : null}
        </div>
      ) : null}
      {graph && pinnedResource
        ? (() => {
            const resourceGroup = graph.sharedResourceGroups.find(
              (group) => group.name === pinnedResource
            );
            if (!resourceGroup) {
              return null;
            }
            return (
              <div className="pointer-events-none absolute right-3 top-14 z-20">
                <ResourceInspector
                  graph={graph}
                  resourceGroup={resourceGroup}
                  onClose={clearPinnedResource}
                  onJumpToTask={(taskId) => onTaskPanelSelect(taskId)}
                  t={t}
                />
              </div>
            );
          })()
        : null}
      <FloatingAutoRunControl
        autoRunScopeMode={autoRunScopeMode}
        autoRunNextAction={autoRunNextAction}
        autoRunRetrospective={autoRunRetrospective}
        autoRunState={autoRunState}
        endpointScopeRunPhase={endpointScopeRunPhase}
        endpointScopeCancellation={endpointScopeCancellation}
        selectedRemoteRunPhase={selectedRemoteRunPhase}
        controlRef={autoRunControlRef}
        affectedTasks={fileSyncResult?.affectedTasks ?? []}
        diagnostics={fileSyncResult?.diagnostics ?? []}
        applyCanvasLaneLayout={applyCanvasLaneLayout}
        copyText={copyText}
        projectDiagnostics={projectDiagnostics}
        dirtyPromptRefs={dirtyPromptRefs}
        dirtyPromptCount={dirtyPromptCount}
        autoRunPreflightExecutorHint={graph?.autoRunPreflightExecutorHint ?? null}
        handleAutoRunClick={handleAutoRunClick}
        handleAutoRunNextAction={handleAutoRunNextAction}
        handleRevealPathInFinder={handleRevealPathInFinder}
        miniRunPanelOpen={miniRunPanelOpen}
        moveAutoRunControl={moveAutoRunControl}
        onOpenFileSyncRef={handleOpenFileSyncRef}
        refreshPackageFiles={refreshPackageFiles}
        refreshProjectDerivedState={refreshProjectDerivedState}
        refreshedPromptCount={fileSyncResult?.refreshedPromptCount ?? 0}
        refreshConcurrency={fileSyncResult?.refreshConcurrency ?? null}
        watcherBackendKind={fileSyncResult?.watcherBackendKind}
        watcherChangedPathCount={fileSyncResult?.watcherChangedPathCount}
        watcherRefreshElapsedMs={fileSyncResult?.watcherRefreshElapsedMs}
        resetRuntimeStateClick={resetRuntimeStateClick}
        runtimeOperationsAllowed={runtimeOperationsAllowed}
        runtimeResetAllowed={runtimeResetAllowed}
        selectedBlockPresent={selectedBlockPresent}
        selectedCanvasId={selectedCanvasId}
        selectedProject={selectedProject}
        workspaceCanvasSelected={Boolean(onDownloadWorkspaceFork)}
        selectedTaskPanelId={selectedTaskPanelId}
        setAutoRunScopeMode={setAutoRunScopeMode}
        setError={setError}
        setMiniRunPanelOpen={setMiniRunPanelOpen}
        startAutoRunControlDrag={startAutoRunControlDrag}
        stopAutoRunClick={stopAutoRunClick}
        stopAutoRunControlDrag={stopAutoRunControlDrag}
        style={autoRunControlStyle}
        t={t}
      />
    </div>
  );
}
