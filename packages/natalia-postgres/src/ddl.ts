import type { RetentionValue } from "natalia";
import type { StorageSchemaCatalog } from "natalia/driver";
import { quotePgIdentifier, type TableNaming } from "./table-names";
import {
  WORKER_ALIVE_FUNCTION,
  WORKERS_LOCK_KEY_SEQUENCE,
  WORKERS_TABLE,
} from "./workers";
import type { SqlExecutor } from "./sql-transport";

export function qualifiedTable(schemaName: string, tableName: string): string {
  return `${quotePgIdentifier(schemaName)}.${quotePgIdentifier(tableName)}`;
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
  id             TEXT PRIMARY KEY,
  lock_key       INTEGER NOT NULL UNIQUE,
  registered_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE OR REPLACE FUNCTION ${workerAlive}(TEXT)
RETURNS BOOLEAN LANGUAGE sql VOLATILE AS ${quotedBody};
`;
}

function buildWorkflowDdl(schemaName: string, naming: TableNaming, wfName: string): string {
  const t = naming.workflowTableNames(wfName);
  const q = (tbl: string) => qualifiedTable(schemaName, tbl);

  return `
CREATE TABLE IF NOT EXISTS ${q(t.live)} (
  id                TEXT PRIMARY KEY,
  idempotency_key   TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL,
  sigterm_requested BOOLEAN NOT NULL DEFAULT FALSE,
  lease_owner       TEXT,
  lease_epoch       BIGINT NOT NULL DEFAULT 0,
  wake_at           TIMESTAMPTZ,
  last_seq          INT NOT NULL DEFAULT 0,
  seed              TEXT,
  args              JSONB,
  metadata          JSONB,
  attributes        JSONB NOT NULL DEFAULT '{}'::jsonb,
  events            JSONB NOT NULL DEFAULT '{}'::jsonb,
  patches           JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at        TIMESTAMPTZ,
  scheduled_at      TIMESTAMPTZ,
  deadline_at       TIMESTAMPTZ
) WITH (fillfactor = 70);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.live}_created_idx`)} ON ${q(t.live)} (created_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.live}_deadline_idx`)} ON ${q(t.live)} (deadline_at) WHERE deadline_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS ${q(t.archive)} (
  finished_at         TIMESTAMPTZ NOT NULL,
  id                  TEXT NOT NULL,
  idempotency_key     TEXT NOT NULL,
  status              TEXT NOT NULL,
  result              JSONB,
  result_defined      BOOLEAN NOT NULL DEFAULT FALSE,
  error               JSONB,
  termination_reason  TEXT,
  seed                TEXT,
  args                JSONB,
  metadata            JSONB,
  attributes          JSONB NOT NULL DEFAULT '{}'::jsonb,
  events              JSONB NOT NULL DEFAULT '{}'::jsonb,
  patches             JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL,
  started_at          TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  failed_at           TIMESTAMPTZ,
  terminated_at       TIMESTAMPTZ,
  scheduled_at        TIMESTAMPTZ,
  deadline_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_finished_idx`)} ON ${q(t.archive)} (finished_at);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_idem_idx`)} ON ${q(t.archive)} (idempotency_key, finished_at DESC);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_id_idx`)} ON ${q(t.archive)} (id);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_created_idx`)} ON ${q(t.archive)} (created_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_status_idx`)} ON ${q(t.archive)} (status, created_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS ${q(t.keys)} (
  idempotency_key  TEXT PRIMARY KEY,
  id               TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ${q(t.eventsLive)} (
  workflow_id  TEXT NOT NULL,
  seq          INT NOT NULL,
  kind         TEXT NOT NULL,
  slot         TEXT,
  payload      JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.eventsLive}_wf_seq_idx`)} ON ${q(t.eventsLive)} (workflow_id, seq);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.eventsLive}_stream_idx`)} ON ${q(t.eventsLive)} (workflow_id, slot, ((payload->>'offset')::int)) WHERE kind = 'stream_written';

CREATE TABLE IF NOT EXISTS ${q(t.eventsArchive)} (
  finished_at  TIMESTAMPTZ NOT NULL,
  workflow_id  TEXT NOT NULL,
  seq          INT NOT NULL,
  kind         TEXT NOT NULL,
  slot         TEXT,
  payload      JSONB,
  created_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.eventsArchive}_wf_seq_idx`)} ON ${q(t.eventsArchive)} (workflow_id, seq);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.eventsArchive}_stream_idx`)} ON ${q(t.eventsArchive)} (workflow_id, slot, ((payload->>'offset')::int)) WHERE kind = 'stream_written';
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.eventsArchive}_finished_idx`)} ON ${q(t.eventsArchive)} (finished_at);

