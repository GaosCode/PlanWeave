import type { AutoRunRetry } from "../autoRunRetry.js";
import type {
  DesktopAutoRunCancellation,
  DesktopAutoRunCommand
} from "./desktopRunInputSchemas.js";
import type {
  DesktopAddBlockInput,
  DesktopAddTaskInput,
  DesktopBlockDetail,
  DesktopCanvasGraphViewModel,
  DesktopCanvasMapLayout,
  DesktopGraphEditResult,
  DesktopGraphDiagnostics,
  DesktopGraphEditValidationInput,
  DesktopGraphViewModel,
  DesktopLayout,
  DesktopProjectExecutionPlan,
  DesktopProjectSnapshot,
  DesktopSearchFilters,
  DesktopSearchProjection,
  DesktopSearchResult,
  DesktopStatistics,
  DesktopTaskDetail,
  DesktopTaskExecutionOrder,
  DesktopTodoGroups
} from "./graphTypes.js";
import type { DesktopProjectSummary, DesktopTaskCanvasSummary } from "./projectTypes.js";
import type { DesktopLayoutIntent } from "./desktopLayoutSchema.js";
import type { ProjectDoctorReport } from "../../types.js";
import type {
  DesktopProjectDoctorRepairConfirmation,
  DesktopProjectReference,
  DesktopTaskTitleSaveOptions,
  DesktopWatchRegistration
} from "./desktopBridgeInputSchemas.js";
import type {
  DesktopProjectPromptRequest,
  DesktopProjectPromptPolicyRequest,
  DesktopProjectRenameIdentity
} from "./desktopProjectRenameInputSchema.js";
import type { ProjectPromptPolicy } from "../../projectPromptPolicy.js";
import type {
  DesktopBlockRunRecordSummary,
  DesktopFeedbackRecord,
  DesktopReviewAttemptSummary,
  DesktopRunRecord
} from "./recordsTypes.js";
import type {
  DesktopReviewPipeline,
  DesktopUpdateReviewPipelineInput
} from "./reviewPipelineTypes.js";
import type { PendingImportTransaction } from "../../package/importRecovery.js";
import type {
  DesktopPackageFileChangeEvent,
  DesktopPackageFileRefreshOptions,
  DesktopPackageFileSyncResult,
  DesktopPackageFileSnapshotRef
} from "./syncTypes.js";
import type {
  DesktopAutoRunActivity,
  DesktopAutoRunActivityEvent,
  DesktopAutoRunEvent,
  DesktopLatestAutoRunSummary,
  DesktopAutoRunOptions,
  DesktopAutoRunRetrospectiveSummary,
  DesktopRuntimeRefreshSnapshot,
  DesktopAutoRunScope,
  DesktopAutoRunState,
  DesktopRuntimeStateChangeEvent,
  DesktopRuntimeResetOptions,
  DesktopRuntimeResetResult
} from "./runTypes.js";
import type { ProducedExecutorPreflightResult } from "../../autoRun/executorPreflightTypes.js";
import type { ClaimResult } from "../../types.js";
import type { CanvasExecutionPolicyInput } from "../graph/editModelTypes.js";
import type {
  DesktopAgentActionIdentity,
  DesktopAgentPromptIdentity,
  DesktopAgentSessionActionIdentity,
  DesktopAgentPromptTurnCancelResult,
  DesktopAgentPromptTurnIdentity,
  DesktopAgentPromptTurnQueryResult,
  DesktopAgentPromptTurnState,
  DesktopSendAgentPromptRequest,
  DesktopAgentActionValue,
  AgentRunControlRespondOutcome,
  DesktopPendingAgentRequest,
  DesktopRunnerRecordSubscriptionInput,
  DesktopRunnerRecordSubscriptionStart,
  DesktopRunnerRecordSubscriptionUpdate
} from "./acpBridgeTypes.js";
import type { ArtifactReference } from "../../autoRun/runnerContractSchemas.js";
import type { AgentFamily, ExecutionHost, RunnerTransport } from "../../types.js";
import type { TaskWorkspace, TaskWorkspaceInput } from "./taskWorkspaceAggregateTypes.js";
import type {
  TaskWorkspaceListRunsInput,
  TaskWorkspaceRunDetail,
  TaskWorkspaceRunDetailInput,
  TaskWorkspaceRunsPage
} from "./taskWorkspaceQueryTypes.js";
import type {
  TaskWorkspaceAcpRecoveryIdentity,
  TaskWorkspaceRetryIdentity
} from "./taskWorkspaceTypes.js";

