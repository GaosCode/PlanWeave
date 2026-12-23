import { resolveResultsPath } from "./resultPaths.js";
import { createHash } from "node:crypto";
import { createBlockedRecord } from "./blockedRecord.js";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { isNodeFileNotFoundError, optionalReaddir } from "../fs/optionalFile.js";
import { withExecutionStateLock } from "./executionStateBoundary.js";
import { parseBlockRef } from "../graph/compileTaskGraph.js";
import { readJsonFile, writeJsonFile } from "../json.js";
import { loadPackage } from "../package/loadPackage.js";
import { writeState } from "../state.js";
import type {
  ExecutionGraphSession,
  FeedbackStatus,
  PackageWorkspaceRef,
  ProjectWorkspace,
  ReviewResult,
  SubmitReviewResult,
  ValidationIssue
} from "../types.js";
import {
  readFeedbackArtifact,
  writeFeedbackArtifact,
  type FeedbackArtifact
} from "./feedbackArtifacts.js";
import { executeReviewHook } from "./reviewHook.js";
import { reviewResultSchema } from "./reviewResultContract.js";
import {
  readReviewAttemptMetadataFile,
  readReviewResultArtifactFile
} from "./reviewAttemptMetadata.js";
import { loadRuntimeReadonly, refreshDerivedState } from "./runtimeContext.js";
import {
  allocatePrefixedId,
  incrementTaskIndexCount,
  listDirCount,
  nextId,
  readTaskIndex,
  recordReviewCompletionReason,
  taskIndexPath,
  updateTaskIndex
} from "./resultIndex.js";
import {
  assertRemoteCompletionSource,
  releaseCurrentBlockPointers
} from "./blockStatusMutations.js";
import { assertRemoteRecoverySlot } from "./remoteBlockInspection.js";
import {
  computeWorkRevision,
  claimLimit,
  assertRemoteClaimReferences,
  feedbackClaimBlockedReason,
  openFeedbackForReview,
  getBlock,
  getTask,
  isActiveFeedbackStatus,
  recordCurrentBlock
} from "./selectors.js";
import {
  assertActiveRemoteBlockOwnership,
  matchesRemoteOperationReceipt,
  sealRemoteBlockOperationCompleted,
  type ActiveRemoteOperationIdentity
} from "./remoteOwnershipTransitions.js";
import {
  extractFinalArtifactEnvelope,
  FinalArtifactContractError
} from "../autoRun/finalArtifactContract.js";
import { withRemoteReviewAcpConversationRun } from "./remoteAcpTranscript.js";
import {
  RemoteBlockRuntimeError,
  type RemoteBlockCompletionInput
} from "./remoteBlockRuntimeContracts.js";

function reviewResultHash(result: ReviewResult): string {
  return createHash("sha256").update(JSON.stringify(result)).digest("hex");
}

/** Parse Host/ACP report bytes into a validated review result (JSON or final-artifact marker). */
export function parseRemoteReviewResultBytes(options: {
  ref: string;
  taskId: string;
  bytes: Uint8Array | Buffer;
}): ReviewResult {
  const text = Buffer.from(options.bytes).toString("utf8").trim();
  if (!text) {
    throw new RemoteBlockRuntimeError(
      "remote_block_result_conflict",
      `Remote review result for '${options.ref}' is empty.`
    );
  }
  try {
    const envelope = extractFinalArtifactEnvelope(text, {
      kind: "review",
      ref: options.ref,
      taskId: options.taskId
    });
    if (envelope.artifact.kind === "review") {
      return reviewResultSchema.parse(envelope.artifact.reviewResult);
    }
  } catch (error) {
    if (!(error instanceof FinalArtifactContractError)) {
      // Fall through to plain JSON parsing.
    }
  }
  try {
    return reviewResultSchema.parse(JSON.parse(text));
  } catch {
    const openingFence = text.indexOf("```");
    const contentStart = openingFence + 3;
    const closingFence = openingFence < 0 ? -1 : text.indexOf("```", contentStart);
    if (closingFence >= 0) {
      const jsonStart =
        text.slice(contentStart, contentStart + 4).toLowerCase() === "json"
          ? contentStart + 4
          : contentStart;
      try {
        return reviewResultSchema.parse(JSON.parse(text.slice(jsonStart, closingFence).trim()));
      } catch {
        // continue
      }
    }
  }
  throw new RemoteBlockRuntimeError(
    "remote_block_result_conflict",
    `Remote review result for '${options.ref}' is not valid review-result JSON.`
  );
}