CREATE TABLE IF NOT EXISTS ${q(t.childrenLive)} (
  id                  TEXT PRIMARY KEY,
  parent_id           TEXT NOT NULL,
  parent_is_comp      BOOLEAN NOT NULL DEFAULT FALSE,
  child_slot          TEXT NOT NULL,
  definition_name     TEXT NOT NULL,
  status              TEXT NOT NULL,
  lease_owner         TEXT,
  lease_epoch         BIGINT NOT NULL DEFAULT 0,
  wake_at             TIMESTAMPTZ,
  last_seq            INT NOT NULL DEFAULT 0,
  seed                TEXT,
  args                JSONB,
  metadata            JSONB,
  result              JSONB,
  result_defined      BOOLEAN NOT NULL DEFAULT FALSE,
  error               JSONB,
  termination_reason  TEXT,
  attributes          JSONB NOT NULL DEFAULT '{}'::jsonb,
  events              JSONB NOT NULL DEFAULT '{}'::jsonb,
  patches             JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at          TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  failed_at           TIMESTAMPTZ,
  terminated_at       TIMESTAMPTZ,
  scheduled_at        TIMESTAMPTZ,
  deadline_at         TIMESTAMPTZ
) WITH (fillfactor = 70);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.childrenLive}_parent_idx`)} ON ${q(t.childrenLive)} (parent_id, child_slot);

CREATE TABLE IF NOT EXISTS ${q(t.childrenArchive)} (
  finished_at         TIMESTAMPTZ NOT NULL,
  id                  TEXT NOT NULL,
  parent_id           TEXT NOT NULL,
  parent_is_comp      BOOLEAN NOT NULL DEFAULT FALSE,
  child_slot          TEXT NOT NULL,
  definition_name     TEXT NOT NULL,
  status              TEXT NOT NULL,
  seed                TEXT,
  args                JSONB,
  metadata            JSONB,
  result              JSONB,
  result_defined      BOOLEAN NOT NULL DEFAULT FALSE,
  error               JSONB,
  termination_reason  TEXT,
  attributes          JSONB NOT NULL DEFAULT '{}'::jsonb,
  events              JSONB NOT NULL DEFAULT '{}'::jsonb,
  patches             JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ NOT NULL,
  started_at          TIMESTAMPTZ,
  completed_at        TIMESTAMPTZ,
  failed_at           TIMESTAMPTZ,
  terminated_at       TIMESTAMPTZ,
  scheduled_at        TIMESTAMPTZ,
  deadline_at         TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.childrenArchive}_parent_idx`)} ON ${q(t.childrenArchive)} (parent_id, child_slot);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.childrenArchive}_finished_idx`)} ON ${q(t.childrenArchive)} (finished_at);

CREATE TABLE IF NOT EXISTS ${q(t.linksLive)} (
  workflow_id             TEXT NOT NULL,
  slot                    TEXT NOT NULL,
  target_definition_name  TEXT NOT NULL,
  target_idempotency_key  TEXT NOT NULL,
  target_workflow_id      TEXT NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.linksLive}_wf_slot_idx`)} ON ${q(t.linksLive)} (workflow_id, slot);

