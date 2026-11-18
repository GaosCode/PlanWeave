import { acpConversationHostSchema } from "./acpConversationSchema.js";
import { migrateAgentHostProtocolArchives } from "./agentHostProtocolArchives.js";
import { createHash } from "node:crypto";
import { parseHistoricalAgentHostMailboxCommand } from "../protocol.js";
import { historicalMailboxCommandSchema } from "@planweave-ai/agent-host-protocol";
import { storedCanvasRuntimeCommandIdentitySchema } from "./storedCanvasRuntimeCommandIdentity.js";
import {
  assertRemoteExecutionCountTriggers,
  migrateRemoteExecutionCounts
} from "./remoteExecutionOutboxSchema.js";
import { inWriteTransaction, type SqliteDatabase } from "./sqliteDatabase.js";
import {
  acknowledgedReplayAckSql,
  acknowledgedTerminalExecutionSql,
  inboxAttemptIdSql,
  inboxDispatchIdSql,
  initializeTerminalMaintenanceIndexes,
  outboxAttemptIdSql,
  outboxDispatchIdSql,
  outboxMailboxSequenceSql,
  outboxOriginalMailboxAckSql
} from "./agentHostTerminalMaintenanceSchema.js";

const CURRENT_AGENT_HOST_STATE_SCHEMA_VERSION = 15;
const TERMINAL_MAINTENANCE_SCHEMA_VERSION = 14;
const PRE_REMOTE_RUNNER_EVENT_PROTOCOL_SCHEMA_VERSION = 8;
const PRE_RESET_RESULT_SCHEMA_VERSION = 7;
const PRE_RESET_OPERATION_SCHEMA_VERSION = 6;
const PRE_CANVAS_RUNTIME_SCHEMA_VERSION = 5;
const INTERMEDIATE_COMPACTION_SCHEMA_VERSION = 4;
const PRE_COMPACTION_SCHEMA_VERSION = 3;

