import type { ProjectIdentity } from "@planweave-ai/runtime/browser";
import type {
  DesktopRemoteAcpConversationInput,
  DesktopRemoteAcpConversationResult,
  DesktopRemoteAcpConversationPage
} from "./remoteAcpConversation.js";
import {
  remoteRetryClaimSchema,
  effectiveWorkspaceExecutorSchema,
  workspaceExecutionCancellationIntentSchema,
  remoteWorkspaceExecutionHandleSchema,
  workspaceExecutionCursorSchema,
  workspaceExecutionCoordinatorViewSchema
} from "@planweave-ai/runtime/browser";
import { z } from "zod";
import {
  remoteExecutionActionRejectionCodeSchema,
  remoteExecutionActionStateSchema,
  remoteInteractionResponseSchema
} from "@planweave-ai/collaboration-protocol/remote-run";
import { workspaceCanvasLocatorSchema } from "./canvasLocator.js";

const identifierSchema = z.string().trim().min(1).max(256);
const blockExecutionShape = {
  startRequestId: identifierSchema.max(236).optional(),
  blockRef: z.string().trim().min(3).max(512),
  agentEndpointId: identifierSchema,
  effectiveExecutor: effectiveWorkspaceExecutorSchema
};

const desktopWorkspaceCanvasExecutionStartInputSchema = z
  .object({
    locator: workspaceCanvasLocatorSchema,
    ...blockExecutionShape
  })
  .strict();

export const desktopOwnerCanvasExecutionLocatorSchema = z
  .object({
    kind: z.literal("owner_canvas"),
    operatorProfileId: identifierSchema,
    humanPrincipalId: identifierSchema,
    projectRoot: z.string().trim().min(1).max(4_096),
    projectId: identifierSchema,
    canvasId: identifierSchema
  })
  .strict();

const desktopOwnerCanvasExecutionStartInputSchema = z
  .object({
    locator: desktopOwnerCanvasExecutionLocatorSchema,
    ...blockExecutionShape,
    retry: remoteRetryClaimSchema.optional()
  })
  .strict()
  .refine((input) =>
    input.retry
      ? input.startRequestId === remoteRetryStartId(input.retry.requestId)
      : !isRemoteRetryStart(input.startRequestId)
  );

export function remoteRetryStartId(requestId: string) {
  return `owner-retry-${requestId}`;
}

export function isRemoteRetryStart(id: string | undefined) {
  return (
    !!id &&
    id.startsWith("owner-retry-") &&
    z.uuid().safeParse(id.slice("owner-retry-".length)).success
  );
}

export const desktopWorkspaceExecutionStartInputSchema = z.union([
  desktopWorkspaceCanvasExecutionStartInputSchema,
  desktopOwnerCanvasExecutionStartInputSchema
]);

const sessionIdShape = { sessionId: z.string().regex(/^SESSION-\d{4,}$/) };
const desktopWorkspaceExecutionSessionFollowInputSchema = z.union([
  desktopWorkspaceCanvasExecutionStartInputSchema.extend(sessionIdShape).strict(),
  desktopOwnerCanvasExecutionStartInputSchema.safeExtend(sessionIdShape).strict()
]);

const desktopWorkspaceExecutionExistingFollowInputSchema = z.union([
  z
    .object({
      locator: workspaceCanvasLocatorSchema,
      blockRef: z.string().trim().min(3).max(512),
      operationId: identifierSchema,
      evidenceCursor: workspaceExecutionCursorSchema.options[1].optional()
    })
    .strict(),
  z
    .object({
      locator: desktopOwnerCanvasExecutionLocatorSchema,
      blockRef: z.string().trim().min(3).max(512),
      operationId: identifierSchema,
      evidenceCursor: workspaceExecutionCursorSchema.options[1].optional()
    })
    .strict()
]);

export const desktopWorkspaceExecutionFollowInputSchema = z.union([
  desktopWorkspaceExecutionSessionFollowInputSchema,
  desktopWorkspaceExecutionExistingFollowInputSchema
]);

export const desktopWorkspaceExecutionResumeInputSchema = z
  .object({
    locator: z.union([workspaceCanvasLocatorSchema, desktopOwnerCanvasExecutionLocatorSchema]),
    blockRef: z.string().trim().min(3).max(512),
    mode: z.literal("observe").optional(),
    expectedRemoteHandle: remoteWorkspaceExecutionHandleSchema
  })
  .strict();

export const desktopWorkspaceExecutionResumeResultSchema = z.discriminatedUnion("state", [
  z.object({ state: z.enum(["not_recorded", "recorded"]) }).strict(),
  z
    .object({
      state: remoteExecutionActionStateSchema.extract(["delivered", "acknowledged", "settled"]),
      leaseId: identifierSchema
    })
    .strict(),
  z
    .object({
      state: z.literal("rejected"),
      rejectionCode: remoteExecutionActionRejectionCodeSchema
    })
    .strict()
]);

const cancellationShape = {
  ...sessionIdShape,
  actionId: identifierSchema,
  reason: z.string().trim().min(1).max(2_048),
  expectedRemoteHandle: remoteWorkspaceExecutionHandleSchema.optional()
};
export const desktopWorkspaceExecutionCancelInputSchema = z.union([
  desktopWorkspaceCanvasExecutionStartInputSchema.extend(cancellationShape).strict(),
  desktopOwnerCanvasExecutionStartInputSchema.safeExtend(cancellationShape).strict()
]);