CREATE TABLE IF NOT EXISTS ${q(t.linksArchive)} (
  finished_at             TIMESTAMPTZ NOT NULL,
  workflow_id             TEXT NOT NULL,
  slot                    TEXT NOT NULL,
  target_definition_name  TEXT NOT NULL,
  target_idempotency_key  TEXT NOT NULL,
  target_workflow_id      TEXT NOT NULL,
  created_at              TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.linksArchive}_wf_slot_idx`)} ON ${q(t.linksArchive)} (workflow_id, slot);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.linksArchive}_finished_idx`)} ON ${q(t.linksArchive)} (finished_at);

CREATE TABLE IF NOT EXISTS ${q(t.compLive)} (
  id                TEXT PRIMARY KEY,
  workflow_id       TEXT NOT NULL,
  step_name         TEXT NOT NULL,
  status            TEXT NOT NULL,
  lease_owner       TEXT,
  lease_epoch       BIGINT NOT NULL DEFAULT 0,
  wake_at           TIMESTAMPTZ,
  last_seq          INT NOT NULL DEFAULT 0,
  args              JSONB,
  result            JSONB,
  result_defined    BOOLEAN NOT NULL DEFAULT FALSE,
  info              JSONB,
  attributes        JSONB NOT NULL DEFAULT '{}'::jsonb,
  events            JSONB NOT NULL DEFAULT '{}'::jsonb,
  patches           JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at        TIMESTAMPTZ,
  completed_at      TIMESTAMPTZ,
  halted_at         TIMESTAMPTZ,
  skipped_at        TIMESTAMPTZ
) WITH (fillfactor = 70);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compLive}_wf_idx`)} ON ${q(t.compLive)} (workflow_id, step_name);

CREATE TABLE IF NOT EXISTS ${q(t.compArchive)} (
  finished_at     TIMESTAMPTZ NOT NULL,
  id              TEXT NOT NULL,
  workflow_id     TEXT NOT NULL,
  step_name       TEXT NOT NULL,
  status          TEXT NOT NULL,
  args            JSONB,
  result          JSONB,
  result_defined  BOOLEAN NOT NULL DEFAULT FALSE,
  info            JSONB,
  attributes      JSONB NOT NULL DEFAULT '{}'::jsonb,
  events          JSONB NOT NULL DEFAULT '{}'::jsonb,
  patches         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL,
  started_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  halted_at       TIMESTAMPTZ,
  skipped_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compArchive}_wf_idx`)} ON ${q(t.compArchive)} (workflow_id, step_name);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compArchive}_id_idx`)} ON ${q(t.compArchive)} (id);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compArchive}_finished_idx`)} ON ${q(t.compArchive)} (finished_at);

CREATE TABLE IF NOT EXISTS ${q(t.haltsLive)} (
  id                INT NOT NULL,
  workflow_id       TEXT NOT NULL,
  comp_id           TEXT,
  after_step_id     INT,
  status            TEXT NOT NULL,
  error_type        TEXT,
  error_message     TEXT,
  error_stacktrace  TEXT,
  error_details     JSONB,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.haltsLive}_wf_idx`)} ON ${q(t.haltsLive)} (workflow_id, id);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.haltsLive}_comp_idx`)} ON ${q(t.haltsLive)} (comp_id) WHERE comp_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ${q(t.haltsArchive)} (
  finished_at       TIMESTAMPTZ NOT NULL,
  id                INT NOT NULL,
  workflow_id       TEXT NOT NULL,
  comp_id           TEXT,
  after_step_id     INT,
  status            TEXT NOT NULL,
  error_type        TEXT,
  error_message     TEXT,
  error_stacktrace  TEXT,
  error_details     JSONB,
  created_at        TIMESTAMPTZ NOT NULL,
  updated_at        TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.haltsArchive}_wf_idx`)} ON ${q(t.haltsArchive)} (workflow_id, id);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.haltsArchive}_finished_idx`)} ON ${q(t.haltsArchive)} (finished_at);

