import type {
  DesktopWorkspaceExecutionStartInput,
  DesktopWorkspaceExecutionResponse,
  DesktopWorkspaceExecutionCancellationRecovery
} from "../../shared/workspaceExecution";
import { desktopWorkspaceExecutionStartInputSchema } from "../../shared/workspaceExecution";

export type EndpointScopeCancellationState = {
  scopeIdentity: string;
  phase: "recovering" | "cancelling" | "failed";
  sessions: {
    blockRef: string;
    sessionId: string;
    status: "pending" | "in_flight" | "failed";
    error: string | null;
  }[];
};

export type WorkspaceScopeSession = {
  input: DesktopWorkspaceExecutionStartInput;
  sessionId: string;
  handle: DesktopWorkspaceExecutionResponse["handle"];
  actionId: string | null;
  reason: string;
  error: string | null;
};

export type WorkspaceScopeStart = {
  input: DesktopWorkspaceExecutionStartInput;
  startRequestId: string;
  actionId: string | null;
  reason: string;
  error: string | null;
};

export type ActiveEndpointScopeRun = {
  scopeIdentity: string;
  lifecycle?: WorkspaceAgentEndpointScopeLifecycle;
  settled: boolean;
  failed: boolean;
  cancellationRequests: Map<string, Promise<void>>;
  controller: AbortController;
  pendingWorkspaceStarts: Set<Promise<void>>;
  workspaceStarts: Map<string, WorkspaceScopeStart>;
  workspaceSessions: Map<string, WorkspaceScopeSession>;
};

export type WorkspaceAgentEndpointScopeLifecycle = {
  onStarted: () => boolean;
  onCompleted: () => void;
  onFailed: (message: string) => void;
  onCancelled?: () => void;
  onCancellationChanged?: (state: EndpointScopeCancellationState) => void;
};

export function projectScopeCancellation(
  run: ActiveEndpointScopeRun
): EndpointScopeCancellationState {
  const cancellationRow = (
    blockRef: string,
    sessionId: string,
    error: string | null
  ): EndpointScopeCancellationState["sessions"][number] => ({
    blockRef,
    sessionId,
    status: run.cancellationRequests.has(sessionId) ? "in_flight" : error ? "failed" : "pending",
    error
  });
  const sessions = [
    ...Array.from(run.workspaceSessions, ([blockRef, session]) =>
      cancellationRow(blockRef, session.sessionId, session.error)
    ),
    ...Array.from(run.workspaceStarts.values(), (start) =>
      cancellationRow(start.input.blockRef, start.startRequestId, start.error)
    )
  ];
  return {
    scopeIdentity: run.scopeIdentity,
    phase: sessions.some((session) => session.status === "failed") ? "failed" : "cancelling",
    sessions
  };
}

export function restoreWorkspaceScopeCancellation(input: {
  recovered: DesktopWorkspaceExecutionCancellationRecovery;
  locator: DesktopWorkspaceExecutionStartInput["locator"];
  scopeIdentity: string;
}): ActiveEndpointScopeRun | null {
  if (!input.recovered.sessions.length && !input.recovered.starts.length) return null;
  const controller = new AbortController();
  controller.abort();
  return {
    scopeIdentity: input.scopeIdentity,
    controller,
    settled: true,
    failed: false,
    cancellationRequests: new Map(),
    pendingWorkspaceStarts: new Set(),
    workspaceStarts: new Map(
      input.recovered.starts.map((start) => [
        start.startRequestId,
        {
          ...start,
          error: "workspace_execution_cancel_unconfirmed"
        }
      ])
    ),
    workspaceSessions: new Map(
      input.recovered.sessions.map(({ sessionId, blockRef, intent }) => [
        blockRef,
        {
          sessionId,
          handle: intent.expectedRemoteHandle,
          actionId: intent.actionId,
          reason: intent.reason,
          error: "workspace_execution_cancel_unconfirmed",
          input: desktopWorkspaceExecutionStartInputSchema.parse({
            locator: input.locator,
            blockRef,
            agentEndpointId: intent.expectedRemoteHandle.agentEndpointId,
            effectiveExecutor: intent.effectiveExecutor
          })
        }
      ])
    )
  };
}
