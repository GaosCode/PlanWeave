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
  startAutoRun,
  stopAutoRun,
  unblockBlock,
  desktopAutoRunCancellationSchema,
  desktopAutoRunOptionsSchema,
  desktopAutoRunScopeSchema,
  desktopAutoRunStepLimitSchema,
  desktopCanvasReferenceSchema,
  desktopRuntimeResetOptionsSchema
} from "@planweave-ai/runtime";
import { resolveDesktopCanvasReference } from "./runtimeBridgeCanvasReference.js";
import type { RuntimeBridgeHandlerMap } from "./runtimeBridgeHandlerTypes.js";

const expectedAutoRunStatePathSchema = z.string().min(1).optional();

export const runtimeBridgeAutoRunHandlers = {
  startAutoRun: async (_event, ref, scope, stepLimit, options) => {
    const parsedRef = desktopCanvasReferenceSchema.parse(ref);
    return startAutoRun(
      parsedRef.projectRoot,
      parsedRef.canvasId,
      desktopAutoRunScopeSchema.parse(scope),
      stepLimit === undefined ? undefined : desktopAutoRunStepLimitSchema.parse(stepLimit),
      options === undefined ? undefined : desktopAutoRunOptionsSchema.parse(options)
    );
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
  unblockBlock: async (_event, ref, blockRef, reason) => {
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
  pauseAutoRun: (_event, runId, expectedStatePath) =>
    pauseAutoRun(runId, expectedAutoRunStatePathSchema.parse(expectedStatePath)),
  resumeAutoRun: (_event, runId, expectedStatePath) =>
    resumeAutoRun(runId, expectedAutoRunStatePathSchema.parse(expectedStatePath)),
  stopAutoRun: (_event, runId, expectedStatePath, owner) => {
    const path = expectedAutoRunStatePathSchema.parse(expectedStatePath);
    return owner && "cancelledStart" in owner
      ? stopAutoRun(runId, path, desktopAutoRunCancellationSchema.parse(owner))
      : stopAutoRun(runId, path);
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