CREATE TABLE IF NOT EXISTS ${q(t.inbox)} (
  seq               BIGSERIAL PRIMARY KEY,
  workflow_id       TEXT NOT NULL,
  kind              TEXT NOT NULL,
  payload           JSONB
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.inbox}_wf_idx`)} ON ${q(t.inbox)} (workflow_id, seq);

CREATE TABLE IF NOT EXISTS ${q(t.channelsLive)} (
  seq          BIGSERIAL PRIMARY KEY,
  target_id    TEXT NOT NULL,
  channel      TEXT NOT NULL,
  payload      JSONB,
  consumed     BOOLEAN NOT NULL DEFAULT FALSE,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 70);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.channelsLive}_target_idx`)} ON ${q(t.channelsLive)} (target_id, channel, seq);
`;
}

function buildRequestDdl(schemaName: string, naming: TableNaming, reqName: string): string {
  const t = naming.requestTableNames(reqName);
  const q = (tbl: string) => qualifiedTable(schemaName, tbl);

  return `
CREATE TABLE IF NOT EXISTS ${q(t.live)} (
  id                    TEXT PRIMARY KEY,
  workflow_id           TEXT,
  workflow_definition   TEXT,
  status                TEXT NOT NULL,
  priority              INT NOT NULL DEFAULT 0,
  attempt_count         INT NOT NULL DEFAULT 0,
  lease_owner           TEXT,
  eligible_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  payload               JSONB,
  response              JSONB,
  response_defined      BOOLEAN NOT NULL DEFAULT FALSE,
  cancelled_reason      TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  claimed_at            TIMESTAMPTZ,
  resolved_at           TIMESTAMPTZ,
  manual_at             TIMESTAMPTZ,
  cancelled_at          TIMESTAMPTZ,
  deadline_at           TIMESTAMPTZ,
  escalation            JSONB
) WITH (fillfactor = 70);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.live}_wf_idx`)} ON ${q(t.live)} (workflow_id) WHERE workflow_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.live}_order_idx`)} ON ${q(t.live)} (priority DESC, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.live}_deadline_idx`)} ON ${q(t.live)} (deadline_at) WHERE deadline_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS ${q(t.archive)} (
  finished_at           TIMESTAMPTZ NOT NULL,
  id                    TEXT NOT NULL,
  workflow_id           TEXT,
  workflow_definition   TEXT,
  status                TEXT NOT NULL,
  priority              INT NOT NULL DEFAULT 0,
  attempt_count         INT NOT NULL DEFAULT 0,
  payload               JSONB,
  response              JSONB,
  response_defined      BOOLEAN NOT NULL DEFAULT FALSE,
  cancelled_reason      TEXT,
  created_at            TIMESTAMPTZ NOT NULL,
  claimed_at            TIMESTAMPTZ,
  resolved_at           TIMESTAMPTZ,
  manual_at             TIMESTAMPTZ,
  cancelled_at          TIMESTAMPTZ,
  deadline_at           TIMESTAMPTZ,
  escalation            JSONB
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_id_idx`)} ON ${q(t.archive)} (id);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_finished_idx`)} ON ${q(t.archive)} (finished_at);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_order_idx`)} ON ${q(t.archive)} (priority DESC, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_status_idx`)} ON ${q(t.archive)} (status, priority DESC, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_wf_idx`)} ON ${q(t.archive)} (workflow_id) WHERE workflow_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ${q(t.attemptsLive)} (
  request_id      TEXT NOT NULL,
  attempt_number  INT NOT NULL,
  manual          BOOLEAN NOT NULL DEFAULT FALSE,
  code            TEXT,
  message         TEXT,
  error_type      TEXT,
  details         JSONB,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status          TEXT NOT NULL DEFAULT 'running',
  ended_at        TIMESTAMPTZ,
  interruption    TEXT,
  cancel_reason   TEXT
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.attemptsLive}_req_idx`)} ON ${q(t.attemptsLive)} (request_id, attempt_number);

CREATE TABLE IF NOT EXISTS ${q(t.attemptsArchive)} (
  finished_at     TIMESTAMPTZ NOT NULL,
  request_id      TEXT NOT NULL,
  attempt_number  INT NOT NULL,
  manual          BOOLEAN NOT NULL DEFAULT FALSE,
  code            TEXT,
  message         TEXT,
  error_type      TEXT,
  details         JSONB,
  started_at      TIMESTAMPTZ NOT NULL,
  status          TEXT NOT NULL DEFAULT 'running',
  ended_at        TIMESTAMPTZ,
  interruption    TEXT,
  cancel_reason   TEXT
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.attemptsArchive}_req_idx`)} ON ${q(t.attemptsArchive)} (request_id, attempt_number);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.attemptsArchive}_finished_idx`)} ON ${q(t.attemptsArchive)} (finished_at);

CREATE TABLE IF NOT EXISTS ${q(t.compLive)} (
  id                    TEXT PRIMARY KEY,
  request_id            TEXT NOT NULL UNIQUE,
  workflow_id           TEXT,
  workflow_definition   TEXT,
  status                TEXT NOT NULL,
  attempt_count         INT NOT NULL DEFAULT 0,
  lease_owner           TEXT,
  eligible_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  payload               JSONB,
  forward_info          JSONB,
  result                JSONB,
  result_defined        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at            TIMESTAMPTZ,
  completed_at          TIMESTAMPTZ,
  manual_at             TIMESTAMPTZ,
  skipped_at            TIMESTAMPTZ,
  escalation            JSONB
) WITH (fillfactor = 70);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compLive}_wf_idx`)} ON ${q(t.compLive)} (workflow_id);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compLive}_c_idx`)} ON ${q(t.compLive)} (created_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS ${q(t.compArchive)} (
  finished_at           TIMESTAMPTZ NOT NULL,
  id                    TEXT NOT NULL,
  request_id            TEXT NOT NULL,
  workflow_id           TEXT,
  workflow_definition   TEXT,
  status                TEXT NOT NULL,
  attempt_count         INT NOT NULL DEFAULT 0,
  payload               JSONB,
  forward_info          JSONB,
  result                JSONB,
  result_defined        BOOLEAN NOT NULL DEFAULT FALSE,
  created_at            TIMESTAMPTZ NOT NULL,
  started_at            TIMESTAMPTZ,
  completed_at          TIMESTAMPTZ,
  manual_at             TIMESTAMPTZ,
  skipped_at            TIMESTAMPTZ,
  escalation            JSONB
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compArchive}_id_idx`)} ON ${q(t.compArchive)} (id);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compArchive}_req_idx`)} ON ${q(t.compArchive)} (request_id);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compArchive}_wf_idx`)} ON ${q(t.compArchive)} (workflow_id);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compArchive}_finished_idx`)} ON ${q(t.compArchive)} (finished_at);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compArchive}_c_idx`)} ON ${q(t.compArchive)} (created_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compArchive}_st_idx`)} ON ${q(t.compArchive)} (status, created_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS ${q(t.compAttemptsLive)} (
  comp_id         TEXT NOT NULL,
  request_id      TEXT NOT NULL,
  attempt_number  INT NOT NULL,
  manual          BOOLEAN NOT NULL DEFAULT FALSE,
  code            TEXT,
  message         TEXT,
  error_type      TEXT,
  details         JSONB,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status          TEXT NOT NULL DEFAULT 'running',
  ended_at        TIMESTAMPTZ,
  interruption    TEXT,
  cancel_reason   TEXT
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compAttemptsLive}_comp_idx`)} ON ${q(t.compAttemptsLive)} (comp_id, attempt_number);

