import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DesktopGraphViewModel, DesktopProjectSummary } from "@planweave-ai/runtime";
import { bridge, desktopCanvasReference } from "../bridge";
import { runDurablePackageWrite } from "../collaboration/packageWriteAdapter";
import type { DesktopGraphRefreshOptions } from "./useDesktopProjectLoader";
import { useTaskPromptDrafts } from "./useTaskPromptDrafts";
export type { PromptConflictRef } from "./useTaskPromptDrafts";
import type { WorkspaceCanvasCommandsResult } from "./useWorkspaceCanvasCommands";

type UsePromptDraftsArgs = {
  graph: DesktopGraphViewModel | null;
  graphReadSequence: number;
  refreshGraph: (options?: DesktopGraphRefreshOptions) => Promise<void>;
  selectedCanvasId: string | null;
  selectedProject: DesktopProjectSummary | null;
  setError: (message: string | null) => void;
  /** When enabled, task title/prompt writes go through Workspace Canvas commands. */
  workspaceCanvas?: WorkspaceCanvasCommandsResult | null;
};

type TitleSaveRequest = {
  readSequence: number | null;
  settled: boolean;
};

export function usePromptDrafts({
  graph,
  graphReadSequence,
  refreshGraph,
  selectedCanvasId,
  selectedProject,
  setError,
  workspaceCanvas = null
}: UsePromptDraftsArgs) {
  const titleScopeId =
    graph && selectedProject
      ? JSON.stringify([selectedProject.projectId, selectedProject.rootPath, selectedCanvasId])
      : null;
  const draftScopeId = useRef<string | null>(null);
  const titleWrites = useRef<{
    scopeId: string;
    pending: Map<string, TitleSaveRequest>;
  } | null>(null);
  const [titleDrafts, setTitleDrafts] = useState<Record<string, string>>({});
  const [titleSaveErrors, setTitleSaveErrors] = useState<Record<string, string>>({});
  const [titleBase, setTitleBase] = useState<
    Record<string, { graphVersion: string; title: string }>
  >({});
  const titleDraftsRef = useRef(titleDrafts);
  const titleBaseRef = useRef(titleBase);
  const prompts = useTaskPromptDrafts({
    graph,
    refreshGraph,
    selectedCanvasId,
    selectedProject,
    setError,
    workspaceCanvas
  });

  useLayoutEffect(() => {
    const scope = titleWrites.current;
    if (!graph || scope?.scopeId !== titleScopeId) {
      titleWrites.current = titleScopeId ? { scopeId: titleScopeId, pending: new Map() } : null;
      setTitleSaveErrors((current) => (Object.keys(current).length ? {} : current));
      return;
    }
    if (scope.pending.size === 0) return;
    const taskIds = new Set(graph.tasks.map((task) => task.taskId));
    const confirmedTasks = new Set<string>();
    for (const [taskId, request] of scope.pending) {
      if (!taskIds.has(taskId)) {
        scope.pending.delete(taskId);
      } else if (request.readSequence !== null && graphReadSequence >= request.readSequence) {
        request.readSequence = null;
        if (request.settled) scope.pending.delete(taskId);
        confirmedTasks.add(taskId);
      }
    }
    if (confirmedTasks.size > 0) {
      setTitleSaveErrors((current) => {
        if (!Object.keys(current).some((taskId) => confirmedTasks.has(taskId))) return current;
        return Object.fromEntries(
          Object.entries(current).filter(([taskId]) => !confirmedTasks.has(taskId))
        );
      });
    }
  }, [graph, graphReadSequence, titleScopeId]);

  useLayoutEffect(
    () => () => {
      titleWrites.current = null;
    },
    []
  );

  useEffect(() => {
    titleDraftsRef.current = titleDrafts;
  }, [titleDrafts]);

  useEffect(() => {
    titleBaseRef.current = titleBase;
  }, [titleBase]);

  useEffect(() => {
    if (!graph || !titleScopeId) {
      setTitleDrafts({});
      setTitleBase({});
      draftScopeId.current = null;
      return;
    }

    const scopeChanged = draftScopeId.current !== titleScopeId;
    draftScopeId.current = titleScopeId;
    const currentTitleDrafts = titleDraftsRef.current;
    const currentTitleBase = titleBaseRef.current;

    setTitleDrafts((current) =>
      scopeChanged
        ? Object.fromEntries(graph.tasks.map((task) => [task.taskId, task.title]))
        : Object.fromEntries(
            graph.tasks.map((task) => {
              const base = currentTitleBase[task.taskId];
              const draft = current[task.taskId];
              const dirty = draft !== undefined && base && draft !== base.title;
              if (dirty && task.title !== draft) {
                return [task.taskId, draft];
              }
              return [task.taskId, task.title];
            })
          )
    );
    setTitleBase((current) =>
      scopeChanged
        ? Object.fromEntries(
            graph.tasks.map((task) => [
              task.taskId,
              { graphVersion: graph.graphVersion, title: task.title }
            ])
          )
        : Object.fromEntries(
            graph.tasks.map((task) => {
              const base = current[task.taskId];
              const draft = currentTitleDrafts[task.taskId];
              const dirty = draft !== undefined && base && draft !== base.title;
              if (dirty && task.title !== draft) {
                return [task.taskId, base];
              }
              return [task.taskId, { graphVersion: graph.graphVersion, title: task.title }];
            })
          )
    );
    setTitleSaveErrors((current) => {
      const failedTasks = Object.keys(current);
      if (failedTasks.length === 0) return current;
      const taskIds = new Set(graph.tasks.map((task) => task.taskId));
      const retainedTasks = failedTasks.filter((taskId) => taskIds.has(taskId));
      return failedTasks.length === retainedTasks.length
        ? current
        : Object.fromEntries(retainedTasks.map((taskId) => [taskId, current[taskId]]));
    });
  }, [graph, titleScopeId]);

  const handleTitleChange = useCallback(
    (taskId: string, value: string) => {
      const scope = titleWrites.current;
      if (!scope || scope.scopeId !== titleScopeId) return;
      scope.pending.delete(taskId);
      setTitleDrafts((current) => ({ ...current, [taskId]: value }));
    },
    [titleScopeId]
  );

  const handleTitleSave = useCallback(
    async (taskId: string) => {
      const scope = titleWrites.current;
      const title = titleDrafts[taskId];
      if (!selectedProject || !scope || scope.scopeId !== titleScopeId || title === undefined)
        return;
      const request: TitleSaveRequest = { readSequence: null, settled: false };
      scope.pending.set(taskId, request);
      const isCurrent = () =>
        titleWrites.current === scope && scope.pending.get(taskId) === request;
      let saved = false;
      try {
        const mode = await runDurablePackageWrite({
          workspaceCanvas,
          intent: {
            kind: "update_task_fields",
            taskId,
            fields: { title }
          },
          onError: (message) => {
            throw new Error(message ?? "Task title write failed");
          },
          localWrite: async () => {
            if (!bridge) throw new Error("Desktop bridge is unavailable");
            const result = await bridge.updateTaskTitle(
              desktopCanvasReference(selectedProject, selectedCanvasId),
              taskId,
              title
            );
            if (!result.ok) {
              throw new Error(
                result.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
              );
            }
          }
        });
        if (mode === "failed" || mode === "retired" || !isCurrent()) return;
        saved = true;
        await refreshGraph({
          isOwnerCurrent: isCurrent,
          onReadStarted: (sequence) => {
            request.readSequence = sequence;
          }
        });
      } catch (caught) {
        if (!isCurrent()) return;
        const message = caught instanceof Error ? caught.message : String(caught);
        if (saved) setError(message);
        else setTitleSaveErrors((current) => ({ ...current, [taskId]: message }));
      } finally {
        request.settled = true;
        if (isCurrent() && request.readSequence === null) scope.pending.delete(taskId);
      }
    },
    [
      refreshGraph,
      selectedCanvasId,
      selectedProject,
      setError,
      workspaceCanvas,
      titleDrafts,
      titleScopeId
    ]
  );

  return {
    ...prompts,
    handleTitleChange,
    handleTitleSave,
    titleDrafts,
    titleSaveErrors
  };
}
