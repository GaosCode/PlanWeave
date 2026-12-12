import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

type PromptScope = { scope: string };
type PromptEdit = {
  selection: PromptScope;
  baseline: string | null | undefined;
  revision: number;
  value: string;
};
type Submission = Pick<PromptEdit, "selection" | "revision" | "value"> & { write: number };

export function usePromptDraft(
  scope: string,
  markdown: string | null | undefined,
  update: ((markdown: string) => Promise<boolean>) | undefined
) {
  const selection = useMemo(() => ({ scope }), [scope]);
  const lifecycle = useRef({ selection, mounted: false, write: 0, revision: 0 });
  const [editDraft, setEditDraft] = useState<PromptEdit | null>(null);
  const [submission, setSubmitted] = useState<Submission | null>(null);
  const submitted = submission?.selection === selection ? submission : null;
  const confirmed = useMemo(
    () => (typeof markdown === "string" ? markdown.replace(/\r\n?/g, "\n") : markdown),
    [markdown]
  );
  const edited = editDraft?.selection === selection ? editDraft : null;
  const rendered = useRef({ confirmed, edited });
  const draft = edited?.value ?? markdown ?? "";
  const dirty = edited !== null && edited.value !== confirmed;
  useLayoutEffect(() => {
    lifecycle.current = { selection, mounted: true, write: 0, revision: 0 };
    setEditDraft(null);
    setSubmitted(null);
    return () => {
      lifecycle.current.mounted = false;
    };
  }, [selection]);
  useLayoutEffect(() => {
    const awaitingDifferentWrite =
      submitted !== null &&
      submitted.value !== edited?.value &&
      rendered.current.confirmed === confirmed;
    rendered.current = { confirmed, edited };
    if (edited && edited.value === confirmed && !awaitingDifferentWrite) setEditDraft(null);
  }, [edited, confirmed, submitted]);
  const edit = useCallback(
    (value: string) => {
      const session = lifecycle.current;
      if (session.selection !== selection || !session.mounted) return;
      const revision = ++session.revision;
      setEditDraft((previous) => {
        const baseline = previous?.selection === selection ? previous.baseline : confirmed;
        if (typeof baseline !== "string" ? value === "" : !submitted && value === baseline)
          return null;
        return { selection, value, baseline, revision };
      });
    },
    [confirmed, selection, submitted]
  );
  const save = useCallback(async () => {
    const session = lifecycle.current;
    if (
      !update ||
      !session.mounted ||
      session.selection !== selection ||
      rendered.current.confirmed !== confirmed ||
      rendered.current.edited !== edited ||
      (edited && edited.revision !== session.revision)
    )
      return false;
    const receipt = {
      selection,
      write: ++session.write,
      revision: session.revision,
      value: edited?.value ?? confirmed ?? ""
    };
    const current = () => session.mounted && session.write === receipt.write;
    setSubmitted(receipt);
    try {
      const accepted = await update(draft);
      if (!current()) return false;
      if (accepted)
        setEditDraft((previous) => {
          if (!previous || previous.revision === receipt.revision) return null;
          return { ...previous, baseline: receipt.value };
        });
      return accepted;
    } catch {
      return false;
    } finally {
      if (current()) setSubmitted(null);
    }
  }, [confirmed, draft, edited, selection, update]);
  return { draft, dirty, edit, save, saving: submitted !== null };
}