type PersistedReviewAttempt = {
  attemptId: string;
  reviewedWorkRevision: string | null;
  sourceResultPath: string | null;
};

function isNonMissingNodeFileError(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && "code" in error && !isNodeFileNotFoundError(error)
  );
}

async function recordReviewAttemptIndexes(options: {
  workspace: ProjectWorkspace;
  reviewBlockRef: string;
  reviewResult: ReviewResult;
  workRevision: string;
  attemptId: string;
  incrementCount: boolean;
}): Promise<void> {
  const { taskId, blockId } = parseBlockRef(options.reviewBlockRef);
  await writeJsonFile(
    await resolveResultsPath(
      options.workspace.resultsDir,
      taskId,
      "reviews",
      blockId,
      "index.json"
    ),
    {
      latestReviewAttemptId: options.attemptId,
      latestVerdict: options.reviewResult.verdict,
      reviewedWorkRevision: options.workRevision
    }
  );
  await updateTaskIndex(options.workspace, taskId, (index) => ({
    ...index,
    latestReviewAttemptByBlock: {
      ...(index.latestReviewAttemptByBlock ?? {}),
      [options.reviewBlockRef]: options.attemptId
    },
    latestReviewVerdictByBlock: {
      ...(index.latestReviewVerdictByBlock ?? {}),
      [options.reviewBlockRef]: options.reviewResult.verdict
    },
    latestReviewedWorkRevisionByBlock: {
      ...(index.latestReviewedWorkRevisionByBlock ?? {}),
      [options.reviewBlockRef]: options.workRevision
    },
    counts: options.incrementCount ? incrementTaskIndexCount(index, "reviewAttempts") : index.counts
  }));
}

async function writeReviewAttempt(options: {
  workspace: ProjectWorkspace;
  reviewBlockRef: string;
  reviewResult: ReviewResult;
  workRevision: string;
  resultHash: string;
  resultPath: string;
}): Promise<string> {
  const { taskId, blockId } = parseBlockRef(options.reviewBlockRef);
  const attemptRoot = await resolveResultsPath(
    options.workspace.resultsDir,
    taskId,
    "reviews",
    blockId,
    "attempts"
  );
  const attemptId = await allocatePrefixedId(attemptRoot, "REV");
  const attemptDir = join(attemptRoot, attemptId);
  await writeJsonFile(join(attemptDir, "review-result.json"), options.reviewResult);
  await writeJsonFile(join(attemptDir, "metadata.json"), {
    reviewBlockRef: options.reviewBlockRef,
    attemptId,
    reviewedWorkRevision: options.workRevision,
    resultHash: options.resultHash,
    sourceResultPath: resolve(options.resultPath),
    reviewedAt: new Date().toISOString()
  });
  await recordReviewAttemptIndexes({ ...options, attemptId, incrementCount: true });
  return attemptId;
}

async function readMatchingReviewAttempt(options: {
  attemptDir: string;
  reviewBlockRef: string;
  attemptId: string;
  resultHash: string;
}): Promise<PersistedReviewAttempt | null> {
  const metadataPath = await resolveResultsPath(options.attemptDir, "metadata.json");
  const resultPath = await resolveResultsPath(options.attemptDir, "review-result.json");
  try {
    const metadata = await readReviewAttemptMetadataFile(metadataPath);
    if (
      metadata.reviewBlockRef !== options.reviewBlockRef ||
      metadata.attemptId !== options.attemptId
    ) {
      return null;
    }
    if (reviewResultHash(await readReviewResultArtifactFile(resultPath)) !== options.resultHash) {
      return null;
    }
    return {
      attemptId: options.attemptId,
      reviewedWorkRevision: metadata.reviewedWorkRevision ?? null,
      sourceResultPath: metadata.sourceResultPath ?? null
    };
  } catch (error) {
    if (error instanceof Error && /is (invalid|malformed JSON):/.test(error.message)) {
      throw error;
    }
    if (isNonMissingNodeFileError(error)) {
      throw error;
    }
    return null;
  }
}

