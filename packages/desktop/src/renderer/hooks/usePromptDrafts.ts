import { useMemo } from "react";
import type { DesktopGraphViewModel, DesktopProjectSummary } from "@planweave-ai/runtime";
import { desktopCanvasReference } from "../bridge";
import { useTaskTitleDrafts } from "./useTaskTitleDrafts";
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
  const prompts = useTaskPromptDrafts({
    graph,
    refreshGraph,
    selectedCanvasId,
    selectedProject,
    setError,
    workspaceCanvas
  });

  const canvas = useMemo(
    () => (selectedProject ? desktopCanvasReference(selectedProject, selectedCanvasId) : null),
    [selectedProject, selectedCanvasId]
  );
  const titles = useTaskTitleDrafts({
    tasks: graph?.tasks ?? null,
    canvas,
    titleScopeId,
    graphReadSequence,
    refreshGraph,
    setError,
    workspaceCanvas
  });
  return { ...prompts, ...titles };
}
