import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DesktopAutoRunEvent } from "@planweave-ai/runtime";
import type {
  DesktopGraphViewModel,
  DesktopPromptSaveOptions,
  DesktopTaskDetail
} from "@planweave-ai/runtime";
import { autoRunEventMatchesInspectorCanvas } from "./autoRunEvents";
import { bridge, collaborationBridge } from "./bridge";
import { runDurablePackageWrite } from "./collaboration/packageWriteAdapter";
import { createTranslator, type Language } from "./i18n";
import { TaskInspector } from "./inspector/TaskInspector";
import { useTaskTitleDrafts } from "./hooks/useTaskTitleDrafts";
import type { DesktopGraphRefreshOptions } from "./hooks/useDesktopProjectLoader";
import { useDetectedAgents } from "./hooks/useDetectedAgents";
import { useDesktopSettingsBridge } from "./hooks/useDesktopSettingsBridge";
import { useTaskAgentEndpointSelection } from "./hooks/useTaskAgentEndpointSelection";
import { useOwnerControlPlaneAvailability } from "./hooks/useOwnerControlPlaneAvailability";
import { useWorkspaceAgentEndpointCatalog } from "./hooks/useWorkspaceAgentEndpointCatalog";
import { useCollaborationStatus } from "./hooks/useCollaborationStatus";
import { resolveLocalCollaborationOperationScope } from "./collaboration/workspaceCollaborationScope";
import { useCollaborationReadModels } from "./hooks/useCollaborationReadModels";

function supportedLanguage(value: string | null): Language {
  return value === "en" || value === "zh-CN" ? value : "zh-CN";
}

function taskBlockRefs(
  taskId: string,
  graph: DesktopGraphViewModel | null,
  task: DesktopTaskDetail | null
): Set<string> {
  const refs = new Set<string>();
  for (const blockRef of task?.blockOrder ?? []) {
    refs.add(blockRef);
  }
  const graphTask = graph?.tasks.find((candidate) => candidate.taskId === taskId);
  for (const block of graphTask?.blocks ?? []) {
    refs.add(block.ref);
  }
  return refs;
}

function eventMatchesTask(
  event: DesktopAutoRunEvent,
  taskId: string,
  graph: DesktopGraphViewModel | null,
  task: DesktopTaskDetail | null
): boolean {
  const refs = taskBlockRefs(taskId, graph, task);
  if (refs.size === 0) {
    return true;
  }
  if (event.currentRef && refs.has(event.currentRef)) {
    return true;
  }
  return Boolean(
    event.latestRecordId && [...refs].some((ref) => event.latestRecordId?.startsWith(`${ref}::`))
  );
}

export function TaskInspectorWindow() {
  const search = window.location.search;
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const projectRoot = params.get("projectRoot") ?? "";
  const taskId = params.get("taskId") ?? "";
  const canvasId = params.get("canvasId");
  const language = supportedLanguage(params.get("language"));
  return (
    <TaskInspectorSession
      key={JSON.stringify([projectRoot, canvasId, taskId])}
      {...{ projectRoot, canvasId, taskId, language }}
    />
  );
}

