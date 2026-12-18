import { readBlockedRecord, retryReleaseOwner } from "./autoRunRetrySnapshot.js";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { loadRuntimeReadonly } from "../taskManager/runtimeContext.js";
import { blockInScope, getBlock } from "../taskManager/selectors.js";
import { unblockBlock } from "../taskManager/blockStatusMutations.js";
import type { ProjectWorkspace } from "../types.js";
import { desktopAutoRunScopeSchema } from "./types/desktopRunInputSchemas.js";
import { readLatestAutoRunStatePointer } from "./runStatePointer.js";
import { listPersistedAutoRunStates, readRawPersistedAutoRunState } from "./runStateRepository.js";
import { effectiveAutoRunForCanvas } from "./autoRunRetrospectiveApi.js";
import { sameAutoRunScope } from "./autoRunIdentity.js";
import type { DesktopAutoRunScope } from "./types.js";

export const retryOwnerSchema = z
  .object({
    retryBlockVersion: z.string().min(1).optional(),
    runId: z.string().min(1),
    runSessionId: z.string().min(1).nullable(),
    scope: desktopAutoRunScopeSchema,
    statePath: z.string().min(1).optional(),
    eventLogPath: z.string().min(1).optional()
  })
  .strict()
  .nullable();

export const autoRunRetrySchema = z
  .object({
    requestId: z.uuid(),
    blockRef: z.string().min(1),
    scope: desktopAutoRunScopeSchema,
    owner: retryOwnerSchema,
    version: z.string().min(1),
    runVersion: z.string().min(1)
  })
  .strict();

export type AutoRunRetry = z.infer<typeof autoRunRetrySchema>;

function digest(parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function stale(): never {
  throw new Error("auto_run_retry_stale");
}

export async function captureAutoRunRetry(
  workspace: ProjectWorkspace,
  scope: DesktopAutoRunScope,
  blockRef: string,
  owner: AutoRunRetry["owner"]
): Promise<AutoRunRetry> {
  const pointer = await readLatestAutoRunStatePointer(workspace);
  const current = pointer?.selectedRunId
    ? await readRawPersistedAutoRunState(workspace, pointer.selectedRunId)
    : (await listPersistedAutoRunStates(workspace))[0];
  if (!current && (pointer?.selectedRunId || owner)) stale();
  const effective =
    current &&
    current.phase === "completed" &&
    current.stepCount === 0 &&
    owner &&
    owner.runId !== current.runId &&
    !owner.statePath
      ? (await listPersistedAutoRunStates(workspace)).find((run) =>
          effectiveAutoRunForCanvas(run, current.projectRoot, current.canvasId)
        )
      : current;
  if (
    current &&
    (!owner ||
      !effective ||
      effective.runId !== owner.runId ||
      (effective.runSessionId ?? null) !== owner.runSessionId ||
      (owner.statePath !== undefined && owner.statePath !== effective.statePath) ||
      (owner.eventLogPath !== undefined && owner.eventLogPath !== effective.eventLogPath) ||
      !sameAutoRunScope(effective.scope, owner.scope))
  )
    stale();
  const runVersion = digest([
    workspace.id,
    workspace.rootPath,
    workspace.projectCreatedAt,
    workspace.stateFile,
    workspace.packageStorageIdentity,
    workspace.resultsStorageIdentity,
    scope,
    blockRef,
    owner,
    effective?.updatedAt,
    effective?.phase,
    current?.runId,
    current?.runSessionId,
    current?.statePath,
    current?.eventLogPath,
    current?.scope,
    current?.updatedAt,
    current?.phase
  ]);
  const version = (await readBlockedRecord(workspace, blockRef))?.version ?? "resolved";
  if (version !== "resolved" && owner?.retryBlockVersion !== version) stale();
  return { requestId: randomUUID(), scope, blockRef, owner, version, runVersion };
}

export async function checkAutoRunRetry(
  workspace: ProjectWorkspace,
  scope: DesktopAutoRunScope,
  retry: AutoRunRetry
) {
  const { blockRef, owner } = retry;
  if (!sameAutoRunScope(scope, retry.scope)) stale();
  const context = await loadRuntimeReadonly({ projectRoot: workspace });
  getBlock(context.graph, blockRef);
  if (!blockInScope(blockRef, context.graph, scope)) stale();
  const latest = await captureAutoRunRetry(workspace, scope, blockRef, owner);
  if (latest.runVersion !== retry.runVersion) stale();
  const status = context.state.blocks[blockRef]?.status;
  if (status === "completed" || (scope.kind !== "block" && status === "ready")) return false;
  if (status !== "blocked") throw new Error(`Block '${blockRef}' is not blocked.`);
  if (latest.version !== retry.version) stale();
  return true;
}

export async function commitAutoRunRetry(
  workspace: ProjectWorkspace,
  retry: AutoRunRetry,
  remote?: { signal?: AbortSignal }
) {
  const owner =
    remote && retry.owner ? await readRawPersistedAutoRunState(workspace, retry.owner.runId) : null;
  if (remote && !owner) stale();
  remote?.signal?.throwIfAborted();
  await unblockBlock({
    projectRoot: workspace,
    ref: retry.blockRef,
    ...(owner ? { retryRelease: { version: retry.version, owner: retryReleaseOwner(owner) } } : {}),
    reason: "Retry requested from Auto Run."
  });
}