const baseSchema = `
CREATE TABLE IF NOT EXISTS agent_host_inbox (
  sequence INTEGER PRIMARY KEY,
  previous_sequence INTEGER NOT NULL DEFAULT 0,
  message_id TEXT NOT NULL UNIQUE,
  command_json TEXT NOT NULL,
  command_digest TEXT,
  received_at TEXT NOT NULL,
  acknowledged_at TEXT,
  processed_at TEXT
);

CREATE TABLE IF NOT EXISTS agent_host_outbox (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE,
  event_key TEXT NOT NULL UNIQUE,
  event_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  acknowledged_at TEXT
);

CREATE TABLE IF NOT EXISTS agent_host_executions (
  inbox_sequence INTEGER PRIMARY KEY REFERENCES agent_host_inbox(sequence),
  dispatch_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  execution_attempt_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  envelope_digest TEXT NOT NULL,
  envelope_version INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_profile_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN (
    'accepted','preparing','running','interaction_wait','interrupted',
    'completed','failed','cancelled'
  )),
  lease_expires_at TEXT NOT NULL,
  acp_session_id TEXT,
  acp_capabilities_json TEXT,
  recovery_id TEXT,
  event_protocol_version INTEGER CHECK(event_protocol_version IN (1,2)),
  event_cursor INTEGER NOT NULL DEFAULT 0 CHECK(event_cursor >= 0),
  action_cursor INTEGER NOT NULL DEFAULT 0 CHECK(action_cursor >= 0),
  cancellation_intent_json TEXT,
  recovery_intent_json TEXT,
  terminal_kind TEXT CHECK(terminal_kind IN ('completed','failed','cancelled')),
  terminal_payload_digest TEXT,
  terminal_event_message_id TEXT,
  terminal_acknowledged_at TEXT,
  received_at TEXT NOT NULL,
  started_at TEXT,
  interrupted_at TEXT,
  finished_at TEXT,
  UNIQUE(dispatch_id,execution_attempt_id),
  CHECK((acp_session_id IS NULL) = (acp_capabilities_json IS NULL)),
  CHECK((terminal_kind IS NULL) = (terminal_payload_digest IS NULL))
);

CREATE TABLE IF NOT EXISTS agent_host_execution_transitions (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_sequence INTEGER NOT NULL REFERENCES agent_host_executions(inbox_sequence),
  from_status TEXT,
  to_status TEXT NOT NULL,
  evidence_kind TEXT NOT NULL,
  occurred_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_host_execution_cancellation_history (
  inbox_sequence INTEGER NOT NULL,
  dispatch_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  execution_attempt_id TEXT NOT NULL,
  intent_json TEXT NOT NULL,
  PRIMARY KEY(dispatch_id,lease_id,execution_attempt_id)
);

CREATE TABLE IF NOT EXISTS agent_host_execution_actions (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_sequence INTEGER NOT NULL REFERENCES agent_host_executions(inbox_sequence),
  lease_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  action_id TEXT NOT NULL,
  action_kind TEXT NOT NULL CHECK(action_kind IN ('permission','elicitation','authentication')),
  deadline TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  response_digest TEXT,
  response_json TEXT,
  settled_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(inbox_sequence,session_id,action_id)
);

CREATE TABLE IF NOT EXISTS agent_host_execution_artifacts (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  inbox_sequence INTEGER NOT NULL REFERENCES agent_host_executions(inbox_sequence),
  operation_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK(direction IN ('input','report','output')),
  artifact_ref TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK(size_bytes >= 0),
  media_type TEXT NOT NULL,
  transferred_at TEXT NOT NULL,
  UNIQUE(inbox_sequence,operation_id)
);

CREATE TABLE IF NOT EXISTS agent_host_remote_execution_outbox (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  dispatch_id TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  execution_attempt_id TEXT NOT NULL,
  record_kind TEXT NOT NULL,
  record_id TEXT NOT NULL,
  record_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(dispatch_id,lease_id,execution_attempt_id,record_kind,record_id)
);

CREATE TABLE IF NOT EXISTS agent_host_terminal_execution_receipts (
  dispatch_id TEXT NOT NULL,
  execution_attempt_id TEXT NOT NULL,
  inbox_sequence INTEGER NOT NULL UNIQUE,
  previous_sequence INTEGER NOT NULL,
  message_id TEXT NOT NULL UNIQUE,
  command_digest TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  protocol_version INTEGER NOT NULL,
  envelope_digest TEXT NOT NULL,
  envelope_version INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  agent_profile_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  terminal_kind TEXT NOT NULL CHECK(terminal_kind IN ('completed','failed','cancelled')),
  terminal_payload_digest TEXT NOT NULL,
  terminal_event_message_id TEXT NOT NULL,
  terminal_acknowledged_at TEXT NOT NULL,
  compacted_at TEXT NOT NULL,
  PRIMARY KEY(dispatch_id,execution_attempt_id)
);

CREATE TABLE IF NOT EXISTS agent_host_compacted_mailbox_receipts (
  sequence INTEGER PRIMARY KEY,
  previous_sequence INTEGER NOT NULL,
  message_id TEXT NOT NULL UNIQUE,
  command_type TEXT NOT NULL,
  command_digest TEXT NOT NULL,
  dispatch_id TEXT NOT NULL,
  execution_attempt_id TEXT NOT NULL,
  compacted_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_host_terminal_retirement (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  inbox_sequence INTEGER NOT NULL REFERENCES agent_host_executions(inbox_sequence),
  compacted_at TEXT NOT NULL,
  retained_mailbox INTEGER NOT NULL DEFAULT 0 CHECK(retained_mailbox>=0)
);

CREATE TABLE IF NOT EXISTS agent_host_pending_mailbox_acks (
  outbox_sequence INTEGER PRIMARY KEY,
  mailbox_sequence INTEGER NOT NULL,
  dispatch_id TEXT,
  execution_attempt_id TEXT
);

CREATE TABLE IF NOT EXISTS agent_host_receipt_counts (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  mailbox_count INTEGER NOT NULL CHECK(mailbox_count>=0)
);

CREATE TABLE IF NOT EXISTS canvas_runtime_rpc_receipts (
  request_id TEXT PRIMARY KEY,
  inbox_sequence INTEGER NOT NULL UNIQUE,
  lease_id TEXT,
  command_digest TEXT NOT NULL,
  command_json TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  canvas_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  operation_id TEXT,
  operation_digest TEXT,
  reset_resolution_json TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending','running','terminal','reconcile_required')),
  response_json TEXT,
  received_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(lease_id,request_id)
);

CREATE TABLE IF NOT EXISTS canvas_runtime_leases (
  lease_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  canvas_id TEXT NOT NULL,
  source_revision TEXT NOT NULL,
  graph_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','released')),
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT
);

CREATE TABLE IF NOT EXISTS agent_host_mailbox_checkpoint (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  received_high_water_sequence INTEGER NOT NULL CHECK(received_high_water_sequence >= 0),
  acknowledged_high_water_sequence INTEGER NOT NULL CHECK(acknowledged_high_water_sequence >= 0),
  CHECK(acknowledged_high_water_sequence <= received_high_water_sequence)
);

CREATE TABLE IF NOT EXISTS agent_host_state_schema (
  singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
  version INTEGER NOT NULL,
  migrated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_host_outbox_pending
  ON agent_host_outbox(acknowledged_at,sequence);
CREATE INDEX IF NOT EXISTS idx_agent_host_executions_status
  ON agent_host_executions(status,inbox_sequence);
CREATE INDEX IF NOT EXISTS idx_agent_host_execution_transitions
  ON agent_host_execution_transitions(inbox_sequence,sequence);
CREATE INDEX IF NOT EXISTS idx_agent_host_execution_actions
  ON agent_host_execution_actions(inbox_sequence,sequence);
CREATE INDEX IF NOT EXISTS idx_agent_host_execution_actions_unsettled
  ON agent_host_execution_actions(inbox_sequence) WHERE settled_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_agent_host_execution_artifacts
  ON agent_host_execution_artifacts(inbox_sequence,sequence);
CREATE INDEX IF NOT EXISTS idx_agent_host_remote_execution_identity
  ON agent_host_remote_execution_outbox(dispatch_id,lease_id,execution_attempt_id,sequence);
CREATE INDEX IF NOT EXISTS idx_agent_host_terminal_receipts_age
  ON agent_host_terminal_execution_receipts(compacted_at,inbox_sequence);
CREATE INDEX IF NOT EXISTS idx_agent_host_compacted_mailbox_receipts_age
  ON agent_host_compacted_mailbox_receipts(compacted_at,sequence);
CREATE INDEX IF NOT EXISTS idx_agent_host_compacted_mailbox_receipts_identity
  ON agent_host_compacted_mailbox_receipts(dispatch_id,execution_attempt_id,command_type);
CREATE INDEX IF NOT EXISTS idx_agent_host_compacted_mailbox_attempt_sequence
  ON agent_host_compacted_mailbox_receipts(dispatch_id,execution_attempt_id,sequence);
CREATE INDEX IF NOT EXISTS idx_agent_host_pending_mailbox_ack_attempt
  ON agent_host_pending_mailbox_acks(dispatch_id,execution_attempt_id);
CREATE INDEX IF NOT EXISTS idx_agent_host_pending_mailbox_ack_sequence
  ON agent_host_pending_mailbox_acks(mailbox_sequence);
CREATE INDEX IF NOT EXISTS idx_agent_host_terminal_event_message
  ON agent_host_executions(terminal_event_message_id) WHERE terminal_event_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_agent_host_terminal_maintenance
  ON agent_host_executions(terminal_acknowledged_at,inbox_sequence)
  WHERE ${acknowledgedTerminalExecutionSql};
CREATE INDEX IF NOT EXISTS idx_agent_host_inbox_attempt
  ON agent_host_inbox(${inboxDispatchIdSql},${inboxAttemptIdSql},sequence);
CREATE INDEX IF NOT EXISTS idx_agent_host_inbox_attempt_unacknowledged
  ON agent_host_inbox(${inboxDispatchIdSql},${inboxAttemptIdSql})
  WHERE acknowledged_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_agent_host_inbox_attempt_unprocessed
  ON agent_host_inbox(${inboxDispatchIdSql},${inboxAttemptIdSql},sequence)
  WHERE processed_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_agent_host_outbox_attempt
  ON agent_host_outbox(${outboxDispatchIdSql},${outboxAttemptIdSql},acknowledged_at,sequence);
CREATE INDEX IF NOT EXISTS idx_agent_host_outbox_original_mailbox_ack
  ON agent_host_outbox(${outboxMailboxSequenceSql},acknowledged_at,sequence)
  WHERE ${outboxOriginalMailboxAckSql};
CREATE INDEX IF NOT EXISTS idx_agent_host_acknowledged_replay_ack
  ON agent_host_outbox(sequence) WHERE ${acknowledgedReplayAckSql};
CREATE INDEX IF NOT EXISTS idx_agent_host_remote_execution_attempt
  ON agent_host_remote_execution_outbox(dispatch_id,execution_attempt_id);
CREATE INDEX IF NOT EXISTS idx_agent_host_cancellation_attempt
  ON agent_host_execution_cancellation_history(dispatch_id,execution_attempt_id);
CREATE INDEX IF NOT EXISTS idx_agent_host_execution_authentication_action
  ON agent_host_execution_actions(inbox_sequence,action_id)
  WHERE action_kind='authentication' AND settled_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_canvas_runtime_rpc_receipts_status
  ON canvas_runtime_rpc_receipts(status,received_at);
CREATE INDEX IF NOT EXISTS idx_canvas_runtime_leases_scope
  ON canvas_runtime_leases(workspace_id,project_id,canvas_id,status);
`;