import type {
  RunnerInteractionActionIdentity,
  RunnerInteractionAudit,
  RunnerInteractionCanvasRef,
  ListPendingRunnerInteractionsResult,
  RespondToRunnerInteractionResult,
  RunnerPermissionInteractionDecision
} from "./acpBridgeTypes.js";

export type TaskWorkspaceAcpRecoveryActionResult = {
  state: DesktopAutoRunState;
  detail: TaskWorkspaceRunDetail;
  nextActions: TaskWorkspaceRunDetail["item"]["run"]["nextActions"];
};

export type DesktopAgentKind = AgentFamily;

export type DesktopAgentToolProfile = {
  kind: DesktopAgentKind;
  runnerKind: RunnerTransport;
  name: string;
  command: string;
  versionArgs: string[];
  reportsVersion?: boolean;
  execArgs: string[];
  fullAccessArgs: string[];
  /**
   * Optional package install command shown when this entry is missing
   * (for example a separate ACP adapter npm package).
   */
  installCommand?: string | null;
  /**
   * Optional external login commands shown when interactive authentication is required.
   */
  loginCommands?: string[] | null;
};

/** @deprecated Use DesktopAgentToolProfile. */
export type DesktopAgentCliProfile = DesktopAgentToolProfile;

export type DesktopAgentDetection = DesktopAgentToolProfile & {
  executionHost?: ExecutionHost;
  installed: boolean;
  version: string | null;
  unavailableReason: string | null;
};

export type DesktopWslEnvironment = {
  supported: boolean;
  available: boolean;
  distributions: string[];
  unavailableReason: string | null;
};

export type DesktopAgentCapabilityProbeInput = {
  agentKind: DesktopAgentKind;
  projectRoot?: string | null;
};

export type DesktopAgentCapabilityProbeResult = Pick<
  ProducedExecutorPreflightResult,
  | "ok"
  | "message"
  | "failureCode"
  | "agentInfo"
  | "authentication"
  | "capabilities"
  | "sessionConfig"
  | "checks"
> & {
  agentKind: DesktopAgentKind;
  executionHost: ExecutionHost;
};

export type DesktopRuntimeToolAvailability = {
  tmux: {
    available: boolean;
    command: "tmux";
  };
};

export type DesktopTerminalAppId = "terminal" | "iterm2" | "ghostty";

export type DesktopTerminalAttachMode = "readOnly" | "interactive";

export type DesktopTerminalAppDetection = {
  appId: DesktopTerminalAppId;
  label: string;
  available: boolean;
  iconDataUrl: string | null;
  unavailableReason: string | null;
};

export type DesktopDevelopmentToolId =
  | "vscode"
  | "cursor"
  | "finder"
  | "terminal"
  | "iterm2"
  | "ghostty"
  | "xcode"
  | "android-studio"
  | "goland"
  | "pycharm";

export type DesktopDevelopmentToolDetection = {
  toolId: DesktopDevelopmentToolId;
  label: string;
  available: boolean;
  iconDataUrl: string | null;
  iconUnavailableReason: string | null;
  unavailableReason: string | null;
};

export type DesktopOpenRunTerminalInput = {
  ref: DesktopCanvasReference;
  recordId: string;
  appId: DesktopTerminalAppId;
  mode?: DesktopTerminalAttachMode;
};

export type DesktopOpenRunTerminalResult = {
  appId: DesktopTerminalAppId;
  tmuxSessionId: string;
  mode: DesktopTerminalAttachMode;
};

