import type {
  PostgresRetentionValue,
  ResolvedPostgresRetentionPolicy,
} from "./retention-sweep";
import type { SqlExecutor } from "./sql-transport";
import {
  WORKER_ALIVE_FUNCTION,
  WORKERS_LOCK_KEY_SEQUENCE,
  WORKERS_TABLE,
} from "./workers";

/** Every physical table owned by the PostgreSQL driver inside `schemaName`. */
export const NATALIA_TABLES = {
  workers: WORKERS_TABLE,
  workflows_live: "workflows_live",
  workflows_archive: "workflows_archive",
  workflow_events_live: "workflow_events_live",
  workflow_events_archive: "workflow_events_archive",
  workflow_halts_live: "workflow_halts_live",
  workflow_halts_archive: "workflow_halts_archive",
  workflow_channels_live: "workflow_channels_live",
  workflow_inbox: "workflow_inbox",
  requests_live: "requests_live",
  requests_archive: "requests_archive",
  request_attempts_live: "request_attempts_live",
  request_attempts_archive: "request_attempts_archive",
  request_inbox: "request_inbox",
  queue_messages_live: "queue_messages_live",
  queue_messages_archive: "queue_messages_archive",
  queue_dead_letters: "queue_dead_letters",
  queue_attempts_live: "queue_attempts_live",
  queue_attempts_archive: "queue_attempts_archive",
  topic_records: "topic_records",
  topic_consumers: "topic_consumers",
  topic_meta: "topic_meta",
  topic_attempts: "topic_attempts",
  topic_inbox: "topic_inbox",
  schedules_live: "schedules_live",
  schedules_archive: "schedules_archive",
} as const;

export type NataliaTableKey = keyof typeof NATALIA_TABLES;

