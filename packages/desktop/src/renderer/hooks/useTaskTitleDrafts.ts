import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DesktopCanvasWriteReference } from "@planweave-ai/runtime";
import { bridge } from "../bridge";
import { runDurablePackageWrite } from "../collaboration/packageWriteAdapter";
import type { DesktopGraphRefreshOptions } from "./useDesktopProjectLoader";
import type { WorkspaceCanvasCommandsResult } from "./useWorkspaceCanvasCommands";

type TaskTitleDraftsArgs = {
  tasks: readonly { taskId: string; title: string }[] | null;
  canvas: DesktopCanvasWriteReference | null;
  titleScopeId: string | object | null;
  graphReadSequence: number;
  refreshGraph: (options?: DesktopGraphRefreshOptions) => Promise<void>;
  setError: (message: string | null) => void;
  workspaceCanvas?: WorkspaceCanvasCommandsResult | null;
};

type TitleSaveRequest = {
  readSequence: number | null;
  settled: boolean;
  sharedWrite?: Promise<string | undefined>;
};

type TitleEdit = {
  title: string;
  baseTitle: string;
  baseContentDigest?: string;
  previousSharedWrite?: Promise<string | undefined>;
  acknowledgedTitle?: string;
  phase: "editing" | "submitted" | "failed";
};