export function digestJson(value: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(value)).digest("hex")}`;
}

function columns(database: SqliteDatabase, table: string): Set<string> {
  return new Set(
    database
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => String(row.name))
  );
}

function assertSupportedSchemaVersion(database: SqliteDatabase): void {
  const table = database
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='agent_host_state_schema'"
    )
    .get();
  if (!table) return;
  const row = database
    .prepare("SELECT version FROM agent_host_state_schema WHERE singleton=1")
    .get();
  if (!row) throw new Error("agent_host_state_schema_version_invalid");
  const version = Number(row.version);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new Error("agent_host_state_schema_version_invalid");
  }
  if (version === INTERMEDIATE_COMPACTION_SCHEMA_VERSION) {
    throw new Error("agent_host_state_intermediate_compaction_schema_unsupported");
  }
  if (version > CURRENT_AGENT_HOST_STATE_SCHEMA_VERSION) {
    throw new Error("agent_host_state_schema_version_unsupported");
  }
}

function storedSchemaVersion(database: SqliteDatabase): number | undefined {
  const table = database
    .prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='agent_host_state_schema'"
    )
    .get();
  if (!table) return undefined;
  const row = database
    .prepare("SELECT version FROM agent_host_state_schema WHERE singleton=1")
    .get();
  return row ? Number(row.version) : undefined;
}

function tableExists(database: SqliteDatabase, table: string): boolean {
  return Boolean(
    database
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name=?")
      .get(table)
  );
}

type RequiredTableShape = {
  columns: readonly string[];
  uniqueKeys: ReadonlyArray<readonly string[]>;
};

const preCompactionRequiredTables: Readonly<Record<string, RequiredTableShape>> = {
  agent_host_inbox: {
    columns: [
      "sequence",
      "previous_sequence",
      "message_id",
      "command_json",
      "command_digest",
      "received_at",
      "acknowledged_at",
      "processed_at"
    ],
    uniqueKeys: [["sequence"], ["message_id"]]
  },
  agent_host_outbox: {
    columns: ["sequence", "message_id", "event_key", "event_json", "created_at", "acknowledged_at"],
    uniqueKeys: [["sequence"], ["message_id"], ["event_key"]]
  },
  agent_host_executions: {
    columns: [
      "inbox_sequence",
      "dispatch_id",
      "lease_id",
      "execution_attempt_id",
      "protocol_version",
      "envelope_digest",
      "envelope_version",
      "workspace_id",
      "agent_profile_id",
      "source_revision",
      "status",
      "lease_expires_at",
      "acp_session_id",
      "acp_capabilities_json",
      "recovery_id",
      "event_cursor",
      "action_cursor",
      "cancellation_intent_json",
      "recovery_intent_json",
      "terminal_kind",
      "terminal_payload_digest",
      "terminal_event_message_id",
      "terminal_acknowledged_at",
      "received_at",
      "started_at",
      "interrupted_at",
      "finished_at"
    ],
    uniqueKeys: [["inbox_sequence"], ["dispatch_id", "execution_attempt_id"]]
  },
  agent_host_execution_transitions: {
    columns: [
      "sequence",
      "inbox_sequence",
      "from_status",
      "to_status",
      "evidence_kind",
      "occurred_at"
    ],
    uniqueKeys: [["sequence"]]
  },
  agent_host_execution_actions: {
    columns: [
      "sequence",
      "inbox_sequence",
      "lease_id",
      "session_id",
      "action_id",
      "action_kind",
      "deadline",
      "request_digest",
      "response_digest",
      "response_json",
      "settled_at",
      "created_at"
    ],
    uniqueKeys: [["sequence"], ["inbox_sequence", "session_id", "action_id"]]
  },
  agent_host_execution_artifacts: {
    columns: [
      "sequence",
      "inbox_sequence",
      "operation_id",
      "direction",
      "artifact_ref",
      "sha256",
      "size_bytes",
      "media_type",
      "transferred_at"
    ],
    uniqueKeys: [["sequence"], ["inbox_sequence", "operation_id"]]
  },
  agent_host_remote_execution_outbox: {
    columns: [
      "sequence",
      "dispatch_id",
      "lease_id",
      "execution_attempt_id",
      "record_kind",
      "record_id",
      "record_json",
      "created_at"
    ],
    uniqueKeys: [
      ["sequence"],
      ["dispatch_id", "lease_id", "execution_attempt_id", "record_kind", "record_id"]
    ]
  },
  agent_host_state_schema: {
    columns: ["singleton", "version", "migrated_at"],
    uniqueKeys: [["singleton"]]
  }
};

const compactionRequiredTables: Readonly<Record<string, RequiredTableShape>> = {
  agent_host_terminal_execution_receipts: {
    columns: [
      "dispatch_id",
      "execution_attempt_id",
      "inbox_sequence",
      "previous_sequence",
      "message_id",
      "command_digest",
      "lease_id",
      "protocol_version",
      "envelope_digest",
      "envelope_version",
      "workspace_id",
      "agent_profile_id",
      "source_revision",
      "terminal_kind",
      "terminal_payload_digest",
      "terminal_event_message_id",
      "terminal_acknowledged_at",
      "compacted_at"
    ],
    uniqueKeys: [["dispatch_id", "execution_attempt_id"], ["inbox_sequence"], ["message_id"]]
  },
  agent_host_mailbox_checkpoint: {
    columns: ["singleton", "received_high_water_sequence", "acknowledged_high_water_sequence"],
    uniqueKeys: [["singleton"]]
  }
};

const versionNineRequiredTables: Readonly<Record<string, RequiredTableShape>> = {
  ...preCompactionRequiredTables,
  ...compactionRequiredTables,
  agent_host_executions: {
    ...preCompactionRequiredTables.agent_host_executions!,
    columns: [
      ...preCompactionRequiredTables.agent_host_executions!.columns,
      "event_protocol_version"
    ]
  },
  agent_host_compacted_mailbox_receipts: {
    columns: [
      "sequence",
      "previous_sequence",
      "message_id",
      "command_type",
      "command_digest",
      "dispatch_id",
      "execution_attempt_id",
      "compacted_at"
    ],
    uniqueKeys: [["sequence"], ["message_id"]]
  },
  canvas_runtime_rpc_receipts: {
    columns: [
      "request_id",
      "inbox_sequence",
      "lease_id",
      "command_digest",
      "command_json",
      "workspace_id",
      "project_id",
      "canvas_id",
      "operation",
      "operation_id",
      "operation_digest",
      "reset_resolution_json",
      "status",
      "response_json",
      "received_at",
      "updated_at"
    ],
    uniqueKeys: [
      ["request_id"],
      ["inbox_sequence"],
      ["workspace_id", "project_id", "canvas_id", "operation_id"]
    ]
  },
  canvas_runtime_leases: {
    columns: [
      "lease_id",
      "workspace_id",
      "project_id",
      "canvas_id",
      "source_revision",
      "graph_fingerprint",
      "status",
      "acquired_at",
      "expires_at",
      "released_at"
    ],
    uniqueKeys: [["lease_id"]]
  }
};

const versionEightRequiredTables: Readonly<Record<string, RequiredTableShape>> = {
  ...versionNineRequiredTables,
  agent_host_executions: {
    ...versionNineRequiredTables.agent_host_executions!,
    columns: versionNineRequiredTables.agent_host_executions!.columns.filter(
      (column) => column !== "event_protocol_version"
    )
  }
};

const versionElevenRequiredTables: Readonly<Record<string, RequiredTableShape>> = {
  ...versionNineRequiredTables,
  agent_host_conversation_turns: {
    columns: [
      "turn_id",
      "command_json",
      "command_digest",
      "status",
      "last_sequence",
      "event_bytes",
      "cancelled",
      "cleanup_safe"
    ],
    uniqueKeys: [["turn_id"]]
  },
  agent_host_conversation_responses: {
    columns: ["turn_id", "request_id", "command_json"],
    uniqueKeys: [["turn_id", "request_id"]]
  }
};

const versionTwelveRequiredTables: Readonly<Record<string, RequiredTableShape>> = {
  ...versionElevenRequiredTables,
  ...Object.fromEntries(
    ["agent_host_outbox", "agent_host_conversation_turns", "canvas_runtime_rpc_receipts"].map(
      (table) => [
        table,
        {
          ...versionElevenRequiredTables[table]!,
          columns: [...versionElevenRequiredTables[table]!.columns, "protocol_archive_reason"]
        }
      ]
    )
  )
};

const versionThirteenRequiredTables: Readonly<Record<string, RequiredTableShape>> = {
  ...versionTwelveRequiredTables,
  agent_host_execution_cancellation_history: {
    columns: ["inbox_sequence", "dispatch_id", "lease_id", "execution_attempt_id", "intent_json"],
    uniqueKeys: [["dispatch_id", "lease_id", "execution_attempt_id"]]
  }
};

const versionFourteenRequiredTables: Readonly<Record<string, RequiredTableShape>> = {
  ...versionThirteenRequiredTables,
  agent_host_terminal_retirement: {
    columns: ["singleton", "inbox_sequence", "compacted_at", "retained_mailbox"],
    uniqueKeys: [["singleton"]]
  },
  agent_host_pending_mailbox_acks: {
    columns: ["outbox_sequence", "mailbox_sequence", "dispatch_id", "execution_attempt_id"],
    uniqueKeys: [["outbox_sequence"]]
  },
  agent_host_receipt_counts: {
    columns: ["singleton", "mailbox_count"],
    uniqueKeys: [["singleton"]]
  }
};

const currentRequiredTables: Readonly<Record<string, RequiredTableShape>> = {
  ...versionFourteenRequiredTables,
  agent_host_remote_execution_counts: {
    columns: ["dispatch_id", "lease_id", "execution_attempt_id", "record_count"],
    uniqueKeys: [["dispatch_id", "lease_id", "execution_attempt_id"]]
  }
};

const versionSevenRequiredTables: Readonly<Record<string, RequiredTableShape>> = {
  ...versionEightRequiredTables,
  canvas_runtime_rpc_receipts: {
    ...versionEightRequiredTables.canvas_runtime_rpc_receipts!,
    columns: versionEightRequiredTables.canvas_runtime_rpc_receipts!.columns.filter(
      (column) => column !== "reset_resolution_json"
    )
  }
};

const versionSixRequiredTables: Readonly<Record<string, RequiredTableShape>> = {
  ...versionEightRequiredTables,
  canvas_runtime_rpc_receipts: {
    columns: versionEightRequiredTables.canvas_runtime_rpc_receipts!.columns.filter(
      (column) =>
        column !== "operation_id" &&
        column !== "operation_digest" &&
        column !== "reset_resolution_json"
    ),
    uniqueKeys: [["request_id"], ["inbox_sequence"]]
  }
};

const versionFiveRequiredTables: Readonly<Record<string, RequiredTableShape>> = Object.fromEntries(
  Object.entries(versionEightRequiredTables).filter(
    ([table]) => table !== "canvas_runtime_rpc_receipts" && table !== "canvas_runtime_leases"
  )
);

function uniqueKeys(database: SqliteDatabase, table: string): string[][] {
  const primaryKey = database
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .filter((row) => Number(row.pk) > 0)
    .sort((left, right) => Number(left.pk) - Number(right.pk))
    .map((row) => String(row.name));
  const indexes = database
    .prepare(`PRAGMA index_list(${table})`)
    .all()
    .filter((row) => Number(row.unique) === 1)
    .map((row) =>
      database
        .prepare(`PRAGMA index_info(${String(row.name)})`)
        .all()
        .sort((left, right) => Number(left.seqno) - Number(right.seqno))
        .map((entry) => String(entry.name))
    );
  return primaryKey.length > 0 ? [primaryKey, ...indexes] : indexes;
}

function assertRequiredTablesAndVersion(
  database: SqliteDatabase,
  required: Readonly<Record<string, RequiredTableShape>>,
  expectedVersion: number
): void {
  for (const [table, shape] of Object.entries(required)) {
    const actual = columns(database, table);
    const actualUniqueKeys = uniqueKeys(database, table);
    if (
      shape.columns.some((column) => !actual.has(column)) ||
      shape.uniqueKeys.some(
        (requiredKey) =>
          !actualUniqueKeys.some(
            (actualKey) =>
              requiredKey.length === actualKey.length &&
              requiredKey.every((column, index) => actualKey[index] === column)
          )
      )
    ) {
      throw new Error("agent_host_state_schema_incomplete");
    }
  }
  const schemaRows = database
    .prepare("SELECT singleton,version FROM agent_host_state_schema")
    .all();
  const schemaRow = schemaRows[0];
  if (
    schemaRows.length !== 1 ||
    Number(schemaRow?.singleton) !== 1 ||
    Number(schemaRow?.version) !== expectedVersion
  ) {
    throw new Error("agent_host_state_schema_incomplete");
  }
}

function maxSequence(database: SqliteDatabase, query: string): number {
  const row = database.prepare(query).get();
  const sequence = Number(row?.sequence);
  if (!Number.isSafeInteger(sequence) || sequence < 0) {
    throw new Error("agent_host_state_schema_incomplete");
  }
  return sequence;
}

function assertCheckpointIntegrity(database: SqliteDatabase): void {
  const checkpointRows = database
    .prepare(
      `SELECT singleton,received_high_water_sequence,acknowledged_high_water_sequence
       FROM agent_host_mailbox_checkpoint`
    )
    .all();
  const checkpointRow = checkpointRows[0];
  const receivedHighWater = Number(checkpointRow?.received_high_water_sequence);
  const acknowledgedHighWater = Number(checkpointRow?.acknowledged_high_water_sequence);
  const retainedInboxHighWater = maxSequence(
    database,
    "SELECT COALESCE(MAX(sequence),0) AS sequence FROM agent_host_inbox"
  );
  const acknowledgedInboxHighWater = maxSequence(
    database,
    `SELECT COALESCE(MAX(sequence),0) AS sequence FROM agent_host_inbox
     WHERE acknowledged_at IS NOT NULL`
  );
  const compactedMailboxHighWater = maxSequence(
    database,
    "SELECT COALESCE(MAX(sequence),0) AS sequence FROM agent_host_compacted_mailbox_receipts"
  );
  if (
    checkpointRows.length !== 1 ||
    Number(checkpointRow?.singleton) !== 1 ||
    !Number.isSafeInteger(receivedHighWater) ||
    receivedHighWater < Math.max(retainedInboxHighWater, compactedMailboxHighWater) ||
    !Number.isSafeInteger(acknowledgedHighWater) ||
    acknowledgedHighWater < Math.max(acknowledgedInboxHighWater, compactedMailboxHighWater) ||
    acknowledgedHighWater > receivedHighWater
  ) {
    throw new Error("agent_host_state_schema_incomplete");
  }
}

function assertCurrentSchemaComplete(database: SqliteDatabase): void {
  assertRequiredTablesAndVersion(
    database,
    currentRequiredTables,
    CURRENT_AGENT_HOST_STATE_SCHEMA_VERSION
  );
  assertRemoteExecutionCountTriggers(database);
  assertCheckpointIntegrity(database);
}

function initializeMailboxCheckpoint(database: SqliteDatabase): void {
  const received = database.prepare("SELECT MAX(sequence) AS sequence FROM agent_host_inbox").get();
  const acknowledged = database
    .prepare(
      "SELECT MAX(sequence) AS sequence FROM agent_host_inbox WHERE acknowledged_at IS NOT NULL"
    )
    .get();
  database
    .prepare(
      `INSERT OR IGNORE INTO agent_host_mailbox_checkpoint(
        singleton,received_high_water_sequence,acknowledged_high_water_sequence
      ) VALUES(1,?,?)`
    )
    .run(Number(received?.sequence ?? 0), Number(acknowledged?.sequence ?? 0));
}

function assertNoCompactionSchema(database: SqliteDatabase): void {
  if (
    tableExists(database, "agent_host_terminal_execution_receipts") ||
    tableExists(database, "agent_host_compacted_mailbox_receipts") ||
    tableExists(database, "agent_host_mailbox_checkpoint")
  ) {
    throw new Error("agent_host_state_intermediate_compaction_schema_unsupported");
  }
}

function addLegacyInboxColumns(database: SqliteDatabase): void {
  const inboxColumns = columns(database, "agent_host_inbox");
  if (!inboxColumns.has("previous_sequence")) {
    database.exec(
      "ALTER TABLE agent_host_inbox ADD COLUMN previous_sequence INTEGER NOT NULL DEFAULT 0"
    );
    database.exec(
      `UPDATE agent_host_inbox
       SET previous_sequence=COALESCE((
         SELECT MAX(prior.sequence) FROM agent_host_inbox AS prior
         WHERE prior.sequence<agent_host_inbox.sequence
       ),0)`
    );
  }
  if (!inboxColumns.has("command_digest")) {
    database.exec("ALTER TABLE agent_host_inbox ADD COLUMN command_digest TEXT");
  }
}

function addInteractionSettlementColumns(database: SqliteDatabase): void {
  const actionColumns = columns(database, "agent_host_execution_actions");
  if (!actionColumns.has("response_json")) {
    database.exec("ALTER TABLE agent_host_execution_actions ADD COLUMN response_json TEXT");
  }
}

function addCanvasRuntimeResetOperationColumns(database: SqliteDatabase): void {
  const receiptColumns = columns(database, "canvas_runtime_rpc_receipts");
  if (!receiptColumns.has("operation_id")) {
    database.exec("ALTER TABLE canvas_runtime_rpc_receipts ADD COLUMN operation_id TEXT");
  }
  if (!receiptColumns.has("operation_digest")) {
    database.exec("ALTER TABLE canvas_runtime_rpc_receipts ADD COLUMN operation_digest TEXT");
  }
  if (!receiptColumns.has("reset_resolution_json")) {
    database.exec("ALTER TABLE canvas_runtime_rpc_receipts ADD COLUMN reset_resolution_json TEXT");
  }
  database.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_canvas_runtime_rpc_reset_operation
       ON canvas_runtime_rpc_receipts(workspace_id,project_id,canvas_id,operation_id)
       WHERE operation='reset' AND operation_id IS NOT NULL`
  );
}