async function findPersistedReviewAttempt(options: {
  workspace: ProjectWorkspace;
  reviewBlockRef: string;
  resultHash: string;
}): Promise<PersistedReviewAttempt | null> {
  const { taskId, blockId } = parseBlockRef(options.reviewBlockRef);
  const attemptRoot = await resolveResultsPath(
    options.workspace.resultsDir,
    taskId,
    "reviews",
    blockId,
    "attempts"
  );
  const entries = await optionalReaddir(attemptRoot, { withFileTypes: true });
  if (!entries) {
    return null;
  }
  const attemptIds = entries
    .filter((entry) => entry.isDirectory() && /^REV-\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const attemptId of attemptIds) {
    const attempt = await readMatchingReviewAttempt({
      attemptDir: join(attemptRoot, attemptId),
      reviewBlockRef: options.reviewBlockRef,
      attemptId,
      resultHash: options.resultHash
    });
    if (attempt) {
      return attempt;
    }
  }
  return null;
}

async function recordFeedbackEnvelopeIndexes(options: {
  workspace: ProjectWorkspace;
  taskId: string;
  reviewBlockRef: string;
  feedbackId: string;
  feedbackStatus: FeedbackStatus;
  incrementCount: boolean;
}): Promise<void> {
  await updateTaskIndex(options.workspace, options.taskId, (index) => ({
    ...index,
    latestFeedbackByReviewBlock: {
      ...(index.latestFeedbackByReviewBlock ?? {}),
      [options.reviewBlockRef]: options.feedbackId
    },
    feedbackStatusById: {
      ...(index.feedbackStatusById ?? {}),
      [options.feedbackId]: options.feedbackStatus
    },
    counts: options.incrementCount
      ? incrementTaskIndexCount(index, "feedbackEnvelopes")
      : index.counts
  }));
}

async function findFeedbackForReviewAttempt(options: {
  workspace: ProjectWorkspace;
  taskId: string;
  reviewBlockRef: string;
  attemptId: string;
}): Promise<FeedbackArtifact | null> {
  const feedbackRoot = await resolveResultsPath(
    options.workspace.resultsDir,
    options.taskId,
    "feedback"
  );
  const entries = await optionalReaddir(feedbackRoot, { withFileTypes: true });
  if (!entries) {
    return null;
  }
  const feedbackIds = entries
    .filter((entry) => entry.isDirectory() && /^FE-\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  for (const feedbackId of feedbackIds) {
    try {
      const artifact = await readFeedbackArtifact(options.workspace, options.taskId, feedbackId);
      if (
        artifact.feedbackId === feedbackId &&
        artifact.sourceReviewBlockRef === options.reviewBlockRef &&
        artifact.sourceReviewAttemptId === options.attemptId
      ) {
        return artifact;
      }
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw error;
      }
      if (isNonMissingNodeFileError(error)) {
        throw error;
      }
    }
  }
  return null;
}

async function reviewCompletionReasonForAttempt(options: {
  workspace: ProjectWorkspace;
  taskId: string;
  reviewBlockRef: string;
  attemptId: string;
}): Promise<"passed" | "max_cycles_reached" | null> {
  const index = await readTaskIndex(options.workspace, options.taskId);
  if (index.latestReviewAttemptByBlock?.[options.reviewBlockRef] !== options.attemptId) {
    return null;
  }
  return index.reviewCompletionReasonByBlock?.[options.reviewBlockRef] ?? null;
}

