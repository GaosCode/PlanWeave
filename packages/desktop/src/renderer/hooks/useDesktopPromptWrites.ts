import { useCallback, useRef, type MutableRefObject } from "react";
import type { DesktopProjectSummary, ProjectPromptPolicy } from "@planweave-ai/runtime";
import { compareProjectInstances, projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import { DesktopCommandError } from "../../shared/desktopCommandFailure";
import { bridge, desktopCanvasReference } from "../bridge";
import {
  captureDesktopErrorPublisher,
  type CaptureDesktopErrorClear
} from "./useDesktopErrorState";
import type { DesktopSelection } from "./desktopSelection";
import type { useDesktopProjectSnapshot } from "./useDesktopProjectSnapshot";

function samePolicyOwner(left: DesktopSelection, right: DesktopSelection) {
  if (left === right) return true;
  if (left.home !== right.home || !left.project || !right.project) return false;
  const relation = compareProjectInstances(left.project, right.project);
  return relation === "same" || relation === "moved";
}

type PolicyWriteBatch = {
  latest: {
    selection: DesktopSelection;
    status: "writing" | "stored" | "failed";
    publish: ReturnType<CaptureDesktopErrorClear> | undefined;
  };
  active: number;
  needsRead: boolean;
};

function isOwnerConflict(error: unknown) {
  return error instanceof DesktopCommandError && error.code === "project_prompt_owner_changed";
}

function message(caught: unknown) {
  return caught instanceof Error ? caught.message : String(caught);
}

export function useDesktopPromptWrites({
  beginProjectRequest,
  captureProjectSelection,
  selectedProject,
  selectedCanvasId,
  setProjectPromptMarkdown,
  setProjectPromptPolicy,
  promptPublication,
  captureErrorClear,
  setError
}: {
  beginProjectRequest: ReturnType<typeof useDesktopProjectSnapshot>["beginProjectRequest"];
  captureProjectSelection: ReturnType<typeof useDesktopProjectSnapshot>["captureProjectSelection"];
  selectedProject: DesktopProjectSummary | null;
  selectedCanvasId: string | null;
  setProjectPromptMarkdown: (markdown: string | null) => void;
  setProjectPromptPolicy: (policy: ProjectPromptPolicy | null) => void;
  promptPublication: MutableRefObject<number>;
  captureErrorClear?: CaptureDesktopErrorClear;
  setError: (message: string) => void;
}) {
  const markdownWrite = useRef(0);
  const policyDiagnostic = useRef<{ selection: DesktopSelection; clear: () => void } | null>(null);
  const policyWrites = useRef(new Set<PolicyWriteBatch>());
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
      const write: PolicyWriteBatch["latest"] = {
        selection: captureProjectSelection().selection,
        status: "writing",
        publish: captureErrorClear?.("foreground")
      };
      const pending = policyWrites.current;
      const batch = Array.from(pending).find((item) =>
        samePolicyOwner(item.latest.selection, write.selection)
      ) ?? {
        latest: write,
        active: 0,
        needsRead: false
      };
      batch.latest = write;
      batch.active++;
      pending.add(batch);
      try {
        try {
          await bridge.updateProjectPromptPolicy(
            selectedProject.rootPath,
            patch,
            projectInstanceIdentity(selectedProject)
          );
          write.status = "stored";
          batch.needsRead = true;
        } catch (caught) {
          if (batch.latest !== write) return;
          write.status = "failed";
          if (request.isSelectionCurrent()) {
            const publish = () => setError(message(caught));
            if (write.publish) write.publish(publish);
            else publish();
          }
        }
        if (!batch.needsRead || batch.latest.status === "writing") return;
        const { selection } = captureProjectSelection();
        const owner = selection.project;
        if (!owner || !samePolicyOwner(write.selection, selection)) return;
        const sameSelection = selection === batch.latest.selection;
        const publishConfirmation = sameSelection
          ? batch.latest.publish
          : captureErrorClear?.("backgroundIfClear");
        const confirmation = beginProjectRequest(
          { projectRoot: owner.rootPath, canvasId: selection.canvasId },
          "promptPolicy"
        );
        try {
          const policy = await bridge.readProjectPromptPolicy(
            owner.rootPath,
            projectInstanceIdentity(owner)
          );
          if (confirmation.isCurrent()) {
            batch.needsRead = false;
            setProjectPromptPolicy(policy);
            const diagnostic = policyDiagnostic.current;
            if (diagnostic && samePolicyOwner(diagnostic.selection, selection)) {
              diagnostic.clear();
              policyDiagnostic.current = null;
            }
          }
        } catch (caught) {
          if (!confirmation.isCurrent() || (sameSelection && batch.latest.status === "failed"))
            return;
          const publish = () => setError(message(caught));
          if (!publishConfirmation) return publish();
          publishConfirmation(publish, (replace) => {
            policyDiagnostic.current = { selection, clear: () => replace(null) };
          });
        }
      } finally {
        if (--batch.active === 0) pending.delete(batch);
      }
    },
    [
      captureErrorClear,
      beginProjectRequest,
      captureProjectSelection,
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
      const write = ++markdownWrite.current;
      const publication = promptPublication.current;
      const reportError = captureDesktopErrorPublisher(captureErrorClear, setError, "foreground");
      const current = () => request.isSelectionCurrent() && markdownWrite.current === write;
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