function addRemoteRunnerEventProtocolColumn(database: SqliteDatabase): void {
  const executionColumns = columns(database, "agent_host_executions");
  if (!executionColumns.has("event_protocol_version")) {
    database.exec(
      "ALTER TABLE agent_host_executions ADD COLUMN event_protocol_version INTEGER CHECK(event_protocol_version IN (1,2))"
    );
  }
  database.exec(
    `UPDATE agent_host_executions SET event_protocol_version=1
     WHERE event_protocol_version IS NULL AND event_cursor>0`
  );
}

function assertNoLegacyRemoteRunnerEventsInOutbox(database: SqliteDatabase): void {
  const rows = database
    .prepare("SELECT event_json FROM agent_host_outbox WHERE acknowledged_at IS NULL")
    .all();
  for (const row of rows) {
    const event = JSON.parse(String(row.event_json)) as unknown;
    if (
      typeof event === "object" &&
      event !== null &&
      "type" in event &&
      event.type === "acp.events" &&
      (!("eventProtocolVersion" in event) || event.eventProtocolVersion === 1)
    ) {
      throw new Error("remote_runner_event_v1_outbox_present");
    }
  }
}

function backfillCommandDigests(database: SqliteDatabase): void {
  const rows = database
    .prepare("SELECT sequence,command_json FROM agent_host_inbox WHERE command_digest IS NULL")
    .all();
  for (const row of rows) {
    const input: unknown = JSON.parse(String(row.command_json));
    const parsed = historicalMailboxCommandSchema.safeParse(input);
    if (!parsed.success) storedCanvasRuntimeCommandIdentitySchema.parse(input);
    database
      .prepare("UPDATE agent_host_inbox SET command_digest=? WHERE sequence=?")
      .run(digestJson(parsed.success ? parsed.data : input), Number(row.sequence));
  }
}