async function nextFeedbackId(options: {
  workspace: ProjectWorkspace;
  taskId: string;
  state: { feedback: Record<string, unknown> };
}): Promise<string> {
  const feedbackRoot = await resolveResultsPath(
    options.workspace.resultsDir,
    options.taskId,
    "feedback"
  );
  await mkdir(feedbackRoot, { recursive: true });
  const count = Math.max(
    Object.keys(options.state.feedback).length,
    await listDirCount(feedbackRoot)
  );
  for (let attempt = 0; attempt < 1000; attempt++) {
    const feedbackId = nextId("FE", count + attempt);
    if (options.state.feedback[feedbackId]) {
      continue;
    }
    try {
      await mkdir(join(feedbackRoot, feedbackId), { recursive: false });
      return feedbackId;
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === "EEXIST"
      ) {
        continue;
      }
      throw error;
    }
  }
  throw new Error(`Unable to allocate a feedback id under ${feedbackRoot}`);
}

function maxFeedbackCyclesReached(
  previousFeedbackCount: number,
  maxFeedbackCycles: number
): boolean {
  // maxFeedbackCycles counts re-review feedback cycles after the initial needs_changes envelope.
  return maxFeedbackCycles === 0 || previousFeedbackCount > maxFeedbackCycles;
}

function withoutCurrentRef(currentRefs: string[], ref: string): string[] {
  return currentRefs.filter((currentRef) => currentRef !== ref);
}

export async function submitReviewResult(options: {
  projectRoot: PackageWorkspaceRef;
  ref: string;
  resultPath: string;
  session?: ExecutionGraphSession;
  executionSnapshot?: import("../package/packageExecutionSnapshot.js").PackageExecutionSnapshot;
}): Promise<SubmitReviewResult> {
  const parsed = reviewResultSchema.parse(await readJsonFile<unknown>(options.resultPath));
  return submitReviewResultValue(options, parsed);
}

export async function submitReviewResultValue(
  options: {
    projectRoot: PackageWorkspaceRef;
    ref: string;
    resultPath: string;
    session?: ExecutionGraphSession;
    executionSnapshot?: import("../package/packageExecutionSnapshot.js").PackageExecutionSnapshot;
  },
  value: unknown
): Promise<SubmitReviewResult> {
  const parsed = reviewResultSchema.parse(value);
  const resultHash = reviewResultHash(parsed);
  const { workspace: lockWorkspace } =
    options.executionSnapshot ?? (await loadPackage(options.projectRoot));
  return withExecutionStateLock(options, lockWorkspace, async () =>
    submitReviewResultLocked({ ...options, projectRoot: lockWorkspace }, parsed, resultHash)
  );
}

export async function submitRemoteReviewResult(options: {
  projectRoot: PackageWorkspaceRef;
  ref: string;
  reportBytes: Uint8Array;
  ownership: ActiveRemoteOperationIdentity;
  transcript?: NonNullable<RemoteBlockCompletionInput["transcript"]>;
}): Promise<SubmitReviewResult> {
  const { taskId } = parseBlockRef(options.ref);
  const parsed = parseRemoteReviewResultBytes({
    ref: options.ref,
    taskId,
    bytes: options.reportBytes
  });
  const { workspace } = await loadPackage(options.projectRoot);
  return withExecutionStateLock(options, workspace, async () => {
    const resultPath = await resolveResultsPath(
      workspace.resultsDir,
      taskId,
      "blocks",
      "remote-review-staging",
      `${options.ownership.executionAttemptId}.json`
    );
    return submitReviewResultLocked(
      {
        projectRoot: workspace,
        ref: options.ref,
        resultPath,
        remote: options.ownership,
        reportBytes: options.reportBytes,
        ...(options.transcript ? { transcript: options.transcript } : {})
      },
      parsed,
      reviewResultHash(parsed)
    );
  });
}

async function assertReviewResultsPaths(
  workspace: ProjectWorkspace,
  ref: string,
  verdict: ReviewResult["verdict"]
): Promise<void> {
  const { taskId, blockId } = parseBlockRef(ref);
  const { resultsDir } = workspace;
  await Promise.all([
    taskIndexPath(workspace, taskId),
    resolveResultsPath(resultsDir, taskId, "reviews", blockId, "attempts"),
    resolveResultsPath(resultsDir, taskId, "reviews", blockId, "index.json"),
    ...(verdict === "needs_changes" ? [resolveResultsPath(resultsDir, taskId, "feedback")] : [])
  ]);
}

