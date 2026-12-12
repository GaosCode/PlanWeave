import { useCallback, useRef, type MutableRefObject } from "react";
import type { DesktopProjectSummary, ProjectPromptPolicy } from "@planweave-ai/runtime";
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { DesktopCommandError } from "../../shared/desktopCommandFailure";
import { bridge, desktopCanvasReference } from "../bridge";
import {
  captureDesktopErrorPublisher,
  type CaptureDesktopErrorClear
} from "./useDesktopErrorState";
import type { useDesktopProjectSnapshot } from "./useDesktopProjectSnapshot";

function isOwnerConflict(error: unknown) {
  return error instanceof DesktopCommandError && error.code === "project_prompt_owner_changed";
}

function message(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught);
}

export function useDesktopPromptWrites({
  beginProjectRequest,
  selectedProject,
  selectedCanvasId,
  setProjectPromptMarkdown,
  setProjectPromptPolicy,
  promptPublication,
  captureErrorClear,
  setError
}: {
  beginProjectRequest: ReturnType<typeof useDesktopProjectSnapshot>["beginProjectRequest"];
  selectedProject: DesktopProjectSummary | null;
  selectedCanvasId: string | null;
  setProjectPromptMarkdown: (markdown: string | null) => void;
  setProjectPromptPolicy: (policy: ProjectPromptPolicy | null) => void;
  promptPublication: MutableRefObject<number>;
  captureErrorClear?: CaptureDesktopErrorClear;
  setError: (message: string) => void;
}) {
  const promptWrites = useRef({ markdown: 0, policy: 0 });
  const latestPromptWrite = useRef<{ isCurrent: () => boolean; stored: Promise<boolean> } | null>(
    null
  );
  const updateProjectPromptPolicy = useCallback(
    async (patch: Partial<ProjectPromptPolicy>) => {
      if (!bridge || !selectedProject) {
        return;
      }
      const canvas = desktopCanvasReference(selectedProject, selectedCanvasId);
      const request = beginProjectRequest(canvas, "promptPolicy");
      if (!request.isSelectionCurrent()) return;
      const reportError = captureDesktopErrorPublisher(captureErrorClear, setError, "foreground");
      const write = ++promptWrites.current.policy;
      const current = () => request.isSelectionCurrent() && promptWrites.current.policy === write;
      const identity = projectInstanceIdentity(selectedProject);
      let confirmation: typeof request | undefined;
      try {
        await bridge.updateProjectPromptPolicy(selectedProject.rootPath, patch, identity);
        if (!current()) return;
        confirmation = beginProjectRequest(canvas, "promptPolicy");
        const policy = await bridge.readProjectPromptPolicy(selectedProject.rootPath, identity);
        if (confirmation.isCurrent()) setProjectPromptPolicy(policy);
      } catch (caught) {
        if (current() && (!confirmation || confirmation.isCurrent())) reportError(message(caught));
      }
    },
    [
      captureErrorClear,
      beginProjectRequest,
      selectedCanvasId,
      selectedProject,
      setError,
      setProjectPromptPolicy
    ]
  );

  const updateProjectPrompt = useCallback(
    async (markdown: string): Promise<boolean> => {
      if (!bridge || !selectedProject) return false;
      const request = beginProjectRequest(
        desktopCanvasReference(selectedProject, selectedCanvasId),
        "prompt"
      );
      if (!request.isSelectionCurrent()) return false;
      const write = ++promptWrites.current.markdown;
      const publication = promptPublication.current;
      const reportError = captureDesktopErrorPublisher(captureErrorClear, setError, "foreground");
      const current = () => request.isSelectionCurrent() && promptWrites.current.markdown === write;
      try {
        const result = bridge.updateProjectPrompt(
          selectedProject.rootPath,
          markdown,
          projectInstanceIdentity(selectedProject)
        );
        latestPromptWrite.current = {
          isCurrent: request.isCurrent,
          stored: result.then(
            () => true,
            () => false
          )
        };
        const updated = await result;
        if (!current()) return false;
        if (promptPublication.current === publication) setProjectPromptMarkdown(updated);
        return true;
      } catch (caught) {
        const conflict = isOwnerConflict(caught);
        if (current() && (conflict || promptPublication.current === publication)) {
          if (conflict) setError(message(caught));
          else reportError(message(caught));
          throw caught;
        }
      }
      return false;
    },
    [
      beginProjectRequest,
      captureErrorClear,
      promptPublication,
      selectedCanvasId,
      selectedProject,
      setError,
      setProjectPromptMarkdown
    ]
  );

  return { latestPromptWrite, updateProjectPrompt, updateProjectPromptPolicy };
}
