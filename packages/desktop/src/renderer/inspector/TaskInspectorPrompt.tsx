import { useCallback, useEffect, useRef, useState } from "react";
import type { DesktopPromptSaveOptions, DesktopTaskDetail } from "@planweave-ai/runtime";
import { Textarea } from "@/components/ui/textarea";

export type SaveInspectorPrompt = (
  markdown: string,
  base: DesktopPromptSaveOptions
) => Promise<DesktopTaskDetail | undefined>;

type PromptDraft = {
  markdown: string;
  base: DesktopTaskDetail;
};

export function TaskInspectorPrompt({
  label,
  save,
  task
}: {
  label: string;
  save: SaveInspectorPrompt;
  task: DesktopTaskDetail;
}) {
  const [draft, setDraft] = useState<PromptDraft | null>(null);
  const attempted = useRef<PromptDraft | null>(null);
  const writing = useRef(false);
  const submit = useCallback(async () => {
    if (!draft || writing.current || attempted.current === draft) return;
    attempted.current = draft;
    writing.current = true;
    try {
      const result = await save(draft.markdown, {
        baseGraphVersion: draft.base.graphVersion,
        basePromptHash: draft.base.promptHash
      });
      setDraft((current) => {
        if (!current) return null;
        if (current === draft) return result ? null : current;
        const base = result?.promptMarkdown === draft.markdown ? result : current.base;
        return { ...current, base };
      });
    } finally {
      writing.current = false;
    }
  }, [draft, save]);

  useEffect(() => {
    if (!draft || attempted.current === draft) return;
    const timer = window.setTimeout(() => void submit(), 700);
    return () => window.clearTimeout(timer);
  }, [draft, submit]);

  return (
    <Textarea
      aria-label={label}
      className="min-h-56 resize-y"
      value={draft?.markdown ?? task.promptMarkdown}
      onBlur={() => void submit()}
      onChange={(event) => {
        const markdown = event.target.value;
        setDraft((current) => {
          const base = current?.base ?? task;
          return !writing.current && markdown === task.promptMarkdown ? null : { markdown, base };
        });
      }}
    />
  );
}