CREATE TABLE IF NOT EXISTS ${q(t.compAttemptsArchive)} (
  finished_at     TIMESTAMPTZ NOT NULL,
  comp_id         TEXT NOT NULL,
  request_id      TEXT NOT NULL,
  attempt_number  INT NOT NULL,
  manual          BOOLEAN NOT NULL DEFAULT FALSE,
  code            TEXT,
  message         TEXT,
  error_type      TEXT,
  details         JSONB,
  started_at      TIMESTAMPTZ NOT NULL,
  status          TEXT NOT NULL DEFAULT 'running',
  ended_at        TIMESTAMPTZ,
  interruption    TEXT,
  cancel_reason   TEXT
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compAttemptsArchive}_comp_idx`)} ON ${q(t.compAttemptsArchive)} (comp_id, attempt_number);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.compAttemptsArchive}_finished_idx`)} ON ${q(t.compAttemptsArchive)} (finished_at);

CREATE TABLE IF NOT EXISTS ${q(t.inbox)} (
  seq         BIGSERIAL PRIMARY KEY,
  target      TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  kind        TEXT NOT NULL,
  payload     JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.inbox}_target_idx`)} ON ${q(t.inbox)} (target, target_id, seq);
`;
}

function buildQueueDdl(schemaName: string, naming: TableNaming, queueName: string): string {
  const t = naming.queueTableNames(queueName);
  const q = (tbl: string) => qualifiedTable(schemaName, tbl);

  return `
CREATE TABLE IF NOT EXISTS ${q(t.live)} (
  id                    TEXT PRIMARY KEY,
  payload               JSONB,
  priority              INT NOT NULL DEFAULT 0,
  attempt_count         INT NOT NULL DEFAULT 0,
  cycle_attempts        INT NOT NULL DEFAULT 0,
  lease_owner           TEXT,
  eligible_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at            TIMESTAMPTZ,
  original_window_secs  DOUBLE PRECISION,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 70);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.live}_exp_idx`)} ON ${q(t.live)} (expires_at) WHERE expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS ${q(t.archive)} (
  finished_at    TIMESTAMPTZ NOT NULL,
  id             TEXT NOT NULL,
  payload        JSONB,
  priority       INT NOT NULL DEFAULT 0,
  attempt_count  INT NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_finished_idx`)} ON ${q(t.archive)} (finished_at);

CREATE TABLE IF NOT EXISTS ${q(t.deadLetters)} (
  id                    TEXT PRIMARY KEY,
  payload               JSONB,
  reason                TEXT NOT NULL,
  priority              INT NOT NULL DEFAULT 0,
  attempt_count         INT NOT NULL DEFAULT 0,
  original_window_secs  DOUBLE PRECISION,
  dead_lettered_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at            TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.deadLetters}_dl_at_idx`)} ON ${q(t.deadLetters)} (dead_lettered_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS ${q(t.attemptsLive)} (
  message_id      TEXT NOT NULL,
  attempt_number  INT NOT NULL,
  dead_letter     BOOLEAN NOT NULL DEFAULT FALSE,
  code            TEXT,
  message         TEXT,
  error_type      TEXT,
  details         JSONB,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status          TEXT NOT NULL DEFAULT 'running',
  ended_at        TIMESTAMPTZ,
  interruption    TEXT,
  cancel_reason   TEXT
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.attemptsLive}_msg_idx`)} ON ${q(t.attemptsLive)} (message_id, attempt_number);

CREATE TABLE IF NOT EXISTS ${q(t.attemptsArchive)} (
  finished_at     TIMESTAMPTZ NOT NULL,
  message_id      TEXT NOT NULL,
  attempt_number  INT NOT NULL,
  dead_letter     BOOLEAN NOT NULL DEFAULT FALSE,
  code            TEXT,
  message         TEXT,
  error_type      TEXT,
  details         JSONB,
  started_at      TIMESTAMPTZ NOT NULL,
  status          TEXT NOT NULL DEFAULT 'running',
  ended_at        TIMESTAMPTZ,
  interruption    TEXT,
  cancel_reason   TEXT
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.attemptsArchive}_msg_idx`)} ON ${q(t.attemptsArchive)} (message_id, attempt_number);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.attemptsArchive}_finished_idx`)} ON ${q(t.attemptsArchive)} (finished_at);
`;
}

