import { setImmediate } from "node:timers/promises";
import type { ProjectWorkspace } from "../../types.js";
import { loadProjectGraphForWorkspace } from "../../projectGraph/loadProjectGraph.js";
import type { PlanGraphCommand, PlanGraphCommandResult } from "../commands.js";
import { emptyAffectedRefs } from "../commands.js";
import { projectGraphVersion } from "../projectGraphTransition.js";
import { sha256Hex, stableJson } from "../hash.js";
import type { legacyFieldLayout } from "../legacyFieldLayout.js";
import { openDatabase, type SqliteDatabase } from "./connection.js";
import { withLegacyLayoutCache } from "./legacyLayoutCache.js";
import { stringColumn } from "./columns.js";
import { activeHistory, redoOrder, undoOrder } from "./operationLogRows.js";
import { loadCanvasHistoryTarget } from "./canvasHistoryTarget.js";

export { legacyLayoutCachePath } from "./legacyLayoutCache.js";

const sliceMs = 5;
const batchMs = 50;
const requestMs = 10_000;

export function historyDatabasePath(db: SqliteDatabase) {
  const row = db
    .prepare("PRAGMA database_list")
    .all()
    .find((row) => row.name === "main");
  if (!row) throw new Error("Missing PlanGraph history database");
  return stringColumn(row, "file");
}

type SearchScope = {
  indexPath: string;
  workspace: ProjectWorkspace;
  graphVersion: string;
  operationId: number | null;
  command: PlanGraphCommand;
};

class LegacyLayoutWork extends Error {
  readonly code = "history_proof_pending";
  constructor(
    readonly search: (deadline: number) => Promise<boolean>,
    readonly validate: () => Promise<{ matches: boolean; version?: string }>,
    readonly scope: SearchScope
  ) {
    super("Verification of the previous canvas layout is in progress. Retry to continue.");
  }
  result(pending: boolean, graphVersion = this.scope.graphVersion): PlanGraphCommandResult {
    return {
      ok: false,
      command: this.scope.command,
      graphVersion,
      packageFingerprint: graphVersion.slice("pgv-".length),
      affected: emptyAffectedRefs(),
      changedPaths: [],
      diagnostics: [
        {
          code: pending ? "history_proof_pending" : "graph_version_conflict",
          message: pending
            ? this.message
            : "The canvas or operation history changed while verifying its previous layout.",
          path: "manifest.json"
        }
      ]
    };
  }
}

export async function withLegacyLayoutWork(
  runLocked: (
    validate?: () => Promise<PlanGraphCommandResult | undefined>
  ) => Promise<PlanGraphCommandResult>
): Promise<PlanGraphCommandResult> {
  let validate: (() => Promise<PlanGraphCommandResult | undefined>) | undefined;
  const deadline = performance.now() + requestMs;
  for (;;) {
    try {
      return await runLocked(validate);
    } catch (error) {
      if (!(error instanceof LegacyLayoutWork)) throw error;
      const complete = await error.search(deadline);
      validate = async () => {
        const state = await error.validate();
        if (!state.matches) return error.result(false, state.version);
        return complete ? undefined : error.result(true);
      };
    }
  }
}

async function guardState(scope: SearchScope) {
  const db = await openDatabase(scope.indexPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=100");
    const { workspace, operationId } = scope;
    const cursor = (order: string) =>
      db
        .prepare(`SELECT * FROM operation_log WHERE ${activeHistory} AND ${order} LIMIT 1`)
        .get(workspace.rootPath);
    const pending = (table: string) =>
      db
        .prepare(`SELECT * FROM ${table} WHERE project_root=? ORDER BY rowid`)
        .all(workspace.rootPath);
    const project = await loadProjectGraphForWorkspace(workspace);
    return sha256Hex(
      stableJson([
        project.source,
        projectGraphVersion(project.manifest),
        cursor(undoOrder),
        cursor(redoOrder),
        db
          .prepare(
            "SELECT l.*, r.operation_id AS retired_id FROM operation_log l LEFT JOIN retired_project_graph_history r ON r.operation_id=l.id WHERE l.id=? AND l.project_root=?"
          )
          .get(operationId, workspace.rootPath),
        pending("pending_project_graph_edit"),
        pending("pending_project_graph_history_cleanup"),
        pending("completed_project_graph_history_replay")
      ])
    );
  } finally {
    db.close();
  }
}

