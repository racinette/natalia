import type { ColumnType, Kysely } from "kysely";
import type { BackendContext } from "./context";
import { NATALIA_TABLES } from "./ddl";
import { queryBuilder } from "./kysely";

// Column types. The first parameter is what a SELECT returns, the second what
// an INSERT accepts (`undefined` in the union marks a column with a default),
// the third what an UPDATE accepts.

/** JSONB: read as a parsed value, written as JSON text (see `jsonb()`). */
export type Jsonb = ColumnType<unknown, string | null | undefined, string | null>;
/** JSONB NOT NULL with a default. */
export type JsonbObject = ColumnType<unknown, string | undefined, string>;
export type Timestamp = ColumnType<Date, Date | string, Date | string>;
/**
 * A timestamp column with a database default. Inserts still set it, from the
 * driver's clock (`now`), so that a virtual clock governs every stored time.
 */
export type TimestampDefaultNow = ColumnType<Date, Date | string, Date | string>;
export type NullableTimestamp = ColumnType<
  Date | null,
  Date | string | null | undefined,
  Date | string | null
>;
/** BIGINT: `pg` returns a string, PGlite a number or bigint. */
export type BigIntColumn = ColumnType<
  string | number | bigint,
  string | number | bigint | undefined,
  string | number | bigint
>;
/** xid8, exchanged as its decimal text. */
export type Xid8 = ColumnType<string, string | undefined, string>;
export type Defaulted<T> = ColumnType<T, T | undefined, T>;
export type Nullable<T> = ColumnType<T | null, T | null | undefined, T | null>;

// -----------------------------------------------------------------------------
// Workflows (unified roots, attached children, and step compensations)
// -----------------------------------------------------------------------------

export type WorkflowRowKind = "workflow" | "child" | "step_compensation";

interface InstanceStateColumns {
  attributes: JsonbObject;
  events: JsonbObject;
  patches: JsonbObject;
}

interface LeaseColumns {
  lease_owner: Nullable<string>;
  lease_epoch: BigIntColumn;
  wake_at: NullableTimestamp;
  last_seq: Defaulted<number>;
}

interface WorkflowCommonColumns extends InstanceStateColumns {
  id: string;
  kind: WorkflowRowKind;
  definition_name: string;
  root_id: string;
  root_definition_name: string;
  parent_id: Nullable<string>;
  parent_is_comp: Defaulted<boolean>;
  child_slot: Nullable<string>;
  idempotency_key: Nullable<string>;
  status: string;
  seed: Nullable<string>;
  args: Jsonb;
  metadata: Jsonb;
  info: Jsonb;
  result: Jsonb;
  result_defined: Defaulted<boolean>;
  error: Jsonb;
  termination_reason: Nullable<string>;
  started_at: NullableTimestamp;
  completed_at: NullableTimestamp;
  failed_at: NullableTimestamp;
  terminated_at: NullableTimestamp;
  halted_at: NullableTimestamp;
  skipped_at: NullableTimestamp;
  scheduled_at: NullableTimestamp;
  deadline_at: NullableTimestamp;
}

export interface WorkflowsLiveTable
  extends WorkflowCommonColumns,
    LeaseColumns {
  sigterm_requested: Defaulted<boolean>;
  created_at: TimestampDefaultNow;
}

export interface WorkflowsArchiveTable extends WorkflowCommonColumns {
  finished_at: Timestamp;
  created_at: Timestamp;
}

export interface WorkflowEventLiveTable {
  workflow_id: string;
  seq: number;
  kind: string;
  slot: Nullable<string>;
  payload: Jsonb;
  created_at: TimestampDefaultNow;
}

export interface WorkflowEventArchiveTable {
  finished_at: Timestamp;
  workflow_id: string;
  seq: number;
  kind: string;
  slot: Nullable<string>;
  payload: Jsonb;
  created_at: Timestamp;
}

