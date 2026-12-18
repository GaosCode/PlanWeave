import { isDeepStrictEqual } from "node:util";
import {
  canvasRuntimeStatusProjectionSchema,
  canvasRuntimeStatusSnapshotSchema,
  type CanvasRuntimeStatusProjection,
  type CanvasRuntimeStatusSnapshot
} from "@planweave-ai/collaboration-protocol/canvas/status";
import {
  canvasScopeRefSchema,
  type CanvasScopeRef
} from "@planweave-ai/collaboration-protocol/core/primitives";
import {
  canvasProjectBlockedReason,
  compileTaskGraph,
  deriveSharedCanvasRuntimeStatus,
  parseBlockRef,
  type PlanPackageManifest
} from "@planweave-ai/runtime";
import { inWriteTransaction, type SqliteDatabase } from "../sqlite.js";

const unconfirmedDispatchReason = "Execution authority confirmation required.";

type CanvasRuntimeStatusCommittedListener = (snapshot: CanvasRuntimeStatusSnapshot) => void;
type RuntimeStatusIdentityIndex = {
  tasksById: ReadonlyMap<string, CanvasRuntimeStatusProjection["tasks"][number]>;
  blocksByRef: ReadonlyMap<string, CanvasRuntimeStatusProjection["blocks"][number]>;
};

function sameScope(left: CanvasScopeRef, right: CanvasScopeRef): boolean {
  return (
    left.workspaceId === right.workspaceId &&
    left.projectId === right.projectId &&
    left.canvasId === right.canvasId
  );
}

export function onlyDispatchRestrictionsChanged(
  previous: CanvasRuntimeStatusProjection,
  authorized: CanvasRuntimeStatusProjection,
  source: "availability" | "initialize" | "reset"
): boolean {
  if (
    previous.schemaVersion !== authorized.schemaVersion ||
    !sameScope(previous.scope, authorized.scope) ||
    previous.packageFingerprint !== authorized.packageFingerprint ||
    previous.blocks.length !== authorized.blocks.length ||
    !isDeepStrictEqual(previous.tasks, authorized.tasks)
  ) {
    return false;
  }
  let changed = false;
  for (const [index, block] of previous.blocks.entries()) {
    const fresh = authorized.blocks[index];
    if (
      block.ref !== fresh.ref ||
      block.status !== fresh.status ||
      block.completionReason !== fresh.completionReason ||
      block.divergenceReason !== fresh.divergenceReason ||
      (block.stopped === true) !== (fresh.stopped === true)
    ) {
      return false;
    }
    if (block.blockedReason === fresh.blockedReason && block.dispatchable === fresh.dispatchable) {
      continue;
    }
    if (block.status !== "ready" && block.status !== "planned") return false;
    const wasRestricted =
      !block.dispatchable &&
      (block.blockedReason === canvasProjectBlockedReason ||
        (source !== "reset" && block.blockedReason === unconfirmedDispatchReason));
    const added =
      fresh.blockedReason === canvasProjectBlockedReason &&
      !fresh.dispatchable &&
      (block.blockedReason === null || wasRestricted);
    const removed =
      wasRestricted &&
      fresh.blockedReason === null &&
      (block.status === "ready" ? fresh.dispatchable : !fresh.dispatchable);
    const liveReadiness =
      source === "availability" &&
      block.status === "ready" &&
      block.blockedReason === null &&
      fresh.blockedReason === null;
    if (!added && !removed && !liveReadiness) return false;
    changed = true;
  }
  return changed;
}

function parseSnapshot(
  status: CanvasRuntimeStatusProjection,
  runtimeRevision: number
): CanvasRuntimeStatusSnapshot {
  return canvasRuntimeStatusSnapshotSchema.parse({ runtimeRevision, status });
}

function assertSameIdentityUniverse(
  current: CanvasRuntimeStatusProjection,
  incoming: CanvasRuntimeStatusProjection,
  identities: RuntimeStatusIdentityIndex
): void {
  if (
    current.tasks.length !== incoming.tasks.length ||
    current.tasks.some((task) => !identities.tasksById.has(task.taskId)) ||
    current.blocks.length !== incoming.blocks.length ||
    current.blocks.some((block) => !identities.blocksByRef.has(block.ref))
  ) {
    throw new Error("canvas_runtime_status_identity_mismatch");
  }
}

function requireMutationTarget(identities: RuntimeStatusIdentityIndex, blockRef: string): string {
  const { taskId } = parseBlockRef(blockRef);
  if (!identities.tasksById.has(taskId) || !identities.blocksByRef.has(blockRef)) {
    throw new Error("canvas_runtime_status_mutation_target_missing");
  }
  return taskId;
}

function requireCurrentEntry<T>(entry: T | undefined): T {
  if (!entry) throw new Error("canvas_runtime_status_identity_mismatch");
  return entry;
}

