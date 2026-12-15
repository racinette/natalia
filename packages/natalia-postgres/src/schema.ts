import type { ColumnType, Kysely } from "kysely";
import type { BackendContext } from "./context";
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
// Workflows
// -----------------------------------------------------------------------------

interface InstanceStateColumns {
  attributes: JsonbObject;
  events: JsonbObject;
  patches: JsonbObject;
}

interface LeaseColumns {
  lease_owner: Nullable<string>;
  lease_epoch: BigIntColumn;
  lease_expires_at: NullableTimestamp;
  wake_at: NullableTimestamp;
  last_seq: Defaulted<number>;
}

export interface WorkflowLiveTable extends InstanceStateColumns, LeaseColumns {
  id: string;
  idempotency_key: string;
  status: string;
  sigterm_requested: Defaulted<boolean>;
  seed: Nullable<string>;
  args: Jsonb;
  metadata: Jsonb;
  created_at: TimestampDefaultNow;
  started_at: NullableTimestamp;
  scheduled_at: NullableTimestamp;
  deadline_at: NullableTimestamp;
}

export interface WorkflowArchiveTable extends InstanceStateColumns {
  finished_at: Timestamp;
  id: string;
  idempotency_key: string;
  status: string;
  result: Jsonb;
  result_defined: Defaulted<boolean>;
  error: Jsonb;
  termination_reason: Nullable<string>;
  seed: Nullable<string>;
  args: Jsonb;
  metadata: Jsonb;
  created_at: Timestamp;
  started_at: NullableTimestamp;
  completed_at: NullableTimestamp;
  failed_at: NullableTimestamp;
  terminated_at: NullableTimestamp;
  scheduled_at: NullableTimestamp;
  deadline_at: NullableTimestamp;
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

interface ChildWorkflowColumns extends InstanceStateColumns {
  id: string;
  parent_id: string;
  parent_is_comp: Defaulted<boolean>;
  child_slot: string;
  definition_name: string;
  status: string;
  seed: Nullable<string>;
  args: Jsonb;
  metadata: Jsonb;
  result: Jsonb;
  result_defined: Defaulted<boolean>;
  error: Jsonb;
  termination_reason: Nullable<string>;
  started_at: NullableTimestamp;
  completed_at: NullableTimestamp;
  failed_at: NullableTimestamp;
  terminated_at: NullableTimestamp;
  scheduled_at: NullableTimestamp;
  deadline_at: NullableTimestamp;
}

export interface ChildWorkflowLiveTable
  extends ChildWorkflowColumns,
    LeaseColumns {
  created_at: TimestampDefaultNow;
}

export interface ChildWorkflowArchiveTable extends ChildWorkflowColumns {
  finished_at: Timestamp;
  created_at: Timestamp;
}

export interface WorkflowLinkLiveTable {
  workflow_id: string;
  slot: string;
  target_definition_name: string;
  target_idempotency_key: string;
  target_workflow_id: string;
  created_at: TimestampDefaultNow;
}

export interface WorkflowLinkArchiveTable {
  finished_at: Timestamp;
  workflow_id: string;
  slot: string;
  target_definition_name: string;
  target_idempotency_key: string;
  target_workflow_id: string;
  created_at: Timestamp;
}

interface StepCompensationColumns extends InstanceStateColumns {
  id: string;
  workflow_id: string;
  step_name: string;
  status: string;
  args: Jsonb;
  result: Jsonb;
  result_defined: Defaulted<boolean>;
  info: Jsonb;
  started_at: NullableTimestamp;
  completed_at: NullableTimestamp;
  halted_at: NullableTimestamp;
  skipped_at: NullableTimestamp;
}

export interface StepCompensationLiveTable
  extends StepCompensationColumns,
    LeaseColumns {
  created_at: TimestampDefaultNow;
}

export interface StepCompensationArchiveTable extends StepCompensationColumns {
  finished_at: Timestamp;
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
 * The record each idempotency key started, held while the record is live or
 * archived, so concurrent starts with one key agree on one record.
 */
export interface IdempotencyKeyTable {
  idempotency_key: string;
  id: string;
}

/** Tables of one workflow definition, by the names queries refer to them. */
export interface WorkflowTables {
  live: WorkflowLiveTable;
  archive: WorkflowArchiveTable;
  events_live: WorkflowEventLiveTable;
  events_archive: WorkflowEventArchiveTable;
  children_live: ChildWorkflowLiveTable;
  children_archive: ChildWorkflowArchiveTable;
  links_live: WorkflowLinkLiveTable;
  links_archive: WorkflowLinkArchiveTable;
  comp_live: StepCompensationLiveTable;
  comp_archive: StepCompensationArchiveTable;
  halts_live: HaltLiveTable;
  halts_archive: HaltArchiveTable;
  channels_live: ChannelMessageTable;
  inbox: WorkflowInboxTable;
  keys: IdempotencyKeyTable;
}

export function workflowDb<TRaw>(
  ctx: BackendContext<TRaw>,
  definitionName: string,
): Kysely<WorkflowTables> {
  const t = ctx.naming.workflowTableNames(definitionName);
  return queryBuilder<WorkflowTables>(ctx.schemaName, {
    live: t.live,
    archive: t.archive,
    events_live: t.eventsLive,
    events_archive: t.eventsArchive,
    children_live: t.childrenLive,
    children_archive: t.childrenArchive,
    links_live: t.linksLive,
    links_archive: t.linksArchive,
    comp_live: t.compLive,
    comp_archive: t.compArchive,
    halts_live: t.haltsLive,
    halts_archive: t.haltsArchive,
    channels_live: t.channelsLive,
    inbox: t.inbox,
    keys: t.keys,
  });
}

// -----------------------------------------------------------------------------
// Requests
// -----------------------------------------------------------------------------

interface RequestColumns {
  id: string;
  workflow_id: Nullable<string>;
  workflow_definition: Nullable<string>;
  status: string;
  priority: Defaulted<number>;
  attempt_count: Defaulted<number>;
  payload: Jsonb;
  response: Jsonb;
  response_defined: Defaulted<boolean>;
  cancelled_reason: Nullable<string>;
  claimed_at: NullableTimestamp;
  resolved_at: NullableTimestamp;
  manual_at: NullableTimestamp;
  cancelled_at: NullableTimestamp;
  deadline_at: NullableTimestamp;
  /** A `RequestEscalation`, set once the request went to manual. */
  escalation: Jsonb;
}

export interface RequestLiveTable extends RequestColumns {
  lease_owner: Nullable<string>;
  lease_expires_at: NullableTimestamp;
  eligible_at: TimestampDefaultNow;
  created_at: TimestampDefaultNow;
}

export interface RequestArchiveTable extends RequestColumns {
  finished_at: Timestamp;
  created_at: Timestamp;
}

interface AttemptColumns {
  attempt_number: number;
  /** An `AttemptStatus`; the error columns are set when it is `failed`. */
  status: Defaulted<string>;
  ended_at: NullableTimestamp;
  code: Nullable<string>;
  message: Nullable<string>;
  error_type: Nullable<string>;
  details: Jsonb;
  interruption: Nullable<string>;
  cancel_reason: Nullable<string>;
}

interface RequestAttemptColumns extends AttemptColumns {
  request_id: string;
  manual: Defaulted<boolean>;
}

export interface RequestAttemptLiveTable extends RequestAttemptColumns {
  started_at: TimestampDefaultNow;
}

export interface RequestAttemptArchiveTable extends RequestAttemptColumns {
  finished_at: Timestamp;
  started_at: Timestamp;
}

interface RequestCompensationColumns {
  id: string;
  request_id: string;
  workflow_id: Nullable<string>;
  workflow_definition: Nullable<string>;
  status: string;
  attempt_count: Defaulted<number>;
  payload: Jsonb;
  forward_info: Jsonb;
  result: Jsonb;
  result_defined: Defaulted<boolean>;
  started_at: NullableTimestamp;
  completed_at: NullableTimestamp;
  manual_at: NullableTimestamp;
  skipped_at: NullableTimestamp;
  /** A `RequestEscalation`, set once the compensation went to manual. */
  escalation: Jsonb;
}

export interface RequestCompensationLiveTable
  extends RequestCompensationColumns {
  lease_owner: Nullable<string>;
  lease_expires_at: NullableTimestamp;
  eligible_at: TimestampDefaultNow;
  created_at: TimestampDefaultNow;
}

export interface RequestCompensationArchiveTable
  extends RequestCompensationColumns {
  finished_at: Timestamp;
  created_at: Timestamp;
}

export interface RequestCompensationAttemptLiveTable
  extends RequestAttemptColumns {
  comp_id: string;
  started_at: TimestampDefaultNow;
}

export interface RequestCompensationAttemptArchiveTable
  extends RequestAttemptColumns {
  finished_at: Timestamp;
  comp_id: string;
  started_at: Timestamp;
}

/**
 * An outsider's action on a request (`target` `request`) or request
 * compensation (`comp`) a worker holds, in arrival order, for that worker to
 * apply: the signal itself is the payload.
 */
export interface RequestInboxTable {
  seq: BigIntColumn;
  target: string;
  target_id: string;
  kind: string;
  payload: Jsonb;
}

/** Tables of one request definition, by the names queries refer to them. */
export interface RequestTables {
  live: RequestLiveTable;
  archive: RequestArchiveTable;
  attempts_live: RequestAttemptLiveTable;
  attempts_archive: RequestAttemptArchiveTable;
  comp_live: RequestCompensationLiveTable;
  comp_archive: RequestCompensationArchiveTable;
  comp_attempts_live: RequestCompensationAttemptLiveTable;
  comp_attempts_archive: RequestCompensationAttemptArchiveTable;
  inbox: RequestInboxTable;
}

export function requestDb<TRaw>(
  ctx: BackendContext<TRaw>,
  requestName: string,
): Kysely<RequestTables> {
  const t = ctx.naming.requestTableNames(requestName);
  return queryBuilder<RequestTables>(ctx.schemaName, {
    live: t.live,
    archive: t.archive,
    attempts_live: t.attemptsLive,
    attempts_archive: t.attemptsArchive,
    comp_live: t.compLive,
    comp_archive: t.compArchive,
    comp_attempts_live: t.compAttemptsLive,
    comp_attempts_archive: t.compAttemptsArchive,
    inbox: t.inbox,
  });
}

// -----------------------------------------------------------------------------
// Queues
// -----------------------------------------------------------------------------

interface QueueMessageColumns {
  id: string;
  payload: Jsonb;
  priority: Defaulted<number>;
  attempt_count: Defaulted<number>;
}

export interface QueueLiveTable extends QueueMessageColumns {
  cycle_attempts: Defaulted<number>;
  lease_owner: Nullable<string>;
  lease_expires_at: NullableTimestamp;
  eligible_at: TimestampDefaultNow;
  expires_at: NullableTimestamp;
  original_window_secs: Nullable<number>;
  created_at: TimestampDefaultNow;
}

export interface QueueArchiveTable extends QueueMessageColumns {
  finished_at: Timestamp;
  created_at: Timestamp;
}

export interface QueueDeadLetterTable extends QueueMessageColumns {
  reason: string;
  original_window_secs: Nullable<number>;
  dead_lettered_at: TimestampDefaultNow;
  created_at: Timestamp;
}

interface QueueAttemptColumns extends AttemptColumns {
  message_id: string;
  dead_letter: Defaulted<boolean>;
}

export interface QueueAttemptLiveTable extends QueueAttemptColumns {
  started_at: TimestampDefaultNow;
}

export interface QueueAttemptArchiveTable extends QueueAttemptColumns {
  finished_at: Timestamp;
  started_at: Timestamp;
}

/** Tables of one queue definition, by the names queries refer to them. */
export interface QueueTables {
  live: QueueLiveTable;
  archive: QueueArchiveTable;
  dead_letters: QueueDeadLetterTable;
  attempts_live: QueueAttemptLiveTable;
  attempts_archive: QueueAttemptArchiveTable;
}

export function queueDb<TRaw>(
  ctx: BackendContext<TRaw>,
  queueName: string,
): Kysely<QueueTables> {
  const t = ctx.naming.queueTableNames(queueName);
  return queryBuilder<QueueTables>(ctx.schemaName, {
    live: t.live,
    archive: t.archive,
    dead_letters: t.deadLetters,
    attempts_live: t.attemptsLive,
    attempts_archive: t.attemptsArchive,
  });
}

// -----------------------------------------------------------------------------
// Topics
// -----------------------------------------------------------------------------

export interface TopicRecordTable {
  xid: Xid8;
  id: BigIntColumn;
  record: Jsonb;
  metadata: Jsonb;
  created_at: TimestampDefaultNow;
}

export interface TopicConsumerTable {
  name: string;
  lock_id: number;
  status: Defaulted<string>;
  last_xid: Xid8;
  last_id: BigIntColumn;
  halted_to_xid: ColumnType<string | null, string | null | undefined, string | null>;
  halted_to_id: ColumnType<
    string | number | bigint | null,
    string | number | bigint | null | undefined,
    string | number | bigint | null
  >;
  last_error: Jsonb;
  updated_at: TimestampDefaultNow;
  attempt_from_xid: ColumnType<string | null, string | null | undefined, string | null>;
  attempt_from_id: ColumnType<
    string | number | bigint | null,
    string | number | bigint | null | undefined,
    string | number | bigint | null
  >;
  attempt_to_xid: ColumnType<string | null, string | null | undefined, string | null>;
  attempt_to_id: ColumnType<
    string | number | bigint | null,
    string | number | bigint | null | undefined,
    string | number | bigint | null
  >;
  attempt_number: Defaulted<number>;
  first_attempt_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** The row in `attempts` of the latest attempt. */
  attempt_id: ColumnType<
    string | number | bigint | null,
    string | number | bigint | null | undefined,
    string | number | bigint | null
  >;
}

export interface TopicMetaTable {
  singleton: Defaulted<boolean>;
  purged_xid: Xid8;
  purged_id: BigIntColumn;
}

export interface TopicAttemptTable {
  id: BigIntColumn;
  consumer_name: string;
  from_xid: ColumnType<string, string, string>;
  from_id: ColumnType<string | number | bigint, string | number | bigint, string | number | bigint>;
  to_xid: ColumnType<string, string, string>;
  to_id: ColumnType<string | number | bigint, string | number | bigint, string | number | bigint>;
  attempt_number: number;
  /** An `AttemptStatus`; the error columns are set when it is `failed`. */
  status: Defaulted<string>;
  started_at: TimestampDefaultNow;
  ended_at: NullableTimestamp;
  error_type: Nullable<string>;
  error_message: Nullable<string>;
  error_details: Jsonb;
  interruption: Nullable<string>;
}

/** Tables of one topic definition, by the names queries refer to them. */
/**
 * A skip or delete an outsider left for the worker holding consumer
 * `consumer_name`, in arrival order.
 */
export interface TopicInboxTable {
  seq: BigIntColumn;
  consumer_name: string;
  kind: string;
}

export interface TopicTables {
  records: TopicRecordTable;
  consumers: TopicConsumerTable;
  meta: TopicMetaTable;
  attempts: TopicAttemptTable;
  inbox: TopicInboxTable;
}

export function topicDb<TRaw>(
  ctx: BackendContext<TRaw>,
  topicName: string,
): Kysely<TopicTables> {
  const t = ctx.naming.topicTableNames(topicName);
  return queryBuilder<TopicTables>(ctx.schemaName, {
    records: t.records,
    consumers: t.consumers,
    meta: t.meta,
    attempts: t.attempts,
    inbox: t.inbox,
  });
}

// -----------------------------------------------------------------------------
// Schedules
// -----------------------------------------------------------------------------

interface ScheduleColumns {
  id: string;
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

export interface ScheduleLiveTable extends ScheduleColumns {
  lease_owner: Nullable<string>;
  lease_expires_at: NullableTimestamp;
  created_at: TimestampDefaultNow;
}

export interface ScheduleArchiveTable extends ScheduleColumns {
  finished_at: Timestamp;
  created_at: Timestamp;
  deleted_at: Timestamp;
}

/** Tables of one schedule definition, by the names queries refer to them. */
export interface ScheduleTables {
  live: ScheduleLiveTable;
  archive: ScheduleArchiveTable;
  keys: IdempotencyKeyTable;
}

export function scheduleDb<TRaw>(
  ctx: BackendContext<TRaw>,
  scheduleName: string,
): Kysely<ScheduleTables> {
  const t = ctx.naming.scheduleTableNames(scheduleName);
  return queryBuilder<ScheduleTables>(ctx.schemaName, {
    live: t.live,
    archive: t.archive,
    keys: t.keys,
  });
}