interface HaltColumns {
  id: number;
  workflow_id: string;
  comp_id: Nullable<string>;
  after_step_id: Nullable<number>;
  status: string;
  error_type: Nullable<string>;
  error_message: Nullable<string>;
  error_stacktrace: Nullable<string>;
  error_details: Jsonb;
}

export interface HaltLiveTable extends HaltColumns {
  created_at: TimestampDefaultNow;
  updated_at: TimestampDefaultNow;
}

export interface HaltArchiveTable extends HaltColumns {
  finished_at: Timestamp;
  created_at: Timestamp;
  updated_at: Timestamp;
}

export interface ChannelMessageTable {
  seq: BigIntColumn;
  root_id: string;
  target_id: string;
  channel: string;
  payload: Jsonb;
  consumed: Defaulted<boolean>;
  created_at: TimestampDefaultNow;
}

/**
 * Something left for a root workflow by a party other than its owner, in
 * arrival order: a `wake`, or a signal (`sigterm`, `sigkill`, `comp_skip`
 * with its payload) for the owner to apply.
 */
export interface WorkflowInboxTable {
  seq: BigIntColumn;
  workflow_id: string;
  kind: string;
  payload: Jsonb;
}

/**
 * The record each `(definition_name, idempotency_key)` started, held while the
 * record is live or archived so concurrent starts agree on one record.
 */
export interface IdempotencyKeyTable {
  definition_name: string;
  idempotency_key: string;
  id: string;
}

// -----------------------------------------------------------------------------
// Requests (unified requests and request compensations)
// -----------------------------------------------------------------------------

export type RequestRowKind = "request" | "compensation";

interface AttemptColumns {
  attempt_number: number;
  code: Nullable<string>;
  message: Nullable<string>;
  error_type: Nullable<string>;
  details: Jsonb;
  status: Defaulted<string>;
  ended_at: NullableTimestamp;
  interruption: Nullable<string>;
  cancel_reason: Nullable<string>;
}

interface RequestCommonColumns {
  id: string;
  kind: RequestRowKind;
  definition_name: string;
  request_id: Nullable<string>;
  workflow_id: Nullable<string>;
  workflow_definition: Nullable<string>;
  status: string;
  priority: Defaulted<number>;
  attempt_count: Defaulted<number>;
  payload: Jsonb;
  forward_info: Jsonb;
  response: Jsonb;
  response_defined: Defaulted<boolean>;
  cancelled_reason: Nullable<string>;
  claimed_at: NullableTimestamp;
  resolved_at: NullableTimestamp;
  manual_at: NullableTimestamp;
  cancelled_at: NullableTimestamp;
  deadline_at: NullableTimestamp;
  escalation: Jsonb;
}

export interface RequestsLiveTable extends RequestCommonColumns {
  lease_owner: Nullable<string>;
  eligible_at: TimestampDefaultNow;
  created_at: TimestampDefaultNow;
}

export interface RequestsArchiveTable extends RequestCommonColumns {
  finished_at: Timestamp;
  created_at: Timestamp;
}

export interface RequestAttemptLiveTable extends AttemptColumns {
  target_id: string;
  request_id: string;
  kind: RequestRowKind;
  manual: Defaulted<boolean>;
  started_at: TimestampDefaultNow;
}

export interface RequestAttemptArchiveTable extends AttemptColumns {
  finished_at: Timestamp;
  target_id: string;
  request_id: string;
  kind: RequestRowKind;
  manual: Defaulted<boolean>;
  started_at: Timestamp;
}

export interface RequestInboxTable {
  seq: BigIntColumn;
  definition_name: string;
  target: "request" | "comp";
  target_id: string;
  kind: string;
  payload: Jsonb;
}

// -----------------------------------------------------------------------------
// Queues
// -----------------------------------------------------------------------------

