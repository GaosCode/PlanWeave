import { join } from "node:path";
import { resolveResultsPath } from "./resultPaths.js";
import { inspectPendingTransitionsForWorkspace } from "../autoRun/pendingTransitionIntent.js";
import { optionalStat } from "../fs/optionalFile.js";
import { withExecutionStateLock } from "./executionStateBoundary.js";
import { compileTaskGraph } from "../graph/compileTaskGraph.js";
import { requireMapValue } from "../graph/requireMapValue.js";
import { findOrphanResultsFromGraph } from "../package/orphans.js";
import { loadPackage, resolvePackageWorkspace } from "../package/loadPackage.js";
import { requireInitializedProjectWorkspace } from "../project.js";
import { RETENTION_DOCTOR_THRESHOLD, countRetentionArtifacts } from "../runSessions/retention.js";
import { ensureStateForManifest, readState, writeState } from "../state.js";
import type {
  BlockState,
  BlockType,
  DoctorIssue,
  DoctorReport,
  PackageWorkspaceRef,
  ProjectWorkspace,
  RuntimeState,
  TaskResultIndex
} from "../types.js";
import { isDoctorErrorIssue } from "../types.js";
import { readImplementationRunMetadataFile } from "./implementationRunMetadata.js";
import { readTaskIndex, updateTaskIndex } from "./resultIndex.js";
import { diagnoseReviewResults } from "./doctorReviewResults.js";
import {
  assertRemoteBlockOwnershipInvariant,
  remoteOperationReceiptMatchesBlockType,
  RemoteOwnershipConflictError
} from "./remoteOwnershipTransitions.js";
import { remoteClaimReferenceIssues } from "./selectors.js";
import { projectRemoteBlockExecution } from "./remoteExecutionReadModel.js";

async function exists(path: string): Promise<boolean> {
  return (await optionalStat(path)) !== null;
}

function needsRunIndex(blockType: BlockType, blockState: BlockState | undefined): boolean {
  return (
    blockType === "implementation" ||
    (blockType === "review" &&
      (blockState?.remoteOperationReceipt?.outcome === "failed" ||
        blockState?.remoteInterruption?.resumable === false))
  );
}

async function resultRunMatchesIndex(
  workspace: ProjectWorkspace,
  ref: string,
  taskId: string,
  runId: string
): Promise<boolean> {
  const blockId = ref.split("#")[1];
  if (!blockId) {
    return false;
  }
  const runDir = await resolveResultsPath(
    workspace.resultsDir,
    taskId,
    "blocks",
    blockId,
    "runs",
    runId
  );
  const metadataPath = await resolveResultsPath(runDir, "metadata.json");
  if (
    !(await exists(metadataPath)) ||
    !(await exists(await resolveResultsPath(runDir, "report.md")))
  ) {
    return false;
  }
  // Present metadata must parse under the implementation-run contract; invalid/malformed fails visibly.
  const metadata = await readImplementationRunMetadataFile(metadataPath);
  return (
    metadata.ref === ref &&
    metadata.taskId === taskId &&
    metadata.blockId === blockId &&
    metadata.runId === runId
  );
}

function repairStaleCurrentRef(state: RuntimeState, ref: string): boolean {
  const nextRefs = state.currentRefs.filter((currentRef) => currentRef !== ref);
  if (nextRefs.length === state.currentRefs.length) {
    return false;
  }
  state.currentRefs = nextRefs;
  return true;
}

async function repairStateRunMismatch(options: {
  workspace: ProjectWorkspace;
  state: RuntimeState;
  ref: string;
  taskId: string;
  indexRunId: string;
  blockType: BlockType | undefined;
}): Promise<boolean> {
  if (
    options.blockType !== "implementation" ||
    options.state.blocks[options.ref]?.remoteOwnership ||
    options.state.blocks[options.ref]?.remoteOperationReceipt
  ) {
    return false;
  }
  if (
    !(await resultRunMatchesIndex(
      options.workspace,
      options.ref,
      options.taskId,
      options.indexRunId
    ))
  ) {
    return false;
  }
  options.state.blocks[options.ref] = {
    status: "completed",
    lastRunId: options.indexRunId
  };
  options.state.currentRefs = options.state.currentRefs.filter((ref) => ref !== options.ref);
  return true;
}

async function repairIndexRunMismatch(options: {
  workspace: ProjectWorkspace;
  ref: string;
  taskId: string;
  stateRunId: string;
}): Promise<boolean> {
  if (
    !(await resultRunMatchesIndex(
      options.workspace,
      options.ref,
      options.taskId,
      options.stateRunId
    ))
  ) {
    return false;
  }
  await updateTaskIndex(options.workspace, options.taskId, (index) => ({
    ...index,
    latestRunByBlock: {
      ...(index.latestRunByBlock ?? {}),
      [options.ref]: options.stateRunId
    }
  }));
  return true;
}