function buildTopicDdl(schemaName: string, naming: TableNaming, topicName: string): string {
  const t = naming.topicTableNames(topicName);
  const q = (tbl: string) => qualifiedTable(schemaName, tbl);

  return `
CREATE TABLE IF NOT EXISTS ${q(t.records)} (
  xid         xid8 NOT NULL DEFAULT pg_current_xact_id(),
  id          BIGSERIAL NOT NULL,
  record      JSONB,
  metadata    JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.records}_xid_id_idx`)} ON ${q(t.records)} (xid, id);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.records}_created_idx`)} ON ${q(t.records)} (created_at);

CREATE TABLE IF NOT EXISTS ${q(t.consumers)} (
  name           TEXT PRIMARY KEY,
  lock_id        INT NOT NULL UNIQUE,
  status         TEXT NOT NULL DEFAULT 'active',
  last_xid       xid8 NOT NULL DEFAULT '0'::xid8,
  last_id        BIGINT NOT NULL DEFAULT 0,
  halted_to_xid  xid8,
  halted_to_id   BIGINT,
  last_error     JSONB,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempt_from_xid    xid8,
  attempt_from_id     BIGINT,
  attempt_to_xid      xid8,
  attempt_to_id       BIGINT,
  attempt_number      INT NOT NULL DEFAULT 0,
  first_attempt_at    TIMESTAMPTZ,
  attempt_id          BIGINT
) WITH (fillfactor = 50);

CREATE TABLE IF NOT EXISTS ${q(t.meta)} (
  singleton   BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  purged_xid  xid8 NOT NULL DEFAULT '0'::xid8,
  purged_id   BIGINT NOT NULL DEFAULT 0
) WITH (fillfactor = 50);
INSERT INTO ${q(t.meta)} (singleton) VALUES (TRUE) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS ${q(t.attempts)} (
  id              BIGSERIAL PRIMARY KEY,
  consumer_name   TEXT NOT NULL,
  from_xid        xid8 NOT NULL,
  from_id         BIGINT NOT NULL,
  to_xid          xid8 NOT NULL,
  to_id           BIGINT NOT NULL,
  attempt_number  INT NOT NULL,
  error_type      TEXT,
  error_message   TEXT,
  error_details   JSONB,
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status          TEXT NOT NULL DEFAULT 'running',
  ended_at        TIMESTAMPTZ,
  interruption    TEXT
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.attempts}_consumer_idx`)} ON ${q(t.attempts)} (consumer_name, attempt_number);

