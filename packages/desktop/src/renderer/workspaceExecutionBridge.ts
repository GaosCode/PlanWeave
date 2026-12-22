import type {
  PlanWeaveWorkspaceExecutionApi,
  PlanWeaveWorkspaceExecutionPreloadApi
} from "../shared/workspaceExecution";
import {
  desktopRemoteAcpConversationResultSchema,
  RemoteAcpConversationError
} from "../shared/remoteAcpConversation";

export function createWorkspaceExecutionRendererApi(
  api: PlanWeaveWorkspaceExecutionPreloadApi
): PlanWeaveWorkspaceExecutionApi {
  return {
    ...api,
    remoteAcpConversation: async (input) => {
      const result = desktopRemoteAcpConversationResultSchema.parse(
        await api.remoteAcpConversation(input)
      );
      if (!result.ok) throw new RemoteAcpConversationError(result.error);
      return result.value;
    }
  };
}

export function bindWorkspaceExecutionOwner(
  api: PlanWeaveWorkspaceExecutionApi,
  owner: NonNullable<Parameters<PlanWeaveWorkspaceExecutionApi["startWorkspaceExecution"]>[1]>
) {
  return {
    ...api,
    recoverWorkspaceExecutionCancellations: (request) =>
      api.recoverWorkspaceExecutionCancellations(request, owner),
    startWorkspaceExecution: (request) => api.startWorkspaceExecution(request, owner),
    followWorkspaceExecution: (request) => api.followWorkspaceExecution(request, owner),
    cancelWorkspaceExecution: (request) => api.cancelWorkspaceExecution(request, owner),
    cancelWorkspaceExecutionStart: (request) => api.cancelWorkspaceExecutionStart(request, owner),
    respondWorkspaceExecution: (request) => api.respondWorkspaceExecution(request, owner)
  } satisfies PlanWeaveWorkspaceExecutionApi;
}
