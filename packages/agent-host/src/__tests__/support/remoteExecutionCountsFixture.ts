import { expect } from "vitest";
import type { SqliteDatabase } from "../../state/sqliteDatabase.js";

export function reconcileRemoteExecutionCounts(database: SqliteDatabase): number {
  const source = database
    .prepare(
      `SELECT dispatch_id,lease_id,execution_attempt_id,COUNT(*) AS record_count
       FROM agent_host_remote_execution_outbox
       GROUP BY dispatch_id,lease_id,execution_attempt_id
       ORDER BY dispatch_id,lease_id,execution_attempt_id`
    )
    .all();
  expect(
    database
      .prepare(
        `SELECT dispatch_id,lease_id,execution_attempt_id,record_count
         FROM agent_host_remote_execution_counts ORDER BY dispatch_id,lease_id,execution_attempt_id`
      )
      .all()
  ).toEqual(source);
  return source.length;
}
