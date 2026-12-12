import { useState, useCallback, type MutableRefObject } from "react";
import { projectInstanceIdentity } from "@planweave-ai/runtime/browser";
import type { DesktopProjectSummary } from "@planweave-ai/runtime";
import { bridge } from "../bridge";
import { DesktopCommandError } from "../../shared/desktopCommandFailure";
import type { useDesktopProjectSnapshot } from "./useDesktopProjectSnapshot";

type PromptWatch = {
  isCurrent: () => boolean;
  isActive: () => boolean;
  promptNeedsConfirmation: boolean;
};

export function useDesktopPromptReads(
  packageWatch: MutableRefObject<PromptWatch | null>,
  setProjectPromptMarkdown: ReturnType<typeof useDesktopProjectSnapshot>["publishProjectPrompt"]
) {
  const [promptRead, setPromptRead] = useState<{ isCurrent: () => boolean } | null>(null);
  const beginPromptRead = useCallback((isCurrent: () => boolean) => {
    if (!isCurrent()) return () => undefined;
    const owner = { isCurrent };
    setPromptRead(owner);
    return () => setPromptRead((active) => (active === owner ? null : active));
  }, []);
  const [verifiedPromptWatch, setVerifiedPromptWatch] = useState<PromptWatch | null>(null);
  const confirmWatchedPrompt = useCallback(
    (watch: PromptWatch | null, markdown: string | null) => {
      if (watch?.isActive() && watch === packageWatch.current && watch.isCurrent()) {
        watch.promptNeedsConfirmation = markdown === null;
        setVerifiedPromptWatch(markdown === null ? null : watch);
      }
    },
    [packageWatch]
  );
  const readPrompt = useCallback(
    async (
      project: DesktopProjectSummary,
      watch: PromptWatch | null,
      current: () => boolean,
      onError: (message: string) => void
    ) => {
      if (!bridge || !current()) return;
      try {
        const markdown = await bridge.readProjectPrompt(
          project.rootPath,
          projectInstanceIdentity(project)
        );
        if (current()) {
          setProjectPromptMarkdown(markdown);
          confirmWatchedPrompt(watch, markdown);
        }
      } catch (caught) {
        if (current()) {
          const missing =
            caught instanceof DesktopCommandError &&
            caught.kind === "project_prompt_missing" &&
            caught.code === "ENOENT";
          setProjectPromptMarkdown(null, missing);
          confirmWatchedPrompt(watch, null);
          onError(caught instanceof Error ? caught.message : String(caught));
        }
      }
    },
    [confirmWatchedPrompt, setProjectPromptMarkdown]
  );

  return {
    beginPromptRead,
    readPrompt,
    confirmWatchedPrompt,
    setVerifiedPromptWatch,
    promptReadPending: Boolean(promptRead?.isCurrent()),
    promptIsWatched: Boolean(
      verifiedPromptWatch?.isCurrent() && verifiedPromptWatch === packageWatch.current
    )
  };
}
