import type { DesktopCanvasWriteReference } from "@planweave-ai/runtime";
import { useLayoutEffect, useRef, useState } from "react";
import type { TaskWorkspaceSelectedRun } from "../contracts";

type Action = "retry" | "recoverAcpSession";

export function useTaskWorkspaceRunAction(
  selected: TaskWorkspaceSelectedRun | null,
  canvas: DesktopCanvasWriteReference | null,
  refresh: () => void
) {
  const run = selected?.item.run;
  const owner = JSON.stringify([
    canvas,
    run?.metadata.projectRoot,
    run?.runIdentity,
    run?.record.recordId
  ]);
  const status = selected?.block.status;
  const capabilities = run?.capabilities;
  const current = useRef<{
    owner: string;
    action: Action;
    identity: string;
    status: typeof status;
  } | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);

  useLayoutEffect(
    () => () => {
      current.current = null;
    },
    []
  );
  useLayoutEffect(() => {
    const request = current.current;
    if (!request) return;
    const identity = capabilities?.[request.action].identity;
    if (request.owner === owner) {
      if (request.status === status && request.identity === JSON.stringify(identity)) return;
      if (request.status === "blocked" && status === "ready" && identity === null) {
        request.status = status;
        request.identity = JSON.stringify(identity);
        return;
      }
    }
    current.current = null;
    setPending(null);
    setError(null);
  }, [owner, status, capabilities]);

  async function start(action: Action, execute: () => Promise<unknown>) {
    const capability = capabilities?.[action];
    if (!capability?.available || !capability.identity || pending === action) return;
    const request = { owner, action, status, identity: JSON.stringify(capability.identity) };
    current.current = request;
    setPending(action);
    setError(null);
    try {
      await execute();
      if (current.current === request) refresh();
    } catch (cause) {
      if (current.current === request)
        setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (current.current === request) setPending(null);
    }
  }
  return { start, pending, error };
}

export type TaskWorkspaceRunAction = ReturnType<typeof useTaskWorkspaceRunAction>;