function TaskInspectorSession({
  projectRoot,
  canvasId,
  taskId,
  language
}: {
  projectRoot: string;
  canvasId: string | null;
  taskId: string;
  language: Language;
}) {
  const canvas = useMemo(() => ({ projectRoot, canvasId }), [projectRoot, canvasId]);
  const t = useMemo(() => createTranslator(language), [language]);
  const [selectedTask, setSelectedTask] = useState<DesktopTaskDetail | null>(null);
  const graphScopeKey = JSON.stringify([projectRoot, canvasId]);
  const [loadedGraph, setLoadedGraph] = useState<{
    scopeKey: string;
    readSequence: number;
    value: DesktopGraphViewModel;
  } | null>(null);
  const graph = loadedGraph?.scopeKey === graphScopeKey ? loadedGraph.value : null;
  const loadRequestRef = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: changing local canvas retires pending graph loads
  useEffect(
    () => () => {
      loadRequestRef.current += 1;
    },
    [projectRoot, canvasId]
  );
  const [error, setError] = useState<string | null>(bridge ? null : t("bridgeUnavailable"));
  const { settings, settingsHydrated, updateSettingsAndWait } = useDesktopSettingsBridge({
    setError
  });
  const { agentDetectionError, agentDetectionRefreshing, agentDetections, refreshAgentDetections } =
    useDetectedAgents(settingsHydrated ? settings.execution.agentHost : null);
  const loadTask = useCallback(
    async (
      options: DesktopGraphRefreshOptions & {
        refreshTitle?: boolean;
      } = {}
    ) => {
      if (!bridge || !projectRoot || !taskId) {
        return;
      }
      const request = ++loadRequestRef.current;
      options.onReadStarted?.(request);
      const isCurrent = () =>
        request === loadRequestRef.current && (options.isOwnerCurrent?.() ?? true);
      try {
        const [nextGraph, task] = await Promise.all([
          bridge.getGraphViewModel(canvas),
          bridge.getTaskDetail(canvas, taskId)
        ]);
        if (!isCurrent()) return;
        setLoadedGraph({ scopeKey: graphScopeKey, value: nextGraph, readSequence: request });
        setSelectedTask(task);
        setError(null);
        return task;
      } catch (caught) {
        if (!isCurrent()) return;
        if (!options.refreshTitle) setLoadedGraph(null);
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    },
    [canvas, graphScopeKey, projectRoot, taskId]
  );

  const workspaceCanvas = null;
  const ownerControlPlane = useOwnerControlPlaneAvailability();
  const { status: collaborationStatus } = useCollaborationStatus();
  const operationScope = resolveLocalCollaborationOperationScope(
    collaborationStatus,
    graph?.projectId ?? null
  );
  useCollaborationReadModels({
    operationScope,
    profileId: operationScope?.profileId ?? null,
    projectId: operationScope?.projectId ?? null,
    manageActiveProject: true
  });
  const catalogLocator = useMemo(() => {
    if (!graph?.projectId || !canvasId) return null;
    return { projectId: graph.projectId, canvasId };
  }, [canvasId, graph?.projectId]);
  const agentEndpointCatalog = useWorkspaceAgentEndpointCatalog({
    agentDetections,
    agentTransport: settings.execution.agentTransport,
    enabled: ownerControlPlane.fleetCatalogEnabled,
    fleetCatalogBlockedCode: ownerControlPlane.fleetCatalogBlockedCode,
    graph,
    operatorProfileId: ownerControlPlane.operatorProfileId,
    humanPrincipalId: ownerControlPlane.humanPrincipalId,
    locator: catalogLocator,
    collaborationApi: collaborationBridge,
    sessionConnected: collaborationStatus?.session.phase === "connected",
    updateSettingsAndWait
  });

  useEffect(() => {
    void loadTask();
  }, [loadTask]);

  useEffect(() => {
    if (!bridge || !projectRoot || !taskId) {
      return undefined;
    }
    return bridge.onAutoRunChanged((event) => {
      if (
        !autoRunEventMatchesInspectorCanvas(event, projectRoot, canvasId) ||
        !eventMatchesTask(event, taskId, graph, selectedTask)
      ) {
        return;
      }
      void loadTask();
    });
  }, [canvasId, graph, loadTask, projectRoot, selectedTask, taskId]);

  const titleTasks = useMemo(() => (selectedTask ? [selectedTask] : null), [selectedTask]);
  const refreshTitle = useCallback(
    async (options?: DesktopGraphRefreshOptions) => {
      await loadTask({ ...options, refreshTitle: true });
    },
    [loadTask]
  );
  const { handleTitleChange, handleTitleSave, titleDrafts, titleSaveErrors } = useTaskTitleDrafts({
    tasks: titleTasks,
    canvas,
    titleScopeId: graphScopeKey,
    graphReadSequence: loadedGraph?.readSequence ?? 0,
    refreshGraph: refreshTitle,
    setError
  });
  const readTitle = async () => {
    if (!bridge) throw new Error(t("bridgeUnavailable"));
    return (await bridge.getTaskDetail(canvas, taskId)).title;
  };

  const changeLogicalExecutor = useCallback(
    async (targetTaskId: string, executorName: string) => {
      if (!projectRoot) {
        return false;
      }
      try {
        const mode = await runDurablePackageWrite({
          workspaceCanvas,
          intent: {
            kind: "update_task_fields",
            taskId: targetTaskId,
            fields: { executor: executorName }
          },
          onError: setError,
          localWrite: async () => {
            if (!bridge) return;
            const result = await bridge.updateTaskExecutor(
              { projectRoot, canvasId },
              targetTaskId,
              executorName
            );
            if (!result.ok) {
              throw new Error(
                result.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
              );
            }
          }
        });
        if (mode === "failed" || mode === "retired") return false;
        await loadTask();
        return true;
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
        return false;
      }
    },
    [canvasId, loadTask, projectRoot]
  );

  const taskAgentEndpointSelection = useTaskAgentEndpointSelection({
    agentEndpoints: agentEndpointCatalog.endpoints,
    canvasId: canvasId ?? "default",
    changeLogicalExecutor,
    currentLogicalExecutorName: (taskId) =>
      selectedTask?.taskId === taskId ? selectedTask.executor : null,
    preferences: settings.execution.agentEndpointPreferences,
    projectRoot: projectRoot || null,
    savePreference: agentEndpointCatalog.savePreference,
    setError
  });

  const saveSelectedTaskPrompt = useCallback(
    async (promptMarkdown: string, base: DesktopPromptSaveOptions) => {
      try {
        const mode = await runDurablePackageWrite({
          workspaceCanvas,
          intent: { kind: "update_task_prompt", taskId, promptMarkdown },
          onError: setError,
          localWrite: async () => {
            if (!bridge) throw new Error(t("bridgeUnavailable"));
            const result = await bridge.updateTaskPrompt(canvas, taskId, promptMarkdown, base);
            if (!result.ok)
              throw new Error(
                result.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
              );
          }
        });
        if (mode === "failed" || mode === "retired") return;
        return await loadTask();
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    },
    [canvas, loadTask, t, taskId]
  );

  const selectedEndpointId = selectedTask
    ? taskAgentEndpointSelection.selectedEndpointId(
        selectedTask.taskId,
        selectedTask.executor ?? "manual"
      )
    : null;

  return (
    <TaskInspector
      agentEndpointCatalogErrorCode={agentEndpointCatalog.errorCode}
      agentEndpoints={agentEndpointCatalog.endpoints}
      canvasRef={{ projectRoot, canvasId }}
      className="inset-0 h-screen w-screen min-w-0 rounded-none border-0 shadow-none ring-0"
      error={
        error ??
        (agentDetectionError
          ? t("agentDetectionFailed").replace("{error}", agentDetectionError)
          : null)
      }
      graph={graph}
      onAgentEndpointChange={(endpointId) => {
        if (!selectedTask) return;
        void taskAgentEndpointSelection.changeEndpoint(selectedTask.taskId, endpointId);
      }}
      onClose={() => window.close()}
      onRefreshAgentEndpoints={async () => {
        await Promise.all([agentEndpointCatalog.refresh(), refreshAgentDetections()]);
      }}
      refreshingAgentEndpoints={agentEndpointCatalog.refreshing || agentDetectionRefreshing}
      saveSelectedTaskPrompt={saveSelectedTaskPrompt}
      titleDraft={titleDrafts[taskId] ?? selectedTask?.title ?? ""}
      titleSaveError={titleSaveErrors[taskId]}
      changeSelectedTaskTitle={(value, displayedTitle) =>
        handleTitleChange(taskId, value, displayedTitle)
      }
      saveSelectedTaskTitle={() => handleTitleSave(taskId)}
      retrySelectedTaskTitle={() => handleTitleSave(taskId, readTitle)}
      selectedAgentEndpointId={selectedEndpointId}
      selectedTask={selectedTask}
      t={t}
    />
  );
}
