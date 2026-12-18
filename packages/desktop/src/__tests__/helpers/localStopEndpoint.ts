import { vi } from "vitest";
import type {
  DesktopAutoRunState,
  DesktopGraphViewModel,
  DesktopProjectSummary
} from "@planweave-ai/runtime";
import { agentEndpointPreferenceKey } from "../../renderer/collaboration/agentEndpointPreferences";
import { useWorkspaceAgentEndpointRun } from "../../renderer/hooks/useWorkspaceAgentEndpointRun";
import type { PlanWeaveWorkspaceExecutionApi } from "../../shared/workspaceExecution";
import { graph } from "./graphFixtures";

export const target = { kind: "block", blockRef: "T-001#B-001" } as const;
export const sibling = { kind: "block", blockRef: "T-001#B-002" } as const;
export const task = { kind: "task", taskId: "T-001" } as const;
const agent = {
  executorName: "qa-local",
  displayName: "QA",
  locationName: "",
  capabilities: ["acp.qa-local"]
};
const local = { kind: "local", executorName: agent.executorName } as const;

export function localStopEndpoint(
  initial: DesktopAutoRunState | null,
  peer: "online" | "offline" | "local",
  setError: (message: string | null) => void
) {
  const graphView: DesktopGraphViewModel = {
    ...graph,
    tasks: [
      {
        ...graph.tasks[0],
        taskId: task.taskId,
        executor: agent.executorName,
        executorLabel: agent.executorName,
        blocks: [target, sibling].map(({ blockRef }, i) => ({
          ref: blockRef,
          blockId: blockRef.split("#")[1],
          title: blockRef,
          type: "implementation",
          status: i ? "completed" : initial ? "blocked" : "ready",
          executor: null,
          requiredCapabilities: agent.capabilities,
          promptMissing: false,
          exceptionReason: null,
          dispatchable: true,
          remoteExecution: null
        }))
      }
    ]
  };
  const api = {
    recoverWorkspaceExecutionCancellations: vi
      .fn<PlanWeaveWorkspaceExecutionApi["recoverWorkspaceExecutionCancellations"]>()
      .mockResolvedValue({
        version: "planweave.workspace-cancellation-recovery/v1",
        starts: [],
        sessions: []
      }),
    startWorkspaceExecution: vi.fn(),
    followWorkspaceExecution: vi.fn(),
    cancelWorkspaceExecution: vi.fn(),
    cancelWorkspaceExecutionStart: vi.fn(),
    respondWorkspaceExecution: vi.fn(),
    remoteAcpConversation: vi.fn()
  };

  function useEndpoint(selectedProject: DesktopProjectSummary, canvasId: string) {
    const canvasLocator = {
      kind: "local",
      projectId: selectedProject.projectId,
      canvasId
    } as const;
    const key = (block: typeof target | typeof sibling) =>
      agentEndpointPreferenceKey({
        projectRoot: selectedProject.rootPath,
        canvasId,
        scope: block
      });
    const start = useWorkspaceAgentEndpointRun({
      activeProjectId: null,
      canvasLocator,
      agentEndpoints: [
        {
          ...agent,
          id: "local:qa-local",
          source: "local",
          localExecutorName: agent.executorName,
          available: true,
          unavailableReason: null
        },
        {
          ...agent,
          id: "remote:peer",
          source: "remote",
          remoteEndpointId: "peer",
          agentId: agent.executorName,
          available: peer !== "offline",
          unavailableReason: peer === "offline" ? "host_offline" : null
        }
      ],
      collaborationController: null,
      graph: graphView,
      preferences: {
        [key(target)]: local,
        [key(sibling)]: peer === "local" ? local : { kind: "remote", remoteEndpointId: "peer" }
      },
      selectedProject,
      selectedCanvasId: canvasId,
      operatorProfileId: "qa",
      humanPrincipalId: "qa-human",
      runtimeAvailability: { kind: "not_applicable" },
      setError,
      api: null,
      workspaceExecutionApi: api
    });

    return { start, canvasLocator };
  }
  return { api, useEndpoint };
}
