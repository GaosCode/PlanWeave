import { withDesktopWorkspaceWrite } from "@planweave-ai/runtime";
import { isRecord } from "./runtimeBridgeValidationFailure.js";
import { remoteAcpConversation } from "./remoteAcpConversation.js";
import { remoteAcpConversationResult } from "./remoteAcpConversationResult.js";
import { ipcMain } from "electron";
import {
  desktopWorkspaceExecutionCancelInputSchema,
  desktopWorkspaceExecutionStartCancellationInputSchema,
  desktopWorkspaceExecutionCancellationRecoveryInputSchema,
  desktopWorkspaceExecutionFollowInputSchema,
  desktopWorkspaceExecutionResponseSchema,
  desktopWorkspaceExecutionRespondInputSchema,
  desktopWorkspaceExecutionResumeInputSchema,
  desktopWorkspaceExecutionResumeResultSchema,
  desktopWorkspaceExecutionStartInputSchema
} from "../shared/workspaceExecution.js";
import { workspaceExecutionInvokeChannels } from "../shared/workspaceExecutionIpc.js";
import type { CollaborationService } from "./collaboration/collaborationService.js";
import { getOperatorControlService } from "./operatorControl/operatorControlHandlers.js";
import { WorkspaceExecutionDesktopService } from "./workspaceExecutionDesktopService.js";
import { workspaceExecutionHandlerResult } from "./workspaceExecutionIpcResult.js";
import {
  assertDesktopInspectorHomeCurrent,
  captureDesktopInspectorHome,
  desktopInspectorCanvas
} from "./desktopInspectorHome.js";

function handleWorkspaceExecution<T>(
  channel: (typeof workspaceExecutionInvokeChannels)[keyof typeof workspaceExecutionInvokeChannels],
  operation: (input: unknown) => Promise<T>
): void {
  ipcMain.handle(channel, (event, rawInput: unknown, expectedIdentity: unknown) => {
    assertDesktopInspectorHomeCurrent(event.sender);
    const channels = workspaceExecutionInvokeChannels;
    const request =
      channel === channels.cancelStart && isRecord(rawInput) ? rawInput.input : rawInput;
    if (
      isRecord(request) &&
      isRecord(request.locator) &&
      request.locator.kind === "owner_canvas" &&
      (channel === channels.start ||
        channel === channels.recoverCancellation ||
        channel === channels.cancel ||
        channel === channels.cancelStart ||
        channel === channels.respond ||
        (channel === channels.follow && !("operationId" in request)))
    ) {
      const home = captureDesktopInspectorHome();
      const inspector = desktopInspectorCanvas(event.sender);
      const { projectRoot, canvasId } = request.locator;
      return withDesktopWorkspaceWrite(
        {
          projectRoot,
          expectedIdentity: inspector ? inspector.expectedIdentity : expectedIdentity,
          checkSession: () =>
            captureDesktopInspectorHome() === home &&
            (!inspector ||
              ((inspector.canvasId ?? "default") === canvasId &&
                inspector.projectRoot === projectRoot))
        },
        () => operation(rawInput)
      );
    }
    return operation(rawInput);
  });
}

export function registerWorkspaceExecutionHandlers(input: {
  collaboration: CollaborationService;
  service?: WorkspaceExecutionDesktopService;
}): WorkspaceExecutionDesktopService {
  const service =
    input.service ??
    new WorkspaceExecutionDesktopService(input.collaboration, getOperatorControlService());
  handleWorkspaceExecution(workspaceExecutionInvokeChannels.conversation, (rawInput) =>
    remoteAcpConversationResult(() =>
      remoteAcpConversation(rawInput, input.collaboration, getOperatorControlService())
    )
  );
  handleWorkspaceExecution(workspaceExecutionInvokeChannels.recoverCancellation, async (rawInput) =>
    workspaceExecutionHandlerResult(() =>
      service.recoverCancellations(
        desktopWorkspaceExecutionCancellationRecoveryInputSchema.parse(rawInput)
      )
    )
  );
  handleWorkspaceExecution(workspaceExecutionInvokeChannels.cancelStart, async (rawInput) =>
    workspaceExecutionHandlerResult(() =>
      service.cancelStart(desktopWorkspaceExecutionStartCancellationInputSchema.parse(rawInput))
    )
  );
  handleWorkspaceExecution(workspaceExecutionInvokeChannels.start, async (rawInput) =>
    workspaceExecutionHandlerResult(async () =>
      desktopWorkspaceExecutionResponseSchema.parse(
        await service.start(desktopWorkspaceExecutionStartInputSchema.parse(rawInput))
      )
    )
  );
  handleWorkspaceExecution(workspaceExecutionInvokeChannels.follow, async (rawInput) =>
    workspaceExecutionHandlerResult(async () =>
      desktopWorkspaceExecutionResponseSchema.parse(
        await service.follow(desktopWorkspaceExecutionFollowInputSchema.parse(rawInput))
      )
    )
  );
  handleWorkspaceExecution(workspaceExecutionInvokeChannels.cancel, async (rawInput) =>
    workspaceExecutionHandlerResult(async () =>
      desktopWorkspaceExecutionResponseSchema.parse(
        await service.cancel(desktopWorkspaceExecutionCancelInputSchema.parse(rawInput))
      )
    )
  );
  handleWorkspaceExecution(workspaceExecutionInvokeChannels.respond, async (rawInput) =>
    workspaceExecutionHandlerResult(async () =>
      desktopWorkspaceExecutionResponseSchema.parse(
        await service.respond(desktopWorkspaceExecutionRespondInputSchema.parse(rawInput))
      )
    )
  );
  handleWorkspaceExecution(workspaceExecutionInvokeChannels.resume, async (rawInput) =>
    workspaceExecutionHandlerResult(async () =>
      desktopWorkspaceExecutionResumeResultSchema.parse(
        await service.resume(desktopWorkspaceExecutionResumeInputSchema.parse(rawInput))
      )
    )
  );
  return service;
}