export interface QueueLiveTable {
  id: string;
  queue_name: string;
  payload: Jsonb;
  priority: Defaulted<number>;
  attempt_count: Defaulted<number>;
  cycle_attempts: Defaulted<number>;
  lease_owner: Nullable<string>;
  eligible_at: TimestampDefaultNow;
  expires_at: NullableTimestamp;
  original_window_secs: Nullable<number>;
  created_at: TimestampDefaultNow;
}

export interface QueueArchiveTable {
  finished_at: Timestamp;
  id: string;
  queue_name: string;
  payload: Jsonb;
  priority: Defaulted<number>;
  attempt_count: Defaulted<number>;
  created_at: Timestamp;
}

export interface QueueDeadLetterTable {
  id: string;
  queue_name: string;
  payload: Jsonb;
  reason: string;
  priority: Defaulted<number>;
  attempt_count: Defaulted<number>;
  original_window_secs: Nullable<number>;
  dead_lettered_at: TimestampDefaultNow;
  created_at: Timestamp;
}

export interface QueueAttemptLiveTable extends AttemptColumns {
  message_id: string;
  queue_name: string;
  dead_letter: Defaulted<boolean>;
  started_at: TimestampDefaultNow;
}

export interface QueueAttemptArchiveTable extends AttemptColumns {
  finished_at: Timestamp;
  message_id: string;
  queue_name: string;
  dead_letter: Defaulted<boolean>;
  started_at: Timestamp;
}

// -----------------------------------------------------------------------------
// Topics
// -----------------------------------------------------------------------------

export interface TopicRecordTable {
  topic_name: string;
  xid: Xid8;
  id: BigIntColumn;
  record: Jsonb;
  metadata: Jsonb;
  created_at: TimestampDefaultNow;
}

export interface TopicConsumerTable {
  topic_name: string;
  name: string;
  lock_id: number;
  status: Defaulted<string>;
  last_xid: Xid8;
  last_id: BigIntColumn;
  halted_to_xid: Nullable<string>;
  halted_to_id: Nullable<string | number | bigint>;
  last_error: Jsonb;
  updated_at: TimestampDefaultNow;
  attempt_from_xid: Nullable<string>;
  attempt_from_id: Nullable<string | number | bigint>;
  attempt_to_xid: Nullable<string>;
  attempt_to_id: Nullable<string | number | bigint>;
  attempt_number: Defaulted<number>;
  first_attempt_at: NullableTimestamp;
  attempt_id: Nullable<string | number | bigint>;
}

export interface TopicMetaTable {
  topic_name: string;
  purged_xid: Xid8;
  purged_id: BigIntColumn;
}

export interface TopicAttemptTable {
  id: BigIntColumn;
  topic_name: string;
  consumer_name: string;
  from_xid: string;
  from_id: string | number | bigint;
  to_xid: string;
  to_id: string | number | bigint;
  attempt_number: number;
  error_type: Nullable<string>;
  error_message: Nullable<string>;
  error_details: Jsonb;
  started_at: TimestampDefaultNow;
  status: Defaulted<string>;
  ended_at: NullableTimestamp;
  interruption: Nullable<string>;
}

export interface TopicInboxTable {
  seq: BigIntColumn;
  topic_name: string;
  consumer_name: string;
  kind: string;
}

// -----------------------------------------------------------------------------
// Schedules
// -----------------------------------------------------------------------------

interface ScheduleCommonColumns {
  id: string;
  definition_name: string;
  idempotency_key: string;
  status: string;
  params: Jsonb;
  metadata: Jsonb;
  expression: string;
  timezone: string;
  tick_index: Defaulted<number>;
  last_tick_at: NullableTimestamp;
  next_tick_at: NullableTimestamp;
}

export interface ScheduleLiveTable extends ScheduleCommonColumns {
  lease_owner: Nullable<string>;
  created_at: TimestampDefaultNow;
}

export interface ScheduleArchiveTable extends ScheduleCommonColumns {
  finished_at: Timestamp;
  created_at: Timestamp;
  deleted_at: Timestamp;
}