CREATE TABLE IF NOT EXISTS ${q(t.inbox)} (
  seq            BIGSERIAL PRIMARY KEY,
  consumer_name  TEXT NOT NULL,
  kind           TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.inbox}_consumer_idx`)} ON ${q(t.inbox)} (consumer_name, seq);
`;
}

function buildScheduleDdl(schemaName: string, naming: TableNaming, schedName: string): string {
  const t = naming.scheduleTableNames(schedName);
  const q = (tbl: string) => qualifiedTable(schemaName, tbl);

  return `
CREATE TABLE IF NOT EXISTS ${q(t.live)} (
  id                TEXT PRIMARY KEY,
  idempotency_key   TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL,
  params            JSONB,
  metadata          JSONB,
  expression        TEXT NOT NULL,
  timezone          TEXT NOT NULL,
  tick_index        INT NOT NULL DEFAULT 0,
  lease_owner       TEXT,
  last_tick_at      TIMESTAMPTZ,
  next_tick_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
) WITH (fillfactor = 70);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.base}_live_c_idx`)} ON ${q(t.live)} (created_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS ${q(t.archive)} (
  finished_at      TIMESTAMPTZ NOT NULL,
  id               TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  status           TEXT NOT NULL,
  params           JSONB,
  metadata         JSONB,
  expression       TEXT NOT NULL,
  timezone         TEXT NOT NULL,
  tick_index       INT NOT NULL DEFAULT 0,
  last_tick_at     TIMESTAMPTZ,
  next_tick_at     TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL,
  deleted_at       TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_idem_idx`)} ON ${q(t.archive)} (idempotency_key, finished_at DESC);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_finished_idx`)} ON ${q(t.archive)} (finished_at);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.archive}_id_idx`)} ON ${q(t.archive)} (id);
CREATE INDEX IF NOT EXISTS ${quotePgIdentifier(`${t.base}_arc_c_idx`)} ON ${q(t.archive)} (created_at DESC, id ASC);

CREATE TABLE IF NOT EXISTS ${q(t.keys)} (
  idempotency_key  TEXT PRIMARY KEY,
  id               TEXT NOT NULL
);
`;
}

