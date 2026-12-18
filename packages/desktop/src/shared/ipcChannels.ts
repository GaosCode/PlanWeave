import { needsWorkspaceOwner } from "./workspaceWritePolicy.js";
import type { DesktopBridgeApi } from "@planweave-ai/runtime";

export type DesktopBridgeSubscriptionMethod =
  | "onPackageFileChanged"
  | "onRuntimeStateChanged"
  | "onAutoRunChanged"
  | "onAutoRunActivityChanged"
  | "subscribeRunnerRecord";
export type DesktopBridgeInvokeMethod = Exclude<
  keyof DesktopBridgeApi,
  DesktopBridgeSubscriptionMethod
>;

export const desktopBridgeWatchInvokeMethods = [
  "watchPackageFiles",
  "unwatchPackageFiles",
  "watchRuntimeState",
  "unwatchRuntimeState"
] as const satisfies readonly DesktopBridgeInvokeMethod[];

export type DesktopBridgeWatchInvokeMethod = (typeof desktopBridgeWatchInvokeMethods)[number];
export type DesktopBridgeMainInvokeMethod = Exclude<
  DesktopBridgeInvokeMethod,
  DesktopBridgeWatchInvokeMethod
>;

export const desktopBridgeInvokeChannels = {
  addBlock: "planweave:addBlock",
  addDependencyEdge: "planweave:addDependencyEdge",
  addTaskNode: "planweave:addTaskNode",
  applyCanvasLaneLayout: "planweave:applyCanvasLaneLayout",
  cancelAgentRun: "planweave:cancelAgentRun",
  cancelAgentPromptTurn: "planweave:cancelAgentPromptTurn",
  checkProjectDoctor: "planweave:checkProjectDoctor",
  sendAgentPrompt: "planweave:sendAgentPrompt",
  chooseProjectFolder: "planweave:chooseProjectFolder",
  chooseSourceRootFolder: "planweave:chooseSourceRootFolder",
  createPackageFileSnapshot: "planweave:createPackageFileSnapshot",
  createProjectFromTaskCanvas: "planweave:createProjectFromTaskCanvas",
  createTaskCanvas: "planweave:createTaskCanvas",
  detectAgentTools: "planweave:detectAgentTools",
  detectWslEnvironment: "planweave:detectWslEnvironment",
  detectRuntimeTools: "planweave:detectRuntimeTools",
  detectPackageFileChanges: "planweave:detectPackageFileChanges",
  detectTerminalApps: "planweave:detectTerminalApps",
  detectDevelopmentTools: "planweave:detectDevelopmentTools",
  duplicateTaskCanvas: "planweave:duplicateTaskCanvas",
  getAutoRunRetrospective: "planweave:getAutoRunRetrospective",
  getAutoRunActivity: "planweave:getAutoRunActivity",
  getAgentPromptTurn: "planweave:getAgentPromptTurn",
  getCurrentAgentPromptTurn: "planweave:getCurrentAgentPromptTurn",
  getAutoRunState: "planweave:getAutoRunState",
  getBlockDetail: "planweave:getBlockDetail",
  getCanvasGraphViewModel: "planweave:getCanvasGraphViewModel",
  getCanvasMapLayout: "planweave:getCanvasMapLayout",
  getDesktopLayout: "planweave:getDesktopLayout",
  getDesktopGraphDiagnostics: "planweave:getDesktopGraphDiagnostics",
  getDesktopProjectSnapshot: "planweave:getDesktopProjectSnapshot",
  getDesktopRuntimeRefresh: "planweave:getDesktopRuntimeRefresh",
  getDirtyPromptRefs: "planweave:getDirtyPromptRefs",
  getFeedbackRecords: "planweave:getFeedbackRecords",
  getGraphViewModel: "planweave:getGraphViewModel",
  getLatestAutoRunRetrospective: "planweave:getLatestAutoRunRetrospective",
  getLatestAutoRunSummary: "planweave:getLatestAutoRunSummary",
  getLatestAutoRunSummaryWithDiagnostics: "planweave:getLatestAutoRunSummaryWithDiagnostics",
  getProjectExecutionPlan: "planweave:getProjectExecutionPlan",
  getActiveTaskCanvasId: "planweave:getActiveTaskCanvasId",
  getProjectOverview: "planweave:getProjectOverview",
  getRunTerminalAvailability: "planweave:getRunTerminalAvailability",
  getReviewAttempts: "planweave:getReviewAttempts",
  getReviewPipeline: "planweave:getReviewPipeline",
  getRunRecord: "planweave:getRunRecord",
  listPendingAgentRequests: "planweave:listPendingAgentRequests",
  listPendingRunnerInteractions: "planweave:listPendingRunnerInteractions",
  getStatistics: "planweave:getStatistics",
  getTaskDetail: "planweave:getTaskDetail",
  getTaskWorkspace: "planweave:getTaskWorkspace",
  listTaskWorkspaceRuns: "planweave:listTaskWorkspaceRuns",
  getTaskWorkspaceRunDetail: "planweave:getTaskWorkspaceRunDetail",
  retryTaskWorkspaceRun: "planweave:retryTaskWorkspaceRun",
  recoverTaskWorkspaceAcpRun: "planweave:recoverTaskWorkspaceAcpRun",
  getTaskExecutionOrder: "planweave:getTaskExecutionOrder",
  getTerminalPreferences: "planweave:getTerminalPreferences",
  getTodoGroups: "planweave:getTodoGroups",
  initOrOpenProject: "planweave:initOrOpenProject",
  listBlockRunRecords: "planweave:listBlockRunRecords",
  listPendingImportRecoveries: "planweave:listPendingImportRecoveries",
  listProjects: "planweave:listProjects",
  linkProjectSourceRoot: "planweave:linkProjectSourceRoot",
  listActiveAutoRunBlockRefs: "planweave:listActiveAutoRunBlockRefs",
  openBlockInspectorWindow: "planweave:openBlockInspectorWindow",
  openProjectInDevelopmentTool: "planweave:openProjectInDevelopmentTool",
  openTerminal: "planweave:openTerminal",
  openRunTerminal: "planweave:openRunTerminal",
  openTaskInspectorWindow: "planweave:openTaskInspectorWindow",
  openProject: "planweave:openProject",
  pauseAutoRun: "planweave:pauseAutoRun",
  probeDesktopAgentCapabilities: "planweave:probeDesktopAgentCapabilities",
  refreshChangedPackagePrompts: "planweave:refreshChangedPackagePrompts",
  refreshPackageFileChanges: "planweave:refreshPackageFileChanges",
  readGlobalPrompt: "planweave:readGlobalPrompt",
  readProjectPrompt: "planweave:readProjectPrompt",
  readProjectPromptPolicy: "planweave:readProjectPromptPolicy",
  renameProject: "planweave:renameProject",
  renameTaskCanvas: "planweave:renameTaskCanvas",
  removeBlock: "planweave:removeBlock",
  removeDependencyEdge: "planweave:removeDependencyEdge",
  removeProject: "planweave:removeProject",
  removeTaskCanvas: "planweave:removeTaskCanvas",
  removeTaskNode: "planweave:removeTaskNode",
  reconnectDependencyEdge: "planweave:reconnectDependencyEdge",
  redoPlanGraphCommand: "planweave:redoPlanGraphCommand",
  repairProjectDoctor: "planweave:repairProjectDoctor",
  resetDesktopLayout: "planweave:resetDesktopLayout",
  resetCanvasMapLayout: "planweave:resetCanvasMapLayout",
  resetRuntimeState: "planweave:resetRuntimeState",
  resumeAutoRun: "planweave:resumeAutoRun",
  revealPathInFinder: "planweave:revealPathInFinder",
  revealRunnerRecordArtifact: "planweave:revealRunnerRecordArtifact",
  revealProjectInFinder: "planweave:revealProjectInFinder",
  revealTaskCanvasInFinder: "planweave:revealTaskCanvasInFinder",
  revealTaskInFinder: "planweave:revealTaskInFinder",
  rollbackPendingImportRecovery: "planweave:rollbackPendingImportRecovery",
  saveCanvasMapLayout: "planweave:saveCanvasMapLayout",
  saveDesktopLayout: "planweave:saveDesktopLayout",
  searchProject: "planweave:searchProject",
  searchProjectWithDiagnostics: "planweave:searchProjectWithDiagnostics",
  selectTaskCanvas: "planweave:selectTaskCanvas",
  cancelPendingAutoRunRetry: "planweave:cancelPendingAutoRunRetry",
  preflightAutoRunRetry: "planweave:preflightAutoRunRetry",
  captureAutoRunRetry: "planweave:captureAutoRunRetry",
  startAutoRun: "planweave:startAutoRun",
  previewClaimNext: "planweave:previewClaimNext",
  stopAutoRun: "planweave:stopAutoRun",
  respondToAgentRequest: "planweave:respondToAgentRequest",
  respondToAgentAuthenticationRequest: "planweave:respondToAgentAuthenticationRequest",
  respondToRunnerInteraction: "planweave:respondToRunnerInteraction",
  testExecutorProfile: "planweave:testExecutorProfile",
  unblockBlock: "planweave:unblockBlock",
  markBlockedBlock: "planweave:markBlockedBlock",
  dispatchBlock: "planweave:dispatchBlock",
  unlinkProjectSourceRoot: "planweave:unlinkProjectSourceRoot",
  unwatchPackageFiles: "planweave:unwatchPackageFiles",
  unwatchRuntimeState: "planweave:unwatchRuntimeState",
  updateBlockExecutor: "planweave:updateBlockExecutor",
  updateBlockPrompt: "planweave:updateBlockPrompt",
  updateBlockTitle: "planweave:updateBlockTitle",
  updateCanvasExecutionPolicy: "planweave:updateCanvasExecutionPolicy",
  updateGlobalPrompt: "planweave:updateGlobalPrompt",
  updateProjectPrompt: "planweave:updateProjectPrompt",
  updateReviewPipeline: "planweave:updateReviewPipeline",
  updateTerminalPreferences: "planweave:updateTerminalPreferences",
  updateProjectPromptPolicy: "planweave:updateProjectPromptPolicy",
  updateTaskExecutor: "planweave:updateTaskExecutor",
  updateTaskPrompt: "planweave:updateTaskPrompt",
  updateTaskTitle: "planweave:updateTaskTitle",
  undoPlanGraphCommand: "planweave:undoPlanGraphCommand",
  validateGraphEdit: "planweave:validateGraphEdit",
  watchPackageFiles: "planweave:watchPackageFiles",
  watchRuntimeState: "planweave:watchRuntimeState"
} as const satisfies Record<DesktopBridgeInvokeMethod, string>;