// -----------------------------------------------------------------------------
// Unified static Kysely database schema
// -----------------------------------------------------------------------------

export interface NataliaDatabase {
  workflows_live: WorkflowsLiveTable;
  workflows_archive: WorkflowsArchiveTable;
  workflow_keys: IdempotencyKeyTable;
  workflow_events_live: WorkflowEventLiveTable;
  workflow_events_archive: WorkflowEventArchiveTable;
  workflow_halts_live: HaltLiveTable;
  workflow_halts_archive: HaltArchiveTable;
  workflow_channels_live: ChannelMessageTable;
  workflow_inbox: WorkflowInboxTable;
  requests_live: RequestsLiveTable;
  requests_archive: RequestsArchiveTable;
  request_attempts_live: RequestAttemptLiveTable;
  request_attempts_archive: RequestAttemptArchiveTable;
  request_inbox: RequestInboxTable;
  queue_messages_live: QueueLiveTable;
  queue_messages_archive: QueueArchiveTable;
  queue_dead_letters: QueueDeadLetterTable;
  queue_attempts_live: QueueAttemptLiveTable;
  queue_attempts_archive: QueueAttemptArchiveTable;
  topic_records: TopicRecordTable;
  topic_consumers: TopicConsumerTable;
  topic_meta: TopicMetaTable;
  topic_attempts: TopicAttemptTable;
  topic_inbox: TopicInboxTable;
  schedules_live: ScheduleLiveTable;
  schedules_archive: ScheduleArchiveTable;
  schedule_keys: IdempotencyKeyTable;
}

const NATALIA_DB_TABLE_MAP: Readonly<Record<keyof NataliaDatabase, string>> = {
  workflows_live: NATALIA_TABLES.workflows_live,
  workflows_archive: NATALIA_TABLES.workflows_archive,
  workflow_keys: NATALIA_TABLES.workflow_keys,
  workflow_events_live: NATALIA_TABLES.workflow_events_live,
  workflow_events_archive: NATALIA_TABLES.workflow_events_archive,
  workflow_halts_live: NATALIA_TABLES.workflow_halts_live,
  workflow_halts_archive: NATALIA_TABLES.workflow_halts_archive,
  workflow_channels_live: NATALIA_TABLES.workflow_channels_live,
  workflow_inbox: NATALIA_TABLES.workflow_inbox,
  requests_live: NATALIA_TABLES.requests_live,
  requests_archive: NATALIA_TABLES.requests_archive,
  request_attempts_live: NATALIA_TABLES.request_attempts_live,
  request_attempts_archive: NATALIA_TABLES.request_attempts_archive,
  request_inbox: NATALIA_TABLES.request_inbox,
  queue_messages_live: NATALIA_TABLES.queue_messages_live,
  queue_messages_archive: NATALIA_TABLES.queue_messages_archive,
  queue_dead_letters: NATALIA_TABLES.queue_dead_letters,
  queue_attempts_live: NATALIA_TABLES.queue_attempts_live,
  queue_attempts_archive: NATALIA_TABLES.queue_attempts_archive,
  topic_records: NATALIA_TABLES.topic_records,
  topic_consumers: NATALIA_TABLES.topic_consumers,
  topic_meta: NATALIA_TABLES.topic_meta,
  topic_attempts: NATALIA_TABLES.topic_attempts,
  topic_inbox: NATALIA_TABLES.topic_inbox,
  schedules_live: NATALIA_TABLES.schedules_live,
  schedules_archive: NATALIA_TABLES.schedules_archive,
  schedule_keys: NATALIA_TABLES.schedule_keys,
};

export type NataliaDb = Kysely<NataliaDatabase>;

/** Query builder over all static Natalia tables in `ctx.schemaName`. */
export function nataliaDb<TRaw>(ctx: BackendContext<TRaw>): NataliaDb {
  return queryBuilder<NataliaDatabase>(ctx.schemaName, NATALIA_DB_TABLE_MAP);
}