export type DesktopOpenTerminalInput = {
  ref: DesktopCanvasReference;
  appId: DesktopTerminalAppId;
  recordId?: string | null;
};

export type DesktopOpenTerminalResult = {
  appId: DesktopTerminalAppId;
  cwd: string;
};

export type DesktopTerminalPreferences = {
  defaultTerminalAppId: DesktopTerminalAppId | null;
};

export type DesktopRunTerminalUnavailableReason =
  | "no_tmux_session"
  | "tmux_unavailable"
  | "tmux_session_not_running"
  | "record_unavailable";

export type DesktopRunTerminalAvailabilityInput = {
  ref: DesktopCanvasReference;
  recordIds: string[];
};

export type DesktopRunTerminalAvailability = {
  recordId: string;
  tmuxSessionId: string | null;
  available: boolean;
  unavailableReason: DesktopRunTerminalUnavailableReason | null;
};

type DesktopWriteOwner = DesktopProjectPromptRequest["expectedIdentity"];

export type DesktopCanvasWriteReference = DesktopCanvasReference &
  ({ expectedIdentity: DesktopWriteOwner } | { inspector: true });

export type DesktopCanvasReference = {
  expectedIdentity?: DesktopWriteOwner;
  projectRoot: string;
  canvasId?: string | null;
};

export type {
  DesktopProjectDoctorRepairConfirmation,
  DesktopProjectReference,
  DesktopWatchRegistration
} from "./desktopBridgeInputSchemas.js";
export type { DesktopProjectRenameIdentity } from "./desktopProjectRenameInputSchema.js";

export type DesktopPromptSaveOptions = {
  baseGraphVersion?: string;
  basePromptHash?: string;
};

type DesktopLayoutBridgeValue = DesktopLayout & { layoutBase?: DesktopLayout };