export const desktopCommandChannels: ReadonlySet<string> = new Set([
  ...(Object.keys(desktopBridgeInvokeChannels) as DesktopBridgeInvokeMethod[])
    .filter(needsWorkspaceOwner)
    .map((method) => desktopBridgeInvokeChannels[method]),
  desktopBridgeInvokeChannels.updateProjectPrompt,
  desktopBridgeInvokeChannels.updateProjectPromptPolicy,
  desktopBridgeInvokeChannels.getDesktopProjectSnapshot,
  desktopBridgeInvokeChannels.readProjectPrompt,
  desktopBridgeInvokeChannels.readProjectPromptPolicy,
  desktopBridgeInvokeChannels.getActiveTaskCanvasId
]);

export const packageFileChangedChannel = "planweave:packageFileChanged";
export const runtimeStateChangedChannel = "planweave:runtimeStateChanged";
export const autoRunChangedChannel = "planweave:autoRunChanged";
export const autoRunActivityChangedChannel = "planweave:autoRunActivityChanged";
export const runnerRecordSubscribeChannel = "planweave:runnerRecordSubscribe";
export const runnerRecordUnsubscribeChannel = "planweave:runnerRecordUnsubscribe";
export const runnerRecordEventChannel = "planweave:runnerRecordEvent";
export const cliInstallationInvokeChannels = {
  detect: "planweave-cli:detectInstallation",
  copyInstallCommand: "planweave-cli:copyInstallCommand"
} as const;
