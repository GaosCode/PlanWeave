import { useCallback, useEffect, useRef, useState } from "react";
import type { DesktopPromptSaveOptions, DesktopTaskDetail } from "@planweave-ai/runtime";
import { Textarea } from "@/components/ui/textarea";

import { PromptSaveConflict } from "../components/PromptSaveConflict";
import type { createTranslator } from "../i18n";

export type SaveInspectorPrompt = (
  markdown: string,
  base: DesktopPromptSaveOptions
) => Promise<{ saved: boolean; current?: DesktopTaskDetail }>;

type PromptDraft = {
  markdown: string;
  base: DesktopTaskDetail;
};

export function TaskInspectorPrompt({
  t,
  save,
  task
}: {
  t: ReturnType<typeof createTranslator>;
  save: SaveInspectorPrompt;
  task: DesktopTaskDetail;
}) {
  const [draft, setDraft] = useState<PromptDraft | null>(null);
  const [failure, setFailure] = useState<{ current?: DesktopTaskDetail } | null>(null);
  const attempted = useRef<PromptDraft | null>(null);
  const writing = useRef(false);
  const submit = useCallback(
    async (confirm = false) => {
      if (!draft || writing.current || (!confirm && (failure || attempted.current === draft)))
        return;
      attempted.current = draft;
      writing.current = true;
      try {
        const base = (confirm && failure?.current) || draft.base;
        const result = await save(draft.markdown, {
          baseGraphVersion: base.graphVersion,
          basePromptHash: base.promptHash
        });
        if (!result.saved || !result.current) {
          setFailure({ current: result.current });
          return;
        }
        setFailure(null);
        const saved = result.current;
        setDraft((current) => (!current || current === draft ? null : { ...current, base: saved }));
      } finally {
        writing.current = false;
      }
    },
    [draft, failure, save]
  );

  useEffect(() => {
    if (!draft || failure || attempted.current === draft) return;
    const timer = window.setTimeout(() => void submit(), 700);
    return () => window.clearTimeout(timer);
  }, [draft, failure, submit]);

  return (
    <>
      <Textarea
        aria-label={t("taskPrompt")}
        className="min-h-56 resize-y"
        value={draft?.markdown ?? task.promptMarkdown}
        onBlur={() => void submit()}
        onChange={(event) => {
          const markdown = event.target.value;
          setDraft((current) => {
            const base = current?.base ?? task;
            return !failure && !writing.current && markdown === task.promptMarkdown
              ? null
              : { markdown, base };
          });
        }}
      />
      {failure && (
        <PromptSaveConflict
          remote={failure.current?.promptMarkdown}
          notSaved={t("taskPromptNotSaved")}
          currentPrompt={t("currentSavedPrompt")}
          savePrompt={t("savePrompt")}
          onConfirm={() => void submit(true)}
        />
      )}
    </>
  );
}
