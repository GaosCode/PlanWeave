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
  const [edited, setEdited] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const lastConfirmed = useRef(markdown);
  const draft = edited ?? markdown ?? "";
  const dirty = edited !== null && edited !== markdown;
  useLayoutEffect(() => {
    lifecycle.current.selection = selection;
    lifecycle.current.mounted = true;
    lifecycle.current.generation += 1;
    lifecycle.current.revision = 0;
    setEdited(null);
    setSubmitted(null);
    return () => {
      lifecycle.current.mounted = false;
      lifecycle.current.generation += 1;
    };
  }, [selection]);
  useLayoutEffect(() => {
    const awaitingDifferentWrite =
      submitted !== null && submitted !== edited && lastConfirmed.current === markdown;
    lastConfirmed.current = markdown;
    if (edited !== null && edited === markdown && !awaitingDifferentWrite) setEdited(null);
  }, [edited, markdown, submitted]);
  const edit = useCallback((value: string) => {
    lifecycle.current.revision += 1;
    setEdited(value);
  }, []);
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
    setSubmitted(draft);
    try {
      const accepted = await update(draft);
      if (accepted && current() && lifecycle.current.revision === revision) setEdited(null);
    } catch (caught) {
      if (current()) setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (current()) setSubmitted(null);
    }
  }, [draft, selection, setError, update]);
  return { draft, dirty, edit, save, saving: submitted !== null };
}
