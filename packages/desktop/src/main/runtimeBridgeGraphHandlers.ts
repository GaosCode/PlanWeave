import { captureDesktopInspectorHome } from "./desktopInspectorHome.js";
import {
  withDesktopWorkspaceWrite,
  addBlock,
  addDependencyEdge,
  addTaskNode,
  applyCanvasLaneLayout,
  canvasExecutionPolicyInputSchema,
  cloneDesktopGraphEditResult,
  desktopAddBlockInputSchema,
  desktopAddTaskInputSchema,
  desktopCanvasReferenceSchema,
  desktopProjectReadRequestSchema,
  desktopGraphEditValidationInputSchema,
  desktopPromptSaveOptionsSchema,
  desktopTaskTitleSaveOptionsSchema,
  desktopUpdateReviewPipelineInputSchema,
  getDesktopGraphDiagnostics,
  getDesktopLayout,
  getFeedbackRecords,
  getGraphViewModel,
  getReviewAttempts,
  getReviewPipeline,
  getTaskDetail,
  reconnectDependencyEdge,
  redoDesktopPlanGraphCommand,
  removeBlock,
  removeDependencyEdge,
  removeTaskNode,
  resetDesktopLayout,
  saveDesktopLayout,
  undoDesktopPlanGraphCommand,
  updateBlockExecutor,
  updateBlockPrompt,
  updateBlockTitle,
  updateCanvasExecutionPolicy,
  updateReviewPipeline,
  updateTaskExecutor,
  updateTaskPrompt,
  updateTaskTitle,
  validateGraphEdit
} from "@planweave-ai/runtime";
import type {
  DesktopCanvasReference,
  DesktopGraphEditResult,
  GraphEditResult
} from "@planweave-ai/runtime";
import { resolveDesktopCanvasReference } from "./runtimeBridgeCanvasReference.js";
import type { RuntimeBridgeHandlerMap } from "./runtimeBridgeHandlerTypes.js";
import {
  layoutBridgeValue,
  layoutIntentBridgeSchema,
  parseDependencyLayoutWrite,
  parseLayoutWrite
} from "./runtimeBridgeLayout.js";

async function invokeGraphEdit(promise: Promise<GraphEditResult>): Promise<DesktopGraphEditResult> {
  return cloneDesktopGraphEditResult(await promise);
}

const pendingHistory = new Map<string, Promise<DesktopGraphEditResult>>();

async function invokeGraphHistory(
  input: DesktopCanvasReference,
  expectedIdentity: unknown,
  command: typeof undoDesktopPlanGraphCommand
) {
  const ref = desktopCanvasReferenceSchema.parse(input);
  const request = desktopProjectReadRequestSchema.parse({
    projectRoot: ref.projectRoot,
    expectedIdentity
  });
  const home = captureDesktopInspectorHome();
  const apply = () =>
    withDesktopWorkspaceWrite(
      { ...request, checkSession: () => captureDesktopInspectorHome() === home },
      async () =>
        invokeGraphEdit(command(await resolveDesktopCanvasReference(ref), request.expectedIdentity))
    );
  const previous = pendingHistory.get(ref.projectRoot);
  const result = previous ? previous.then(apply, apply) : apply();
  pendingHistory.set(ref.projectRoot, result);
  try {
    return await result;
  } finally {
    if (pendingHistory.get(ref.projectRoot) === result) pendingHistory.delete(ref.projectRoot);
  }
}

