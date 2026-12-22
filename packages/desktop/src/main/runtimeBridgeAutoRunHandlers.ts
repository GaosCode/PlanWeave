import { z } from "zod";
import {
  claimBlock,
  getAutoRunRetrospective,
  getAutoRunActivity,
  getAutoRunState,
  getLatestAutoRunRetrospective,
  getLatestAutoRunSummary,
  getLatestAutoRunSummaryWithDiagnostics,
  listActiveAutoRunBlockRefs,
  markBlockBlocked,
  pauseAutoRun,
  previewClaimNext,
  resetDesktopRuntimeState,
  resumeAutoRun,
  autoRunRetrySchema,
  retryOwnerSchema,
  captureAutoRunRetry,
  checkAutoRunRetry,
  releaseRemoteAutoRunRetry,
  startAutoRun,
  stopAutoRun,
  unblockBlock,
  desktopAutoRunCancellationSchema,
  desktopAutoRunCommandSchema,
  desktopAutoRunOptionsSchema,
  desktopAutoRunScopeSchema,
  desktopAutoRunStepLimitSchema,
  desktopCanvasReferenceSchema,
  desktopRuntimeResetOptionsSchema
} from "@planweave-ai/runtime";
import { cancelRetryAdmission, retrySignal } from "./autoRunRetryAdmission.js";
import { resolveDesktopCanvasReference } from "./runtimeBridgeCanvasReference.js";
import type { RuntimeBridgeHandlerMap } from "./runtimeBridgeHandlerTypes.js";

const expectedAutoRunStatePathSchema = z.string().min(1).optional();

export const runtimeBridgeAutoRunHandlers = {
  cancelPendingAutoRunRetry: async (event, id) => cancelRetryAdmission(event.sender, id),
  preflightAutoRunRetry: async (_event, ref, input, coordinatedScope) => {
    const retry = autoRunRetrySchema.parse(input);
    const needsRelease = await checkAutoRunRetry(
      await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
      retry.scope,
      retry
    );
    if (z.boolean().optional().parse(coordinatedScope) && needsRelease)
      throw new Error("auto_run_retry_single_block_required");
  },
  captureAutoRunRetry: async (_event, ref, scope, blockRef, owner) =>
    captureAutoRunRetry(
      await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
      desktopAutoRunScopeSchema.parse(scope),
      z.string().min(1).parse(blockRef),
      retryOwnerSchema.parse(owner)
    ),
  startAutoRun: async (_event, ref, scope, stepLimit, options, retry) => {
    const parsedRef = desktopCanvasReferenceSchema.parse(ref);
    const grant = retry === undefined ? undefined : autoRunRetrySchema.parse(retry);
    const args = [
      parsedRef.projectRoot,
      parsedRef.canvasId,
      desktopAutoRunScopeSchema.parse(scope),
      stepLimit === undefined ? undefined : desktopAutoRunStepLimitSchema.parse(stepLimit),
      options === undefined ? undefined : desktopAutoRunOptionsSchema.parse(options)
    ] as const;
    return grant
      ? startAutoRun(...args, grant, retrySignal(_event.sender, grant.requestId))
      : startAutoRun(...args);
  },
  previewClaimNext: async (_event, ref, scope, options) => {
    const parsedRef = desktopCanvasReferenceSchema.parse(ref);
    return previewClaimNext(
      parsedRef.projectRoot,
      parsedRef.canvasId,
      desktopAutoRunScopeSchema.parse(scope),
      options === undefined ? undefined : { parallel: options.parallel }
    );
  },
  resetRuntimeState: async (_event, ref, options) => {
    const parsedRef = desktopCanvasReferenceSchema.parse(ref);
    return resetDesktopRuntimeState(
      parsedRef.projectRoot,
      parsedRef.canvasId,
      options === undefined ? undefined : desktopRuntimeResetOptionsSchema.parse(options)
    );
  },
  unblockBlock: async (_event, ref, blockRef, reason, condition) => {
    if (condition !== undefined) {
      const { retry } = z
        .object({ retry: autoRunRetrySchema, remote: z.literal(true) })
        .strict()
        .parse(condition);
      if (blockRef !== retry.blockRef) throw new Error("auto_run_scope_mismatch");
      await releaseRemoteAutoRunRetry(
        await resolveDesktopCanvasReference(ref),
        retry,
        retrySignal(_event.sender, retry.requestId)
      );
      return undefined;
    }
    const result = await unblockBlock({
      projectRoot: await resolveDesktopCanvasReference(ref),
      ref: blockRef,
      reason,
      allowAlreadyCompleted: true,
      reportAlreadyReady: true
    });
    return result.alreadyReady;
  },
  markBlockedBlock: async (_event, ref, blockRef, reason) => {
    await markBlockBlocked({
      projectRoot: await resolveDesktopCanvasReference(ref),
      ref: blockRef,
      reason
    });
  },
  dispatchBlock: async (_event, ref, blockRef) =>
    claimBlock({
      projectRoot: await resolveDesktopCanvasReference(ref),
      ref: blockRef,
      dispatch: true
    }),
  pauseAutoRun: (_event, runId, expectedStatePath, owner) =>
    pauseAutoRun(
      runId,
      expectedAutoRunStatePathSchema.parse(expectedStatePath),
      owner && "command" in owner ? desktopAutoRunCommandSchema.parse(owner) : undefined
    ),
  resumeAutoRun: (_event, runId, expectedStatePath, owner) =>
    resumeAutoRun(
      runId,
      expectedAutoRunStatePathSchema.parse(expectedStatePath),
      owner && "command" in owner ? desktopAutoRunCommandSchema.parse(owner) : undefined
    ),
  stopAutoRun: (_event, runId, expectedStatePath, owner) => {
    const path = expectedAutoRunStatePathSchema.parse(expectedStatePath);
    return owner && "cancelledStart" in owner
      ? stopAutoRun(runId, path, desktopAutoRunCancellationSchema.parse(owner))
      : stopAutoRun(
          runId,
          path,
          owner && "command" in owner ? desktopAutoRunCommandSchema.parse(owner) : undefined
        );
  },
  getAutoRunState: (_event, runId, cancelledStart) =>
    cancelledStart === undefined
      ? getAutoRunState(runId)
      : getAutoRunState(runId, desktopAutoRunCancellationSchema.parse(cancelledStart)),
  getLatestAutoRunSummary: (_event, ref) => getLatestAutoRunSummary(ref.projectRoot, ref.canvasId),
  listActiveAutoRunBlockRefs: (_event, ref) =>
    listActiveAutoRunBlockRefs(desktopCanvasReferenceSchema.parse(ref)),
  getAutoRunActivity: (_event, ref) => getAutoRunActivity(desktopCanvasReferenceSchema.parse(ref)),
  getLatestAutoRunSummaryWithDiagnostics: (_event, ref) =>
    getLatestAutoRunSummaryWithDiagnostics(ref.projectRoot, ref.canvasId),
  getAutoRunRetrospective: (_event, ref, runId) =>
    getAutoRunRetrospective(ref.projectRoot, ref.canvasId, runId),
  getLatestAutoRunRetrospective: (_event, ref) =>
    getLatestAutoRunRetrospective(ref.projectRoot, ref.canvasId)
} satisfies Partial<RuntimeBridgeHandlerMap>;
