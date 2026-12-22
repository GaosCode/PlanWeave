import { useEffect, useMemo, useRef, type RefObject } from "react";
import type { DesktopAutoRunScope, DesktopGraphViewModel } from "@planweave-ai/runtime";
import { workspaceExecutionSuccessPollDelay } from "../task-workspace/workspaceExecutionPollingCadence";

import type { DesktopWorkspaceExecutionCancellationRecovery } from "../../shared/workspaceExecution";
import type { CanvasLocator } from "../../shared/canvasLocator";
import type { CaptureDesktopErrorClear } from "./useDesktopErrorState";

export function workspaceRecoveryLocator(input: {
  canvasLocator?: CanvasLocator | null;
  selectedProject: { rootPath: string } | null;
  operatorProfileId?: string | null;
  humanPrincipalId?: string | null;
  graph: DesktopGraphViewModel | null;
}) {
  return input.canvasLocator?.kind === "workspace"
    ? input.canvasLocator
    : input.canvasLocator &&
        input.selectedProject &&
        input.operatorProfileId &&
        input.humanPrincipalId &&
        input.graph
      ? {
          kind: "owner_canvas" as const,
          operatorProfileId: input.operatorProfileId,
          humanPrincipalId: input.humanPrincipalId,
          projectRoot: input.selectedProject.rootPath,
          projectId: input.graph.projectId,
          canvasId: input.canvasLocator.canvasId
        }
      : null;
}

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

export function useOwnerRecoveryContext(
  executionScopeIdentity: string,
  recoveryLocator: ReturnType<typeof workspaceRecoveryLocator>
) {
  const checks = useRef({
    owners: new Map<string, OwnerRecovery>(),
    pending: new Map<string, Promise<void>>(),
    unconfirmed: new Set<string>()
  }).current;
  const recoveryKey = JSON.stringify([executionScopeIdentity, recoveryLocator]);
  const recoveryContext = useMemo(
    () => ({ key: recoveryKey, executionScopeIdentity }),
    [recoveryKey, executionScopeIdentity]
  );
  const activeRecovery = useRef<typeof recoveryContext | null>(recoveryContext);
  activeRecovery.current = recoveryContext;
  useEffect(() => {
    activeRecovery.current = recoveryContext;
    return () => {
      if (activeRecovery.current === recoveryContext) activeRecovery.current = null;
    };
  }, [recoveryContext]);
  return {
    checks,
    recoveryKey,
    recoveryContext,
    activeRecovery
  };
}

export function useWorkspaceOwnerRecovery(
  recoveryKey: string,
  recoverCancellation: () => Promise<void>,
  owners: Map<string, OwnerRecovery>,
  resume: RefObject<(() => void) | null>,
  retained: () => boolean
) {
  const recoveryCallback = useRef({ recoverCancellation, retained });
  recoveryCallback.current = { recoverCancellation, retained };
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polls = 0;
    const poll = async () => {
      if (recoveryCallback.current.retained()) {
        resume.current = poll;
        return;
      }
      resume.current = null;
      await recoveryCallback.current.recoverCancellation().catch(() => undefined);
      if (!disposed && owners.has(recoveryKey))
        timer = setTimeout(poll, workspaceExecutionSuccessPollDelay(polls++, recoveryKey));
    };
    void poll();
    return () => {
      disposed = true;
      resume.current = null;
      clearTimeout(timer);
      clearNotice(owners.get(recoveryKey));
    };
  }, [recoveryKey, owners, resume]);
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
