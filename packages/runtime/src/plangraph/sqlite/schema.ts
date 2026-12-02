import { isRecord } from "./columns.js";
import type { SqliteDatabase } from "./connection.js";

const sqliteIndexDefinitions = [
  {
    name: "idx_operation_log_undo_redo",
    sql: "CREATE INDEX IF NOT EXISTS idx_operation_log_undo_redo ON operation_log (project_root, undone_at DESC, id ASC)"
  },
  {
    name: "idx_edges_project_order",
    sql: "CREATE INDEX IF NOT EXISTS idx_edges_project_order ON edges (project_root, edge_type, from_ref, to_ref)"
  }
] as const;

export function ensureSchema(db: SqliteDatabase): void {
  const projectionVersionsTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'projection_versions'")
    .get();
  if (projectionVersionsTable) {
    const columns = db.prepare("PRAGMA table_info(projection_versions)").all();
    const cacheKeyColumn = columns.find(
      (column) => isRecord(column) && column.name === "cache_key"
    );
    const cacheKeyPrimaryKeyPosition = isRecord(cacheKeyColumn) ? cacheKeyColumn.pk : null;
    if (cacheKeyPrimaryKeyPosition !== 3) {
      db.exec("DROP TABLE projection_versions");
    }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS graph_meta (
      project_root TEXT PRIMARY KEY,
      package_fingerprint TEXT NOT NULL,
      graph_version TEXT NOT NULL,
      project_json TEXT NOT NULL,
      diagnostics_json TEXT NOT NULL,
      indexed_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tasks (
      project_root TEXT NOT NULL,
      task_id TEXT NOT NULL,
      canvas_id TEXT,
      title TEXT NOT NULL,
      prompt_path TEXT NOT NULL,
      prompt_hash TEXT NOT NULL,
      prompt_preview TEXT NOT NULL,
      executor TEXT,
      acceptance_json TEXT NOT NULL,
      block_refs_json TEXT NOT NULL,
      PRIMARY KEY (project_root, task_id)
    );

    CREATE TABLE IF NOT EXISTS blocks (
      project_root TEXT NOT NULL,
      block_ref TEXT NOT NULL,
      task_id TEXT NOT NULL,
      block_id TEXT NOT NULL,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt_path TEXT NOT NULL,
      prompt_hash TEXT NOT NULL,
      prompt_preview TEXT NOT NULL,
      executor TEXT,
      depends_on_json TEXT NOT NULL,
      required_capabilities_json TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY (project_root, block_ref)
    );

    CREATE TABLE IF NOT EXISTS edges (
      project_root TEXT NOT NULL,
      edge_type TEXT NOT NULL,
      from_ref TEXT NOT NULL,
      to_ref TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS prompt_index (
      project_root TEXT NOT NULL,
      owner_kind TEXT NOT NULL,
      owner_ref TEXT NOT NULL,
      path TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      preview TEXT NOT NULL,
      indexed_at TEXT NOT NULL,
      PRIMARY KEY (project_root, owner_ref)
    );

    CREATE TABLE IF NOT EXISTS operation_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_root TEXT NOT NULL,
      graph_version_before TEXT NOT NULL,
      graph_version_after TEXT NOT NULL,
      command_json TEXT NOT NULL,
      inverse_json TEXT NOT NULL,
      affected_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      undone_at TEXT,
      project_edge_restore_index INTEGER
    );

    CREATE TABLE IF NOT EXISTS retired_project_graph_history (
      operation_id INTEGER PRIMARY KEY REFERENCES operation_log(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS pending_project_graph_history_cleanup (
      project_root TEXT NOT NULL,
      operation_id INTEGER NOT NULL,
      project_created_at TEXT,
      cleanup_after TEXT NOT NULL,
      entry_before TEXT NOT NULL,
      entry_after TEXT NOT NULL,
      undone_at TEXT,
      replacement_before TEXT,
      replacement_after TEXT,
      replacement_command TEXT,
      replay_direction TEXT CHECK (replay_direction IN ('undo', 'redo')),
      replay_before TEXT,
      replay_cursor_id INTEGER,
      replay_operation_state TEXT,
      replay_canvas TEXT,
      replay_peer_cursor INTEGER,
      replay_project_graph_version TEXT,
      PRIMARY KEY (project_root, operation_id)
    );

    CREATE TABLE IF NOT EXISTS completed_project_graph_history_replay (
      project_root TEXT PRIMARY KEY,
      project_created_at TEXT,
      operation_id INTEGER NOT NULL,
      replay_direction TEXT NOT NULL CHECK (replay_direction IN ('undo', 'redo')),
      graph_version TEXT NOT NULL,
      command_json TEXT NOT NULL,
      operation_state TEXT NOT NULL,
      undo_cursor INTEGER,
      redo_cursor INTEGER,
      replay_canvas TEXT
    );

    CREATE TABLE IF NOT EXISTS pending_project_graph_edit (
      project_root TEXT PRIMARY KEY,
      project_identity TEXT NOT NULL,
      source_before TEXT NOT NULL,
      cursor_state TEXT NOT NULL,
      command_key TEXT NOT NULL,
      workspace_ref_json TEXT NOT NULL,
      graph_version_before TEXT NOT NULL,
      graph_version_after TEXT NOT NULL,
      command_json TEXT NOT NULL,
      inverse_json TEXT NOT NULL,
      affected_json TEXT NOT NULL,
      project_edge_restore_index INTEGER
    );

    CREATE TABLE IF NOT EXISTS projection_versions (
      project_root TEXT NOT NULL,
      projection_name TEXT NOT NULL,
      graph_version TEXT NOT NULL,
      projection_version TEXT NOT NULL,
      cache_key TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_root, projection_name, cache_key)
    );
  `);
  const operationLogColumns = db.prepare("PRAGMA table_info(operation_log)").all();
  if (
    !operationLogColumns.some((column) => isRecord(column) && column.name === "workspace_ref_json")
  ) {
    db.exec("ALTER TABLE operation_log ADD COLUMN workspace_ref_json TEXT");
  }
  const hasEdgeRestoreIndex = () =>
    db
      .prepare("PRAGMA table_info(operation_log)")
      .all()
      .some((column) => column.name === "project_edge_restore_index");
  if (!hasEdgeRestoreIndex()) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!hasEdgeRestoreIndex()) {
        db.exec("ALTER TABLE operation_log ADD COLUMN project_edge_restore_index INTEGER");
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const replayTables = [
    ["operation_log", [["source_manifest_text", "TEXT"]]],
    ["pending_project_graph_edit", [["source_manifest_text", "TEXT"]]],
    [
      "pending_project_graph_history_cleanup",
      [
        ["replay_direction", "TEXT CHECK (replay_direction IN ('undo', 'redo'))"],
        ["replay_before", "TEXT"],
        ["replay_cursor_id", "INTEGER"],
        ["replay_operation_state", "TEXT"],
        ["replay_canvas", "TEXT"],
        ["replay_peer_cursor", "INTEGER"],
        ["replay_project_graph_version", "TEXT"]
      ]
    ],
    ["completed_project_graph_history_replay", [["replay_canvas", "TEXT"]]]
  ] as const;
  const missingReplayColumns = () => {
    return replayTables.flatMap(([table, columns]) => {
      const existing = new Set(
        db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map((column) => column.name)
      );
      return columns
        .filter(([name]) => !existing.has(name))
        .map(([name, declaration]) => `ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);
    });
  };
  if (missingReplayColumns().length > 0) {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const statement of missingReplayColumns()) {
        db.exec(statement);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const blockColumns = db.prepare("PRAGMA table_info(blocks)").all();
  if (
    !blockColumns.some((column) => isRecord(column) && column.name === "required_capabilities_json")
  ) {
    db.exec("ALTER TABLE blocks ADD COLUMN required_capabilities_json TEXT NOT NULL DEFAULT '[]'");
  }
  ensureIndexes(db);
}

function ensureIndexes(db: SqliteDatabase): void {
  for (const indexDefinition of sqliteIndexDefinitions) {
    db.exec(indexDefinition.sql);
  }
}
