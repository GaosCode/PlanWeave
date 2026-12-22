export {
  getProjectOverview,
  initManagedProject,
  initOrOpenProject,
  linkProjectSourceRoot,
  listProjects,
  openProject,
  renameProject,
  readDesktopProjectPrompt,
  readDesktopProjectPromptPolicy,
  readDesktopActiveTaskCanvasId,
  updateDesktopProjectPrompt,
  updateDesktopProjectPromptPolicy,
  removeProject,
  resolveDesktopProjectReference,
  unlinkProjectSourceRoot
} from "./projectApi.js";
export {
  clearSourceDefaultProject,
  getSourceDefaultProject,
  listSourceDefaultProjectCandidates,
  resolveSourceDefaultProjectRoot,
  setSourceDefaultProject
} from "./sourceDefaultProject.js";
export type {
  SourceDefaultProjectCandidate,
  SourceDefaultProjectEntry
} from "./sourceDefaultProject.js";
export {
  archiveTaskCanvas,
  createProjectFromTaskCanvas,
  createTaskCanvas,
  duplicateTaskCanvas,
  getActiveTaskCanvasId,
  listTaskCanvases,
  renameTaskCanvas,
  removeTaskCanvas,
  resolveTaskCanvasWorkspace
} from "./canvasApi.js";
export type { ArchiveTaskCanvasOptions, ArchiveTaskCanvasResult } from "./canvasApi.js";
export { selectTaskCanvas } from "./canvasSelectionApi.js";
export {
  readAuthorizedCanvasRuntimeStatus,
  type ReadAuthorizedCanvasRuntimeStatusInput
} from "./canvasRuntimeStatus.js";
export {
  getCanvasGraphViewModel,
  getCanvasMapLayout,
  resetCanvasMapLayout,
  saveCanvasMapLayout
} from "./canvasGraphApi.js";
export {
  defaultCanvasMapLayout,
  reconcileCanvasMapLayoutWithProject
} from "./canvasMapLayout.js";
export {
  CANVAS_MAP_LAYOUT_VERSION,
  CanvasMapLayoutError,
  canvasMapLayoutFileSchema,
  canvasMapLayoutNodeSchema,
  parseCanvasMapLayoutFile
} from "./types/canvasMapLayoutSchema.js";
export { materializeAuthoritativeCanvasContent } from "./contentVersionMaterializer.js";
export { validateAuthoritativeCanvasContent } from "./contentVersionValidation.js";
export type { ValidatedAuthoritativeCanvasContent } from "./contentVersionValidation.js";
export { buildResetCanvasRuntimeStatusProjection } from "./resetCanvasRuntimeStatus.js";
export type {
  CanvasMapLayoutErrorCode,
  CanvasMapLayoutIssue,
  DesktopCanvasMapLayout,
  DesktopCanvasMapLayoutNode
} from "./types/canvasMapLayoutSchema.js";
export {
  desktopCanvasReferenceSchema,
  desktopWatchRegistrationSchema,
  desktopProjectDoctorRepairConfirmationSchema,
  desktopRegisteredProjectIdSchema,
  desktopProjectReferenceSchema,
  desktopPromptSaveOptionsSchema,
  desktopTaskTitleSaveOptionsSchema
} from "./types/desktopBridgeInputSchemas.js";
export {
  desktopProjectReadRequestSchema,
  desktopProjectPromptRequestSchema,
  desktopProjectPromptPolicyRequestSchema,
  desktopProjectRenameRequestSchema
} from "./types/desktopProjectRenameInputSchema.js";
export type {
  DesktopCanvasReferenceInput,
  DesktopProjectDoctorRepairConfirmationInput,
  DesktopProjectReferenceInput,
  DesktopPromptSaveOptionsInput,
  DesktopTaskTitleSaveOptions
} from "./types/desktopBridgeInputSchemas.js";
export { checkDesktopProjectDoctor, repairDesktopProjectDoctor } from "./projectDoctorApi.js";
export {
  desktopLayoutFileSchema,
  desktopLayoutNodeSchema
} from "./types/desktopLayoutSchema.js";
export type {
  DesktopLayout,
  DesktopLayoutFileInput,
  DesktopLayoutIntent,
  DesktopLayoutNode,
  DesktopLayoutNodeInput
} from "./types/desktopLayoutSchema.js";
export {
  desktopAddBlockInputSchema,
  desktopAddTaskInputSchema,
  desktopGraphEditValidationInputSchema
} from "./types/desktopGraphEditInputSchemas.js";
export type {
  DesktopAddBlockInputParsed,
  DesktopAddTaskInputParsed,
  DesktopGraphEditValidationInputParsed
} from "./types/desktopGraphEditInputSchemas.js";
export {
  desktopReviewHookSchema,
  desktopReviewPipelinePackageDefaultsSchema,
  desktopReviewPipelineStepInputSchema,
  desktopUpdateReviewPipelineInputSchema
} from "./types/desktopReviewPipelineInputSchemas.js";
export type { DesktopUpdateReviewPipelineInputParsed } from "./types/desktopReviewPipelineInputSchemas.js";
export {
  desktopAutoRunCancellationSchema,
  desktopAutoRunCommandSchema,
  desktopAutoRunOptionsSchema,
  desktopAutoRunScopeSchema,
  desktopAutoRunStepLimitSchema,
  desktopRuntimeResetOptionsSchema
} from "./types/desktopRunInputSchemas.js";
export type {
  DesktopAutoRunOptionsInput,
  DesktopAutoRunScopeInput,
  DesktopRuntimeResetOptionsInput
} from "./types/desktopRunInputSchemas.js";
export {
  addBlock,
  addDependencyEdge,
  addTaskNode,
  bulkCreateBlocks,
  bulkCreateTasks,
  bulkRemoveGraphItems,
  bulkUpdateBlocks,
  bulkUpdateTasks,
  getBlockDetail,
  getDesktopProjectSnapshot,
  getGraphViewModel,
  getProjectExecutionPlan,
  getStatistics,
  getStatisticsProjection,
  getTaskDetail,
  getTaskFileManagerPath,
  getTaskExecutionOrder,
  getTodoGroups,
  removeBlock,
  removeDependencyEdge,
  removeTaskNode,
  reconnectDependencyEdge,
  redoDesktopPlanGraphCommand,
  searchProject,
  searchProjectWithDiagnostics,
  updateBlockDependencies,
  updateBlockExecutor,
  updateBlockFields,
  updateBlockPlanning,
  updateBlockPrompt,
  updateBlockTitle,
  bulkUpdateParallelPolicy,
  updateCanvasExecutionPolicy,
  updateTaskAcceptance,
  updateTaskExecutor,
  updateTaskFields,
  updateTaskPrompt,
  updateTaskTitle,
  undoDesktopPlanGraphCommand,
  validateGraphEdit
} from "./graphApi.js";
export {
  addCanvasDependency,
  addCrossTaskDependency,
  removeCanvasDependency,
  removeCrossTaskDependency
} from "./projectGraphEditApi.js";
export type { ProjectGraphEditResult } from "./projectGraphEditApi.js";
export type { CanvasExecutionPolicyInput } from "./graph/editModel.js";
export {
  readProjectPrompt,
  readProjectPromptPolicy,
  updateProjectPrompt,
  updateProjectPromptPolicy
} from "../projectPromptPolicy.js";
export { readGlobalPrompt, updateGlobalPrompt } from "../globalPrompt.js";
export type { ProjectPromptPolicy } from "../projectPromptPolicy.js";
export { getDesktopGraphDiagnostics } from "./diagnosticsApi.js";
export {
  desktopAgentCapabilityProbeResultSchema,
  probeDesktopAgentCapabilities
} from "./agentCapabilityApi.js";
export { listPendingImportRecoveries, rollbackPendingImportRecovery } from "./importRecoveryApi.js";
export { executeDesktopAgentRunControl } from "./agentRunControlApi.js";
export type { DesktopAgentRunControlApiOptions } from "./agentRunControlApi.js";
export {
  desktopAgentRunControlErrorSchema,
  desktopAgentRunControlInputSchema,
  desktopAgentRunControlResponseSchema,
  desktopAgentRunControlSuccessSchema
} from "./types/agentRunControlTypes.js";
export type * from "./types/agentRunControlTypes.js";
export {
  applyCanvasLaneLayout,
  getDesktopLayout,
  resetDesktopLayout,
  saveDesktopLayout
} from "./layoutApi.js";
export type { ApplyCanvasLaneLayoutOptions } from "./layoutApi.js";
export {
  createDesktopPackageFileSnapshot,
  detectDesktopPackageFileChanges,
  getDirtyPromptRefs,
  refreshChangedDesktopPackagePrompts,
  refreshPackageFileChanges
} from "./fileSyncApi.js";
export {
  getAutoRunRetrospective,
  getLatestAutoRunRetrospective
} from "./autoRunRetrospectiveApi.js";
export {
  recoverAcpRunByRecord,
  recoverTaskWorkspaceAcpRun,
  retryTaskWorkspaceRun
} from "./taskWorkspaceActionsApi.js";
export {
  projectRunnerNextActions,
  runnerNextActionSchema,
  runnerNextActionsSchema
} from "../autoRun/runnerNextActions.js";
export type { RunnerNextActions } from "../autoRun/runnerNextActions.js";
export { reconcileOrphanedAcpRun } from "./acpOrphanReconciliation.js";
export type { AcpOrphanReconciliationResult } from "./acpOrphanReconciliation.js";
export { subscribeAutoRunActivityEvents } from "./autoRunActivity.js";
export {
  activeAutoRunBlockRefsInWorkspace,
  cancelDesktopAgentRun,
  getAutoRunActivity,
  getDesktopRuntimeRefresh,
  getAutoRunState,
  getLatestAutoRunSummary,
  getLatestAutoRunSummaryWithDiagnostics,
  listDesktopPendingAgentRequests,
  listActiveAutoRunBlockRefs,
  listAutoRunEvents,
  pauseAutoRun,
  resetDesktopRuntimeState,
  respondToDesktopAgentRequest,
  respondToDesktopAgentAuthenticationRequest,
  resumeAutoRun,
  shutdownDesktopAutoRuns,
  startAutoRun,
  stopAutoRun,
  subscribeAutoRunEvents
} from "./runApi.js";
export { previewClaimNext } from "./claimPreviewApi.js";
export type {
  ActiveAgentRunActionIdentity,
  ActiveAgentRunSessionActionIdentity
} from "../autoRun/activeAgentRunRegistry.js";
export {
  desktopAgentActionIdentitySchema,
  desktopAgentSessionActionIdentitySchema,
  desktopAgentPromptIdentitySchema,
  desktopAgentPromptTextSchema,
  desktopAgentPromptTurnCancelResultSchema,
  desktopAgentPromptTurnIdentitySchema,
  desktopAgentPromptTurnPhaseSchema,
  desktopAgentPromptTurnQueryResultSchema,
  desktopAgentPromptTurnStateSchema,
  desktopSendAgentPromptRequestSchema,
  desktopAgentActionValueSchema,
  listPendingRunnerInteractionsResultSchema,
  respondToRunnerInteractionResultSchema,
  runnerInteractionIpcErrorSchema,
  desktopRunnerRecordSubscriptionInputSchema,
  desktopRunnerRecordSubscriptionPushSchema,
  desktopRunnerRecordSubscriptionSnapshotPushSchema,
  desktopRunnerRecordSubscriptionClosedPushSchema
} from "./types/acpBridgeTypes.js";
export type * from "./types/acpBridgeTypes.js";
export {
  acpEventSubscriptionCloseReasonSchema,
  acpEventSubscriptionCloseResultSchema,
  acpEventSubscriptionCloseRecoverable,
  createAcpEventSubscriptionCloseResult
} from "../autoRun/acpEventPublisher.js";
export type {
  AcpEventSubscription,
  AcpEventSubscriptionCloseReason,
  AcpEventSubscriptionCloseResult
} from "../autoRun/acpEventPublisher.js";
export {
  isFailedAutoRunTerminalPhase,
  isTerminalAutoRunPhase,
  tailAutoRunEvents,
  type AutoRunEventTailItem,
  type TailAutoRunEventsOptions
} from "./runEventTail.js";
export {
  autoRunNdjsonEventSchema,
  desktopAutoRunPhaseSchema,
  parseAutoRunNdjsonLine
} from "./autoRunEventSchema.js";
export { adaptLegacyDesktopRunnerEvents } from "./legacyRunnerEventAdapter.js";
export type {
  LegacyDesktopRunnerEventAdaptation,
  LegacyDesktopRunnerEventContext
} from "./legacyRunnerEventAdapter.js";
export {
  getFeedbackRecords,
  getReviewAttempts,
  getRunRecord,
  getRunRecordIndex,
  getRunRecordIndexEntry,
  listBlockMainRunIndexes,
  listBlockRunDirectoryIds,
  listBlockRunRecords,
  listTaskFeedbackRecords,
  listTaskFeedbackRunRecords,
  resolveRunRecordArtifactPath,
  runIndexAsProjectionRecord,
  subscribeRunRecord
} from "./recordsApi.js";
export {
  cancelAgentPromptTurn,
  getAgentPromptTurn,
  getCurrentAgentPromptTurn,
  sendAgentPrompt
} from "./agentPromptTurnApi.js";
export {
  listPendingRunnerInteractions,
  listPendingRunnerInteractionActions,
  runnerInteractionActionEntrySchema,
  respondToRunnerInteraction,
  respondToRunnerInteractionAction,
  runnerInteractionAuditSchema,
  runnerInteractionCanvasRefSchema,
  RunnerInteractionApiError
} from "./runnerInteractionApi.js";
export type * from "./runnerInteractionApi.js";
export {
  bulkApplyReviewPipeline,
  getReviewPipeline,
  updateReviewPipeline
} from "./reviewPipelineApi.js";
export { cloneDesktopGraphEditResult } from "./graphEditResult.js";
export { projectTaskWorkspaceRun } from "./taskWorkspaceRunProjection.js";
export {
  projectTaskWorkspaceClockSnapshot,
  projectTaskWorkspaceLiveSnapshot
} from "./taskWorkspaceLiveProjection.js";
export { composeTaskWorkspaceRuns } from "./taskWorkspaceCompose.js";
export {
  getTaskWorkspace,
  getTaskWorkspaceRunDetail,
  listTaskWorkspaceRuns
} from "./taskWorkspaceApi.js";
export {
  TASK_WORKSPACE_RESUME_UNAVAILABLE_REASON,
  TASK_WORKSPACE_RETRY_UNAVAILABLE_REASON,
  TASK_WORKSPACE_RUN_TOKENS_UNAVAILABLE_REASON,
  TASK_WORKSPACE_TASK_TOKENS_UNAVAILABLE_REASON,
  taskWorkspaceAcpRecoveryCapabilitySchema,
  taskWorkspaceAcpRecoveryIdentitySchema,
  taskWorkspaceAcpRecoveryUnavailableSchema,
  taskWorkspaceCancelCapabilitySchema,
  taskWorkspaceContextUsageSnapshotSchema,
  taskWorkspacePromptCapabilitySchema,
  taskWorkspaceRetryCapabilitySchema,
  taskWorkspaceRetryIdentitySchema,
  taskWorkspaceRunCapabilitiesSchema,
  taskWorkspaceRunDurationSchema,
  taskWorkspaceRunMetadataSchema,
  taskWorkspaceRunRecordIdentitySchema,
  taskWorkspaceRunSchema,
  taskWorkspaceRunUsageSchema,
  taskWorkspaceUnavailableTokenAccountingSchema
} from "./types/taskWorkspaceTypes.js";
export {
  TASK_WORKSPACE_TASK_COST_UNAVAILABLE_REASON,
  taskWorkspaceAgentTimeSchema,
  taskWorkspaceAnnotationSchema,
  taskWorkspaceBlockSchema,
  taskWorkspaceCostAccountingSchema,
  taskWorkspaceDependencyProgressSchema,
  taskWorkspaceInputSchema,
  taskWorkspaceLatestArtifactSchema,
  taskWorkspaceRunItemSchema,
  taskWorkspaceSchema,
  taskWorkspaceWaitingInteractionSchema,
  taskWorkspaceWallClockSchema
} from "./types/taskWorkspaceAggregateTypes.js";
export { remoteBlockExecutionReadModelSchema } from "../schema/remoteExecutionReadModel.js";
export type { RemoteBlockExecutionReadModel } from "../schema/remoteExecutionReadModel.js";
export {
  TASK_WORKSPACE_RUNS_DEFAULT_LIMIT,
  TASK_WORKSPACE_RUNS_MAX_LIMIT,
  desktopRunRecordSchema,
  taskWorkspaceHeaderInputSchema,
  taskWorkspaceListRunsInputSchema,
  taskWorkspaceRunDetailInputSchema,
  taskWorkspaceRunDetailRecordIdentitySchema,
  taskWorkspaceRunDetailSchema,
  taskWorkspaceRunListItemSchema,
  taskWorkspaceRunsCursorSchema,
  taskWorkspaceRunsPageSchema
} from "./types/taskWorkspaceQueryTypes.js";
export type * from "./types.js";

export { normalizeReviewPipelineStepContent } from "./reviewPipelineStepContent.js";

export { resolveDesktopWatchWorkspace } from "./desktopWatchWorkspace.js";