const responseShape = { ...sessionIdShape, response: remoteInteractionResponseSchema };
export const desktopWorkspaceExecutionRespondInputSchema = z.union([
  desktopWorkspaceCanvasExecutionStartInputSchema.extend(responseShape).strict(),
  desktopOwnerCanvasExecutionStartInputSchema.safeExtend(responseShape).strict()
]);

export const desktopWorkspaceExecutionCancellationRecoveryInputSchema = z
  .object({
    locator: z.union([workspaceCanvasLocatorSchema, desktopOwnerCanvasExecutionLocatorSchema])
  })
  .strict();
export const desktopWorkspaceExecutionStartCancellationInputSchema = z
  .object({
    input: desktopWorkspaceExecutionStartInputSchema,
    startRequestId: identifierSchema.max(236),
    actionId: identifierSchema,
    reason: z.string().trim().min(1).max(2_048)
  })
  .strict();
export const desktopWorkspaceExecutionStartCancellationSchema = z
  .object({
    version: z.literal("planweave.workspace-start-cancellation/v1"),
    confirmed: z.boolean()
  })
  .strict();
export type DesktopWorkspaceExecutionStartCancellationInput = z.infer<
  typeof desktopWorkspaceExecutionStartCancellationInputSchema
>;

export const desktopWorkspaceExecutionCancellationRecoverySchema = z
  .object({
    version: z.literal("planweave.workspace-cancellation-recovery/v1"),
    starts: z.array(desktopWorkspaceExecutionStartCancellationInputSchema),
    pendingOwnerRetries: z
      .array(
        z
          .object({
            blockRef: blockExecutionShape.blockRef,
            error: z.string().min(1).max(256).nullable()
          })
          .strict()
      )
      .optional(),
    sessions: z.array(
      z
        .object({
          sessionId: sessionIdShape.sessionId,
          blockRef: z.string().trim().min(3).max(512),
          intent: workspaceExecutionCancellationIntentSchema
        })
        .strict()
    )
  })
  .strict();
export type DesktopWorkspaceExecutionCancellationRecovery = z.infer<
  typeof desktopWorkspaceExecutionCancellationRecoverySchema
>;

export const desktopWorkspaceExecutionResponseSchema = workspaceExecutionCoordinatorViewSchema;

export type DesktopWorkspaceExecutionStartInput = z.infer<
  typeof desktopWorkspaceExecutionStartInputSchema
>;
export type DesktopOwnerCanvasExecutionLocator = z.infer<
  typeof desktopOwnerCanvasExecutionLocatorSchema
>;
export type DesktopWorkspaceExecutionFollowInput = z.infer<
  typeof desktopWorkspaceExecutionFollowInputSchema
>;
export type DesktopWorkspaceExecutionResumeInput = z.infer<
  typeof desktopWorkspaceExecutionResumeInputSchema
>;
export type DesktopWorkspaceExecutionResumeResult = z.infer<
  typeof desktopWorkspaceExecutionResumeResultSchema
>;
export type DesktopWorkspaceExecutionCancelInput = z.infer<
  typeof desktopWorkspaceExecutionCancelInputSchema
>;
export type DesktopWorkspaceExecutionRespondInput = z.infer<
  typeof desktopWorkspaceExecutionRespondInputSchema
>;
export type DesktopWorkspaceExecutionResponse = z.infer<
  typeof desktopWorkspaceExecutionResponseSchema
>;

export interface PlanWeaveWorkspaceExecutionApi {
  cancelWorkspaceExecutionStart(
    input: DesktopWorkspaceExecutionStartCancellationInput,
    expectedIdentity?: ProjectIdentity
  ): Promise<z.infer<typeof desktopWorkspaceExecutionStartCancellationSchema>>;
  recoverWorkspaceExecutionCancellations(
    input: z.infer<typeof desktopWorkspaceExecutionCancellationRecoveryInputSchema>,
    expectedIdentity?: ProjectIdentity
  ): Promise<DesktopWorkspaceExecutionCancellationRecovery>;
  remoteAcpConversation(
    input: DesktopRemoteAcpConversationInput
  ): Promise<DesktopRemoteAcpConversationPage>;
  startWorkspaceExecution(
    input: DesktopWorkspaceExecutionStartInput,
    expectedIdentity?: ProjectIdentity
  ): Promise<DesktopWorkspaceExecutionResponse>;
  followWorkspaceExecution(
    input: DesktopWorkspaceExecutionFollowInput,
    expectedIdentity?: ProjectIdentity
  ): Promise<DesktopWorkspaceExecutionResponse>;
  resumeWorkspaceExecution?(
    input: DesktopWorkspaceExecutionResumeInput
  ): Promise<DesktopWorkspaceExecutionResumeResult>;
  cancelWorkspaceExecution(
    input: DesktopWorkspaceExecutionCancelInput,
    expectedIdentity?: ProjectIdentity
  ): Promise<DesktopWorkspaceExecutionResponse>;
  respondWorkspaceExecution(
    input: DesktopWorkspaceExecutionRespondInput,
    expectedIdentity?: ProjectIdentity
  ): Promise<DesktopWorkspaceExecutionResponse>;
}

export type PlanWeaveWorkspaceExecutionPreloadApi = Omit<
  PlanWeaveWorkspaceExecutionApi,
  "remoteAcpConversation"
> & {
  remoteAcpConversation(
    input: DesktopRemoteAcpConversationInput
  ): Promise<DesktopRemoteAcpConversationResult>;
};
