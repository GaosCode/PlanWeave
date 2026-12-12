import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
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
  const localTitleScope =
    graph && selectedProject
      ? JSON.stringify([projectInstanceIdentity(selectedProject), selectedCanvasId])
      : null;
  const sharedAuthority = workspaceCanvas?.sessionAuthority;
  const replicaAuthority = workspaceCanvas?.projection?.authorityId;
  const sharedTitleScope = useMemo(
    () => (sharedAuthority && replicaAuthority ? { sharedAuthority, replicaAuthority } : null),
    [sharedAuthority, replicaAuthority]
  );
  const prompts = useTaskPromptDrafts({
    graph,
    refreshGraph,
    selectedCanvasId,
    selectedProject,
    setError,
    workspaceCanvas,
    promptScopeId: workspaceCanvas?.enabled ? sharedTitleScope : localTitleScope
  });

  const canvas = useMemo(
    () => (selectedProject ? desktopCanvasReference(selectedProject, selectedCanvasId) : null),
    [selectedProject, selectedCanvasId]
  );
  const titles = useTaskTitleDrafts({
    tasks: graph?.tasks ?? null,
    canvas,
    titleScopeId: workspaceCanvas?.enabled ? sharedTitleScope : localTitleScope,
    graphReadSequence,
    refreshGraph,
    setError,
    workspaceCanvas
  });
  return { ...prompts, ...titles };
}
