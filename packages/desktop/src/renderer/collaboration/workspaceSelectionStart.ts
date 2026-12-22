import type { AutoRunRetry, DesktopProjectSummary } from "@planweave-ai/runtime";
import type { CanvasLocator } from "../../shared/canvasLocator";
import {
  remoteRetryStartId,
  type DesktopWorkspaceExecutionStartInput
} from "../../shared/workspaceExecution";
import type { AgentEndpointBlockSelection } from "./agentEndpointRunPlan";

export function workspaceSelectionStart(
  selection: AgentEndpointBlockSelection,
  input: {
    canvasLocator: CanvasLocator;
    selectedProject: DesktopProjectSummary | null;
    graphProjectId: string;
    operatorProfileId?: string | null;
    humanPrincipalId?: string | null;
  },
  authorization?: AutoRunRetry
): DesktopWorkspaceExecutionStartInput {
  const endpointId = selection.endpoint.remoteEndpointId;
  const agentId = selection.endpoint.agentId;
  if (!endpointId || !agentId) {
    throw new Error(`agent_endpoint_selection_missing:${selection.block.ref}`);
  }
  const effectiveExecutor = {
    name: selection.endpoint.executorName,
    agentId
  };
  if (input.canvasLocator.kind === "workspace") {
    if (authorization) throw new Error("workspace_execution_authority_mismatch");
    return {
      locator: input.canvasLocator,
      blockRef: selection.block.ref,
      agentEndpointId: endpointId,
      effectiveExecutor
    };
  }
  if (!input.selectedProject || !input.operatorProfileId || !input.humanPrincipalId) {
    throw new Error("owner_canvas_execution_authority_unavailable");
  }
  const startInput = {
    locator: {
      kind: "owner_canvas" as const,
      operatorProfileId: input.operatorProfileId,
      humanPrincipalId: input.humanPrincipalId,
      projectRoot: input.selectedProject.rootPath,
      projectId: input.graphProjectId,
      canvasId: input.canvasLocator.canvasId
    },
    blockRef: selection.block.ref,
    agentEndpointId: endpointId,
    effectiveExecutor
  };
  if (!authorization) return startInput;
  const { requestId, version, runVersion, owner } = authorization;
  if (!owner || authorization.blockRef !== startInput.blockRef)
    throw new Error("auto_run_retry_stale");
  return {
    ...startInput,
    startRequestId: remoteRetryStartId(requestId),
    retry: { requestId, version, runVersion, runId: owner.runId }
  };
}
