import type { SqliteDatabase } from "./sqliteDatabase.js";

const insertTrigger = "agent_host_count_remote_execution_insert";
const deleteTrigger = "agent_host_count_remote_execution_delete";

export function migrateRemoteExecutionCounts(database: SqliteDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS agent_host_remote_execution_counts (
      dispatch_id TEXT NOT NULL,
      lease_id TEXT NOT NULL,
      execution_attempt_id TEXT NOT NULL,
      record_count INTEGER NOT NULL CHECK(record_count>0),
      PRIMARY KEY(dispatch_id,lease_id,execution_attempt_id)
    ) WITHOUT ROWID, STRICT;

    DELETE FROM agent_host_remote_execution_counts;
    INSERT INTO agent_host_remote_execution_counts(dispatch_id,lease_id,execution_attempt_id,record_count)
    SELECT dispatch_id,lease_id,execution_attempt_id,COUNT(*)
    FROM agent_host_remote_execution_outbox
    GROUP BY dispatch_id,lease_id,execution_attempt_id;

    CREATE TRIGGER IF NOT EXISTS ${insertTrigger}
      AFTER INSERT ON agent_host_remote_execution_outbox BEGIN
        INSERT INTO agent_host_remote_execution_counts(dispatch_id,lease_id,execution_attempt_id,record_count)
        VALUES(NEW.dispatch_id,NEW.lease_id,NEW.execution_attempt_id,1)
        ON CONFLICT(dispatch_id,lease_id,execution_attempt_id)
        DO UPDATE SET record_count=record_count+1;
      END;
    CREATE TRIGGER IF NOT EXISTS ${deleteTrigger}
      AFTER DELETE ON agent_host_remote_execution_outbox BEGIN
        SELECT RAISE(ABORT,'remote_execution_outbox_count_inconsistent')
        WHERE NOT EXISTS (
          SELECT 1 FROM agent_host_remote_execution_counts
          WHERE dispatch_id=OLD.dispatch_id AND lease_id=OLD.lease_id
            AND execution_attempt_id=OLD.execution_attempt_id
        );
        DELETE FROM agent_host_remote_execution_counts
        WHERE dispatch_id=OLD.dispatch_id AND lease_id=OLD.lease_id
          AND execution_attempt_id=OLD.execution_attempt_id AND record_count=1;
        UPDATE agent_host_remote_execution_counts SET record_count=record_count-1
        WHERE dispatch_id=OLD.dispatch_id AND lease_id=OLD.lease_id
          AND execution_attempt_id=OLD.execution_attempt_id;
      END;
  `);
}

export function assertRemoteExecutionCountTriggers(database: SqliteDatabase): void {
  const triggers = database
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type='trigger' AND tbl_name='agent_host_remote_execution_outbox' AND name IN (?,?)`
    )
    .all(insertTrigger, deleteTrigger);
  if (triggers.length !== 2) throw new Error("agent_host_state_schema_incomplete");
}