export type DesktopBridgeApi = {
  listProjects(): Promise<DesktopProjectSummary[]>;
  checkProjectDoctor(reference: DesktopProjectReference): Promise<ProjectDoctorReport>;
  repairProjectDoctor(
    reference: DesktopProjectReference,
    confirmation: DesktopProjectDoctorRepairConfirmation,
    expectedIdentity: DesktopWriteOwner
  ): Promise<ProjectDoctorReport>;
  chooseProjectFolder(): Promise<string | null>;
  chooseSourceRootFolder(): Promise<string | null>;
  openProjectInDevelopmentTool(rootPath: string, toolId: DesktopDevelopmentToolId): Promise<void>;
  revealProjectInFinder(rootPath: string): Promise<void>;
  revealPathInFinder(path: string): Promise<void>;
  revealTaskCanvasInFinder(projectRoot: string, canvasId: string): Promise<void>;
  revealTaskInFinder(ref: DesktopCanvasReference, taskId: string): Promise<void>;
  detectAgentTools(): Promise<DesktopAgentDetection[]>;
  detectWslEnvironment(): Promise<DesktopWslEnvironment>;
  detectRuntimeTools(): Promise<DesktopRuntimeToolAvailability>;
  detectTerminalApps(): Promise<DesktopTerminalAppDetection[]>;
  detectDevelopmentTools(): Promise<DesktopDevelopmentToolDetection[]>;
  getTerminalPreferences(): Promise<DesktopTerminalPreferences>;
  updateTerminalPreferences(
    patch: Partial<DesktopTerminalPreferences>
  ): Promise<DesktopTerminalPreferences>;
  getRunTerminalAvailability(
    input: DesktopRunTerminalAvailabilityInput
  ): Promise<DesktopRunTerminalAvailability[]>;
  openTerminal(input: DesktopOpenTerminalInput): Promise<DesktopOpenTerminalResult>;
  openRunTerminal(input: DesktopOpenRunTerminalInput): Promise<DesktopOpenRunTerminalResult>;
  testExecutorProfile(
    ref: DesktopCanvasReference,
    executorName: string
  ): Promise<ProducedExecutorPreflightResult>;
  probeDesktopAgentCapabilities(
    input: DesktopAgentCapabilityProbeInput
  ): Promise<DesktopAgentCapabilityProbeResult>;
  openBlockInspectorWindow(input: {
    blockRef: string;
    canvas: DesktopCanvasWriteReference;
    language: string;
  }): Promise<void>;
  openTaskInspectorWindow(input: {
    taskId: string;
    canvas: DesktopCanvasWriteReference;
    language: string;
  }): Promise<void>;
  openProject(input: { projectId?: string; rootPath?: string }): Promise<DesktopProjectSummary>;
  initOrOpenProject(rootPath: string): Promise<DesktopProjectSummary>;
  removeProject(projectId: string, expectedIdentity: DesktopWriteOwner): Promise<void>;
  renameProject(
    projectId: string,
    name: string,
    expectedIdentity: DesktopProjectRenameIdentity
  ): Promise<DesktopProjectSummary>;
  linkProjectSourceRoot(
    projectId: string,
    sourceRoot: string,
    expectedIdentity: DesktopWriteOwner
  ): Promise<DesktopProjectSummary>;
  unlinkProjectSourceRoot(
    projectId: string,
    expectedIdentity: DesktopWriteOwner
  ): Promise<DesktopProjectSummary>;
  createTaskCanvas(
    projectRoot: string,
    input: undefined | { name?: string | null },
    expectedIdentity: DesktopWriteOwner
  ): Promise<DesktopTaskCanvasSummary>;
  duplicateTaskCanvas(
    projectRoot: string,
    canvasId: string,
    input: undefined | { name?: string | null },
    expectedIdentity: DesktopWriteOwner
  ): Promise<DesktopTaskCanvasSummary>;
  createProjectFromTaskCanvas(
    projectRoot: string,
    canvasId: string,
    input: undefined | { name?: string | null },
    expectedIdentity: DesktopWriteOwner
  ): Promise<DesktopProjectSummary>;
  renameTaskCanvas(
    projectRoot: string,
    canvasId: string,
    name: string,
    expectedIdentity: DesktopWriteOwner
  ): Promise<DesktopTaskCanvasSummary>;
  removeTaskCanvas(
    projectRoot: string,
    canvasId: string,
    expectedIdentity: DesktopWriteOwner
  ): Promise<DesktopTaskCanvasSummary[]>;
  selectTaskCanvas(
    projectRoot: string,
    canvasId: string,
    expectedIdentity: DesktopProjectPromptRequest["expectedIdentity"]
  ): Promise<string>;
  getActiveTaskCanvasId(
    projectRoot: string,
    expectedIdentity: DesktopProjectPromptRequest["expectedIdentity"]
  ): Promise<string | null>;
  getProjectOverview(projectRoot: string | DesktopProjectReference): Promise<DesktopProjectSummary>;
  getCanvasGraphViewModel(projectRoot: string): Promise<DesktopCanvasGraphViewModel>;
  getCanvasMapLayout(projectRoot: string): Promise<DesktopCanvasMapLayout>;
  /**
   * Transport payload is untrusted. Callers may pass a structured layout object;
   * main/runtime must Zod-parse before write (see saveCanvasMapLayout runtime API).
   */
  saveCanvasMapLayout(
    projectRoot: string,
    layout: unknown,
    expectedIdentity: DesktopWriteOwner
  ): Promise<DesktopCanvasMapLayout>;
  resetCanvasMapLayout(
    projectRoot: string,
    expectedIdentity: DesktopWriteOwner
  ): Promise<DesktopCanvasMapLayout>;
  getDesktopProjectSnapshot(
    ref: DesktopCanvasReference,
    expectedIdentity: DesktopProjectPromptRequest["expectedIdentity"]
  ): Promise<DesktopProjectSnapshot & { layout: DesktopLayoutBridgeValue | null }>;
  getDesktopGraphDiagnostics(ref: DesktopCanvasReference): Promise<DesktopGraphDiagnostics>;
  getGraphViewModel(ref: DesktopCanvasReference): Promise<DesktopGraphViewModel>;
  getTaskDetail(ref: DesktopCanvasReference, taskId: string): Promise<DesktopTaskDetail>;
  getTaskWorkspace(input: TaskWorkspaceInput): Promise<TaskWorkspace>;
  listTaskWorkspaceRuns(input: TaskWorkspaceListRunsInput): Promise<TaskWorkspaceRunsPage>;
  getTaskWorkspaceRunDetail(input: TaskWorkspaceRunDetailInput): Promise<TaskWorkspaceRunDetail>;
  retryTaskWorkspaceRun(
    identity: TaskWorkspaceRetryIdentity,
    expectedIdentity: DesktopWriteOwner
  ): Promise<DesktopAutoRunState>;
  recoverTaskWorkspaceAcpRun(
    identity: TaskWorkspaceAcpRecoveryIdentity,
    audit: { source: string; reason: string },
    expectedIdentity: DesktopWriteOwner
  ): Promise<TaskWorkspaceAcpRecoveryActionResult>;
  getBlockDetail(ref: DesktopCanvasReference, blockRef: string): Promise<DesktopBlockDetail>;
  getTaskExecutionOrder(
    ref: DesktopCanvasReference,
    taskId: string
  ): Promise<DesktopTaskExecutionOrder>;
  getTodoGroups(projectRoot: string): Promise<DesktopTodoGroups>;
  getProjectExecutionPlan(projectRoot: string): Promise<DesktopProjectExecutionPlan>;
  readGlobalPrompt(): Promise<string>;
  updateGlobalPrompt(markdown: string): Promise<string>;
  readProjectPrompt(
    projectRoot: string,
    expectedIdentity: DesktopProjectPromptRequest["expectedIdentity"]
  ): Promise<string>;
  updateProjectPrompt(
    projectRoot: string,
    markdown: string,
    expectedIdentity: DesktopProjectPromptRequest["expectedIdentity"]
  ): Promise<string>;
  readProjectPromptPolicy(
    projectRoot: string,
    expectedIdentity: DesktopProjectPromptRequest["expectedIdentity"]
  ): Promise<ProjectPromptPolicy>;
  updateProjectPromptPolicy(
    projectRoot: string,
    patch: DesktopProjectPromptPolicyRequest["patch"],
    expectedIdentity: DesktopProjectPromptPolicyRequest["expectedIdentity"]
  ): Promise<ProjectPromptPolicy>;
  listPendingImportRecoveries(projectRoot: string): Promise<PendingImportTransaction[]>;
  rollbackPendingImportRecovery(
    projectRoot: string,
    transactionId: string,
    expectedIdentity: DesktopWriteOwner
  ): Promise<void>;
  listBlockRunRecords(
    ref: DesktopCanvasReference,
    blockRef: string
  ): Promise<DesktopBlockRunRecordSummary[]>;
  getRunRecord(ref: DesktopCanvasReference, recordId: string): Promise<DesktopRunRecord>;
  getReviewAttempts(
    ref: DesktopCanvasReference,
    blockRef: string
  ): Promise<DesktopReviewAttemptSummary[]>;
  getFeedbackRecords(
    ref: DesktopCanvasReference,
    blockRef: string
  ): Promise<DesktopFeedbackRecord[]>;
  getReviewPipeline(ref: DesktopCanvasReference, taskId: string): Promise<DesktopReviewPipeline>;
  updateReviewPipeline(
    ref: DesktopCanvasWriteReference,
    taskId: string,
    input: DesktopUpdateReviewPipelineInput
  ): Promise<DesktopGraphEditResult>;
  updateCanvasExecutionPolicy(
    ref: DesktopCanvasWriteReference,
    input: CanvasExecutionPolicyInput
  ): Promise<DesktopGraphEditResult>;
  addTaskNode(
    ref: DesktopCanvasWriteReference,
    input: DesktopAddTaskInput
  ): Promise<DesktopGraphEditResult>;
  addBlock(
    ref: DesktopCanvasWriteReference,
    input: DesktopAddBlockInput
  ): Promise<DesktopGraphEditResult>;
  removeTaskNode(ref: DesktopCanvasWriteReference, taskId: string): Promise<DesktopGraphEditResult>;
  removeBlock(ref: DesktopCanvasWriteReference, blockRef: string): Promise<DesktopGraphEditResult>;
  validateGraphEdit(
    ref: DesktopCanvasReference,
    input: DesktopGraphEditValidationInput
  ): Promise<DesktopGraphEditResult>;
  updateTaskTitle(
    ref: DesktopCanvasWriteReference,
    taskId: string,
    title: string,
    options?: DesktopTaskTitleSaveOptions
  ): Promise<DesktopGraphEditResult>;
  updateTaskPrompt(
    ref: DesktopCanvasWriteReference,
    taskId: string,
    markdown: string,
    options?: DesktopPromptSaveOptions
  ): Promise<DesktopGraphEditResult>;
  updateBlockTitle(
    ref: DesktopCanvasWriteReference,
    blockRef: string,
    title: string
  ): Promise<DesktopGraphEditResult>;
  updateBlockPrompt(
    ref: DesktopCanvasWriteReference,
    blockRef: string,
    markdown: string,
    options?: DesktopPromptSaveOptions
  ): Promise<DesktopGraphEditResult>;
  updateTaskExecutor(
    ref: DesktopCanvasWriteReference,
    taskId: string,
    executorName: string | null
  ): Promise<DesktopGraphEditResult>;
  updateBlockExecutor(
    ref: DesktopCanvasWriteReference,
    blockRef: string,
    executorName: string | null
  ): Promise<DesktopGraphEditResult>;
  addDependencyEdge(
    ref: DesktopCanvasWriteReference,
    fromTaskId: string,
    toTaskId: string,
    baseGraphVersion?: string,
    layoutSnapshot?: DesktopLayoutBridgeValue,
    layoutIntent?: DesktopLayoutIntent
  ): Promise<DesktopGraphEditResult>;
  removeDependencyEdge(
    ref: DesktopCanvasWriteReference,
    fromTaskId: string,
    toTaskId: string,
    baseGraphVersion?: string,
    layoutSnapshot?: DesktopLayoutBridgeValue,
    layoutIntent?: DesktopLayoutIntent
  ): Promise<DesktopGraphEditResult>;
  reconnectDependencyEdge(
    ref: DesktopCanvasWriteReference,
    fromTaskId: string,
    oldToTaskId: string,
    newFromTaskId: string,
    newToTaskId: string,
    baseGraphVersion?: string,
    layoutSnapshot?: DesktopLayoutBridgeValue,
    layoutIntent?: DesktopLayoutIntent
  ): Promise<DesktopGraphEditResult>;
  undoPlanGraphCommand(
    ref: DesktopCanvasReference,
    expectedIdentity: DesktopProjectPromptRequest["expectedIdentity"]
  ): Promise<DesktopGraphEditResult>;
  redoPlanGraphCommand(
    ref: DesktopCanvasReference,
    expectedIdentity: DesktopProjectPromptRequest["expectedIdentity"]
  ): Promise<DesktopGraphEditResult>;
  getDesktopLayout(ref: DesktopCanvasReference): Promise<DesktopLayoutBridgeValue>;
  saveDesktopLayout(
    ref: DesktopCanvasWriteReference,
    layout: DesktopLayoutBridgeValue,
    intent?: DesktopLayoutIntent
  ): Promise<DesktopLayoutBridgeValue>;
  resetDesktopLayout(
    ref: DesktopCanvasWriteReference,
    intent?: DesktopLayoutIntent
  ): Promise<DesktopLayoutBridgeValue>;
  applyCanvasLaneLayout(
    ref: DesktopCanvasWriteReference,
    intent?: DesktopLayoutIntent
  ): Promise<DesktopLayoutBridgeValue>;
  createPackageFileSnapshot(ref: DesktopCanvasReference): Promise<DesktopPackageFileSnapshotRef>;
  detectPackageFileChanges(
    ref: DesktopCanvasReference,
    snapshotId?: string | null
  ): Promise<DesktopPackageFileSyncResult>;
  refreshChangedPackagePrompts(
    ref: DesktopCanvasWriteReference,
    snapshotId?: string | null
  ): Promise<DesktopPackageFileSyncResult>;
  refreshPackageFileChanges(
    ref: DesktopCanvasWriteReference,
    options?: DesktopPackageFileRefreshOptions
  ): Promise<DesktopPackageFileSyncResult>;
  getDirtyPromptRefs(ref: DesktopCanvasReference): Promise<string[]>;
  watchPackageFiles(ref: DesktopWatchRegistration): Promise<void>;
  unwatchPackageFiles(ref: DesktopWatchRegistration): Promise<void>;
  watchRuntimeState(ref: DesktopWatchRegistration): Promise<void>;
  unwatchRuntimeState(ref: DesktopWatchRegistration): Promise<void>;
  onPackageFileChanged(callback: (event: DesktopPackageFileChangeEvent) => void): () => void;
  onRuntimeStateChanged(callback: (event: DesktopRuntimeStateChangeEvent) => void): () => void;
  onAutoRunChanged(callback: (event: DesktopAutoRunEvent) => void): () => void;
  onAutoRunActivityChanged(callback: (event: DesktopAutoRunActivityEvent) => void): () => void;
  subscribeRunnerRecord(
    input: Omit<DesktopRunnerRecordSubscriptionInput, "subscriptionId">,
    callback: (update: DesktopRunnerRecordSubscriptionUpdate) => void
  ): Promise<DesktopRunnerRecordSubscriptionStart & { unsubscribe(): Promise<void> }>;
  revealRunnerRecordArtifact(
    ref: DesktopCanvasReference,
    recordId: string,
    artifact: ArtifactReference
  ): Promise<void>;
  listPendingAgentRequests(
    identity: DesktopAgentActionIdentity
  ): Promise<DesktopPendingAgentRequest[]>;
  respondToAgentRequest(
    ref: DesktopCanvasWriteReference,
    recordId: string,
    identity: DesktopAgentActionIdentity,
    outcome: AgentRunControlRespondOutcome
  ): Promise<void>;
  respondToAgentAuthenticationRequest(
    identity: DesktopAgentActionIdentity,
    value: DesktopAgentActionValue
  ): Promise<void>;
  listPendingRunnerInteractions(
    ref: RunnerInteractionCanvasRef
  ): Promise<ListPendingRunnerInteractionsResult>;
  respondToRunnerInteraction(
    ref: RunnerInteractionCanvasRef & DesktopCanvasWriteReference,
    action: RunnerInteractionActionIdentity,
    decision: RunnerPermissionInteractionDecision,
    audit: RunnerInteractionAudit
  ): Promise<RespondToRunnerInteractionResult>;
  cancelAgentRun(
    ref: DesktopCanvasWriteReference,
    recordId: string,
    identity: DesktopAgentSessionActionIdentity
  ): Promise<void>;
  sendAgentPrompt(
    request: DesktopSendAgentPromptRequest,
    expectedIdentity: DesktopWriteOwner | "inspector"
  ): Promise<DesktopAgentPromptTurnState>;
  getAgentPromptTurn(
    identity: DesktopAgentPromptTurnIdentity
  ): Promise<DesktopAgentPromptTurnQueryResult>;
  getCurrentAgentPromptTurn(
    identity: DesktopAgentPromptIdentity
  ): Promise<DesktopAgentPromptTurnQueryResult>;
  cancelAgentPromptTurn(
    identity: DesktopAgentPromptTurnIdentity,
    expectedIdentity: DesktopWriteOwner | "inspector"
  ): Promise<DesktopAgentPromptTurnCancelResult>;
  cancelPendingAutoRunRetry(requestId: string): Promise<void>;
  preflightAutoRunRetry(
    ref: DesktopCanvasWriteReference,
    retry: AutoRunRetry,
    coordinatedScope?: boolean
  ): Promise<void>;
  captureAutoRunRetry(
    ref: DesktopCanvasWriteReference,
    scope: DesktopAutoRunScope,
    blockRef: string,
    owner: AutoRunRetry["owner"]
  ): Promise<AutoRunRetry>;
  startAutoRun(
    ref: DesktopCanvasWriteReference,
    scope: DesktopAutoRunScope,
    stepLimit?: number,
    options?: DesktopAutoRunOptions,
    retry?: AutoRunRetry
  ): Promise<DesktopAutoRunState>;
  /**
   * Dry-run the next claim unit (same readiness as Auto Run claimNext).
   * Does not mutate runtime state.
   */
  previewClaimNext(
    ref: DesktopCanvasReference,
    scope: DesktopAutoRunScope,
    options?: { parallel?: boolean }
  ): Promise<ClaimResult>;
  resetRuntimeState(
    ref: DesktopCanvasWriteReference,
    options?: DesktopRuntimeResetOptions
  ): Promise<DesktopRuntimeResetResult>;
  unblockBlock(
    ref: DesktopCanvasWriteReference,
    blockRef: string,
    reason: string,
    condition?: { retry: AutoRunRetry; remote: true }
  ): Promise<undefined | { kind: "already_ready"; message: string }>;
  /**
   * Mark an in-progress block blocked and remove it from currentRefs with a non-empty reason.
   */
  markBlockedBlock(
    ref: DesktopCanvasWriteReference,
    blockRef: string,
    reason: string
  ): Promise<void>;
  /**
   * Dispatch-claim a ready implementation block when dependencies allow.
   * Returns ClaimResult so the UI can surface refused dispatch reasons.
   */
  dispatchBlock(ref: DesktopCanvasWriteReference, blockRef: string): Promise<ClaimResult>;
  pauseAutoRun(
    runId: string,
    expectedStatePath: string | undefined,
    expectedIdentity: DesktopWriteOwner | DesktopAutoRunCommand
  ): Promise<DesktopAutoRunState>;
  resumeAutoRun(
    runId: string,
    expectedStatePath: string | undefined,
    expectedIdentity: DesktopWriteOwner | DesktopAutoRunCommand
  ): Promise<DesktopAutoRunState>;
  stopAutoRun(
    runId: string,
    expectedStatePath: string | undefined,
    owner: DesktopWriteOwner | DesktopAutoRunCancellation | DesktopAutoRunCommand
  ): Promise<DesktopAutoRunState>;
  getAutoRunState(
    runId: string,
    cancelledStart?: DesktopAutoRunCancellation
  ): Promise<DesktopAutoRunState>;
  getLatestAutoRunSummary(ref: DesktopCanvasReference): Promise<DesktopAutoRunState | null>;
  listActiveAutoRunBlockRefs(ref: DesktopCanvasReference): Promise<string[]>;
  getAutoRunActivity(ref: DesktopCanvasReference): Promise<DesktopAutoRunActivity>;
  getLatestAutoRunSummaryWithDiagnostics(
    ref: DesktopCanvasReference
  ): Promise<DesktopLatestAutoRunSummary>;
  getDesktopRuntimeRefresh(ref: DesktopCanvasReference): Promise<DesktopRuntimeRefreshSnapshot>;
  getAutoRunRetrospective(
    ref: DesktopCanvasReference,
    runId: string
  ): Promise<DesktopAutoRunRetrospectiveSummary | null>;
  getLatestAutoRunRetrospective(
    ref: DesktopCanvasReference
  ): Promise<DesktopAutoRunRetrospectiveSummary | null>;
  getStatistics(projectRoot: string): Promise<DesktopStatistics>;
  searchProject(
    projectRoot: string,
    query: string,
    filters?: DesktopSearchFilters
  ): Promise<DesktopSearchResult[]>;
  searchProjectWithDiagnostics(
    projectRoot: string,
    query: string,
    filters?: DesktopSearchFilters
  ): Promise<DesktopSearchProjection>;
};