function migratePrototypeExecutions(database: SqliteDatabase): void {
  const inboxColumns = columns(database, "agent_host_inbox");
  if (!inboxColumns.has("execution_status")) return;
  const rows = database
    .prepare(
      `SELECT sequence,command_json,execution_status,lease_expires_at,received_at,
              started_at,finished_at
       FROM agent_host_inbox WHERE execution_status IS NOT NULL`
    )
    .all();
  for (const row of rows) {
    const command = parseHistoricalAgentHostMailboxCommand(JSON.parse(String(row.command_json)));
    if (command.type !== "execute_block") throw new Error("legacy_execution_command_invalid");
    const legacyStatus = String(row.execution_status);
    const status =
      legacyStatus === "pending"
        ? "accepted"
        : legacyStatus === "cancelling"
          ? "running"
          : legacyStatus;
    const cancellationIntent =
      legacyStatus === "cancelling"
        ? JSON.stringify({ kind: "coordinator_cancel", migrated: true })
        : null;
    const existing = database
      .prepare(
        "SELECT inbox_sequence FROM agent_host_executions WHERE dispatch_id=? AND execution_attempt_id=?"
      )
      .get(command.dispatchId, command.executionAttemptId);
    if (existing && Number(existing.inbox_sequence) !== Number(row.sequence)) {
      throw new Error("legacy_execution_identity_conflict");
    }
    database
      .prepare(
        `INSERT OR IGNORE INTO agent_host_executions(
          inbox_sequence,dispatch_id,lease_id,execution_attempt_id,protocol_version,
          envelope_digest,envelope_version,workspace_id,agent_profile_id,source_revision,
          status,lease_expires_at,cancellation_intent_json,terminal_kind,
          terminal_payload_digest,received_at,started_at,finished_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        Number(row.sequence),
        command.dispatchId,
        command.leaseId,
        command.executionAttemptId,
        command.protocolVersion,
        command.envelopeDigest,
        command.envelope.protocolVersion,
        command.envelope.workspaceId,
        command.envelope.agentProfileId,
        command.envelope.sourceRevision,
        status,
        row.lease_expires_at ? String(row.lease_expires_at) : command.leaseExpiresAt,
        cancellationIntent,
        status === "completed" ? "completed" : status === "failed" ? "failed" : null,
        status === "completed" || status === "failed"
          ? digestJson({ legacyStatus: status, finishedAt: row.finished_at })
          : null,
        String(row.received_at),
        row.started_at ? String(row.started_at) : null,
        row.finished_at ? String(row.finished_at) : null
      );
    database
      .prepare(
        `INSERT INTO agent_host_execution_transitions(
          inbox_sequence,from_status,to_status,evidence_kind,occurred_at
        ) VALUES(?,?,?,?,?)`
      )
      .run(
        Number(row.sequence),
        null,
        status,
        "prototype_migration",
        String(row.started_at ?? row.received_at)
      );
  }
  database.exec(
    `UPDATE agent_host_inbox
     SET execution_status=NULL,lease_expires_at=NULL,started_at=NULL,finished_at=NULL`
  );
}

export function initializeAgentHostStateSchema(database: SqliteDatabase): void {
  inWriteTransaction(database, () => {
    assertSupportedSchemaVersion(database);
    const priorVersion = storedSchemaVersion(database);
    if (priorVersion === CURRENT_AGENT_HOST_STATE_SCHEMA_VERSION) {
      assertCurrentSchemaComplete(database);
    } else if (priorVersion === TERMINAL_MAINTENANCE_SCHEMA_VERSION) {
      assertRequiredTablesAndVersion(
        database,
        versionFourteenRequiredTables,
        TERMINAL_MAINTENANCE_SCHEMA_VERSION
      );
      assertCheckpointIntegrity(database);
    } else if (priorVersion === 13) {
      assertRequiredTablesAndVersion(database, versionThirteenRequiredTables, 13);
      assertCheckpointIntegrity(database);
    } else if (priorVersion === 12) {
      assertRequiredTablesAndVersion(database, versionTwelveRequiredTables, 12);
    } else if (priorVersion === 11) {
      assertRequiredTablesAndVersion(database, versionElevenRequiredTables, 11);
    } else if (priorVersion === 10) {
      assertRequiredTablesAndVersion(
        database,
        {
          ...versionElevenRequiredTables,
          agent_host_conversation_turns: {
            ...versionElevenRequiredTables.agent_host_conversation_turns!,
            columns: versionElevenRequiredTables.agent_host_conversation_turns!.columns.filter(
              (column) => column !== "cleanup_safe"
            )
          }
        },
        10
      );
    } else if (priorVersion === 9) {
      assertRequiredTablesAndVersion(database, versionNineRequiredTables, 9);
    } else if (priorVersion === PRE_REMOTE_RUNNER_EVENT_PROTOCOL_SCHEMA_VERSION) {
      assertRequiredTablesAndVersion(
        database,
        versionEightRequiredTables,
        PRE_REMOTE_RUNNER_EVENT_PROTOCOL_SCHEMA_VERSION
      );
    } else if (priorVersion === PRE_RESET_RESULT_SCHEMA_VERSION) {
      assertRequiredTablesAndVersion(
        database,
        versionSevenRequiredTables,
        PRE_RESET_RESULT_SCHEMA_VERSION
      );
    } else if (priorVersion === PRE_RESET_OPERATION_SCHEMA_VERSION) {
      assertRequiredTablesAndVersion(
        database,
        versionSixRequiredTables,
        PRE_RESET_OPERATION_SCHEMA_VERSION
      );
    } else if (priorVersion === PRE_CANVAS_RUNTIME_SCHEMA_VERSION) {
      assertRequiredTablesAndVersion(
        database,
        versionFiveRequiredTables,
        PRE_CANVAS_RUNTIME_SCHEMA_VERSION
      );
    } else {
      assertNoCompactionSchema(database);
      if (priorVersion === PRE_COMPACTION_SCHEMA_VERSION) {
        assertRequiredTablesAndVersion(
          database,
          preCompactionRequiredTables,
          PRE_COMPACTION_SCHEMA_VERSION
        );
      }
    }
    database.exec(baseSchema);
    database.exec(acpConversationHostSchema);
    if (priorVersion === 10) {
      database.exec(
        "ALTER TABLE agent_host_conversation_turns ADD COLUMN cleanup_safe INTEGER NOT NULL DEFAULT 1 CHECK(cleanup_safe IN (0,1))"
      );
      // Earlier conversation outcomes did not persist cleanup evidence.
      database.exec("UPDATE agent_host_conversation_turns SET cleanup_safe=0");
    }
    assertNoLegacyRemoteRunnerEventsInOutbox(database);
    addLegacyInboxColumns(database);
    addInteractionSettlementColumns(database);
    addCanvasRuntimeResetOperationColumns(database);
    addRemoteRunnerEventProtocolColumn(database);
    backfillCommandDigests(database);
    migratePrototypeExecutions(database);
    initializeMailboxCheckpoint(database);
    if (priorVersion === undefined || priorVersion < 13) {
      migrateAgentHostProtocolArchives(database);
    }
    initializeTerminalMaintenanceIndexes(
      database,
      priorVersion === undefined || priorVersion < TERMINAL_MAINTENANCE_SCHEMA_VERSION
    );
    if (priorVersion !== CURRENT_AGENT_HOST_STATE_SCHEMA_VERSION) {
      migrateRemoteExecutionCounts(database);
    }
    database
      .prepare(
        `INSERT INTO agent_host_state_schema(singleton,version,migrated_at) VALUES(1,?,?)
         ON CONFLICT(singleton) DO UPDATE SET version=excluded.version,migrated_at=excluded.migrated_at`
      )
      .run(CURRENT_AGENT_HOST_STATE_SCHEMA_VERSION, new Date().toISOString());
    assertCurrentSchemaComplete(database);
  });
}
