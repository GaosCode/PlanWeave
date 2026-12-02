import { setImmediate } from "node:timers/promises";
import type { ProjectWorkspace } from "../../types.js";
import { loadProjectGraphForWorkspace } from "../../projectGraph/loadProjectGraph.js";
import type { PlanGraphCommand, PlanGraphCommandResult } from "../commands.js";
import { emptyAffectedRefs } from "../commands.js";
import { projectGraphVersion } from "../projectGraphTransition.js";
import { sha256Hex, stableJson } from "../hash.js";
import type { legacyFieldLayout } from "../legacyFieldLayout.js";
import { openDatabase, type SqliteDatabase } from "./connection.js";
import { stringColumn } from "./columns.js";
import { activeHistory, redoOrder, undoOrder } from "./operationLogRows.js";
import { loadCanvasHistoryTarget } from "./canvasHistoryTarget.js";

const sliceMs = 5;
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

export function legacyLayoutCachePath(indexPath: string) {
  return `${indexPath}.legacy-layout.sqlite`;
}

async function openProofCache(indexPath: string) {
  const db = await openDatabase(legacyLayoutCachePath(indexPath));
  try {
    db.exec(`PRAGMA busy_timeout=250;
    CREATE TABLE IF NOT EXISTS legacy_field_layout_search (
      proof_key TEXT PRIMARY KEY,
      next_candidate TEXT NOT NULL,
      witness TEXT
    )`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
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
      .prepare("SELECT next_candidate,witness FROM legacy_field_layout_search WHERE proof_key=?")
      .get(key);
  const slice = (db: SqliteDatabase) => {
    const row = read(db);
    if (row && typeof row.witness === "string") {
      const mask = /^[1-9]\d*$/.test(row.witness) ? BigInt(row.witness) : 0n;
      if (mask > 0n && mask < layout.limit && layout.matches(mask, digest))
        return { finished: true, mask };
      db.prepare("DELETE FROM legacy_field_layout_search WHERE proof_key=? AND witness=?").run(
        key,
        row.witness
      );
      return { finished: false };
    }
    const start = BigInt(row ? stringColumn(row, "next_candidate") : "1");
    if (start >= layout.end) return { finished: true };
    let next = start;
    let mask: bigint | undefined;
    const deadline = performance.now() + sliceMs;
    do {
      const candidate = layout.candidateAt(next);
      if (candidate !== undefined && layout.matches(candidate, digest)) mask = candidate;
      next++;
    } while (mask === undefined && next < layout.end && performance.now() < deadline);
    db.prepare(`INSERT INTO legacy_field_layout_search(proof_key,next_candidate,witness) VALUES(?,?,?)
   ON CONFLICT(proof_key) DO UPDATE SET next_candidate=excluded.next_candidate,witness=excluded.witness
   WHERE next_candidate=? AND witness IS NULL`).run(
      key,
      String(next),
      mask?.toString() ?? null,
      String(start)
    );
    return { finished: mask !== undefined || next === layout.end, mask };
  };
  const db = await openProofCache(scope.indexPath);
  try {
    const first = slice(db);
    if (first.finished) return first.mask;
    const token = await guardState(scope);
    throw new LegacyLayoutWork(
      async (deadline) => {
        const cache = await openProofCache(scope.indexPath);
        try {
          while (performance.now() < deadline) {
            await setImmediate();
            if (slice(cache).finished) return true;
          }
          return false;
        } finally {
          cache.close();
        }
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
  } finally {
    db.close();
  }
}