export function useTaskTitleDrafts({
  tasks,
  canvas,
  titleScopeId,
  graphReadSequence,
  refreshGraph,
  setError,
  workspaceCanvas
}: TaskTitleDraftsArgs) {
  const shared = workspaceCanvas?.enabled === true;
  const projection = shared ? workspaceCanvas.projection : null;
  const confirmedProjection = projection?.optimisticOperationIds.length === 0 ? projection : null;
  const [sharedReceipt, setSharedReceipt] = useState<TitleSaveRequest | null>(null);
  const titleWrites = useRef<{
    scopeId: string | object;
    edits: Map<string, TitleEdit>;
    pending: Map<string, TitleSaveRequest>;
  } | null>(null);
  const [titleDrafts, setTitleDrafts] = useState<Record<string, string>>({});
  const [titleSaveErrors, setTitleSaveErrors] = useState<Record<string, string>>({});
  useLayoutEffect(() => {
    const scope = titleWrites.current;
    if (!tasks || scope?.scopeId !== titleScopeId) {
      titleWrites.current = titleScopeId
        ? { scopeId: titleScopeId, edits: new Map(), pending: new Map() }
        : null;
      setTitleSaveErrors((current) => (Object.keys(current).length ? {} : current));
      return;
    }
    if (scope.edits.size === 0 && scope.pending.size === 0) return;
    const titles = new Map(tasks.map((task) => [task.taskId, task.title]));
    for (const taskId of scope.edits.keys()) {
      if (!titles.has(taskId)) scope.edits.delete(taskId);
    }
    const confirmedTasks = new Map<string, string>();
    for (const [taskId, request] of scope.pending) {
      const title = titles.get(taskId);
      if (title === undefined) {
        scope.pending.delete(taskId);
      } else if (
        request.readSequence !== null &&
        (shared
          ? projection &&
            projection.optimisticOperationIds.length === 0 &&
            (request === sharedReceipt || request.settled) &&
            projection.revision >= request.readSequence
          : graphReadSequence >= request.readSequence)
      ) {
        request.readSequence = null;
        if (request.settled) scope.pending.delete(taskId);
        scope.edits.delete(taskId);
        confirmedTasks.set(taskId, title);
      }
    }
    if (confirmedTasks.size > 0) {
      setTitleDrafts((current) =>
        shared
          ? Object.fromEntries(
              Object.entries(current).filter(([taskId]) => !confirmedTasks.has(taskId))
            )
          : { ...current, ...Object.fromEntries(confirmedTasks) }
      );
      setTitleSaveErrors((current) => {
        if (!Object.keys(current).some((taskId) => confirmedTasks.has(taskId))) return current;
        return Object.fromEntries(
          Object.entries(current).filter(([taskId]) => !confirmedTasks.has(taskId))
        );
      });
    }
  }, [tasks, graphReadSequence, titleScopeId, shared, projection, sharedReceipt]);

  useLayoutEffect(
    () => () => {
      titleWrites.current = null;
    },
    []
  );

  useEffect(() => {
    const scope = titleWrites.current;
    if (!tasks || !scope || scope.scopeId !== titleScopeId) {
      setTitleDrafts({});
      return;
    }

    setTitleDrafts(
      Object.fromEntries(
        tasks.flatMap((task) => {
          const edit = scope.edits.get(task.taskId);
          return edit || !shared ? [[task.taskId, edit?.title ?? task.title]] : [];
        })
      )
    );
    setTitleSaveErrors((current) => {
      const failedTasks = Object.keys(current);
      if (failedTasks.length === 0) return current;
      const taskIds = new Set(tasks.map((task) => task.taskId));
      const retainedTasks = failedTasks.filter((taskId) => taskIds.has(taskId));
      return failedTasks.length === retainedTasks.length
        ? current
        : Object.fromEntries(retainedTasks.map((taskId) => [taskId, current[taskId]]));
    });
  }, [tasks, titleScopeId, shared]);

  const handleTitleChange = useCallback(
    (taskId: string, value: string, displayedTitle: string) => {
      const scope = titleWrites.current;
      if (!scope || scope.scopeId !== titleScopeId) return;
      const savedTitle = tasks?.find((task) => task.taskId === taskId)?.title;
      if (savedTitle === undefined) return;
      const previous = scope.edits.get(taskId);
      if (value === (previous?.title ?? displayedTitle)) return;
      const baseTitle =
        previous?.phase === "failed"
          ? savedTitle
          : (previous?.acknowledgedTitle ?? previous?.baseTitle ?? displayedTitle);
      const previousSharedWrite =
        scope.pending.get(taskId)?.sharedWrite ?? previous?.previousSharedWrite;
      let baseContentDigest = previous?.baseContentDigest;
      if (!previous || previous.phase === "failed") {
        const task = confirmedProjection?.content.tasks.find((task) => task.taskId === taskId);
        baseContentDigest =
          task?.title === baseTitle ? confirmedProjection?.contentDigest : undefined;
      }
      scope.pending.delete(taskId);
      scope.edits.set(taskId, {
        title: value,
        baseTitle,
        baseContentDigest,
        previousSharedWrite: previous?.phase === "failed" ? undefined : previousSharedWrite,
        phase: "editing"
      });
      setTitleDrafts((current) => ({ ...current, [taskId]: value }));
    },
    [tasks, titleScopeId, confirmedProjection]
  );

  const handleTitleSave = useCallback(
    async (taskId: string, retryBase?: "shared" | (() => Promise<string>)) => {
      const scope = titleWrites.current;
      const edit = scope?.edits.get(taskId);
      if (
        (!canvas && !shared) ||
        !scope ||
        scope.scopeId !== titleScopeId ||
        !edit ||
        edit.phase === "submitted" ||
        (!retryBase && edit.phase !== "editing")
      )
        return;
      edit.phase = "submitted";
      const { title } = edit;
      const request: TitleSaveRequest = { readSequence: null, settled: false };
      scope.pending.set(taskId, request);
      const isCurrent = () =>
        titleWrites.current === scope && scope.pending.get(taskId) === request;
      let saved = false;
      try {
        const baseTitle = typeof retryBase === "function" ? await retryBase() : edit.baseTitle;
        let baseContentDigest =
          retryBase === "shared" ? confirmedProjection?.contentDigest : edit.baseContentDigest;
        if (edit.previousSharedWrite && !retryBase) {
          baseContentDigest = (await edit.previousSharedWrite) ?? baseContentDigest;
        }
        if (!isCurrent()) return;
        if (shared && !baseContentDigest) {
          throw new Error("This title has no confirmed Workspace content version.");
        }
        let acknowledgedDigest: string | undefined;
        const write = runDurablePackageWrite({
          workspaceCanvas,
          intent: {
            kind: "update_task_fields",
            taskId,
            fields: baseContentDigest ? { title, baseContentDigest } : { title }
          },
          onError: (message) => {
            throw new Error(message ?? "Task title write failed");
          },
          onSharedSaved: (confirmed, acceptedContentDigest) => {
            if (titleWrites.current !== scope) return;
            acknowledgedDigest = acceptedContentDigest;
            if (!isCurrent()) return;
            request.readSequence = confirmed.revision;
            edit.baseContentDigest = acceptedContentDigest;
            edit.acknowledgedTitle = confirmed.content.tasks.find(
              (task) => task.taskId === taskId
            )?.title;
            setSharedReceipt(request);
          },
          localWrite: async () => {
            if (!bridge || !canvas) throw new Error("Desktop bridge is unavailable");
            const result = await bridge.updateTaskTitle(canvas, taskId, title, { baseTitle });
            if (!result.ok) {
              throw new Error(
                result.diagnostics.map((diagnostic) => diagnostic.message).join("\n")
              );
            }
            const acknowledgedTitle = result.committed?.taskTitle;
            if (isCurrent() && acknowledgedTitle !== undefined) {
              edit.acknowledgedTitle = acknowledgedTitle;
            }
          }
        });
        if (shared)
          request.sharedWrite = write.then(
            () => acknowledgedDigest,
            () => undefined
          );
        const mode = await write;
        if (mode !== "local" || !isCurrent()) return;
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
        if (saved) {
          setError(message);
        } else {
          edit.phase = "failed";
          setTitleSaveErrors((current) => ({ ...current, [taskId]: message }));
        }
      } finally {
        request.settled = true;
        if (isCurrent() && request.readSequence === null) scope.pending.delete(taskId);
      }
    },
    [refreshGraph, canvas, setError, workspaceCanvas, titleScopeId, shared, confirmedProjection]
  );

  const retrySharedTitle = useCallback(
    (taskId: string) => handleTitleSave(taskId, "shared"),
    [handleTitleSave]
  );

  return {
    handleTitleRetry: shared ? retrySharedTitle : undefined,
    handleTitleChange,
    handleTitleSave,
    titleDrafts,
    titleSaveErrors
  };
}