function mergeRemoteMutationStatus(
  current: CanvasRuntimeStatusProjection,
  incoming: CanvasRuntimeStatusProjection,
  blockRef: string,
  manifest: PlanPackageManifest,
  identities: RuntimeStatusIdentityIndex
): CanvasRuntimeStatusProjection {
  if (current.packageFingerprint !== incoming.packageFingerprint) {
    throw new Error("canvas_runtime_status_fingerprint_mismatch");
  }
  assertSameIdentityUniverse(current, incoming, identities);
  const taskId = requireMutationTarget(identities, blockRef);
  const graph = compileTaskGraph(manifest);
  if (graph.diagnostics.errors.length > 0) {
    throw new Error("canvas_runtime_status_graph_invalid");
  }
  if (
    graph.taskNodesInManifestOrder.length !== incoming.tasks.length ||
    graph.taskNodesInManifestOrder.some((candidate) => !identities.tasksById.has(candidate)) ||
    graph.blockRefsInManifestOrder.length !== incoming.blocks.length ||
    graph.blockRefsInManifestOrder.some((candidate) => !identities.blocksByRef.has(candidate))
  ) {
    throw new Error("canvas_runtime_status_graph_identity_mismatch");
  }
  const targetBlock = requireCurrentEntry(graph.blocksByRef.get(blockRef));
  const tasks = current.tasks.map((task) =>
    targetBlock.type === "review" && task.taskId === taskId
      ? requireCurrentEntry(identities.tasksById.get(taskId))
      : task
  );
  const unexplained = (block: CanvasRuntimeStatusProjection["blocks"][number]) =>
    block.ref !== blockRef &&
    block.status === "ready" &&
    !block.dispatchable &&
    block.blockedReason === null;
  const previous =
    current.blocks.some(unexplained) && !current.tasks.some((task) => task.openFeedbackCount > 0)
      ? deriveSharedCanvasRuntimeStatus(graph, manifest, current)
      : undefined;
  const blocks = current.blocks.map((block, index) => {
    if (block.ref === blockRef) return requireCurrentEntry(identities.blocksByRef.get(block.ref));
    if (unexplained(block) && previous?.blocks[index].dispatchable) {
      return { ...block, blockedReason: unconfirmedDispatchReason };
    }
    return block;
  });
  return canvasRuntimeStatusProjectionSchema.parse({
    ...incoming,
    ...deriveSharedCanvasRuntimeStatus(graph, manifest, { tasks, blocks })
  });
}

/** Durable Server authority for the shared Runtime status projection. */
export class CanvasRuntimeStatusRepository {
  constructor(
    private readonly database: SqliteDatabase,
    private readonly clock: () => Date = () => new Date(),
    private readonly onCommittedInTransaction?: CanvasRuntimeStatusCommittedListener
  ) {}

  read(rawScope: CanvasScopeRef): CanvasRuntimeStatusSnapshot | null {
    const scope = canvasScopeRefSchema.parse(rawScope);
    const row = this.database
      .prepare(
        `SELECT package_fingerprint,status_json,runtime_revision
           FROM canvas_runtime_status_snapshots
          WHERE workspace_id=? AND project_id=? AND canvas_id=?`
      )
      .get(scope.workspaceId, scope.projectId, scope.canvasId);
    if (!row) return null;
    const status = canvasRuntimeStatusProjectionSchema.parse(JSON.parse(String(row.status_json)));
    if (
      !sameScope(status.scope, scope) ||
      status.packageFingerprint !== String(row.package_fingerprint)
    ) {
      throw new Error("canvas_runtime_status_snapshot_corrupt");
    }
    return parseSnapshot(status, Number(row.runtime_revision));
  }

  replaceFromExecution(rawStatus: CanvasRuntimeStatusProjection): CanvasRuntimeStatusSnapshot {
    const status = canvasRuntimeStatusProjectionSchema.parse(rawStatus);
    return inWriteTransaction(this.database, () => {
      const existing = this.read(status.scope);
      const runtimeRevision = existing ? existing.runtimeRevision + 1 : 1;
      this.write(status, runtimeRevision);
      return this.readCommitted(status.scope);
    });
  }

  mergeRemoteMutationFromExecution(
    rawStatus: CanvasRuntimeStatusProjection,
    blockRef: string,
    manifest: PlanPackageManifest
  ): CanvasRuntimeStatusSnapshot {
    const incoming = canvasRuntimeStatusProjectionSchema.parse(rawStatus);
    const identities: RuntimeStatusIdentityIndex = {
      tasksById: new Map(incoming.tasks.map((task) => [task.taskId, task])),
      blocksByRef: new Map(incoming.blocks.map((block) => [block.ref, block]))
    };
    requireMutationTarget(identities, blockRef);
    return inWriteTransaction(this.database, () => {
      const existing = this.read(incoming.scope);
      const status = existing
        ? mergeRemoteMutationStatus(existing.status, incoming, blockRef, manifest, identities)
        : incoming;
      const runtimeRevision = existing ? existing.runtimeRevision + 1 : 1;
      this.write(status, runtimeRevision);
      return this.readCommitted(status.scope);
    });
  }

  private readCommitted(scope: CanvasScopeRef): CanvasRuntimeStatusSnapshot {
    const snapshot = this.read(scope);
    if (!snapshot) throw new Error("canvas_runtime_status_snapshot_missing");
    this.onCommittedInTransaction?.(snapshot);
    return snapshot;
  }

  private write(status: CanvasRuntimeStatusProjection, runtimeRevision: number): void {
    const values = [
      status.scope.workspaceId,
      status.scope.projectId,
      status.scope.canvasId,
      status.packageFingerprint,
      JSON.stringify(status),
      "execution",
      this.clock().toISOString(),
      runtimeRevision
    ] as const;
    this.database
      .prepare(
        `INSERT INTO canvas_runtime_status_snapshots(
           workspace_id,project_id,canvas_id,package_fingerprint,status_json,origin,updated_at,runtime_revision
         ) VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(workspace_id,project_id,canvas_id) DO UPDATE SET
           package_fingerprint=excluded.package_fingerprint,
           status_json=excluded.status_json,
           origin=excluded.origin,
           updated_at=excluded.updated_at,
           runtime_revision=excluded.runtime_revision`
      )
      .run(...values);
  }
}
