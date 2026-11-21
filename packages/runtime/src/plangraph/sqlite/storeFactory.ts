import { join } from "node:path";
import { PlanGraphOperationLogParseError } from "../commandSchema.js";
import { resolvePackageWorkspace } from "../../package/loadPackage.js";
import { resolveProjectWorkspaceInHome } from "../../project.js";
import type { PackageWorkspaceRef, ProjectWorkspace } from "../../types.js";
import type { PlanGraph } from "../domain/types.js";
import { loadPlanGraphPackage, type PlanGraphPackageSnapshot } from "../packageRepository.js";
import type { PlanGraphIndexStore, PlanGraphOperationLog } from "../ports.js";
import { jsonString } from "./columns.js";
import { openDatabase, type SqliteDatabase } from "./connection.js";
import {
  readGraphIndex,
  shouldFullRebuildChangedPaths,
  writeChangedPromptIndex,
  writeGraphIndex
} from "./graphRows.js";
import {
  canvasOperationLogVersions,
  mergeAffectedRefs,
  operationLogEntry,
  projectOperationLogEntry,
  promptHistoryTarget,
  sameWorkspaceRef,
  tryOperationLogCoalescingEntry
} from "./operationLogRows.js";
import {
  clearOperationHistory,
  settleProjectGraphHistoryCleanup,
  stageProjectGraphHistoryCleanup
} from "./projectGraphHistoryCleanup.js";
import {
  clearProjectionVersions,
  readProjectionVersion,
  writeProjectionVersion
} from "./projectionRows.js";
import { ensureSchema } from "./schema.js";

const activeHistory = `operation_log.project_root = ? AND NOT EXISTS (
  SELECT 1 FROM retired_project_graph_history WHERE operation_id = operation_log.id
)`;
const undoOrder = "undone_at IS NULL ORDER BY id DESC";
const redoOrder = "undone_at IS NOT NULL ORDER BY undone_at DESC, id ASC";
const historyReplayColumns = `id, workspace_ref_json, created_at, graph_version_before,
  graph_version_after, command_json, inverse_json, undone_at`;
const edgeRestoreIndexColumn = `CASE
  WHEN typeof(project_edge_restore_index) = 'integer'
    AND project_edge_restore_index NOT BETWEEN ${Number.MIN_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER}
  THEN CAST(project_edge_restore_index AS TEXT)
  ELSE project_edge_restore_index END AS project_edge_restore_index`;

export function defaultPlanGraphIndexPath(workspace: ProjectWorkspace): string {
  return join(workspace.workspaceRoot, "cache", "plangraph.sqlite");
}

async function resolveIndexPath(
  projectRoot: PackageWorkspaceRef,
  indexPath?: string
): Promise<{ workspace: ProjectWorkspace; indexPath: string }> {
  const workspace = await resolvePackageWorkspace(projectRoot);
  if (indexPath !== undefined) return { workspace, indexPath };
  const projectWorkspace = await resolveProjectWorkspaceInHome(
    workspace.rootPath,
    workspace.planweaveHome
  );
  return { workspace, indexPath: indexPath ?? defaultPlanGraphIndexPath(projectWorkspace) };
}