export async function runDoctor(options: {
  projectRoot: PackageWorkspaceRef;
  repair?: boolean;
}): Promise<DoctorReport> {
  if (typeof options.projectRoot === "string") {
    await requireInitializedProjectWorkspace(options.projectRoot);
  }
  const workspace = await resolvePackageWorkspace(options.projectRoot);

  const diagnose = async (): Promise<DoctorReport> => {
    const { manifest } = await loadPackage(workspace);
    const graph = compileTaskGraph(manifest);
    let state = await readState(workspace.stateFile);
    const issues: DoctorIssue[] = [];
    let stateChanged = false;

    for (const [ref, blockState] of Object.entries(state.blocks)) {
      const owner = blockState.remoteOwnership;
      if (!owner) {
        continue;
      }
      const block = graph.blocksByRef.get(ref);
      if (!block) {
        issues.push({
          code: "remote_ownership_orphaned_block",
          ref,
          repaired: false,
          message: `Remote-owned block '${ref}' no longer exists in the manifest.`
        });
        continue;
      }
      try {
        assertRemoteBlockOwnershipInvariant({ blockType: block.type, blockState });
      } catch (error) {
        if (!(error instanceof RemoteOwnershipConflictError)) {
          throw error;
        }
        issues.push({
          code: "remote_ownership_status_conflict",
          ref,
          repaired: false,
          message: error.message
        });
        continue;
      }
      if (blockState.status === "diverged") {
        if (blockState.remoteInterruption) {
          issues.push({
            code: "remote_ownership_interrupted",
            ref,
            repaired: false,
            message: `Remote ownership operation '${owner.operationId}' was interrupted (${blockState.remoteInterruption.reason}); resumable=${String(blockState.remoteInterruption.resumable)}.`
          });
        } else {
          issues.push({
            code: "remote_ownership_source_drift",
            ref,
            repaired: false,
            message: `Remote ownership operation '${owner.operationId}' is diverged from its recorded source revision or graph fingerprint.`
          });
        }
      }
    }
    if (!issues.some((issue) => issue.code === "remote_ownership_orphaned_block")) {
      for (const { code, path: ref, message } of remoteClaimReferenceIssues(graph, state)) {
        if (!issues.some((issue) => issue.code === code && issue.ref === ref)) {
          issues.push({ code, ref, message, repaired: false });
        }
      }
    }
    const mismatchedTerminals = Object.entries(state.blocks).flatMap(([ref, blockState]) => {
      const receipt = blockState.remoteOperationReceipt;
      const block = graph.blocksByRef.get(ref);
      if (receipt && !block) {
        issues.push({
          code: "remote_terminal_orphaned_block",
          ref,
          repaired: false,
          message: `Remote terminal operation '${receipt.operationId}' belongs to missing block '${ref}'.`
        });
      }
      return receipt && block && !remoteOperationReceiptMatchesBlockType(receipt, block.type)
        ? [{ ref, operationId: receipt.operationId }]
        : [];
    });
    const remoteStateBlocksRepair = issues.some(
      (issue) =>
        issue.code === "remote_ownership_orphaned_block" ||
        issue.code === "remote_ownership_status_conflict" ||
        issue.code === "remote_terminal_orphaned_block"
    );
    const repairedMismatchedTerminals =
      options.repair === true && !remoteStateBlocksRepair && mismatchedTerminals.length > 0;
    if (repairedMismatchedTerminals) {
      const repairedRefs = new Set(mismatchedTerminals.map(({ ref }) => ref));
      if (state.currentReviewBlockRef !== null && repairedRefs.has(state.currentReviewBlockRef)) {
        state.currentReviewBlockRef = null;
      }
      state = ensureStateForManifest(manifest, state);
      stateChanged = true;
    }
    for (const { ref, operationId } of mismatchedTerminals) {
      issues.push({
        code: "remote_terminal_type_mismatch",
        ref,
        repaired: repairedMismatchedTerminals,
        message: `Remote terminal operation '${operationId}' has a receipt type incompatible with block '${ref}'.`
      });
    }

    for (const ref of state.currentRefs ?? []) {
      if (!graph.blocksByRef.has(ref)) {
        const repaired =
          options.repair && !remoteStateBlocksRepair ? repairStaleCurrentRef(state, ref) : false;
        stateChanged = stateChanged || repaired;
        issues.push({
          code: "stale_current_ref",
          ref,
          repaired,
          message: `Current ref '${ref}' does not exist in the manifest.`
        });
      }
    }

    for (const orphan of await findOrphanResultsFromGraph(workspace, graph)) {
      issues.push({
        code: "orphan_result",
        taskId: orphan.taskId,
        path: orphan.path,
        message: `Result directory '${orphan.taskId}' does not belong to a manifest task.`
      });
    }

    for (const taskId of graph.taskNodesInManifestOrder) {
      const indexPath = join(workspace.resultsDir, taskId, "index.json");
      let index: TaskResultIndex;
      try {
        index = await readTaskIndex(workspace, taskId);
      } catch (error) {
        issues.push({
          code: "task_result_index_invalid",
          taskId,
          path: indexPath,
          repaired: false,
          message: error instanceof Error ? error.message : String(error)
        });
        continue;
      }
      issues.push(...(await diagnoseReviewResults({ workspace, graph, state, taskId, index })));
      const checkedRefs = new Set<string>();
      for (const [ref, indexRunId] of Object.entries(index.latestRunByBlock ?? {})) {
        checkedRefs.add(ref);
        const blockType = graph.blocksByRef.get(ref)?.type;
        if (!blockType) {
          issues.push({
            code: "result_index_block_type_mismatch",
            ref,
            taskId,
            path: indexPath,
            repaired: false,
            message: `Run index contains unknown block '${ref}'.`
          });
          continue;
        }
        const blockState = state.blocks?.[ref];
        if (!needsRunIndex(blockType, blockState)) {
          continue;
        }
        const stateRunId = blockState?.lastRunId ?? null;
        if (stateRunId !== indexRunId) {
          const failedReceipt =
            blockState?.remoteOperationReceipt?.outcome === "failed"
              ? blockState.remoteOperationReceipt
              : null;
          if (failedReceipt) {
            issues.push({
              code: "remote_terminal_result_conflict",
              ref,
              taskId,
              path: indexPath,
              stateRunId,
              indexRunId,
              repaired: false,
              message: `Block '${ref}' records failed remote operation '${failedReceipt.operationId}', but the task index points to historical run '${indexRunId}'. Explicitly unblock, reset, or recover the block before selecting a different terminal outcome.`
            });
          }
          const repaired =
            options.repair && !remoteStateBlocksRepair && !failedReceipt
              ? await repairStateRunMismatch({
                  workspace,
                  state,
                  ref,
                  taskId,
                  indexRunId,
                  blockType: graph.blocksByRef.get(ref)?.type
                })
              : false;
          stateChanged = stateChanged || repaired;
          issues.push({
            code: "index_state_mismatch",
            ref,
            taskId,
            path: indexPath,
            stateRunId,
            indexRunId,
            repaired,
            message: `Task index points '${ref}' to '${indexRunId}', but state has '${stateRunId ?? "none"}'.`
          });
        }
      }
      for (const ref of requireMapValue(graph.blocksByTask, taskId, "blocksByTask")) {
        const blockType = requireMapValue(graph.blocksByRef, ref, "blocksByRef").type;
        if (checkedRefs.has(ref) || !needsRunIndex(blockType, state.blocks[ref])) {
          continue;
        }
        const stateRunId = state.blocks?.[ref]?.lastRunId ?? null;
        if (!stateRunId) {
          continue;
        }
        const repaired =
          options.repair && !remoteStateBlocksRepair && blockType === "implementation"
            ? await repairIndexRunMismatch({ workspace, ref, taskId, stateRunId })
            : false;
        issues.push({
          code: "index_state_mismatch",
          ref,
          taskId,
          path: indexPath,
          stateRunId,
          indexRunId: null,
          repaired,
          message: `State points '${ref}' to '${stateRunId}', but task index has no latest run for it.`
        });
      }
    }

    if (stateChanged) {
      state = ensureStateForManifest(manifest, state);
      await writeState(workspace.stateFile, state);
    }

    // Retention candidate collection also reads task indexes for protection; skip when an
    // index is already known invalid so doctor can report the index issue without a second throw.
    if (!issues.some((issue) => issue.code === "task_result_index_invalid")) {
      const retention = await countRetentionArtifacts(workspace);
      if (retention.total > RETENTION_DOCTOR_THRESHOLD) {
        issues.push({
          code: "retention_threshold_exceeded",
          severity: "warning",
          path: workspace.resultsDir,
          count: retention.total,
          threshold: RETENTION_DOCTOR_THRESHOLD,
          message:
            `Results/run-session artifact count is ${retention.total} (threshold ${RETENTION_DOCTOR_THRESHOLD}). ` +
            `Preview with \`planweave run-sessions prune --older-than 30d --dry-run\` then delete with \`--force --reason <text>\`.`
        });
      }
    }

    // Auto Run pending-transition fail-closed checks (shared inspect path with latest/start gate).
    // Healing runs via desktop getLatest/start gate (recoverAllPendingTransitions); doctor reports only.
    for (const d of await inspectPendingTransitionsForWorkspace(workspace)) {
      if (
        d.code === "auto_run_pending_transition_unreadable" ||
        d.code === "auto_run_pending_transition_incomplete"
      ) {
        issues.push({
          code: d.code,
          message: d.message,
          path: d.path,
          ...(d.transitionId ? { transitionId: d.transitionId } : {}),
          repaired: false
        });
      }
    }

    return {
      ok: issues.every((issue) => !isDoctorErrorIssue(issue) || issue.repaired === true),
      issues,
      remoteExecutions: Object.entries(state.blocks).flatMap(([ref, blockState]) => {
        const execution = projectRemoteBlockExecution(blockState);
        return execution ? [{ ref, execution }] : [];
      })
    };
  };

  // Repair mutates state.json (and may nest updateTaskIndex); hold the canvas lock for the full RMW.
  if (options.repair) {
    return withExecutionStateLock(options, workspace, diagnose);
  }
  return diagnose();
}