export const runtimeBridgeGraphHandlers = {
  getDesktopGraphDiagnostics: async (_event, ref) =>
    getDesktopGraphDiagnostics(await resolveDesktopCanvasReference(ref)),
  getGraphViewModel: async (_event, ref) =>
    getGraphViewModel(await resolveDesktopCanvasReference(ref)),
  getTaskDetail: async (_event, ref, taskId) =>
    getTaskDetail(await resolveDesktopCanvasReference(ref), taskId),
  getReviewAttempts: async (_event, ref, blockRef) =>
    getReviewAttempts(await resolveDesktopCanvasReference(ref), blockRef),
  getFeedbackRecords: async (_event, ref, blockRef) =>
    getFeedbackRecords(await resolveDesktopCanvasReference(ref), blockRef),
  getReviewPipeline: async (_event, ref, taskId) =>
    getReviewPipeline(await resolveDesktopCanvasReference(ref), taskId),
  updateReviewPipeline: async (_event, ref, taskId, input) =>
    invokeGraphEdit(
      updateReviewPipeline(
        await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
        taskId,
        desktopUpdateReviewPipelineInputSchema.parse(input)
      )
    ),
  addTaskNode: async (_event, ref, input) =>
    invokeGraphEdit(
      addTaskNode(
        await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
        desktopAddTaskInputSchema.parse(input)
      )
    ),
  addBlock: async (_event, ref, input) =>
    invokeGraphEdit(
      addBlock(
        await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
        desktopAddBlockInputSchema.parse(input)
      )
    ),
  removeTaskNode: async (_event, ref, taskId) =>
    invokeGraphEdit(removeTaskNode(await resolveDesktopCanvasReference(ref), taskId)),
  removeBlock: async (_event, ref, blockRef) =>
    invokeGraphEdit(removeBlock(await resolveDesktopCanvasReference(ref), blockRef)),
  validateGraphEdit: async (_event, ref, input) =>
    invokeGraphEdit(
      validateGraphEdit(
        await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
        desktopGraphEditValidationInputSchema.parse(input)
      )
    ),
  updateTaskTitle: async (_event, ref, taskId, title, options) =>
    invokeGraphEdit(
      updateTaskTitle(
        await resolveDesktopCanvasReference(ref),
        taskId,
        title,
        options === undefined ? undefined : desktopTaskTitleSaveOptionsSchema.parse(options)
      )
    ),
  updateTaskPrompt: async (_event, ref, taskId, markdown, options) =>
    invokeGraphEdit(
      updateTaskPrompt(
        await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
        taskId,
        markdown,
        options === undefined ? undefined : desktopPromptSaveOptionsSchema.parse(options)
      )
    ),
  updateBlockTitle: async (_event, ref, blockRef, title) =>
    invokeGraphEdit(updateBlockTitle(await resolveDesktopCanvasReference(ref), blockRef, title)),
  updateBlockPrompt: async (_event, ref, blockRef, markdown, options) =>
    invokeGraphEdit(
      updateBlockPrompt(
        await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
        blockRef,
        markdown,
        options === undefined ? undefined : desktopPromptSaveOptionsSchema.parse(options)
      )
    ),
  updateTaskExecutor: async (_event, ref, taskId, executorName) =>
    invokeGraphEdit(
      updateTaskExecutor(await resolveDesktopCanvasReference(ref), taskId, executorName)
    ),
  updateBlockExecutor: async (_event, ref, blockRef, executorName) =>
    invokeGraphEdit(
      updateBlockExecutor(await resolveDesktopCanvasReference(ref), blockRef, executorName)
    ),
  updateCanvasExecutionPolicy: async (_event, ref, input) =>
    invokeGraphEdit(
      updateCanvasExecutionPolicy(
        await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
        canvasExecutionPolicyInputSchema.parse(input)
      )
    ),
  addDependencyEdge: async (
    _event,
    ref,
    fromTaskId,
    toTaskId,
    baseGraphVersion,
    layoutSnapshot,
    intent
  ) =>
    invokeGraphEdit(
      addDependencyEdge(
        await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
        fromTaskId,
        toTaskId,
        baseGraphVersion,
        ...parseDependencyLayoutWrite(layoutSnapshot, intent)
      )
    ),
  removeDependencyEdge: async (
    _event,
    ref,
    fromTaskId,
    toTaskId,
    baseGraphVersion,
    layoutSnapshot,
    intent
  ) =>
    invokeGraphEdit(
      removeDependencyEdge(
        await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
        fromTaskId,
        toTaskId,
        baseGraphVersion,
        ...parseDependencyLayoutWrite(layoutSnapshot, intent)
      )
    ),
  reconnectDependencyEdge: async (
    _event,
    ref,
    fromTaskId,
    oldToTaskId,
    newFromTaskId,
    newToTaskId,
    baseGraphVersion,
    layoutSnapshot,
    intent
  ) =>
    invokeGraphEdit(
      reconnectDependencyEdge(
        await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
        fromTaskId,
        oldToTaskId,
        newFromTaskId,
        newToTaskId,
        baseGraphVersion,
        ...parseDependencyLayoutWrite(layoutSnapshot, intent)
      )
    ),
  undoPlanGraphCommand: async (_event, ref, owner) =>
    invokeGraphHistory(ref, owner, undoDesktopPlanGraphCommand),
  redoPlanGraphCommand: async (_event, ref, owner) =>
    invokeGraphHistory(ref, owner, redoDesktopPlanGraphCommand),
  getDesktopLayout: async (_event, ref) =>
    layoutBridgeValue(await getDesktopLayout(await resolveDesktopCanvasReference(ref))),
  saveDesktopLayout: async (_event, ref, input, intent) =>
    layoutBridgeValue(
      await saveDesktopLayout(
        await resolveDesktopCanvasReference(desktopCanvasReferenceSchema.parse(ref)),
        ...parseLayoutWrite(input, intent)
      )
    ),
  resetDesktopLayout: async (_event, ref, intent) =>
    layoutBridgeValue(
      await resetDesktopLayout(
        await resolveDesktopCanvasReference(ref),
        layoutIntentBridgeSchema.parse(intent)
      )
    ),
  applyCanvasLaneLayout: async (_event, ref, intent) =>
    layoutBridgeValue(
      await applyCanvasLaneLayout(
        await resolveDesktopCanvasReference(ref),
        undefined,
        layoutIntentBridgeSchema.parse(intent)
      )
    )
} satisfies Partial<RuntimeBridgeHandlerMap>;
