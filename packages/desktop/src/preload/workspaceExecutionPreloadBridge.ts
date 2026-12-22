import type { ProjectIdentity } from "@planweave-ai/runtime/browser";
import {
  desktopRemoteAcpConversationInputSchema,
  desktopRemoteAcpConversationResultSchema
} from "../shared/remoteAcpConversation.js";
import type { PlanWeaveWorkspaceExecutionPreloadApi } from "../shared/workspaceExecution.js";
import {
  desktopWorkspaceExecutionCancelInputSchema,
  desktopWorkspaceExecutionStartCancellationInputSchema,
  desktopWorkspaceExecutionStartCancellationSchema,
  desktopWorkspaceExecutionCancellationRecoveryInputSchema,
  desktopWorkspaceExecutionCancellationRecoverySchema,
  desktopWorkspaceExecutionResponseSchema,
  desktopWorkspaceExecutionFollowInputSchema,
  desktopWorkspaceExecutionRespondInputSchema,
  desktopWorkspaceExecutionResumeInputSchema,
  desktopWorkspaceExecutionResumeResultSchema,
  desktopWorkspaceExecutionStartInputSchema
} from "../shared/workspaceExecution.js";
import {
  workspaceExecutionInvokeChannels,
  workspaceExecutionIpcResultSchema
} from "../shared/workspaceExecutionIpc.js";

type Invoke = (
  channel: string,
  input: unknown,
  expectedIdentity?: ProjectIdentity
) => Promise<unknown>;

async function invokeWorkspaceExecution(
  invoke: Invoke,
  channel: string,
  input: unknown,
  expectedIdentity?: ProjectIdentity
) {
  const result = workspaceExecutionIpcResultSchema.parse(
    await invoke(channel, input, ...(expectedIdentity ? [expectedIdentity] : []))
  );
  if (!result.ok) throw new Error(result.error.code);
  return desktopWorkspaceExecutionResponseSchema.parse(result.value);
}

export function createWorkspaceExecutionPreloadApi(
  invoke: Invoke
): PlanWeaveWorkspaceExecutionPreloadApi {
  return {
    cancelWorkspaceExecutionStart: async (input, expectedIdentity) => {
      const result = workspaceExecutionIpcResultSchema.parse(
        await invoke(
          workspaceExecutionInvokeChannels.cancelStart,
          desktopWorkspaceExecutionStartCancellationInputSchema.parse(input),
          ...(expectedIdentity ? [expectedIdentity] : [])
        )
      );
      if (!result.ok) throw new Error(result.error.code);
      return desktopWorkspaceExecutionStartCancellationSchema.parse(result.value);
    },
    recoverWorkspaceExecutionCancellations: async (input, expectedIdentity) => {
      const result = workspaceExecutionIpcResultSchema.parse(
        await invoke(
          workspaceExecutionInvokeChannels.recoverCancellation,
          desktopWorkspaceExecutionCancellationRecoveryInputSchema.parse(input),
          ...(expectedIdentity ? [expectedIdentity] : [])
        )
      );
      if (!result.ok) throw new Error(result.error.code);
      return desktopWorkspaceExecutionCancellationRecoverySchema.parse(result.value);
    },
    remoteAcpConversation: async (input) => {
      const result = desktopRemoteAcpConversationResultSchema.parse(
        await invoke(
          workspaceExecutionInvokeChannels.conversation,
          desktopRemoteAcpConversationInputSchema.parse(input)
        )
      );
      return result;
    },
    startWorkspaceExecution: (input, expectedIdentity) =>
      invokeWorkspaceExecution(
        invoke,
        workspaceExecutionInvokeChannels.start,
        desktopWorkspaceExecutionStartInputSchema.parse(input),
        expectedIdentity
      ),
    followWorkspaceExecution: (input, expectedIdentity) =>
      invokeWorkspaceExecution(
        invoke,
        workspaceExecutionInvokeChannels.follow,
        desktopWorkspaceExecutionFollowInputSchema.parse(input),
        expectedIdentity
      ),
    resumeWorkspaceExecution: async (input) => {
      const result = workspaceExecutionIpcResultSchema.parse(
        await invoke(
          workspaceExecutionInvokeChannels.resume,
          desktopWorkspaceExecutionResumeInputSchema.parse(input)
        )
      );
      if (!result.ok) throw new Error(result.error.code);
      return desktopWorkspaceExecutionResumeResultSchema.parse(result.value);
    },
    respondWorkspaceExecution: (input, expectedIdentity) =>
      invokeWorkspaceExecution(
        invoke,
        workspaceExecutionInvokeChannels.respond,
        desktopWorkspaceExecutionRespondInputSchema.parse(input),
        expectedIdentity
      ),
    cancelWorkspaceExecution: (input, expectedIdentity) =>
      invokeWorkspaceExecution(
        invoke,
        workspaceExecutionInvokeChannels.cancel,
        desktopWorkspaceExecutionCancelInputSchema.parse(input),
        expectedIdentity
      )
  };
}