async function openPlanGraphDatabase(indexPath: string): Promise<SqliteDatabase> {
  const db = await openDatabase(indexPath);
  try {
    ensureSchema(db);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function createSqlitePlanGraphStore(options: {
  projectRoot: PackageWorkspaceRef;
  indexPath?: string;
}): Promise<
  PlanGraphIndexStore & {
    log: PlanGraphOperationLog & {
      latestCanvasHistoryVersions(): Promise<{ undo?: string; redo?: string }>;
    };
    indexPath: string;
  }
> {
  const { workspace, indexPath } = await resolveIndexPath(options.projectRoot, options.indexPath);
  options = { ...options, projectRoot: workspace };
  const graphKey = workspace.workspaceRoot;
  const historyKey = workspace.rootPath;
  const readLatestHistory = async (order: string, excludedIds?: readonly number[]) => {
    const db = await openPlanGraphDatabase(indexPath);
    try {
      const excluded = excludedIds ? " AND id NOT IN (SELECT value FROM json_each(?))" : "";
      const row = db
        .prepare(
          `SELECT ${historyReplayColumns}, ${edgeRestoreIndexColumn}, affected_json
           FROM operation_log WHERE ${activeHistory}${excluded} AND ${order} LIMIT 1`
        )
        .get(historyKey, ...(excludedIds ? [jsonString(excludedIds)] : []));
      return row ? await operationLogEntry(row, workspace) : null;
    } finally {
      db.close();
    }
  };
  const readLatestCanvasHistoryVersion = async (
    db: SqliteDatabase,
    direction: "undo" | "redo"
  ): Promise<string | undefined> => {
    const rows = db
      .prepare(
        `SELECT ${historyReplayColumns}
         FROM operation_log WHERE ${activeHistory} AND ${direction === "undo" ? undoOrder : redoOrder}`
      )
      .iterate(historyKey);
    for (const row of rows) {
      const entry = await canvasOperationLogVersions(row, workspace);
      if (entry) return direction === "undo" ? entry.graphVersionAfter : entry.graphVersionBefore;
    }
  };
  const rebuild = async (
    rebuildOptions: { clearHistory?: boolean; snapshot?: PlanGraphPackageSnapshot } = {}
  ): Promise<PlanGraph> => {
    const db = await openPlanGraphDatabase(indexPath);
    try {
      const loaded = await loadPlanGraphPackage(options.projectRoot, {
        snapshot: rebuildOptions.snapshot
      });
      writeGraphIndex(db, graphKey, loaded.graph);
      if (rebuildOptions.clearHistory) {
        clearOperationHistory(db, historyKey);
      }
      clearProjectionVersions(db, graphKey);
      return loaded.graph;
    } finally {
      db.close();
    }
  };

  return {
    indexPath,
    rebuild,
    async indexChangedPaths(
      paths: string[],
      rebuildOptions: { clearHistory?: boolean; snapshot?: PlanGraphPackageSnapshot } = {}
    ) {
      if (shouldFullRebuildChangedPaths(paths)) {
        return rebuild(rebuildOptions);
      }
      const db = await openPlanGraphDatabase(indexPath);
      try {
        const loaded = await loadPlanGraphPackage(options.projectRoot, {
          snapshot: rebuildOptions.snapshot
        });
        writeChangedPromptIndex(db, graphKey, loaded.graph, paths);
        if (rebuildOptions.clearHistory) {
          clearOperationHistory(db, historyKey);
        }
        clearProjectionVersions(db, graphKey);
        return loaded.graph;
      } finally {
        db.close();
      }
    },
    async load() {
      const db = await openPlanGraphDatabase(indexPath);
      try {
        return readGraphIndex(db, graphKey);
      } finally {
        db.close();
      }
    },
    async getProjectionVersion(projectionName, cacheKey) {
      const db = await openPlanGraphDatabase(indexPath);
      try {
        return readProjectionVersion(db, graphKey, projectionName, cacheKey);
      } finally {
        db.close();
      }
    },
    async setProjectionVersion(projection) {
      const db = await openPlanGraphDatabase(indexPath);
      try {
        writeProjectionVersion(db, graphKey, projection);
      } finally {
        db.close();
      }
    },
    async clearProjectionVersions() {
      const db = await openPlanGraphDatabase(indexPath);
      try {
        clearProjectionVersions(db, graphKey);
      } finally {
        db.close();
      }
    },
    log: {
      async append(entry) {
        const db = await openPlanGraphDatabase(indexPath);
        try {
          await settleProjectGraphHistoryCleanup(db, workspace);
          db.prepare(
            "DELETE FROM operation_log WHERE project_root = ? AND undone_at IS NOT NULL"
          ).run(historyKey);
          const promptTarget = promptHistoryTarget(entry.command);
          if (promptTarget) {
            const latest = db
              .prepare(
                `SELECT id, workspace_ref_json, created_at, command_json, affected_json
                 FROM operation_log WHERE ${activeHistory} AND ${undoOrder} LIMIT 1`
              )
              .get(historyKey);
            if (latest) {
              const latestEntry = await tryOperationLogCoalescingEntry(latest, workspace);
              if (
                latestEntry &&
                promptHistoryTarget(latestEntry.command) === promptTarget &&
                sameWorkspaceRef(latestEntry.workspaceRef, entry.workspaceRef)
              ) {
                db.prepare(
                  `UPDATE operation_log
                   SET graph_version_after = ?, command_json = ?, affected_json = ?
                   WHERE id = ? AND project_root = ?`
                ).run(
                  entry.graphVersionAfter,
                  jsonString(entry.command),
                  jsonString(mergeAffectedRefs(latestEntry.affected, entry.affected)),
                  latestEntry.id,
                  historyKey
                );
                return latestEntry.id;
              }
            }
          }
          const result = db
            .prepare(
              `INSERT INTO operation_log
               (project_root, workspace_ref_json, graph_version_before, graph_version_after, command_json, inverse_json, affected_json, created_at, project_edge_restore_index)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              historyKey,
              jsonString(entry.workspaceRef),
              entry.graphVersionBefore,
              entry.graphVersionAfter,
              jsonString(entry.command),
              jsonString(entry.inverse),
              jsonString(entry.affected),
              new Date().toISOString(),
              entry.edgeRestoreIndex ?? null
            );
          return Number(result.lastInsertRowid);
        } finally {
          db.close();
        }
      },
      latestUndoable(excludedIds) {
        return readLatestHistory(undoOrder, excludedIds);
      },
      latestRedoable(excludedIds) {
        return readLatestHistory(redoOrder, excludedIds);
      },
      async latestCanvasHistoryVersions() {
        const db = await openPlanGraphDatabase(indexPath);
        try {
          return {
            undo: await readLatestCanvasHistoryVersion(db, "undo"),
            redo: await readLatestCanvasHistoryVersion(db, "redo")
          };
        } finally {
          db.close();
        }
      },
      async markUndone(id) {
        const db = await openPlanGraphDatabase(indexPath);
        try {
          db.prepare(
            "UPDATE operation_log SET undone_at = ? WHERE id = ? AND project_root = ?"
          ).run(new Date().toISOString(), id, historyKey);
        } finally {
          db.close();
        }
      },
      async markRedone(id) {
        const db = await openPlanGraphDatabase(indexPath);
        try {
          db.prepare(
            "UPDATE operation_log SET undone_at = NULL WHERE id = ? AND project_root = ?"
          ).run(id, historyKey);
        } finally {
          db.close();
        }
      },
      async clear() {
        const db = await openPlanGraphDatabase(indexPath);
        try {
          clearOperationHistory(db, historyKey);
        } finally {
          db.close();
        }
      },
      async *projectEntries(direction) {
        const db = await openPlanGraphDatabase(indexPath);
        try {
          const rows = db
            .prepare(
              `SELECT ${historyReplayColumns}, ${edgeRestoreIndexColumn}
               FROM operation_log WHERE ${activeHistory} AND ${direction === "undo" ? undoOrder : redoOrder}`
            )
            .all(historyKey);
          for (const row of rows) {
            const entry = await projectOperationLogEntry(row, workspace);
            if (entry) yield entry;
          }
        } catch (error) {
          if (!(error instanceof PlanGraphOperationLogParseError)) throw error;
        } finally {
          db.close();
        }
      },
      async stageProjectGraphCleanup(cleanup) {
        const db = await openPlanGraphDatabase(indexPath);
        try {
          stageProjectGraphHistoryCleanup(db, workspace, cleanup);
        } finally {
          db.close();
        }
      },
      async settleProjectGraphCleanup() {
        const db = await openPlanGraphDatabase(indexPath);
        try {
          await settleProjectGraphHistoryCleanup(db, workspace);
        } finally {
          db.close();
        }
      }
    }
  };
}