export function quotePgIdentifier(identifier: string): string {
  if (identifier.length === 0 || identifier.includes("\0")) {
    throw new Error(`Invalid PostgreSQL identifier: ${JSON.stringify(identifier)}`);
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function qualifiedTable(schemaName: string, tableName: string): string {
  return `${quotePgIdentifier(schemaName)}.${quotePgIdentifier(tableName)}`;
}

function quotePgLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export async function detectTimescaleDb(exec: SqlExecutor): Promise<boolean> {
  try {
    const res = await exec.query<{ installed: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') AS installed",
    );
    return Boolean(res.rows[0]?.installed);
  } catch {
    return false;
  }
}

/**
 * Registered workers. Each holds a session advisory lock on `lock_key`, in
 * the schema's worker namespace, while it lives; one whose lock is free is gone, and is reaped.
 */
function buildWorkersDdl(schemaName: string): string {
  const workers = qualifiedTable(schemaName, WORKERS_TABLE);
  const workerAlive = qualifiedTable(schemaName, WORKER_ALIVE_FUNCTION);
  const bodySql = `SELECT EXISTS (SELECT 1 FROM ${workers} w WHERE w.id = $1)`;
  const quotedBody = `'${bodySql.replaceAll("'", "''")}'`;
  return `
CREATE SEQUENCE IF NOT EXISTS ${qualifiedTable(schemaName, WORKERS_LOCK_KEY_SEQUENCE)}
  AS integer MINVALUE 1 CYCLE;
CREATE TABLE IF NOT EXISTS ${workers} (
  id             TEXT COLLATE "C" PRIMARY KEY,
  lock_key       INTEGER NOT NULL UNIQUE,
  registered_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE OR REPLACE FUNCTION ${workerAlive}(TEXT)
RETURNS BOOLEAN LANGUAGE sql VOLATILE AS ${quotedBody};
`;
}

function buildWorkflowsDdl(schemaName: string): string {
  const q = (tbl: string) => qualifiedTable(schemaName, tbl);
  const wfLive = q(NATALIA_TABLES.workflows_live);
  const wfArchive = q(NATALIA_TABLES.workflows_archive);
  const wfIdemFn = q("natalia_enforce_workflow_idempotency");
  const evLive = q(NATALIA_TABLES.workflow_events_live);
  const evArchive = q(NATALIA_TABLES.workflow_events_archive);
  const haltsLive = q(NATALIA_TABLES.workflow_halts_live);
  const haltsArchive = q(NATALIA_TABLES.workflow_halts_archive);
  const chLive = q(NATALIA_TABLES.workflow_channels_live);
  const inbox = q(NATALIA_TABLES.workflow_inbox);
  const wfLockPrefix = quotePgLiteral(`wf:${schemaName.length}:${schemaName}:`);
  const wfIdemBody = `
DECLARE
  iso TEXT := current_setting('transaction_isolation');
BEGIN
  IF iso NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'Natalia workflow creation requires READ COMMITTED isolation (got %)', iso
      USING ERRCODE = '0A000';
  END IF;
  IF NEW.idempotency_key IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      ${wfLockPrefix} || length(NEW.definition_name) || ':' || NEW.definition_name || ':' || NEW.idempotency_key,
      0
    )
  );
  IF EXISTS (
    SELECT 1 FROM ${wfLive}
     WHERE kind = 'workflow'
       AND definition_name = NEW.definition_name
       AND idempotency_key = NEW.idempotency_key
    UNION ALL
    SELECT 1 FROM ${wfArchive}
     WHERE kind = 'workflow'
       AND definition_name = NEW.definition_name
       AND idempotency_key = NEW.idempotency_key
  ) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
`;

  return `
CREATE TABLE IF NOT EXISTS ${wfLive} (
  id                  TEXT COLLATE "C" PRIMARY KEY,
  kind                TEXT COLLATE "C" NOT NULL,
  definition_name     TEXT COLLATE "C" NOT NULL,
  root_id             TEXT COLLATE "C" NOT NULL REFERENCES ${wfLive}(id),
  root_definition_name TEXT COLLATE "C" NOT NULL,
  parent_id           TEXT COLLATE "C" REFERENCES ${wfLive}(id),
  child_slot          TEXT COLLATE "C",
  idempotency_key     TEXT COLLATE "C",
  status              TEXT COLLATE "C" NOT NULL,
  sigterm_requested   BOOLEAN NOT NULL DEFAULT FALSE,
  lease_owner         TEXT COLLATE "C",
  lease_epoch         BIGINT NOT NULL DEFAULT 0,
  wake_at             TIMESTAMPTZ,
  last_seq            INT NOT NULL DEFAULT 0,
  seed                TEXT COLLATE "C",
  args                JSONB,
  metadata            JSONB,
  info                JSONB,
  result              JSONB,
  result_defined      BOOLEAN NOT NULL DEFAULT FALSE,
  error               JSONB,
  termination_reason  TEXT COLLATE "C",
  attributes          JSONB NOT NULL DEFAULT '{}'::jsonb,
  events              JSONB NOT NULL DEFAULT '{}'::jsonb,
  patches             JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at          TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  failed_at           TIMESTAMPTZ,
  terminated_at       TIMESTAMPTZ,
  halted_at           TIMESTAMPTZ,
  skipped_at          TIMESTAMPTZ,
  scheduled_at        TIMESTAMPTZ,
  deadline_at         TIMESTAMPTZ
) WITH (fillfactor = 70);
CREATE UNIQUE INDEX IF NOT EXISTS workflows_live_def_idem_uidx ON ${wfLive} (definition_name, idempotency_key) WHERE kind = 'workflow';
CREATE INDEX IF NOT EXISTS workflows_live_root_idx ON ${wfLive} (root_id);
CREATE INDEX IF NOT EXISTS workflows_live_root_def_idx ON ${wfLive} (root_definition_name, kind, definition_name);
CREATE INDEX IF NOT EXISTS workflows_live_parent_idx ON ${wfLive} (parent_id, child_slot) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS workflows_live_created_idx ON ${wfLive} (kind, definition_name, created_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS workflows_live_deadline_idx ON ${wfLive} (deadline_at) WHERE deadline_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS ${wfArchive} (
  finished_at         TIMESTAMPTZ NOT NULL,
  id                  TEXT COLLATE "C" NOT NULL,
  kind                TEXT COLLATE "C" NOT NULL,
  definition_name     TEXT COLLATE "C" NOT NULL,
  root_id             TEXT COLLATE "C" NOT NULL,
  root_definition_name TEXT COLLATE "C" NOT NULL,
  parent_id           TEXT COLLATE "C",
  child_slot          TEXT COLLATE "C",
  idempotency_key     TEXT COLLATE "C",
  status              TEXT COLLATE "C" NOT NULL,
  seed                TEXT COLLATE "C",
  args                JSONB,
  metadata            JSONB,
  info                JSONB,
  result              JSONB,
  result_defined      BOOLEAN NOT NULL DEFAULT FALSE,
  error               JSONB,
  termination_reason  TEXT COLLATE "C",
  attributes          JSONB NOT NULL DEFAULT '{}'::jsonb,
  events              JSONB NOT NULL DEFAULT '{}'::jsonb,
  patches             JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL,
  started_at          TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  failed_at           TIMESTAMPTZ,
  terminated_at       TIMESTAMPTZ,
  halted_at           TIMESTAMPTZ,
  skipped_at          TIMESTAMPTZ,
  scheduled_at        TIMESTAMPTZ,
  deadline_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS workflows_archive_finished_idx ON ${wfArchive} (finished_at);
CREATE INDEX IF NOT EXISTS workflows_archive_id_idx ON ${wfArchive} (id);
CREATE INDEX IF NOT EXISTS workflows_archive_root_idx ON ${wfArchive} (root_id);
CREATE INDEX IF NOT EXISTS workflows_archive_root_def_idx ON ${wfArchive} (root_definition_name, kind, definition_name);
CREATE INDEX IF NOT EXISTS workflows_archive_parent_idx ON ${wfArchive} (parent_id, child_slot) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS workflows_archive_def_idem_idx ON ${wfArchive} (definition_name, idempotency_key, finished_at DESC) WHERE kind = 'workflow';
CREATE INDEX IF NOT EXISTS workflows_archive_created_idx ON ${wfArchive} (kind, definition_name, created_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS workflows_archive_status_idx ON ${wfArchive} (kind, definition_name, status, created_at DESC, id ASC);

CREATE OR REPLACE FUNCTION ${wfIdemFn}()
RETURNS TRIGGER LANGUAGE plpgsql AS ${quotePgLiteral(wfIdemBody)};
CREATE OR REPLACE TRIGGER workflows_live_idempotency_trg
  BEFORE INSERT ON ${wfLive}
  FOR EACH ROW
  WHEN (NEW.kind = 'workflow')
  EXECUTE FUNCTION ${wfIdemFn}();

CREATE TABLE IF NOT EXISTS ${evLive} (
  workflow_id  TEXT COLLATE "C" NOT NULL REFERENCES ${wfLive}(id),
  seq          INT NOT NULL,
  kind         TEXT COLLATE "C" NOT NULL,
  slot         TEXT COLLATE "C",
  payload      JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workflow_id, seq)
);
CREATE INDEX IF NOT EXISTS workflow_events_live_stream_idx ON ${evLive} (workflow_id, slot, ((payload->>'offset')::int)) WHERE kind = 'stream_written';
CREATE INDEX IF NOT EXISTS workflow_events_live_ext_link_idx ON ${evLive} (workflow_id, slot) WHERE kind = 'outbound_command' AND (payload->>'cmdKind') = 'start_external';

CREATE TABLE IF NOT EXISTS ${evArchive} (
  finished_at  TIMESTAMPTZ NOT NULL,
  workflow_id  TEXT COLLATE "C" NOT NULL,
  seq          INT NOT NULL,
  kind         TEXT COLLATE "C" NOT NULL,
  slot         TEXT COLLATE "C",
  payload      JSONB,
  created_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS workflow_events_archive_wf_seq_idx ON ${evArchive} (workflow_id, seq);
CREATE INDEX IF NOT EXISTS workflow_events_archive_stream_idx ON ${evArchive} (workflow_id, slot, ((payload->>'offset')::int)) WHERE kind = 'stream_written';
CREATE INDEX IF NOT EXISTS workflow_events_archive_ext_link_idx ON ${evArchive} (workflow_id, slot) WHERE kind = 'outbound_command' AND (payload->>'cmdKind') = 'start_external';
CREATE INDEX IF NOT EXISTS workflow_events_archive_finished_idx ON ${evArchive} (finished_at);

CREATE TABLE IF NOT EXISTS ${haltsLive} (
  id                INT NOT NULL,
  workflow_id       TEXT COLLATE "C" NOT NULL REFERENCES ${wfLive}(id),
  after_seq         INT NOT NULL,
  status            TEXT COLLATE "C" NOT NULL,
  error_type        TEXT COLLATE "C",
  error_message     TEXT COLLATE "C",
  error_stacktrace  TEXT COLLATE "C",
  error_details     JSONB,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workflow_id, id)
);

CREATE TABLE IF NOT EXISTS ${haltsArchive} (
  finished_at       TIMESTAMPTZ NOT NULL,
  id                INT NOT NULL,
  workflow_id       TEXT COLLATE "C" NOT NULL,
  after_seq         INT NOT NULL,
  status            TEXT COLLATE "C" NOT NULL,
  error_type        TEXT COLLATE "C",
  error_message     TEXT COLLATE "C",
  error_stacktrace  TEXT COLLATE "C",
  error_details     JSONB,
  created_at        TIMESTAMPTZ NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS workflow_halts_archive_wf_idx ON ${haltsArchive} (workflow_id, id);
CREATE INDEX IF NOT EXISTS workflow_halts_archive_finished_idx ON ${haltsArchive} (finished_at);

CREATE TABLE IF NOT EXISTS ${chLive} (
  seq          BIGSERIAL PRIMARY KEY,
  root_id      TEXT COLLATE "C" NOT NULL REFERENCES ${wfLive}(id) ON DELETE CASCADE,
  target_id    TEXT COLLATE "C" NOT NULL,
  channel      TEXT COLLATE "C" NOT NULL,
  payload      JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS workflow_channels_live_target_idx ON ${chLive} (target_id, channel, seq);
CREATE INDEX IF NOT EXISTS workflow_channels_live_root_idx ON ${chLive} (root_id);

CREATE TABLE IF NOT EXISTS ${inbox} (
  seq          BIGSERIAL PRIMARY KEY,
  workflow_id  TEXT COLLATE "C" NOT NULL REFERENCES ${wfLive}(id) ON DELETE CASCADE,
  kind         TEXT COLLATE "C" NOT NULL,
  payload      JSONB
);
CREATE INDEX IF NOT EXISTS workflow_inbox_wf_idx ON ${inbox} (workflow_id, seq);
`;
}

function buildRequestsDdl(schemaName: string): string {
  const q = (tbl: string) => qualifiedTable(schemaName, tbl);
  const reqLive = q(NATALIA_TABLES.requests_live);
  const reqArchive = q(NATALIA_TABLES.requests_archive);
  const attLive = q(NATALIA_TABLES.request_attempts_live);
  const attArchive = q(NATALIA_TABLES.request_attempts_archive);
  const inbox = q(NATALIA_TABLES.request_inbox);

  return `
CREATE TABLE IF NOT EXISTS ${reqLive} (
  id                        TEXT COLLATE "C" PRIMARY KEY,
  kind                      TEXT COLLATE "C" NOT NULL,
  definition_name           TEXT COLLATE "C" NOT NULL,
  forward_request_id        TEXT COLLATE "C",
  workflow_id               TEXT COLLATE "C",
  workflow_definition_name  TEXT COLLATE "C",
  status                    TEXT COLLATE "C" NOT NULL,
  priority                  INT NOT NULL DEFAULT 0,
  attempt_count             INT NOT NULL DEFAULT 0,
  lease_owner               TEXT COLLATE "C",
  eligible_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  payload                   JSONB,
  forward_info              JSONB,
  response                  JSONB,
  response_defined          BOOLEAN NOT NULL DEFAULT FALSE,
  cancelled_reason          TEXT COLLATE "C",
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_at                TIMESTAMPTZ,
  resolved_at               TIMESTAMPTZ,
  manual_at                 TIMESTAMPTZ,
  cancelled_at              TIMESTAMPTZ,
  deadline_at               TIMESTAMPTZ,
  escalation                JSONB
) WITH (fillfactor = 70);
CREATE UNIQUE INDEX IF NOT EXISTS requests_live_comp_req_uidx ON ${reqLive} (forward_request_id) WHERE kind = 'compensation';
CREATE INDEX IF NOT EXISTS requests_live_wf_idx ON ${reqLive} (workflow_id) WHERE workflow_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS requests_live_order_idx ON ${reqLive} (kind, definition_name, priority DESC, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS requests_live_deadline_idx ON ${reqLive} (deadline_at) WHERE deadline_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS ${reqArchive} (
  finished_at               TIMESTAMPTZ NOT NULL,
  id                        TEXT COLLATE "C" NOT NULL,
  kind                      TEXT COLLATE "C" NOT NULL,
  definition_name           TEXT COLLATE "C" NOT NULL,
  forward_request_id        TEXT COLLATE "C",
  workflow_id               TEXT COLLATE "C",
  workflow_definition_name  TEXT COLLATE "C",
  status                    TEXT COLLATE "C" NOT NULL,
  priority                  INT NOT NULL DEFAULT 0,
  attempt_count             INT NOT NULL DEFAULT 0,
  payload                   JSONB,
  forward_info              JSONB,
  response                  JSONB,
  response_defined          BOOLEAN NOT NULL DEFAULT FALSE,
  cancelled_reason          TEXT COLLATE "C",
  created_at                TIMESTAMPTZ NOT NULL,
  claimed_at                TIMESTAMPTZ,
  resolved_at               TIMESTAMPTZ,
  manual_at                 TIMESTAMPTZ,
  cancelled_at              TIMESTAMPTZ,
  deadline_at               TIMESTAMPTZ,
  escalation                JSONB
);
CREATE INDEX IF NOT EXISTS requests_archive_finished_idx ON ${reqArchive} (finished_at);
CREATE INDEX IF NOT EXISTS requests_archive_id_idx ON ${reqArchive} (id);
CREATE INDEX IF NOT EXISTS requests_archive_req_idx ON ${reqArchive} (forward_request_id) WHERE forward_request_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS requests_archive_wf_idx ON ${reqArchive} (workflow_id) WHERE workflow_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS requests_archive_order_idx ON ${reqArchive} (kind, definition_name, priority DESC, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS requests_archive_status_idx ON ${reqArchive} (kind, definition_name, status, priority DESC, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS ${attLive} (
  request_id      TEXT COLLATE "C" NOT NULL REFERENCES ${reqLive}(id),
  attempt_number  INT NOT NULL,
  manual          BOOLEAN NOT NULL DEFAULT FALSE,
  error_code      TEXT COLLATE "C",
  error_message   TEXT COLLATE "C",
  error_type      TEXT COLLATE "C",
  error_details   JSONB,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status          TEXT COLLATE "C" NOT NULL DEFAULT 'running',
  ended_at        TIMESTAMPTZ,
  interruption    TEXT COLLATE "C",
  cancel_reason   TEXT COLLATE "C",
  PRIMARY KEY (request_id, attempt_number)
);

CREATE TABLE IF NOT EXISTS ${attArchive} (
  finished_at     TIMESTAMPTZ NOT NULL,
  request_id      TEXT COLLATE "C" NOT NULL,
  attempt_number  INT NOT NULL,
  manual          BOOLEAN NOT NULL DEFAULT FALSE,
  error_code      TEXT COLLATE "C",
  error_message   TEXT COLLATE "C",
  error_type      TEXT COLLATE "C",
  error_details   JSONB,
  started_at      TIMESTAMPTZ NOT NULL,
  status          TEXT COLLATE "C" NOT NULL DEFAULT 'running',
  ended_at        TIMESTAMPTZ,
  interruption    TEXT COLLATE "C",
  cancel_reason   TEXT COLLATE "C"
);
CREATE INDEX IF NOT EXISTS request_attempts_archive_req_idx ON ${attArchive} (request_id, attempt_number);
CREATE INDEX IF NOT EXISTS request_attempts_archive_finished_idx ON ${attArchive} (finished_at);

CREATE TABLE IF NOT EXISTS ${inbox} (
  seq         BIGSERIAL PRIMARY KEY,
  request_id  TEXT COLLATE "C" NOT NULL REFERENCES ${reqLive}(id) ON DELETE CASCADE,
  kind        TEXT COLLATE "C" NOT NULL,
  payload     JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS request_inbox_req_idx ON ${inbox} (request_id, seq);
`;
}

function buildQueuesDdl(schemaName: string): string {
  const q = (tbl: string) => qualifiedTable(schemaName, tbl);
  const live = q(NATALIA_TABLES.queue_messages_live);
  const archive = q(NATALIA_TABLES.queue_messages_archive);
  const dead = q(NATALIA_TABLES.queue_dead_letters);
  const attLive = q(NATALIA_TABLES.queue_attempts_live);
  const attArchive = q(NATALIA_TABLES.queue_attempts_archive);

  return `
CREATE TABLE IF NOT EXISTS ${live} (
  id                    TEXT COLLATE "C" PRIMARY KEY,
  queue_name            TEXT COLLATE "C" NOT NULL,
  payload               JSONB,
  priority              INT NOT NULL DEFAULT 0,
  attempt_count         INT NOT NULL DEFAULT 0,
  cycle_attempts        INT NOT NULL DEFAULT 0,
  lease_owner           TEXT COLLATE "C",
  eligible_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at            TIMESTAMPTZ,
  original_window_secs  DOUBLE PRECISION,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 70);
CREATE INDEX IF NOT EXISTS queue_messages_live_order_idx ON ${live} (queue_name, priority DESC, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS queue_messages_live_exp_idx ON ${live} (expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS ${archive} (
  finished_at    TIMESTAMPTZ NOT NULL,
  id             TEXT COLLATE "C" NOT NULL,
  queue_name     TEXT COLLATE "C" NOT NULL,
  payload        JSONB,
  priority       INT NOT NULL DEFAULT 0,
  attempt_count  INT NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS queue_messages_archive_finished_idx ON ${archive} (finished_at);
CREATE INDEX IF NOT EXISTS queue_messages_archive_queue_idx ON ${archive} (queue_name, created_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS ${dead} (
  id                    TEXT COLLATE "C" PRIMARY KEY,
  queue_name            TEXT COLLATE "C" NOT NULL,
  payload               JSONB,
  reason                TEXT COLLATE "C" NOT NULL,
  priority              INT NOT NULL DEFAULT 0,
  attempt_count         INT NOT NULL DEFAULT 0,
  original_window_secs  DOUBLE PRECISION,
  dead_lettered_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at            TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS queue_dead_letters_queue_idx ON ${dead} (queue_name, dead_lettered_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS ${attLive} (
  message_id      TEXT COLLATE "C" NOT NULL,
  queue_name      TEXT COLLATE "C" NOT NULL,
  attempt_number  INT NOT NULL,
  dead_letter     BOOLEAN NOT NULL DEFAULT FALSE,
  error_code      TEXT COLLATE "C",
  error_message   TEXT COLLATE "C",
  error_type      TEXT COLLATE "C",
  error_details   JSONB,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status          TEXT COLLATE "C" NOT NULL DEFAULT 'running',
  ended_at        TIMESTAMPTZ,
  interruption    TEXT COLLATE "C",
  PRIMARY KEY (message_id, attempt_number)
);

CREATE TABLE IF NOT EXISTS ${attArchive} (
  finished_at     TIMESTAMPTZ NOT NULL,
  message_id      TEXT COLLATE "C" NOT NULL,
  queue_name      TEXT COLLATE "C" NOT NULL,
  attempt_number  INT NOT NULL,
  dead_letter     BOOLEAN NOT NULL DEFAULT FALSE,
  error_code      TEXT COLLATE "C",
  error_message   TEXT COLLATE "C",
  error_type      TEXT COLLATE "C",
  error_details   JSONB,
  started_at      TIMESTAMPTZ NOT NULL,
  status          TEXT COLLATE "C" NOT NULL DEFAULT 'running',
  ended_at        TIMESTAMPTZ,
  interruption    TEXT COLLATE "C"
);
CREATE INDEX IF NOT EXISTS queue_attempts_archive_msg_idx ON ${attArchive} (message_id, attempt_number);
CREATE INDEX IF NOT EXISTS queue_attempts_archive_finished_idx ON ${attArchive} (finished_at);
`;
}

function buildTopicsDdl(schemaName: string): string {
  const q = (tbl: string) => qualifiedTable(schemaName, tbl);
  const records = q(NATALIA_TABLES.topic_records);
  const consumers = q(NATALIA_TABLES.topic_consumers);
  const meta = q(NATALIA_TABLES.topic_meta);
  const attempts = q(NATALIA_TABLES.topic_attempts);
  const inbox = q(NATALIA_TABLES.topic_inbox);

  return `
CREATE TABLE IF NOT EXISTS ${records} (
  topic_name  TEXT COLLATE "C" NOT NULL,
  xid         xid8 NOT NULL DEFAULT pg_current_xact_id(),
  id          BIGSERIAL NOT NULL,
  record      JSONB,
  metadata    JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS topic_records_topic_xid_id_idx ON ${records} (topic_name, xid, id);
CREATE INDEX IF NOT EXISTS topic_records_created_idx ON ${records} (created_at);

CREATE TABLE IF NOT EXISTS ${consumers} (
  topic_name          TEXT COLLATE "C" NOT NULL,
  name                TEXT COLLATE "C" NOT NULL,
  lock_id             INT NOT NULL UNIQUE,
  status              TEXT COLLATE "C" NOT NULL DEFAULT 'active',
  last_xid            xid8 NOT NULL DEFAULT '0'::xid8,
  last_id             BIGINT NOT NULL DEFAULT 0,
  halted_to_xid       xid8,
  halted_to_id        BIGINT,
  last_error          JSONB,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempt_from_xid    xid8,
  attempt_from_id     BIGINT,
  attempt_to_xid      xid8,
  attempt_to_id       BIGINT,
  attempt_number      INT NOT NULL DEFAULT 0,
  first_attempt_at    TIMESTAMPTZ,
  attempt_id          BIGINT,
  PRIMARY KEY (topic_name, name)
) WITH (fillfactor = 50);

CREATE TABLE IF NOT EXISTS ${meta} (
  topic_name  TEXT COLLATE "C" PRIMARY KEY,
  purged_xid  xid8 NOT NULL DEFAULT '0'::xid8,
  purged_id   BIGINT NOT NULL DEFAULT 0
) WITH (fillfactor = 50);

CREATE TABLE IF NOT EXISTS ${attempts} (
  id              BIGSERIAL PRIMARY KEY,
  topic_name      TEXT COLLATE "C" NOT NULL,
  consumer_name   TEXT COLLATE "C" NOT NULL,
  from_xid        xid8 NOT NULL,
  from_id         BIGINT NOT NULL,
  to_xid          xid8 NOT NULL,
  to_id           BIGINT NOT NULL,
  attempt_number  INT NOT NULL,
  error_type      TEXT COLLATE "C",
  error_message   TEXT COLLATE "C",
  error_details   JSONB,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status          TEXT COLLATE "C" NOT NULL DEFAULT 'running',
  ended_at        TIMESTAMPTZ,
  interruption    TEXT COLLATE "C",
  FOREIGN KEY (topic_name, consumer_name) REFERENCES ${consumers}(topic_name, name) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS topic_attempts_consumer_idx ON ${attempts} (topic_name, consumer_name, attempt_number);
CREATE INDEX IF NOT EXISTS topic_attempts_ended_idx ON ${attempts} (ended_at) WHERE ended_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS ${inbox} (
  seq            BIGSERIAL PRIMARY KEY,
  topic_name     TEXT COLLATE "C" NOT NULL,
  consumer_name  TEXT COLLATE "C" NOT NULL,
  kind           TEXT COLLATE "C" NOT NULL,
  FOREIGN KEY (topic_name, consumer_name) REFERENCES ${consumers}(topic_name, name) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS topic_inbox_consumer_idx ON ${inbox} (topic_name, consumer_name, seq);
`;
}

function buildSchedulesDdl(schemaName: string): string {
  const q = (tbl: string) => qualifiedTable(schemaName, tbl);
  const live = q(NATALIA_TABLES.schedules_live);
  const archive = q(NATALIA_TABLES.schedules_archive);
  const schedIdemFn = q("natalia_enforce_schedule_idempotency");
  const schedLockPrefix = quotePgLiteral(`sched:${schemaName.length}:${schemaName}:`);
  const schedIdemBody = `
DECLARE
  iso TEXT := current_setting('transaction_isolation');
BEGIN
  IF iso NOT IN ('read committed', 'read uncommitted') THEN
    RAISE EXCEPTION 'Natalia schedule creation requires READ COMMITTED isolation (got %)', iso
      USING ERRCODE = '0A000';
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      ${schedLockPrefix} || length(NEW.definition_name) || ':' || NEW.definition_name || ':' || NEW.idempotency_key,
      0
    )
  );
  IF EXISTS (
    SELECT 1 FROM ${live}
     WHERE definition_name = NEW.definition_name
       AND idempotency_key = NEW.idempotency_key
    UNION ALL
    SELECT 1 FROM ${archive}
     WHERE definition_name = NEW.definition_name
       AND idempotency_key = NEW.idempotency_key
  ) THEN
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
`;

  return `
CREATE TABLE IF NOT EXISTS ${live} (
  id                TEXT COLLATE "C" PRIMARY KEY,
  definition_name   TEXT COLLATE "C" NOT NULL,
  idempotency_key   TEXT COLLATE "C" NOT NULL,
  status            TEXT COLLATE "C" NOT NULL,
  params            JSONB,
  metadata          JSONB,
  expression        TEXT COLLATE "C" NOT NULL,
  timezone          TEXT COLLATE "C" NOT NULL,
  tick_index        INT NOT NULL DEFAULT 0,
  lease_owner       TEXT COLLATE "C",
  last_tick_at      TIMESTAMPTZ,
  next_tick_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 70);
CREATE UNIQUE INDEX IF NOT EXISTS schedules_live_def_idem_uidx ON ${live} (definition_name, idempotency_key);
CREATE INDEX IF NOT EXISTS schedules_live_created_idx ON ${live} (definition_name, created_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS ${archive} (
  finished_at      TIMESTAMPTZ NOT NULL,
  id               TEXT COLLATE "C" NOT NULL,
  definition_name  TEXT COLLATE "C" NOT NULL,
  idempotency_key  TEXT COLLATE "C" NOT NULL,
  status           TEXT COLLATE "C" NOT NULL,
  params           JSONB,
  metadata         JSONB,
  expression       TEXT COLLATE "C" NOT NULL,
  timezone         TEXT COLLATE "C" NOT NULL,
  tick_index       INT NOT NULL DEFAULT 0,
  last_tick_at     TIMESTAMPTZ,
  next_tick_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS schedules_archive_def_idem_idx ON ${archive} (definition_name, idempotency_key, finished_at DESC);
CREATE INDEX IF NOT EXISTS schedules_archive_finished_idx ON ${archive} (finished_at);
CREATE INDEX IF NOT EXISTS schedules_archive_id_idx ON ${archive} (id);
CREATE INDEX IF NOT EXISTS schedules_archive_created_idx ON ${archive} (definition_name, created_at DESC, id ASC);

CREATE OR REPLACE FUNCTION ${schedIdemFn}()
RETURNS TRIGGER LANGUAGE plpgsql AS ${quotePgLiteral(schedIdemBody)};
CREATE OR REPLACE TRIGGER schedules_live_idempotency_trg
  BEFORE INSERT ON ${live}
  FOR EACH ROW
  EXECUTE FUNCTION ${schedIdemFn}();
`;
}

async function attachTimescalePolicyIfApplicable(
  exec: SqlExecutor,
  schemaName: string,
  tableName: string,
  timeColumn: string,
  retention: PostgresRetentionValue | undefined,
): Promise<void> {
  const regTarget = qualifiedTable(schemaName, tableName);
  await exec.query(
    "SELECT create_hypertable($1::regclass, $2::name, if_not_exists => TRUE)",
    [regTarget, timeColumn],
  );
  await exec.query(
    "SELECT remove_retention_policy($1::regclass, if_exists => TRUE)",
    [regTarget],
  );
  if (typeof retention === "number" && retention > 0) {
    await exec.query(
      "SELECT add_retention_policy($1::regclass, drop_after => make_interval(secs => $2::double precision))",
      [regTarget, retention],
    );
  }
}

/**
 * Idempotently provision the static PostgreSQL schema and all Natalia tables,
 * indexes, foreign keys, and optional TimescaleDB hypertables/retention policies.
 */
export async function ensurePostgresSchema(
  exec: SqlExecutor,
  schemaName: string,
  retention: ResolvedPostgresRetentionPolicy,
): Promise<{ readonly timescaleDbEnabled: boolean }> {
  const ddl = [
    `CREATE SCHEMA IF NOT EXISTS ${quotePgIdentifier(schemaName)};`,
    buildWorkersDdl(schemaName),
    buildWorkflowsDdl(schemaName),
    buildRequestsDdl(schemaName),
    buildQueuesDdl(schemaName),
    buildTopicsDdl(schemaName),
    buildSchedulesDdl(schemaName),
  ].join("\n");

  await exec.execMulti(ddl);

  const timescaleDbEnabled = await detectTimescaleDb(exec);
  if (timescaleDbEnabled) {
    for (const tbl of [
      NATALIA_TABLES.workflows_archive,
      NATALIA_TABLES.workflow_events_archive,
      NATALIA_TABLES.workflow_halts_archive,
    ]) {
      await attachTimescalePolicyIfApplicable(
        exec,
        schemaName,
        tbl,
        "finished_at",
        retention.workflows,
      );
    }
    for (const tbl of [
      NATALIA_TABLES.requests_archive,
      NATALIA_TABLES.request_attempts_archive,
    ]) {
      await attachTimescalePolicyIfApplicable(
        exec,
        schemaName,
        tbl,
        "finished_at",
        retention.requests,
      );
    }
    for (const tbl of [
      NATALIA_TABLES.queue_messages_archive,
      NATALIA_TABLES.queue_attempts_archive,
    ]) {
      await attachTimescalePolicyIfApplicable(
        exec,
        schemaName,
        tbl,
        "finished_at",
        retention.queues,
      );
    }
    // Topic records get no chunk-drop policy: dropping chunks would not
    // advance the purge watermark, so the batched sweep removes them instead.
    await attachTimescalePolicyIfApplicable(
      exec,
      schemaName,
      NATALIA_TABLES.topic_records,
      "created_at",
      null,
    );
    await attachTimescalePolicyIfApplicable(
      exec,
      schemaName,
      NATALIA_TABLES.schedules_archive,
      "finished_at",
      retention.schedules,
    );
  }

  return { timescaleDbEnabled };
}
