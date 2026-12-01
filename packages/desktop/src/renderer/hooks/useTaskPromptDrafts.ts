import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DesktopGraphViewModel, DesktopProjectSummary } from "@planweave-ai/runtime";
import { bridge, desktopCanvasReference } from "../bridge";
import { runDurablePackageWrite } from "../collaboration/packageWriteAdapter";
import type { TaskNodeData } from "../types";
import type { WorkspaceCanvasCommandsResult } from "./useWorkspaceCanvasCommands";

export type PromptConflictRef = {
  projectRoot: string | null;
  canvasId: string | null;
  taskId: string;
  title: string;
  draft: string;
  remote: string;
};

type PromptBase = {
  graphVersion?: string;
  promptHash?: string;
  contentDigest?: string;
  markdown: string;
};
type PromptWrite = {
  revision: number;
  markdown: string;
  previousBase: PromptBase;
  confirmed: boolean;
  settled: boolean;
  observedBase?: PromptBase;
  acceptedContentDigest?: string;
  conflictRevision?: number;
  promise?: Promise<void>;
};
type PromptDraft = {
  taskId: string;
  title: string;
  draft: string;
  revision: number;
  composing: boolean;
  retiredRevision?: number;
  base: PromptBase;
  saveState: TaskNodeData["saveState"];
  conflict?: PromptConflictRef;
  conflictRevision: number;
  conflictBase?: PromptBase;
  inFlight?: PromptWrite;
};
type PromptScope = {
  id: string | object;
  projectRoot: string | null;
  canvasId: string | null;
  tasks: Map<string, PromptDraft>;
  graph: DesktopGraphViewModel;
};
type PromptSnapshot = {
  promptDrafts: Record<string, string>;
  promptConflicts: PromptConflictRef[];
  saveStates: Record<string, TaskNodeData["saveState"]>;
};

function samePrompt(base: PromptBase, remote: PromptBase) {
  return base.markdown === remote.markdown && base.promptHash === remote.promptHash;
}

function completeWrite(draft: PromptDraft, write: PromptWrite) {
  if (draft.inFlight !== write || !write.confirmed || !write.settled) return;
  const newConflict =
    draft.conflict &&
    (write.conflictRevision === undefined || draft.conflictRevision !== write.conflictRevision);
  if (!write.observedBase && !newConflict) return;
  if (write.observedBase) {
    draft.base = write.acceptedContentDigest
      ? { ...write.observedBase, contentDigest: write.acceptedContentDigest }
      : write.observedBase;
    if (write.conflictRevision !== undefined && draft.conflictRevision === write.conflictRevision) {
      draft.conflict = undefined;
    }
  }
  draft.inFlight = undefined;
  draft.saveState = draft.conflict
    ? "error"
    : draft.revision === write.revision && draft.draft === write.markdown
      ? "saved"
      : "idle";
}

function setConflict(scope: PromptScope, draft: PromptDraft, remote: PromptBase) {
  draft.conflictRevision += 1;
  draft.conflictBase = remote;
  draft.conflict = {
    projectRoot: scope.projectRoot,
    canvasId: scope.canvasId,
    taskId: draft.taskId,
    title: draft.title,
    draft: draft.draft,
    remote: remote.markdown
  };
  draft.saveState = "error";
}