function checkpointDigest(key: string, position: string, witness: string | null) {
  return sha256Hex(stableJson(["legacy-layout-checkpoint/v1", key, position, witness]));
}

function resumeCandidate(key: string, row: Record<string, unknown> | undefined, end: bigint) {
  const position = row?.next_candidate;
  if (
    typeof position !== "string" ||
    position.length > end.toString().length ||
    !/^[1-9]\d*$/.test(position) ||
    row?.checkpoint_digest !== checkpointDigest(key, position, null)
  )
    return 1n;
  const next = BigInt(position);
  return next <= end ? next : 1n;
}

export async function findLegacyLayout(
  scope: SearchScope,
  key: string,
  layout: ReturnType<typeof legacyFieldLayout>,
  digest: string
): Promise<bigint | undefined> {
  if (!layout.count) return;
  const read = (db: SqliteDatabase) =>
    db
      .prepare(
        "SELECT next_candidate,witness,checkpoint_digest FROM legacy_field_layout_search WHERE proof_key=?"
      )
      .get(key);
  const slice = (db: SqliteDatabase) => {
    const row = read(db);
    if (row && row.witness !== null) {
      const mask =
        typeof row.witness === "string" && /^[1-9]\d*$/.test(row.witness)
          ? BigInt(row.witness)
          : 0n;
      if (mask > 0n && mask < layout.limit && layout.matches(mask, digest))
        return { finished: true, mask };
      db.prepare("DELETE FROM legacy_field_layout_search WHERE proof_key=? AND witness IS ?").run(
        key,
        row.witness
      );
      return { finished: false };
    }
    const start = resumeCandidate(key, row, layout.end);
    if (start === layout.end) return { finished: true };
    let next = start;
    let mask: bigint | undefined;
    const deadline = performance.now() + sliceMs;
    do {
      const candidate = layout.candidateAt(next);
      if (candidate !== undefined && layout.matches(candidate, digest)) mask = candidate;
      next++;
    } while (mask === undefined && next < layout.end && performance.now() < deadline);
    const position = String(next);
    const witness = mask?.toString() ?? null;
    const written = db
      .prepare(`INSERT INTO legacy_field_layout_search(proof_key,next_candidate,witness,checkpoint_digest)
      VALUES(?,?,?,?) ON CONFLICT(proof_key) DO UPDATE SET
        next_candidate=excluded.next_candidate, witness=excluded.witness, checkpoint_digest=excluded.checkpoint_digest
      WHERE next_candidate IS ? AND checkpoint_digest IS ? AND witness IS NULL`)
      .run(
        key,
        position,
        witness,
        checkpointDigest(key, position, witness),
        row?.next_candidate ?? null,
        row?.checkpoint_digest ?? null
      );
    return { finished: written.changes > 0 && (mask !== undefined || next === layout.end), mask };
  };
  const first = await withLegacyLayoutCache(scope.indexPath, slice);
  if (first.finished) return first.mask;
  const token = await guardState(scope);
  throw new LegacyLayoutWork(
    async (deadline) => {
      while (performance.now() < deadline) {
        const finished = await withLegacyLayoutCache(scope.indexPath, async (cache) => {
          const batchDeadline = Math.min(deadline, performance.now() + batchMs);
          do {
            await setImmediate();
            if (slice(cache).finished) return true;
          } while (performance.now() < batchDeadline);
          return false;
        });
        if (finished) return true;
      }
      return false;
    },
    async () => {
      const current = await loadCanvasHistoryTarget(
        JSON.stringify(scope.workspace),
        scope.workspace
      );
      const version = current?.graph.graphVersion;
      return {
        version,
        matches: version === scope.graphVersion && (await guardState(scope)) === token
      };
    },
    scope
  );
}
