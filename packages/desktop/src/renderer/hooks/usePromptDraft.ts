import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";

/** A confirmed prompt can advance without replacing an edited draft. */
export function usePromptDraft(
  scope: string,
  markdown: string | null | undefined,
  update: ((markdown: string) => Promise<boolean>) | undefined,
  setError: (message: string | null) => void
) {
  const selection = useMemo(() => ({ scope }), [scope]);
  const lifecycle = useRef({ selection, mounted: false, generation: 0, write: 0, revision: 0 });
  const [editDraft, setEditDraft] = useState<{
    selection: typeof selection;
    value: string;
    startedFromPlaceholder: boolean;
  } | null>(null);
  const [submission, setSubmitted] = useState<{
    selection: typeof selection;
    value: string;
  } | null>(null);
  const submitted = submission?.selection === selection ? submission.value : null;
  const confirmed = useMemo(
    () => (typeof markdown === "string" ? markdown.replace(/\r\n?/g, "\n") : markdown),
    [markdown]
  );
  const lastConfirmed = useRef(confirmed);
  const edited = editDraft?.selection === selection ? editDraft.value : null;
  const draft = edited ?? markdown ?? "";
  const dirty = edited !== null && edited !== confirmed;
  useLayoutEffect(() => {
    lifecycle.current.selection = selection;
    lifecycle.current.mounted = true;
    lifecycle.current.generation += 1;
    lifecycle.current.revision = 0;
    setEditDraft(null);
    setSubmitted(null);
    return () => {
      lifecycle.current.mounted = false;
      lifecycle.current.generation += 1;
    };
  }, [selection]);
  useLayoutEffect(() => {
    const awaitingDifferentWrite =
      submitted !== null && submitted !== edited && lastConfirmed.current === confirmed;
    lastConfirmed.current = confirmed;
    if (edited !== null && edited === confirmed && !awaitingDifferentWrite) setEditDraft(null);
  }, [edited, confirmed, submitted]);
  const edit = useCallback(
    (value: string) => {
      if (lifecycle.current.selection !== selection || !lifecycle.current.mounted) return;
      lifecycle.current.revision += 1;
      setEditDraft((previous) => {
        const startedFromPlaceholder = previous?.startedFromPlaceholder ?? confirmed === undefined;
        if (startedFromPlaceholder && value === "") return null;
        return { selection, value, startedFromPlaceholder };
      });
    },
    [confirmed, selection]
  );
  const save = useCallback(async () => {
    if (!update || !lifecycle.current.mounted || lifecycle.current.selection !== selection) return;
    const generation = lifecycle.current.generation;
    const write = ++lifecycle.current.write;
    const revision = lifecycle.current.revision;
    const current = () =>
      lifecycle.current.mounted &&
      lifecycle.current.selection === selection &&
      lifecycle.current.generation === generation &&
      lifecycle.current.write === write;
    setSubmitted({ selection, value: edited ?? confirmed ?? "" });
    try {
      const accepted = await update(draft);
      if (accepted && current() && lifecycle.current.revision === revision) setEditDraft(null);
    } catch (caught) {
      if (current()) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (current()) setSubmitted(null);
    }
  }, [confirmed, draft, edited, selection, setError, update]);
  return { draft, dirty, edit, save, saving: submitted !== null };
}