async function attachTimescalePolicyIfApplicable(
  exec: SqlExecutor,
  schemaName: string,
  tableName: string,
  timeColumn: string,
  retention: RetentionValue | undefined,
): Promise<void> {
  const regTarget = `${quotePgIdentifier(schemaName)}.${quotePgIdentifier(tableName)}`;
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
 * Idempotently provision the schema and all per-definition tables for `catalog`.
 */
export async function ensurePostgresCatalogSchema(
  exec: SqlExecutor,
  schemaName: string,
  naming: TableNaming,
  catalog: StorageSchemaCatalog,
): Promise<{ readonly timescaleDbEnabled: boolean }> {
  const statements: string[] = [
    `CREATE SCHEMA IF NOT EXISTS ${quotePgIdentifier(schemaName)};`,
    buildWorkersDdl(schemaName),
  ];

  for (const wf of catalog.workflowsByName.values()) {
    statements.push(buildWorkflowDdl(schemaName, naming, wf.name));
  }
  for (const req of catalog.requestsByName.values()) {
    statements.push(buildRequestDdl(schemaName, naming, req.name));
  }
  for (const q of catalog.queuesByName.values()) {
    statements.push(buildQueueDdl(schemaName, naming, q.name));
  }
  for (const topic of catalog.topicsByName.values()) {
    statements.push(buildTopicDdl(schemaName, naming, topic.name));
  }
  for (const sched of catalog.schedulesByName.values()) {
    statements.push(buildScheduleDdl(schemaName, naming, sched.name));
  }

  await exec.execMulti(statements.join("\n"));

  const timescaleDbEnabled = await detectTimescaleDb(exec);
  if (timescaleDbEnabled) {
    for (const wf of catalog.workflowsByName.values()) {
      const t = naming.workflowTableNames(wf.name);
      for (const tbl of [
        t.archive,
        t.eventsArchive,
        t.childrenArchive,
        t.linksArchive,
        t.compArchive,
        t.haltsArchive,
      ]) {
        await attachTimescalePolicyIfApplicable(
          exec,
          schemaName,
          tbl,
          "finished_at",
          wf.retention,
        );
      }
    }
    for (const req of catalog.requestsByName.values()) {
      const t = naming.requestTableNames(req.name);
      for (const tbl of [
        t.archive,
        t.attemptsArchive,
        t.compArchive,
        t.compAttemptsArchive,
      ]) {
        await attachTimescalePolicyIfApplicable(
          exec,
          schemaName,
          tbl,
          "finished_at",
          req.retention,
        );
      }
    }
    for (const q of catalog.queuesByName.values()) {
      const t = naming.queueTableNames(q.name);
      for (const tbl of [t.archive, t.attemptsArchive]) {
        await attachTimescalePolicyIfApplicable(
          exec,
          schemaName,
          tbl,
          "finished_at",
          q.retention,
        );
      }
    }
    // Topic records get no chunk-drop policy: dropping chunks would not
    // advance the purge watermark, so the batched sweep removes them instead.
    for (const topic of catalog.topicsByName.values()) {
      const t = naming.topicTableNames(topic.name);
      await attachTimescalePolicyIfApplicable(
        exec,
        schemaName,
        t.records,
        "created_at",
        null,
      );
    }
    for (const sched of catalog.schedulesByName.values()) {
      const t = naming.scheduleTableNames(sched.name);
      await attachTimescalePolicyIfApplicable(
        exec,
        schemaName,
        t.archive,
        "finished_at",
        sched.retention,
      );
    }
  }

  return { timescaleDbEnabled };
}
