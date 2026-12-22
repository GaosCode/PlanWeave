import { useEffect, useRef, type RefObject } from "react";
import type { DesktopAutoRunScope, DesktopGraphViewModel } from "@planweave-ai/runtime";
import { workspaceExecutionSuccessPollDelay } from "../task-workspace/workspaceExecutionPollingCadence";

import type { DesktopWorkspaceExecutionCancellationRecovery } from "../../shared/workspaceExecution";
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";

export type OwnerRecoveryErrors = {
  setError: (message: string | null) => void;
  captureErrorClear?: CaptureDesktopErrorClear;
};

export type OwnerRecovery = {
  retries: NonNullable<DesktopWorkspaceExecutionCancellationRecovery["pendingOwnerRetries"]>;
  replace?: (message: string | null) => void;
};

export function rememberOwnerRecovery(
  pending: Map<string, OwnerRecovery>,
  key: string,
  recovered: DesktopWorkspaceExecutionCancellationRecovery,
  errors?: OwnerRecoveryErrors
) {
  const previous = pending.get(key);
  const retries = recovered.pendingOwnerRetries;
  if (!retries?.length) {
    previous?.replace?.(null);
    pending.delete(key);
    return;
  }
  const current: OwnerRecovery = { retries, replace: previous?.replace };
  pending.set(key, current);
  const failed = retries.find((item) => item.error);
  const prior = previous?.retries.find((item) => item.error);
  if (!failed || !errors) {
    current.replace?.(null);
    current.replace = undefined;
    return;
  }
  if (failed.blockRef === prior?.blockRef && failed.error === prior.error) return;
  const message = `owner_recovery_pending:${failed.error}:${failed.blockRef}`;
  if (current.replace) return current.replace(message);
  if (!errors.captureErrorClear) return errors.setError(message);
  errors.captureErrorClear("backgroundIfClear")(
    () => errors.setError(message),
    (replace) => {
      current.replace = replace;
    }
  );
}

export function useWorkspaceOwnerRecovery(
  executionScopeIdentity: string,
  recoveryLocatorKey: string | null,
  recoverCancellation: () => Promise<void>,
  pendingOwnerRefs: RefObject<Map<string, OwnerRecovery>>
) {
  const recoveryCallback = useRef(recoverCancellation);
  recoveryCallback.current = recoverCancellation;
  useEffect(() => {
    if (recoveryLocatorKey === null) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polls = 0;
    const poll = async () => {
      await recoveryCallback.current().catch(() => undefined);
      if (!disposed && pendingOwnerRefs.current.has(executionScopeIdentity))
        timer = setTimeout(
          poll,
          workspaceExecutionSuccessPollDelay(polls++, executionScopeIdentity)
        );
    };
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [executionScopeIdentity, recoveryLocatorKey, pendingOwnerRefs]);
}
export function recoveringOwnerInScope(
  refs: OwnerRecovery | undefined,
  scope: DesktopAutoRunScope,
  graph: DesktopGraphViewModel
) {
  return refs?.retries.some(
    ({ blockRef: ref }) =>
      scope.kind === "project" ||
      (scope.kind === "block"
        ? scope.blockRef === ref
        : graph.tasks.some(
            (task) => task.taskId === scope.taskId && task.blocks.some((block) => block.ref === ref)
          ))
  );
}
