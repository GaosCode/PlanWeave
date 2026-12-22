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
  notice?: { blockRef: string; message: string; replace?: (message: string | null) => void };
};

function clearNotice(owner?: OwnerRecovery) {
  if (!owner?.notice) return;
  owner.notice.replace?.(null);
  delete owner.notice;
}

export function rememberOwnerRecovery(
  pending: Map<string, OwnerRecovery>,
  key: string,
  recovered: DesktopWorkspaceExecutionCancellationRecovery,
  errors?: OwnerRecoveryErrors
) {
  const previous = pending.get(key);
  const retries = recovered.pendingOwnerRetries;
  if (!retries?.length) {
    clearNotice(previous);
    pending.delete(key);
    return;
  }
  const current: OwnerRecovery = { retries, notice: previous?.notice };
  pending.set(key, current);
  const failed =
    retries.find((item) => item.blockRef === current.notice?.blockRef && item.error) ??
    retries.find((item) => item.error);
  if (!failed || !errors) return clearNotice(current);
  publishNotice(current, failed, errors, false);
}

function publishNotice(
  current: OwnerRecovery,
  failed: OwnerRecovery["retries"][number],
  errors: OwnerRecoveryErrors,
  onLaunch: boolean
) {
  const message = `owner_recovery_pending:${failed.error}:${failed.blockRef}`;
  const notice = { blockRef: failed.blockRef, message };
  if (!onLaunch || !errors.captureErrorClear) {
    if (current.notice?.message === message) return;
    if (current.notice?.replace) {
      const { replace } = current.notice;
      current.notice = { ...notice, replace };
      return replace(message);
    }
  }
  if (!errors.captureErrorClear) {
    current.notice = notice;
    return errors.setError(message);
  }
  errors.captureErrorClear("backgroundIfClear")(
    () => errors.setError(message),
    (replace) => {
      current.notice = { ...notice, replace };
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
      clearNotice(pendingOwnerRefs.current.get(executionScopeIdentity));
    };
  }, [executionScopeIdentity, recoveryLocatorKey, pendingOwnerRefs]);
}
export function blockPendingOwnerLaunch(
  refs: OwnerRecovery | undefined,
  scope: DesktopAutoRunScope,
  graph: DesktopGraphViewModel,
  errors: OwnerRecoveryErrors
) {
  if (!refs) return false;
  const matches = refs.retries.filter(
    ({ blockRef: ref }) =>
      scope.kind === "project" ||
      (scope.kind === "block"
        ? scope.blockRef === ref
        : graph.tasks.some(
            (task) => task.taskId === scope.taskId && task.blocks.some((block) => block.ref === ref)
          ))
  );
  if (!matches.length) return false;
  const failed = matches.find((item) => item.error);
  if (failed) publishNotice(refs, failed, errors, true);
  else errors.setError("agent_endpoint_scope_run_already_active");
  return true;
}