async function submitReviewResultLocked(
  options: {
    projectRoot: PackageWorkspaceRef;
    ref: string;
    resultPath: string;
    session?: ExecutionGraphSession;
    executionSnapshot?: import("../package/packageExecutionSnapshot.js").PackageExecutionSnapshot;
    remote?: ActiveRemoteOperationIdentity;
    transcript?: NonNullable<RemoteBlockCompletionInput["transcript"]>;
    reportBytes?: Uint8Array;
  },
  parsed: ReviewResult,
  resultHash: string
): Promise<SubmitReviewResult> {
  const context = await loadRuntimeReadonly(options);
  const { workspace, manifest, graph } = context;
  let { state } = context;
  const { taskId, blockId } = parseBlockRef(options.ref);
  const block = getBlock(graph, options.ref);
  if (block.type !== "review") {
    throw new Error("submit-review only accepts review blocks.");
  }
  if (parsed.reviewBlockRef !== options.ref || parsed.taskId !== taskId) {
    const message = "review-result.json does not match the submitted review block ref.";
    if (options.remote) throw new RemoteBlockRuntimeError("remote_block_result_conflict", message);
    throw new Error(message);
  }
  await assertReviewResultsPaths(workspace, options.ref, parsed.verdict);
  const blockState = state.blocks[options.ref];
  const withRemoteConversation = <T>(
    action: (persist: (attemptId: string) => Promise<void>) => Promise<T>
  ): Promise<T> => {
    const { remote, transcript, reportBytes } = options;
    if (!remote || !transcript || !reportBytes) return action(async () => {});
    return withRemoteReviewAcpConversationRun(
      { workspace, ref: options.ref, executionAttemptId: remote.executionAttemptId, transcript },
      (persist) =>
        action(async (reviewAttemptId) => {
          await persist({ reportBytes, identity: remote, reviewAttemptId });
        })
    );
  };
  const stageRemoteResult = async (): Promise<void> => {
    if (!options.remote) return;
    await mkdir(dirname(options.resultPath), { recursive: true });
    await writeFile(options.resultPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  };
  if (options.remote) {
    if (blockState?.remoteOperationReceipt) {
      if (
        blockState.remoteOperationReceipt.outcome !== "completed" ||
        !matchesRemoteOperationReceipt(blockState.remoteOperationReceipt, options.remote) ||
        blockState.remoteOperationReceipt.runId !== blockState.latestReviewAttemptId
      ) {
        throw new RemoteBlockRuntimeError(
          "remote_block_result_conflict",
          `Remote review completion for '${options.ref}' conflicts with its terminal operation receipt.`
        );
      }
      const receipt = blockState.remoteOperationReceipt;
      const attempt = await readMatchingReviewAttempt({
        attemptDir: await resolveResultsPath(
          workspace.resultsDir,
          taskId,
          "reviews",
          blockId,
          "attempts",
          receipt.runId
        ),
        reviewBlockRef: options.ref,
        attemptId: receipt.runId,
        resultHash
      });
      if (!attempt) {
        throw new RemoteBlockRuntimeError(
          "remote_block_result_conflict",
          `Remote review completion receipt for '${options.ref}' does not match the submitted report.`
        );
      }
      return {
        ref: options.ref,
        reviewAttemptId: receipt.runId,
        verdict: parsed.verdict,
        status: blockState.status,
        ...(blockState.completionReason === "passed" ||
        blockState.completionReason === "max_cycles_reached"
          ? { completionReason: blockState.completionReason }
          : {}),
        feedbackCreated: Boolean(blockState.activeFeedbackId)
      };
    }
    assertActiveRemoteBlockOwnership({
      blockType: "review",
      blockState,
      ownership: options.remote
    });
    const remoteCanSubmit =
      blockState?.status === "in_progress" ||
      (blockState?.status === "diverged" && blockState.remoteInterruption?.resumable === true);
    if (!remoteCanSubmit) {
      throw new Error(`Review block '${options.ref}' must be in_progress before submit-review.`);
    }
    await assertRemoteCompletionSource(context, options.ref, options.remote);
  } else {
    if (blockState?.remoteOwnership) {
      throw new Error(
        `Remote-owned review '${options.ref}' must be completed through the remote operation port.`
      );
    }
    if (blockState?.status !== "in_progress") {
      throw new Error(`Review block '${options.ref}' must be in_progress before submit-review.`);
    }
  }

  const workRevision = computeWorkRevision(graph, state, options.ref);
  const persistedAttempt = await findPersistedReviewAttempt({
    workspace,
    reviewBlockRef: options.ref,
    resultHash
  });
  const persistedAttemptId = persistedAttempt?.attemptId ?? null;
  const persistedFeedback =
    persistedAttemptId && parsed.verdict === "needs_changes"
      ? await findFeedbackForReviewAttempt({
          workspace,
          taskId,
          reviewBlockRef: options.ref,
          attemptId: persistedAttemptId
        })
      : null;
  const persistedCompletionReason =
    persistedAttemptId && parsed.verdict === "needs_changes" && persistedFeedback === null
      ? await reviewCompletionReasonForAttempt({
          workspace,
          taskId,
          reviewBlockRef: options.ref,
          attemptId: persistedAttemptId
        })
      : null;
  const persistedFeedbackIsActive = persistedFeedback
    ? isActiveFeedbackStatus(persistedFeedback.status)
    : false;
  const isSameWorkRevision = persistedAttempt?.reviewedWorkRevision === workRevision;
  const isCurrentFeedbackRetry =
    parsed.verdict === "needs_changes" &&
    persistedFeedback !== null &&
    state.currentFeedbackId === persistedFeedback.feedbackId &&
    state.currentReviewBlockRef === options.ref;
  const isPendingResolvedFeedbackRetry =
    parsed.verdict === "needs_changes" &&
    persistedFeedback !== null &&
    persistedFeedback.status === "resolved" &&
    state.blocks[options.ref]?.pendingFeedbackId === persistedFeedback.feedbackId;
  const shouldReusePersistedAttempt =
    persistedAttemptId !== null &&
    (isSameWorkRevision || isCurrentFeedbackRetry || isPendingResolvedFeedbackRetry);
  const openFeedback = openFeedbackForReview(state, options.ref);
  if (
    (openFeedback || blockState.activeFeedbackId) &&
    (!shouldReusePersistedAttempt ||
      !openFeedback ||
      feedbackClaimBlockedReason(graph, state, openFeedback[0], claimLimit(manifest)) ||
      !persistedFeedbackIsActive ||
      persistedAttemptId !== blockState.latestReviewAttemptId ||
      openFeedback[0] !== persistedFeedback?.feedbackId ||
      blockState.activeFeedbackId !== persistedFeedback?.feedbackId)
  ) {
    throw new Error(`Review block '${options.ref}' still has open feedback.`);
  }
  const previousFeedbackCount = Object.values(state.feedback).filter(
    (feedback) => feedback.sourceReviewBlockRef === options.ref
  ).length;
  const feedbackLimitReached =
    (shouldReusePersistedAttempt && persistedCompletionReason === "max_cycles_reached") ||
    maxFeedbackCyclesReached(previousFeedbackCount, block.review.maxFeedbackCycles);
  if (
    parsed.verdict === "needs_changes" &&
    ((shouldReusePersistedAttempt && persistedFeedback) || !feedbackLimitReached)
  ) {
    if (options.remote) await assertRemoteRecoverySlot(context, options.ref);
    else assertRemoteClaimReferences(graph, state);
  }
  return withRemoteConversation(async (persist) => {
    await stageRemoteResult();
    const sealRemoteCompletion = async (attemptId: string): Promise<void> => {
      if (!options.remote) return;
      const sealed = sealRemoteBlockOperationCompleted({
        blockType: "review",
        blockState: state.blocks[options.ref],
        ownership: options.remote,
        runId: attemptId
      });
      if (blockState.status === "diverged" && blockState.remoteInterruption?.resumable) {
        delete sealed.divergenceReason;
      }
      state.blocks[options.ref] = sealed;
      await persist(attemptId);
    };
    const attemptId =
      shouldReusePersistedAttempt && persistedAttemptId
        ? persistedAttemptId
        : await writeReviewAttempt({
            workspace,
            reviewBlockRef: options.ref,
            reviewResult: parsed,
            workRevision,
            resultHash,
            resultPath: options.resultPath
          });
    if (shouldReusePersistedAttempt && persistedAttemptId) {
      await recordReviewAttemptIndexes({
        workspace,
        reviewBlockRef: options.ref,
        reviewResult: parsed,
        workRevision: persistedAttempt?.reviewedWorkRevision ?? workRevision,
        attemptId,
        incrementCount: false
      });
      if (parsed.verdict === "needs_changes" && persistedFeedback) {
        await recordFeedbackEnvelopeIndexes({
          workspace,
          taskId,
          reviewBlockRef: options.ref,
          feedbackId: persistedFeedback.feedbackId,
          feedbackStatus: persistedFeedback.status,
          incrementCount: false
        });
        state.feedback[persistedFeedback.feedbackId] = {
          status: persistedFeedback.status,
          sourceReviewBlockRef: options.ref,
          latestSubmissionId: persistedFeedback.latestSubmissionId ?? null,
          content: persistedFeedback.content
        };
        state.blocks[options.ref] = {
          ...state.blocks[options.ref],
          status: "in_progress",
          latestReviewAttemptId: attemptId,
          activeFeedbackId: persistedFeedbackIsActive ? persistedFeedback.feedbackId : null,
          pendingFeedbackId:
            persistedFeedback.status === "resolved" ? persistedFeedback.feedbackId : null,
          completionReason: null
        };
        if (persistedFeedbackIsActive) {
          state.currentReviewBlockRef = options.ref;
          state.currentFeedbackId = persistedFeedback.feedbackId;
          state.currentRefs = withoutCurrentRef(state.currentRefs, options.ref);
        } else {
          recordCurrentBlock(state, options.ref, "review");
        }
        await sealRemoteCompletion(attemptId);
        state = refreshDerivedState(manifest, state);
        await writeState(workspace.stateFile, state);
        return {
          ref: options.ref,
          reviewAttemptId: attemptId,
          verdict: "needs_changes",
          feedbackId: persistedFeedback.feedbackId,
          status: "in_progress",
          feedbackCreated: true
        };
      }
      if (
        parsed.verdict === "needs_changes" &&
        persistedCompletionReason === "max_cycles_reached"
      ) {
        state.blocks[options.ref] = {
          ...state.blocks[options.ref],
          status: "completed",
          latestReviewAttemptId: attemptId,
          activeFeedbackId: null,
          pendingFeedbackId: null,
          blockedReason: null,
          blockedRecordId: undefined,
          completionReason: "max_cycles_reached"
        };
        releaseCurrentBlockPointers({ graph, state }, options.ref);
        await sealRemoteCompletion(attemptId);
        state = refreshDerivedState(manifest, state);
        await writeState(workspace.stateFile, state);
        return {
          ref: options.ref,
          reviewAttemptId: attemptId,
          verdict: "needs_changes",
          status: "completed",
          completionReason: "max_cycles_reached",
          feedbackCreated: false,
          message: "No feedback envelope was created because max feedback cycles were reached."
        };
      }
    }
    const task = getTask(graph, taskId);

    if (parsed.verdict === "passed") {
      state.blocks[options.ref] = {
        ...state.blocks[options.ref],
        status: "completed",
        latestReviewAttemptId: attemptId,
        activeFeedbackId: null,
        pendingFeedbackId: null,
        completionReason: "passed",
        passedWorkRevision: workRevision
      };
      await recordReviewCompletionReason({
        workspace,
        taskId,
        reviewBlockRef: options.ref,
        completionReason: "passed"
      });
      releaseCurrentBlockPointers({ graph, state }, options.ref);
      await sealRemoteCompletion(attemptId);
      state = refreshDerivedState(manifest, state);
      await writeState(workspace.stateFile, state);
      return {
        ref: options.ref,
        reviewAttemptId: attemptId,
        verdict: "passed",
        status: "completed",
        completionReason: "passed",
        feedbackCreated: false
      };
    }

    if (feedbackLimitReached) {
      const warning: ValidationIssue = {
        code: "review_max_cycles_reached",
        message: `Review block '${options.ref}' reached max feedback cycles without passing.`,
        path: options.ref
      };
      state.blocks[options.ref] = {
        ...state.blocks[options.ref],
        status: "completed",
        latestReviewAttemptId: attemptId,
        activeFeedbackId: null,
        pendingFeedbackId: null,
        completionReason: "max_cycles_reached"
      };
      await recordReviewCompletionReason({
        workspace,
        taskId,
        reviewBlockRef: options.ref,
        completionReason: "max_cycles_reached",
        warning
      });
      releaseCurrentBlockPointers({ graph, state }, options.ref);
      await sealRemoteCompletion(attemptId);
      state = refreshDerivedState(manifest, state);
      await writeState(workspace.stateFile, state);
      return {
        ref: options.ref,
        reviewAttemptId: attemptId,
        verdict: "needs_changes",
        status: "completed",
        completionReason: "max_cycles_reached",
        feedbackCreated: false,
        message: "No feedback envelope was created because max feedback cycles were reached."
      };
    }

    let feedbackContent: string;
    try {
      const hookOutput = await executeReviewHook({
        projectRoot: workspace.sourceRoot ?? workspace.rootPath,
        reviewBlock: block,
        reviewResult: parsed,
        task,
        reviewBlockRef: options.ref,
        feedbackCycleCount: previousFeedbackCount
      });
      feedbackContent = hookOutput.feedbackPrompt;
    } catch (error) {
      state.blocks[options.ref] = {
        ...state.blocks[options.ref],
        status: "blocked",
        latestReviewAttemptId: attemptId,
        activeFeedbackId: null,
        pendingFeedbackId: null,
        ...createBlockedRecord(
          `Review hook failed: ${error instanceof Error ? error.message : String(error)}`
        )
      };
      releaseCurrentBlockPointers({ graph, state }, options.ref);
      await sealRemoteCompletion(attemptId);
      state = refreshDerivedState(manifest, state);
      await writeState(workspace.stateFile, state);
      return {
        ref: options.ref,
        reviewAttemptId: attemptId,
        verdict: "needs_changes",
        status: "blocked"
      };
    }

    const feedbackId = await nextFeedbackId({ workspace, taskId, state });
    await writeFeedbackArtifact(workspace, taskId, {
      feedbackId,
      sourceReviewBlockRef: options.ref,
      content: feedbackContent,
      sourceReviewAttemptId: attemptId,
      status: "open",
      createdAt: new Date().toISOString()
    });
    await recordFeedbackEnvelopeIndexes({
      workspace,
      taskId,
      reviewBlockRef: options.ref,
      feedbackId,
      feedbackStatus: "open",
      incrementCount: true
    });
    state.feedback[feedbackId] = {
      status: "open",
      sourceReviewBlockRef: options.ref,
      latestSubmissionId: null,
      content: feedbackContent
    };
    state.blocks[options.ref] = {
      ...state.blocks[options.ref],
      status: "in_progress",
      latestReviewAttemptId: attemptId,
      activeFeedbackId: feedbackId,
      pendingFeedbackId: null
    };
    state.currentFeedbackId = feedbackId;
    state.currentReviewBlockRef = options.ref;
    state.currentRefs = withoutCurrentRef(state.currentRefs, options.ref);
    await sealRemoteCompletion(attemptId);
    state = refreshDerivedState(manifest, state);
    await writeState(workspace.stateFile, state);
    return {
      ref: options.ref,
      reviewAttemptId: attemptId,
      verdict: "needs_changes",
      feedbackId,
      status: "in_progress",
      feedbackCreated: true
    };
  });
}