export function useTaskPromptDrafts({
  graph,
  refreshGraph,
  selectedCanvasId,
  selectedProject,
  setError,
  workspaceCanvas,
  promptScopeId
}: {
  graph: DesktopGraphViewModel | null;
  refreshGraph: () => Promise<void>;
  selectedCanvasId: string | null;
  selectedProject: DesktopProjectSummary | null;
  setError: (message: string | null) => void;
  workspaceCanvas: WorkspaceCanvasCommandsResult | null;
  promptScopeId: string | object | null;
}) {
  const projection = workspaceCanvas?.enabled ? workspaceCanvas.projection : null;
  const projectRoot = workspaceCanvas?.enabled ? null : (selectedProject?.rootPath ?? null);
  const canvasId = projection?.canvasId ?? selectedCanvasId;
  const scopeRef = useRef<PromptScope | null>(null);
  const workspaceCanvasRef = useRef(workspaceCanvas);
  useLayoutEffect(() => {
    workspaceCanvasRef.current = workspaceCanvas;
  }, [workspaceCanvas]);
  const [snapshot, setSnapshot] = useState<PromptSnapshot>({
    promptDrafts: {},
    promptConflicts: [],
    saveStates: {}
  });
  const publish = useCallback(() => {
    const tasks = Array.from(scopeRef.current?.tasks.values() ?? []);
    setSnapshot({
      promptDrafts: Object.fromEntries(tasks.map((task) => [task.taskId, task.draft])),
      promptConflicts: tasks.flatMap((task) => (task.conflict ? [task.conflict] : [])),
      saveStates: Object.fromEntries(tasks.map((task) => [task.taskId, task.saveState]))
    });
  }, []);

  useLayoutEffect(() => {
    if (!graph || !promptScopeId) {
      scopeRef.current = null;
      publish();
      return;
    }
    if (projection?.optimisticOperationIds.length) {
      if (scopeRef.current?.id !== promptScopeId) {
        scopeRef.current = null;
        publish();
      }
      return;
    }
    const id = promptScopeId;
    let scope = scopeRef.current;
    if (!scope || scope.id !== id) {
      scope = {
        id,
        projectRoot,
        canvasId,
        tasks: new Map(),
        graph
      };
      scopeRef.current = scope;
    } else if (scope.graph === graph) {
      return;
    }
    scope.graph = graph;
    const taskIds = new Set(graph.tasks.map((task) => task.taskId));
    for (const taskId of scope.tasks.keys()) {
      if (!taskIds.has(taskId)) scope.tasks.delete(taskId);
    }
    for (const task of graph.tasks) {
      const remote: PromptBase = {
        contentDigest: projection?.contentDigest,
        graphVersion: graph.graphVersion,
        promptHash: task.promptHash,
        markdown: task.promptMarkdown
      };
      const draft = scope.tasks.get(task.taskId);
      if (!draft) {
        scope.tasks.set(task.taskId, {
          taskId: task.taskId,
          title: task.title,
          draft: remote.markdown,
          revision: 0,
          composing: false,
          base: remote,
          saveState: "idle",
          conflictRevision: 0
        });
        continue;
      }
      draft.title = task.title;
      const write = draft.inFlight;
      // The graph prop may still precede the active write and its authoritative readback.
      if (write && remote.markdown !== write.markdown && samePrompt(write.previousBase, remote))
        continue;
      if (write && remote.markdown === write.markdown) {
        // A watcher may observe our write before its promise settles.
        write.observedBase = remote;
        draft.base = remote;
        completeWrite(draft, write);
      } else if (draft.conflict && !write && draft.conflictBase) {
        if (
          !samePrompt(draft.conflictBase, remote) ||
          draft.conflictBase.contentDigest !== remote.contentDigest
        )
          setConflict(scope, draft, remote);
      } else if (samePrompt(draft.base, remote)) {
        if (!draft.composing && draft.draft === draft.base.markdown && !draft.conflict)
          draft.base = remote;
      } else if (
        draft.draft === draft.base.markdown &&
        !write &&
        !draft.conflict &&
        !draft.composing
      ) {
        draft.draft = remote.markdown;
        draft.base = remote;
        draft.saveState = "idle";
      } else if (draft.draft === remote.markdown && !write && !draft.conflict && !draft.composing) {
        draft.base = remote;
        draft.saveState = "idle";
      } else {
        setConflict(scope, draft, remote);
        if (write?.settled) draft.inFlight = undefined;
      }
    }
    publish();
  }, [graph, promptScopeId, publish, canvasId, projectRoot, projection]);

  useEffect(
    () => () => {
      scopeRef.current = null;
    },
    []
  );

  const handlePromptChange = useCallback<TaskNodeData["onPromptChange"]>(
    (taskId, value, options) => {
      const scope = scopeRef.current;
      if (scope?.id !== promptScopeId) return;
      const draft = scope?.tasks.get(taskId);
      const composing = options?.isComposing === true;
      if (!draft || (draft.draft === value && draft.composing === composing)) return;
      if (
        !draft.conflict &&
        !draft.inFlight &&
        !draft.composing &&
        draft.draft === draft.base.markdown
      ) {
        const confirmed = workspaceCanvasRef.current?.projection;
        const task = confirmed?.content.tasks.find((task) => task.taskId === taskId);
        if (
          confirmed &&
          !confirmed.optimisticOperationIds.length &&
          task?.promptMarkdown === draft.base.markdown
        )
          draft.base = { ...draft.base, contentDigest: confirmed.contentDigest };
      }
      if (draft.draft !== value) draft.revision += 1;
      draft.draft = value;
      draft.composing = composing;
      if (draft.conflict) draft.conflict = { ...draft.conflict, draft: value };
      draft.saveState = draft.inFlight ? "saving" : draft.conflict ? "error" : "idle";
      publish();
    },
    [promptScopeId, publish]
  );

  const savePrompt = useCallback(
    async (taskId: string, confirmation?: PromptConflictRef): Promise<void> => {
      const scope = scopeRef.current;
      const draft = scope?.tasks.get(taskId);
      if (!scope || scope.id !== promptScopeId || !draft || draft.composing) return;
      const force = Boolean(confirmation);
      if (draft.inFlight) {
        await draft.inFlight.promise;
        if (
          !force ||
          scopeRef.current !== scope ||
          scope.tasks.get(taskId) !== draft ||
          draft.inFlight
        )
          return;
      }
      if (confirmation && draft.conflict !== confirmation) return;
      if (
        !force &&
        (draft.conflict || (draft.draft === draft.base.markdown && draft.saveState !== "error"))
      )
        return;
      const write: PromptWrite = {
        revision: draft.revision,
        markdown: draft.draft,
        previousBase: (confirmation && draft.conflictBase) || draft.base,
        confirmed: false,
        settled: false,
        conflictRevision: force ? draft.conflictRevision : undefined
      };
      draft.inFlight = write;
      draft.saveState = "saving";
      publish();
      const isCurrent = () => scopeRef.current === scope && scope.tasks.get(taskId) === draft;
      const canvasRef = selectedProject
        ? desktopCanvasReference(selectedProject, selectedCanvasId)
        : null;
      write.promise = (async () => {
        try {
          if (workspaceCanvas?.enabled && !write.previousBase.contentDigest)
            throw new Error("This prompt has no confirmed Workspace content version.");
          const mode = await runDurablePackageWrite({
            workspaceCanvas,
            intent: {
              kind: "update_task_prompt",
              taskId,
              promptMarkdown: write.markdown,
              baseContentDigest: write.previousBase.contentDigest
            },
            onError: (message) => {
              throw new Error(message ?? "Task prompt write failed");
            },
            onSharedSaved: (_confirmed, acceptedDigest) => {
              write.acceptedContentDigest = acceptedDigest;
            },
            localWrite: async () => {
              if (!bridge || !canvasRef) throw new Error("Desktop bridge is unavailable");
              const result = await bridge.updateTaskPrompt(canvasRef, taskId, write.markdown, {
                baseGraphVersion: write.previousBase.graphVersion,
                basePromptHash: write.previousBase.promptHash
              });
              if (!result.ok) {
                if (
                  isCurrent() &&
                  result.diagnostics.some(
                    (diagnostic) => diagnostic.code === "graph_version_conflict"
                  )
                ) {
                  const previousConflict = draft.conflictRevision;
                  const remote = await bridge.getTaskDetail(canvasRef, taskId);
                  if (isCurrent() && previousConflict === draft.conflictRevision) {
                    setConflict(scope, draft, {
                      graphVersion: remote.graphVersion,
                      promptHash: remote.promptHash,
                      markdown: remote.promptMarkdown
                    });
                  }
                }
                throw new Error(
                  result.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
                );
              }
            }
          });
          if (!isCurrent()) return;
          if (mode === "retired") {
            draft.inFlight = undefined;
            draft.retiredRevision = draft.revision;
            draft.saveState = "idle";
            publish();
            return;
          }
          if (mode === "failed") throw new Error("Task prompt write failed");
          if (mode === "local") {
            if (!bridge || !canvasRef) throw new Error("Desktop bridge is unavailable");
            const remote = await bridge.getTaskDetail(canvasRef, taskId);
            if (!isCurrent()) return;
            if (remote.promptMarkdown !== write.markdown) {
              setConflict(scope, draft, {
                graphVersion: remote.graphVersion,
                promptHash: remote.promptHash,
                markdown: remote.promptMarkdown
              });
              throw new Error("Task prompt changed before the saved version could be confirmed");
            }
            write.observedBase = {
              graphVersion: remote.graphVersion,
              promptHash: remote.promptHash,
              markdown: remote.promptMarkdown
            };
            draft.base = write.observedBase;
          }
          write.confirmed = true;
          if (mode === "local") await refreshGraph();
          if (!isCurrent()) return;
          write.settled = true;
          completeWrite(draft, write);
          publish();
        } catch (caught) {
          if (!isCurrent()) return;
          draft.inFlight = undefined;
          const confirmed = workspaceCanvasRef.current?.enabled
            ? workspaceCanvasRef.current.projection
            : null;
          if (confirmed && !confirmed.optimisticOperationIds.length) {
            const task = confirmed.content.tasks.find((task) => task.taskId === taskId);
            if (task)
              setConflict(scope, draft, {
                graphVersion: confirmed.content.graphVersion,
                promptHash: task.promptHash,
                markdown: task.promptMarkdown,
                contentDigest: confirmed.contentDigest
              });
          }
          draft.saveState = draft.conflict || draft.revision === write.revision ? "error" : "idle";
          if (!confirmed || !draft.conflict)
            setError(caught instanceof Error ? caught.message : String(caught));
          publish();
        }
      })();
      await write.promise;
    },
    [
      promptScopeId,
      publish,
      refreshGraph,
      selectedCanvasId,
      selectedProject,
      setError,
      workspaceCanvas
    ]
  );

  const handlePromptSave = savePrompt;

  const reloadPromptConflicts = useCallback(async () => {
    const scope = scopeRef.current;
    if (!scope || (!selectedProject && !workspaceCanvasRef.current?.enabled)) return;
    const shared = Boolean(workspaceCanvasRef.current?.enabled);
    const authorityId = workspaceCanvasRef.current?.projection?.authorityId;
    const isCurrent = () =>
      scopeRef.current === scope && Boolean(workspaceCanvasRef.current?.enabled) === shared;
    const targets = Array.from(scope.tasks.values())
      .filter((draft) => draft.conflict)
      .map((draft) => ({ draft, revision: draft.revision }));
    if (targets.length === 0) return;
    try {
      for (const { draft } of targets) {
        if (draft.inFlight) await draft.inFlight.promise;
        if (!isCurrent()) return;
        if (draft.inFlight)
          throw new Error("Task prompt is still awaiting authoritative confirmation");
      }
      if (shared && !selectedProject) {
        if (!(await workspaceCanvasRef.current?.reconnect()))
          throw new Error("Shared canvas reconnect failed");
      } else await refreshGraph();
      if (!isCurrent()) return;
      const replacements: Array<{ draft: PromptDraft; revision: number; base: PromptBase }> = [];
      for (const target of targets) {
        if (scope.tasks.get(target.draft.taskId) !== target.draft) continue;
        let base: PromptBase;
        if (shared) {
          const projection = workspaceCanvasRef.current?.projection;
          if (!projection) throw new Error("Shared canvas projection is unavailable");
          if (authorityId && authorityId !== projection.authorityId) return;
          if (
            "bindingKind" in projection
              ? projection.canvasId !== scope.canvasId
              : projection.localProjectId !== selectedProject?.projectId ||
                projection.localCanvasId !== (selectedCanvasId ?? "default")
          )
            throw new Error("Shared canvas projection does not match the selected canvas");
          const task = projection.content.tasks.find((task) => task.taskId === target.draft.taskId);
          if (!task) throw new Error("Task is missing from the shared canvas projection");
          base = {
            contentDigest: projection.contentDigest,
            graphVersion: projection.content.graphVersion,
            promptHash: task.promptHash,
            markdown: task.promptMarkdown
          };
        } else {
          if (!bridge || !selectedProject) throw new Error("Desktop bridge is unavailable");
          const task = await bridge.getTaskDetail(
            desktopCanvasReference(selectedProject, selectedCanvasId),
            target.draft.taskId
          );
          base = {
            graphVersion: task.graphVersion,
            promptHash: task.promptHash,
            markdown: task.promptMarkdown
          };
        }
        if (!isCurrent()) return;
        replacements.push({ ...target, base });
      }
      for (const { draft, revision, base } of replacements) {
        if (
          scope.tasks.get(draft.taskId) !== draft ||
          draft.revision !== revision ||
          draft.inFlight
        )
          continue;
        draft.draft = base.markdown;
        draft.revision += 1;
        draft.base = base;
        draft.conflict = undefined;
        draft.saveState = "idle";
      }
      publish();
    } catch (caught) {
      if (isCurrent()) setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, [publish, refreshGraph, selectedCanvasId, selectedProject, setError]);

  const keepLocalPromptConflicts = useCallback(() => {
    for (const draft of scopeRef.current?.tasks.values() ?? []) {
      if (draft.conflict) draft.saveState = "error";
    }
    publish();
  }, [publish]);

  const applyLocalPromptConflicts = useCallback(async () => {
    const scope = scopeRef.current;
    if (!scope) return;
    for (const draft of scope.tasks.values()) {
      if (scopeRef.current !== scope) return;
      if (draft.conflict) {
        await savePrompt(draft.taskId, draft.conflict);
        if (draft.conflict || draft.saveState === "error") return;
      }
    }
  }, [savePrompt]);

  useEffect(() => {
    const scope = scopeRef.current;
    if (!scope || ((!selectedProject || !bridge) && !workspaceCanvas?.enabled)) return;
    const dirtyTaskIds = Object.keys(snapshot.promptDrafts).filter((taskId) => {
      const draft = scope.tasks.get(taskId);
      return (
        draft &&
        draft.draft !== draft.base.markdown &&
        !draft.composing &&
        !draft.conflict &&
        !draft.inFlight &&
        draft.retiredRevision !== draft.revision &&
        draft.saveState === "idle"
      );
    });
    if (dirtyTaskIds.length === 0) return;
    const timer = window.setTimeout(() => {
      if (scopeRef.current !== scope) return;
      for (const taskId of dirtyTaskIds) void handlePromptSave(taskId);
    }, 800);
    return () => window.clearTimeout(timer);
  }, [handlePromptSave, selectedProject, snapshot, workspaceCanvas?.enabled]);

  return {
    ...snapshot,
    handlePromptChange,
    handlePromptSave,
    reloadPromptConflicts,
    keepLocalPromptConflicts,
    applyLocalPromptConflicts
  };
}
