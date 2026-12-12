import { createHash, randomUUID } from "node:crypto";
import type {
  Attempt,
  AttributeGetNowaitResult,
  ChannelSendResult,
  CompensationBlockRow,
  CompensationBlockStatus,
  CompensationId,
  DeadLetterId,
  DeadLetterPurgeOutcome,
  DeadLetterReason,
  DeadLetterRetryOutcome,
  DeadLetterRow,
  EventCheckResult,
  HaltRecord,
  HaltStatus,
  OperatorSession,
  Predicate,
  QueueHandlerAttempt,
  RequestCancellationReason,
  RequestCompensationEscalateToManualOutcome,
  RequestCompensationInstanceId,
  RequestCompensationRow,
  RequestCompensationStatus,
  RequestCompensationTerminalStatus,
  RequestEscalateToManualOutcome,
  RequestHandlerAttempt,
  RequestId,
  RequestResolveOutcome,
  RequestRow,
  RequestStatus,
  ScheduleId,
  ScheduleRow,
  ScheduleStatus,
  SessionCapabilities,
  SigkillOutcome,
  SkipOutcome,
  StepCompensationTerminalStatus,
  StreamReadNowaitResult,
  TopicConsumerDeleteOutcome,
  TopicConsumerRow,
  TopicConsumerSkipOutcome,
  TopicConsumerStatus,
  TopicFailureDisposition,
  WorkflowErrorEnvelope,
  WorkflowId,
  WorkflowRow,
  WorkflowStatus,
  WorkflowTerminalStatus,
  WorkflowTerminationReason,
} from "natalia";
import { getNextCronTick } from "natalia/driver";
import { SessionClosedError } from "natalia/driver";
import {
  STORAGE_BACKEND_SYMBOL,
  type BackendQuerySpec,
  type BackendStorageDriver,
  type ChildWorkflowBatchCommitInput,
  type ChildWorkflowFinalizeInput,
  type ChildWorkflowHaltInput,
  type ChildWorkflowTerminateInput,
  type ChildWorkflowUpsertInput,
  type ClaimedChildWorkflowSnapshot,
  type ClaimedQueueTask,
  type ClaimedRequestCompTask,
  type ClaimedRequestTask,
  type ClaimedScheduleTask,
  type ClaimedStepCompensationSnapshot,
  type ClaimedWorkflowSnapshot,
  type CompleteScheduleTickInput,
  type DeadLetterRetrySpec,
  type FetchTopicRecordsInput,
  type FetchTopicRecordsResult,
  type PrimitivePlaneTarget,
  type QueueAttemptFailureInput,
  type RequestAttemptFailureInput,
  type RequestCancelResult,
  type RequestCompAttemptFailureInput,
  type RequestCompStateSnapshot,
  type RequestCompUpsertInput,
  type RequestManualEscalationRecord,
  type RequestStateSnapshot,
  type RequestUpsertInput,
  type ScheduleCreateRecordInput,
  type ScheduleCreateRecordResult,
  type StepCompensationBatchCommitInput,
  type StepCompensationFinalizeInput,
  type StepCompensationHaltInput,
  type StepCompensationUpsertInput,
  type StorageBackend,
  type StorageSchemaCatalog,
  type TopicAttemptFailureInput,
  type TopicConsumerState,
  type TopicFetchedRecord,
  type TryPopChannelAndCommitInput,
  type TryPopChannelAndCommitResult,
  type WorkflowBatchCommitInput,
  type WorkflowFinalizeInput,
  type WorkflowHaltInput,
  type WorkflowNewEventInput,
  type WorkflowOutboundCommand,
  type WorkflowReplayEvent,
  type WorkflowStartRecordInput,
  type WorkflowStartRecordResult,
  type WorkflowWaitSnapshot,
} from "natalia/driver";
import { deriveStableInt32 } from "natalia/driver";
import {
  TableNaming,
  quotePgIdentifier,
  type TableNameOverrides,
} from "./table-names";
import {
  ensurePostgresCatalogSchema,
  sweepPostgresExpiredRows,
} from "./ddl";
import {
  SqlParamCollector,
  compilePredicateToSql,
  compileSortToSql,
  selectLiveArchiveBranch,
  type TableColumnMap,
} from "./search-compiler";
import type { SqlExecutor, SqlTransport } from "./sql-transport";

// =============================================================================
// VALUE ENCODING / DECODING HELPERS
// =============================================================================

function encodeJsonbParam(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  return JSON.stringify(value);
}

function decodeJsonbValue(rawVal: unknown, isSqlNull: boolean): unknown {
  if (isSqlNull) {
    return undefined;
  }
  return rawVal;
}

function decodeSettledResult(
  rawVal: unknown,
  isSqlNull: boolean,
  isDefined: boolean,
): unknown {
  if (!isDefined) {
    return null;
  }
  if (isSqlNull) {
    return undefined;
  }
  return rawVal;
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === "string" || typeof value === "number") {
    return new Date(value);
  }
  throw new Error(`Expected timestamp value, got ${String(value)}`);
}

function toDateOrNull(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return toDate(value);
}

function pickProjected<TRow extends object>(
  fullRow: TRow,
  fields?: Readonly<Record<string, true | undefined>>,
): Partial<TRow> {
  if (!fields) {
    return fullRow;
  }
  const out: Record<string, unknown> = {};
  for (const [k, enabled] of Object.entries(fields)) {
    if (enabled === true && k in fullRow) {
      out[k] = (fullRow as Record<string, unknown>)[k];
    }
  }
  return out as Partial<TRow>;
}

function needsField(
  fields: Readonly<Record<string, true | undefined>> | undefined,
  key: string,
): boolean {
  return !fields || fields[key] === true;
}

// =============================================================================
// COLUMN MAPS FOR `natalia/search` SQL COMPILATION
// =============================================================================

const TOPIC_RECORD_COLUMNS: TableColumnMap = {
  record: { kind: "jsonb", sqlExpr: "r.record" },
  metadata: { kind: "jsonb", sqlExpr: "r.metadata" },
};

const WORKFLOW_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", sqlExpr: "r.id", scalarType: "text" },
  definitionName: {
    kind: "scalar",
    sqlExpr: "r.definition_name",
    scalarType: "text",
  },
  idempotencyKey: {
    kind: "scalar",
    sqlExpr: "r.idempotency_key",
    scalarType: "text",
  },
  status: { kind: "scalar", sqlExpr: "r.status", scalarType: "text" },
  args: { kind: "jsonb", sqlExpr: "r.args" },
  result: { kind: "jsonb", sqlExpr: "r.result" },
  metadata: { kind: "jsonb", sqlExpr: "r.metadata" },
  error: { kind: "jsonb", sqlExpr: "r.error" },
  attached: { kind: "scalar", sqlExpr: "r.attached", scalarType: "boolean" },
  isCompensation: {
    kind: "scalar",
    sqlExpr: "r.is_compensation",
    scalarType: "boolean",
  },
  compensationStepName: {
    kind: "scalar",
    sqlExpr: "r.compensation_step_name",
    scalarType: "text",
  },
  createdAt: {
    kind: "scalar",
    sqlExpr: "r.created_at",
    scalarType: "timestamptz",
  },
  startedAt: {
    kind: "scalar",
    sqlExpr: "r.started_at",
    scalarType: "timestamptz",
  },
  completedAt: {
    kind: "scalar",
    sqlExpr: "r.completed_at",
    scalarType: "timestamptz",
  },
  failedAt: {
    kind: "scalar",
    sqlExpr: "r.failed_at",
    scalarType: "timestamptz",
  },
  terminatedAt: {
    kind: "scalar",
    sqlExpr: "r.terminated_at",
    scalarType: "timestamptz",
  },
  scheduledAt: {
    kind: "scalar",
    sqlExpr: "r.scheduled_at",
    scalarType: "timestamptz",
  },
  deadlineAt: {
    kind: "scalar",
    sqlExpr: "r.deadline_at",
    scalarType: "timestamptz",
  },
};

const COMP_BLOCK_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", sqlExpr: "r.id", scalarType: "text" },
  definitionName: {
    kind: "scalar",
    sqlExpr: "r.step_name",
    scalarType: "text",
  },
  status: { kind: "scalar", sqlExpr: "r.status", scalarType: "text" },
  args: { kind: "jsonb", sqlExpr: "r.args" },
  result: { kind: "jsonb", sqlExpr: "r.result" },
  info: { kind: "jsonb", sqlExpr: "r.info" },
  createdAt: {
    kind: "scalar",
    sqlExpr: "r.created_at",
    scalarType: "timestamptz",
  },
  startedAt: {
    kind: "scalar",
    sqlExpr: "r.started_at",
    scalarType: "timestamptz",
  },
  completedAt: {
    kind: "scalar",
    sqlExpr: "r.completed_at",
    scalarType: "timestamptz",
  },
  haltedAt: {
    kind: "scalar",
    sqlExpr: "r.halted_at",
    scalarType: "timestamptz",
  },
  skippedAt: {
    kind: "scalar",
    sqlExpr: "r.skipped_at",
    scalarType: "timestamptz",
  },
};

const HALT_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", sqlExpr: "r.id", scalarType: "int" },
  workflowId: { kind: "scalar", sqlExpr: "r.workflow_id", scalarType: "text" },
  afterStepId: {
    kind: "scalar",
    sqlExpr: "r.after_step_id",
    scalarType: "int",
  },
  status: { kind: "scalar", sqlExpr: "r.status", scalarType: "text" },
  errorType: { kind: "scalar", sqlExpr: "r.error_type", scalarType: "text" },
  errorMessage: {
    kind: "scalar",
    sqlExpr: "r.error_message",
    scalarType: "text",
  },
  errorStacktrace: {
    kind: "scalar",
    sqlExpr: "r.error_stacktrace",
    scalarType: "text",
  },
  errorDetails: { kind: "jsonb", sqlExpr: "r.error_details" },
  createdAt: {
    kind: "scalar",
    sqlExpr: "r.created_at",
    scalarType: "timestamptz",
  },
  updatedAt: {
    kind: "scalar",
    sqlExpr: "r.updated_at",
    scalarType: "timestamptz",
  },
};

const REQUEST_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", sqlExpr: "r.id", scalarType: "text" },
  requestName: {
    kind: "scalar",
    sqlExpr: "r.request_name",
    scalarType: "text",
  },
  status: { kind: "scalar", sqlExpr: "r.status", scalarType: "text" },
  priority: { kind: "scalar", sqlExpr: "r.priority", scalarType: "int" },
  payload: { kind: "jsonb", sqlExpr: "r.payload" },
  response: { kind: "jsonb", sqlExpr: "r.response" },
  cancelledReason: {
    kind: "scalar",
    sqlExpr: "r.cancelled_reason",
    scalarType: "text",
  },
  createdAt: {
    kind: "scalar",
    sqlExpr: "r.created_at",
    scalarType: "timestamptz",
  },
  claimedAt: {
    kind: "scalar",
    sqlExpr: "r.claimed_at",
    scalarType: "timestamptz",
  },
  resolvedAt: {
    kind: "scalar",
    sqlExpr: "r.resolved_at",
    scalarType: "timestamptz",
  },
  manualAt: {
    kind: "scalar",
    sqlExpr: "r.manual_at",
    scalarType: "timestamptz",
  },
  cancelledAt: {
    kind: "scalar",
    sqlExpr: "r.cancelled_at",
    scalarType: "timestamptz",
  },
  deadlineAt: {
    kind: "scalar",
    sqlExpr: "r.deadline_at",
    scalarType: "timestamptz",
  },
};

const REQUEST_COMP_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", sqlExpr: "r.id", scalarType: "text" },
  requestName: {
    kind: "scalar",
    sqlExpr: "r.request_name",
    scalarType: "text",
  },
  status: { kind: "scalar", sqlExpr: "r.status", scalarType: "text" },
  payload: { kind: "jsonb", sqlExpr: "r.payload" },
  result: { kind: "jsonb", sqlExpr: "r.result" },
  createdAt: {
    kind: "scalar",
    sqlExpr: "r.created_at",
    scalarType: "timestamptz",
  },
  startedAt: {
    kind: "scalar",
    sqlExpr: "r.started_at",
    scalarType: "timestamptz",
  },
  completedAt: {
    kind: "scalar",
    sqlExpr: "r.completed_at",
    scalarType: "timestamptz",
  },
  manualAt: {
    kind: "scalar",
    sqlExpr: "r.manual_at",
    scalarType: "timestamptz",
  },
  skippedAt: {
    kind: "scalar",
    sqlExpr: "r.skipped_at",
    scalarType: "timestamptz",
  },
};

const REQUEST_ATTEMPT_COLUMNS: TableColumnMap = {
  attemptNumber: {
    kind: "scalar",
    sqlExpr: "r.attempt_number",
    scalarType: "int",
  },
  manual: { kind: "scalar", sqlExpr: "r.manual", scalarType: "boolean" },
  code: { kind: "scalar", sqlExpr: "r.code", scalarType: "text" },
  message: { kind: "scalar", sqlExpr: "r.message", scalarType: "text" },
  type: { kind: "scalar", sqlExpr: "r.error_type", scalarType: "text" },
  details: { kind: "jsonb", sqlExpr: "r.details" },
};

const DEAD_LETTER_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", sqlExpr: "r.id", scalarType: "text" },
  queueName: { kind: "scalar", sqlExpr: "r.queue_name", scalarType: "text" },
  payload: { kind: "jsonb", sqlExpr: "r.payload" },
  reason: { kind: "scalar", sqlExpr: "r.reason", scalarType: "text" },
  priority: { kind: "scalar", sqlExpr: "r.priority", scalarType: "int" },
  attemptCount: {
    kind: "scalar",
    sqlExpr: "r.attempt_count",
    scalarType: "int",
  },
  deadLetteredAt: {
    kind: "scalar",
    sqlExpr: "r.dead_lettered_at",
    scalarType: "timestamptz",
  },
  createdAt: {
    kind: "scalar",
    sqlExpr: "r.created_at",
    scalarType: "timestamptz",
  },
};

const QUEUE_ATTEMPT_COLUMNS: TableColumnMap = {
  attemptNumber: {
    kind: "scalar",
    sqlExpr: "r.attempt_number",
    scalarType: "int",
  },
  deadLetter: {
    kind: "scalar",
    sqlExpr: "r.dead_letter",
    scalarType: "boolean",
  },
  code: { kind: "scalar", sqlExpr: "r.code", scalarType: "text" },
  message: { kind: "scalar", sqlExpr: "r.message", scalarType: "text" },
  type: { kind: "scalar", sqlExpr: "r.error_type", scalarType: "text" },
  details: { kind: "jsonb", sqlExpr: "r.details" },
};

const TOPIC_CONSUMER_COLUMNS: TableColumnMap = {
  topicName: { kind: "scalar", sqlExpr: "r.topic_name", scalarType: "text" },
  name: { kind: "scalar", sqlExpr: "r.name", scalarType: "text" },
  status: { kind: "scalar", sqlExpr: "r.status", scalarType: "text" },
  lastId: { kind: "scalar", sqlExpr: "r.last_id", scalarType: "bigint" },
  lastError: { kind: "jsonb", sqlExpr: "r.last_error" },
  updatedAt: {
    kind: "scalar",
    sqlExpr: "r.updated_at",
    scalarType: "timestamptz",
  },
};

const TOPIC_ATTEMPT_COLUMNS: TableColumnMap = {
  attemptNumber: {
    kind: "scalar",
    sqlExpr: "r.attempt_number",
    scalarType: "int",
  },
  startedAt: {
    kind: "scalar",
    sqlExpr: "r.started_at",
    scalarType: "timestamptz",
  },
  failedAt: {
    kind: "scalar",
    sqlExpr: "r.failed_at",
    scalarType: "timestamptz",
  },
  message: { kind: "scalar", sqlExpr: "r.error_message", scalarType: "text" },
  type: { kind: "scalar", sqlExpr: "r.error_type", scalarType: "text" },
  details: { kind: "jsonb", sqlExpr: "r.error_details" },
};

const SCHEDULE_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", sqlExpr: "r.id", scalarType: "text" },
  scheduleName: {
    kind: "scalar",
    sqlExpr: "r.schedule_name",
    scalarType: "text",
  },
  idempotencyKey: {
    kind: "scalar",
    sqlExpr: "r.idempotency_key",
    scalarType: "text",
  },
  status: { kind: "scalar", sqlExpr: "r.status", scalarType: "text" },
  params: { kind: "jsonb", sqlExpr: "r.params" },
  metadata: { kind: "jsonb", sqlExpr: "r.metadata" },
  expression: { kind: "scalar", sqlExpr: "r.expression", scalarType: "text" },
  timezone: { kind: "scalar", sqlExpr: "r.timezone", scalarType: "text" },
  lastTickAt: {
    kind: "scalar",
    sqlExpr: "r.last_tick_at",
    scalarType: "timestamptz",
  },
  nextTickAt: {
    kind: "scalar",
    sqlExpr: "r.next_tick_at",
    scalarType: "timestamptz",
  },
  createdAt: {
    kind: "scalar",
    sqlExpr: "r.created_at",
    scalarType: "timestamptz",
  },
  deletedAt: {
    kind: "scalar",
    sqlExpr: "r.deleted_at",
    scalarType: "timestamptz",
  },
};

const WORKFLOW_LIVE_STATUSES = new Set(["pending", "running", "halted"]);
const WORKFLOW_ARCHIVE_STATUSES = new Set([
  "completed",
  "failed",
  "terminated",
]);

const COMP_LIVE_STATUSES = new Set(["pending", "running", "halted"]);
const COMP_ARCHIVE_STATUSES = new Set(["completed", "skipped"]);

const REQ_LIVE_STATUSES = new Set(["pending", "claimed", "manual"]);
const REQ_ARCHIVE_STATUSES = new Set(["resolved", "cancelled"]);

const REQ_COMP_LIVE_STATUSES = new Set(["pending", "running", "manual"]);
const REQ_COMP_ARCHIVE_STATUSES = new Set(["completed", "skipped"]);

const SCHED_LIVE_STATUSES = new Set(["active", "paused"]);
const SCHED_ARCHIVE_STATUSES = new Set(["deleted"]);

// =============================================================================
// POSTGRES STORAGE BACKEND IMPLEMENTATION
// =============================================================================

export class PostgresStorageBackend<TRaw> implements StorageBackend<TRaw> {
  private readonly transport: SqlTransport<TRaw>;
  private readonly schemaName: string;
  private readonly engineChannel: string;
  private readonly naming: TableNaming;

  constructor(
    transport: SqlTransport<TRaw>,
    schemaName: string,
    tableNames: TableNameOverrides = {},
  ) {
    this.transport = transport;
    this.schemaName = schemaName;
    this.naming = new TableNaming(tableNames);
    const schemaHash = createHash("sha256")
      .update(schemaName)
      .digest("hex")
      .slice(0, 8);
    this.engineChannel = `nt_eng_${schemaHash}`;
  }

  private wfSettlementChannel(definitionName: string): string {
    const schemaHash = createHash("sha256")
      .update(this.schemaName)
      .digest("hex")
      .slice(0, 6);
    return `nt_${schemaHash}_${this.naming.workflowTableNames(definitionName).base}`;
  }

  private wfWatchChannel(definitionName: string): string {
    const schemaHash = createHash("sha256")
      .update(this.schemaName)
      .digest("hex")
      .slice(0, 6);
    return `ntw_${schemaHash}_${this.naming.workflowTableNames(definitionName).base}`;
  }

  private wfChannelNotifyChannel(definitionName: string): string {
    const schemaHash = createHash("sha256")
      .update(this.schemaName)
      .digest("hex")
      .slice(0, 6);
    return `ntc_${schemaHash}_${this.naming.workflowTableNames(definitionName).base}`;
  }

  private reqChannel(
    prefix: "ntr" | "ntrs" | "ntra" | "ntrc" | "ntrcs" | "ntrca",
    requestName: string,
  ): string {
    const schemaHash = createHash("sha256")
      .update(this.schemaName)
      .digest("hex")
      .slice(0, 6);
    return `${prefix}_${schemaHash}_${this.naming.requestTableNames(requestName).base}`;
  }

  private queueChannel(queueName: string): string {
    const schemaHash = createHash("sha256")
      .update(this.schemaName)
      .digest("hex")
      .slice(0, 6);
    return `ntq_${schemaHash}_${this.naming.queueTableNames(queueName).base}`;
  }

  private topicChannel(topicName: string): string {
    const schemaHash = createHash("sha256")
      .update(this.schemaName)
      .digest("hex")
      .slice(0, 6);
    return `ntt_${schemaHash}_${this.naming.topicTableNames(topicName).base}`;
  }

  private scheduleChannel(scheduleName: string): string {
    const schemaHash = createHash("sha256")
      .update(this.schemaName)
      .digest("hex")
      .slice(0, 6);
    return `nts_${schemaHash}_${this.naming.scheduleTableNames(scheduleName).base}`;
  }

  private q(tableName: string): string {
    return `${quotePgIdentifier(this.schemaName)}.${quotePgIdentifier(tableName)}`;
  }

  private execFor(raw?: TRaw): SqlExecutor {
    return raw !== undefined
      ? this.transport.executorFromRaw(raw)
      : this.transport;
  }

  async ensureSchema(catalog: StorageSchemaCatalog, raw?: TRaw): Promise<void> {
    this.naming.validateCatalog(catalog);
    await ensurePostgresCatalogSchema(
      this.execFor(raw),
      this.schemaName,
      this.naming,
      catalog,
    );
  }

  async runGarbageCollection(
    catalog: StorageSchemaCatalog,
    batchSize = 1000,
  ): Promise<number> {
    return sweepPostgresExpiredRows(
      this.transport,
      this.schemaName,
      this.naming,
      catalog,
      batchSize,
    );
  }

  async close(): Promise<void> {
    await this.transport.close();
  }

  // ---------------------------------------------------------------------------
  // ROOT WORKFLOWS
  // ---------------------------------------------------------------------------

  private buildRootWorkflowUnionSql(
    definitionName: string,
    branch: "live_only" | "archive_only" | "both",
    params: SqlParamCollector,
  ): string {
    const t = this.naming.workflowTableNames(definitionName);
    const defParam = params.add(definitionName);

    const liveBranch = `
      SELECT
        id,
        ${defParam}::text AS definition_name,
        idempotency_key,
        status,
        args,
        (args IS NULL) AS args_is_null,
        NULL::jsonb AS result,
        TRUE AS result_is_null,
        FALSE AS result_defined,
        metadata,
        (metadata IS NULL) AS metadata_is_null,
        NULL::jsonb AS error,
        FALSE AS attached,
        FALSE AS is_compensation,
        NULL::text AS compensation_step_name,
        created_at,
        started_at,
        NULL::timestamptz AS completed_at,
        NULL::timestamptz AS failed_at,
        NULL::timestamptz AS terminated_at,
        scheduled_at,
        deadline_at
      FROM ${this.q(t.live)}
    `;

    const archiveBranch = `
      SELECT
        id,
        ${defParam}::text AS definition_name,
        idempotency_key,
        status,
        args,
        (args IS NULL) AS args_is_null,
        result,
        (result IS NULL) AS result_is_null,
        result_defined,
        metadata,
        (metadata IS NULL) AS metadata_is_null,
        error,
        FALSE AS attached,
        FALSE AS is_compensation,
        NULL::text AS compensation_step_name,
        created_at,
        started_at,
        completed_at,
        failed_at,
        terminated_at,
        scheduled_at,
        deadline_at
      FROM ${this.q(t.archive)}
    `;

    if (branch === "live_only") return liveBranch;
    if (branch === "archive_only") return archiveBranch;
    return `${liveBranch} UNION ALL ${archiveBranch}`;
  }

  private buildWorkflowOuterSelectCols(
    fields?: Readonly<Record<string, true | undefined>>,
  ): string {
    const cols: string[] = ["r.id", "r.idempotency_key"];
    if (needsField(fields, "definitionName")) cols.push("r.definition_name");
    if (needsField(fields, "status")) cols.push("r.status");
    if (needsField(fields, "args")) cols.push("r.args", "r.args_is_null");
    if (needsField(fields, "result")) {
      cols.push("r.result", "r.result_is_null", "r.result_defined");
    }
    if (needsField(fields, "metadata")) {
      cols.push("r.metadata", "r.metadata_is_null");
    }
    if (needsField(fields, "error")) cols.push("r.error");
    if (needsField(fields, "attached")) cols.push("r.attached");
    if (needsField(fields, "isCompensation")) cols.push("r.is_compensation");
    if (needsField(fields, "compensationStepName")) {
      cols.push("r.compensation_step_name");
    }
    if (needsField(fields, "createdAt")) cols.push("r.created_at");
    if (needsField(fields, "startedAt")) cols.push("r.started_at");
    if (needsField(fields, "completedAt")) cols.push("r.completed_at");
    if (needsField(fields, "failedAt")) cols.push("r.failed_at");
    if (needsField(fields, "terminatedAt")) cols.push("r.terminated_at");
    if (needsField(fields, "scheduledAt")) cols.push("r.scheduled_at");
    if (needsField(fields, "deadlineAt")) cols.push("r.deadline_at");
    return cols.join(", ");
  }

  private mapWorkflowRow(
    rawRow: Record<string, unknown>,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Partial<WorkflowRow> {
    const full: Record<string, unknown> = {};
    if (needsField(fields, "id")) full.id = rawRow.id as WorkflowId;
    if (needsField(fields, "definitionName")) {
      full.definitionName = rawRow.definition_name as string;
    }
    if (needsField(fields, "idempotencyKey")) {
      full.idempotencyKey = (rawRow.idempotency_key as string | null) ?? null;
    }
    if (needsField(fields, "status")) {
      full.status = rawRow.status as WorkflowStatus;
    }
    if (needsField(fields, "args")) {
      full.args = decodeJsonbValue(rawRow.args, Boolean(rawRow.args_is_null));
    }
    if (needsField(fields, "result")) {
      full.result = decodeSettledResult(
        rawRow.result,
        Boolean(rawRow.result_is_null),
        Boolean(rawRow.result_defined),
      );
    }
    if (needsField(fields, "metadata")) {
      full.metadata = decodeJsonbValue(
        rawRow.metadata,
        Boolean(rawRow.metadata_is_null),
      );
    }
    if (needsField(fields, "error")) {
      const rawErr = rawRow.error as Record<string, unknown> | null;
      full.error = rawErr
        ? {
            type: (rawErr.type as string | null) ?? null,
            message: (rawErr.message as string | null) ?? null,
            details: rawErr.details as WorkflowErrorEnvelope["details"],
          }
        : null;
    }
    if (needsField(fields, "attached")) {
      full.attached = Boolean(rawRow.attached);
    }
    if (needsField(fields, "isCompensation")) {
      full.isCompensation = Boolean(rawRow.is_compensation);
    }
    if (needsField(fields, "compensationStepName")) {
      full.compensationStepName =
        (rawRow.compensation_step_name as string | null) ?? null;
    }
    if (needsField(fields, "createdAt")) {
      full.createdAt = toDate(rawRow.created_at);
    }
    if (needsField(fields, "startedAt")) {
      full.startedAt = toDateOrNull(rawRow.started_at);
    }
    if (needsField(fields, "completedAt")) {
      full.completedAt = toDateOrNull(rawRow.completed_at);
    }
    if (needsField(fields, "failedAt")) {
      full.failedAt = toDateOrNull(rawRow.failed_at);
    }
    if (needsField(fields, "terminatedAt")) {
      full.terminatedAt = toDateOrNull(rawRow.terminated_at);
    }
    if (needsField(fields, "scheduledAt")) {
      full.scheduledAt = toDateOrNull(rawRow.scheduled_at);
    }
    if (needsField(fields, "deadlineAt")) {
      full.deadlineAt = toDateOrNull(rawRow.deadline_at);
    }
    return pickProjected(full as unknown as WorkflowRow, fields);
  }

  private async startWorkflowWithExecutor(
    exec: SqlExecutor,
    input: WorkflowStartRecordInput,
  ): Promise<WorkflowStartRecordResult> {
    const t = this.naming.workflowTableNames(input.definitionName);

    await exec.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
      [`wf:${input.definitionName}:${input.idempotencyKey}`],
    );

    const existingLive = await exec.query<{ id: string }>(
      `SELECT id FROM ${this.q(t.live)} WHERE idempotency_key = $1 LIMIT 1`,
      [input.idempotencyKey],
    );
    if (existingLive.rows[0]) {
      return {
        id: existingLive.rows[0].id as WorkflowId,
        idempotencyKey: input.idempotencyKey,
        created: false,
      };
    }

    const existingArchive = await exec.query<{ id: string }>(
      `SELECT id FROM ${this.q(t.archive)} WHERE idempotency_key = $1 ORDER BY finished_at DESC LIMIT 1`,
      [input.idempotencyKey],
    );
    if (existingArchive.rows[0]) {
      return {
        id: existingArchive.rows[0].id as WorkflowId,
        idempotencyKey: input.idempotencyKey,
        created: false,
      };
    }

    const id = randomUUID() as WorkflowId;
    const initialStatus: WorkflowStatus = "pending";
    const wakeAt = input.scheduledAt ?? new Date();

    await exec.query(
      `INSERT INTO ${this.q(t.live)} (
        id, idempotency_key, status, wake_at, seed, args, metadata, scheduled_at, deadline_at
      ) VALUES (
        $1, $2, $3, $4::timestamptz, $5, $6::jsonb, $7::jsonb, $8::timestamptz, $9::timestamptz
      )`,
      [
        id,
        input.idempotencyKey,
        initialStatus,
        wakeAt.toISOString(),
        input.seed,
        encodeJsonbParam(input.args),
        encodeJsonbParam(input.metadata),
        input.scheduledAt ? input.scheduledAt.toISOString() : null,
        input.deadlineAt ? input.deadlineAt.toISOString() : null,
      ],
    );

    await exec.query("SELECT pg_notify($1::text, $2::text)", [
      this.engineChannel,
      `start:${input.definitionName}:${id}`,
    ]);

    return {
      id,
      idempotencyKey: input.idempotencyKey,
      created: true,
    };
  }

  async startWorkflow(
    raw: TRaw,
    input: WorkflowStartRecordInput,
  ): Promise<WorkflowStartRecordResult> {
    return this.startWorkflowWithExecutor(this.execFor(raw), input);
  }

  async fetchWorkflowRowByKey(
    raw: TRaw,
    definitionName: string,
    idempotencyKey: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<WorkflowRow> | undefined> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const unionSql = this.buildRootWorkflowUnionSql(
      definitionName,
      "both",
      params,
    );
    const keyP = params.add(idempotencyKey);
    const selectCols = this.buildWorkflowOuterSelectCols(fields);

    const res = await exec.query(
      `SELECT ${selectCols}
       FROM (${unionSql}) AS r
       WHERE r.idempotency_key = ${keyP}
       ORDER BY r.created_at DESC
       LIMIT 1`,
      params.params,
    );
    if (!res.rows[0]) return undefined;
    return this.mapWorkflowRow(res.rows[0], fields);
  }

  async fetchWorkflowRowById(
    raw: TRaw,
    definitionName: string,
    workflowId: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<WorkflowRow> | undefined> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const unionSql = this.buildRootWorkflowUnionSql(
      definitionName,
      "both",
      params,
    );
    const idP = params.add(workflowId);
    const selectCols = this.buildWorkflowOuterSelectCols(fields);

    const res = await exec.query(
      `SELECT ${selectCols}
       FROM (${unionSql}) AS r
       WHERE r.id = ${idP}
       LIMIT 1`,
      params.params,
    );
    if (!res.rows[0]) return undefined;
    return this.mapWorkflowRow(res.rows[0], fields);
  }

  async findWorkflows(
    raw: TRaw,
    definitionName: string,
    query: BackendQuerySpec,
  ): Promise<
    readonly {
      readonly id: WorkflowId;
      readonly idempotencyKey: string;
      readonly row: Partial<WorkflowRow>;
    }[]
  > {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      query.where,
      WORKFLOW_LIVE_STATUSES,
      WORKFLOW_ARCHIVE_STATUSES,
    );
    const unionSql = this.buildRootWorkflowUnionSql(
      definitionName,
      branch,
      params,
    );
    const whereSql = compilePredicateToSql(
      query.where,
      WORKFLOW_COLUMNS,
      params,
    );
    const orderSql = compileSortToSql(
      query.sort,
      WORKFLOW_COLUMNS,
      params,
      "r.created_at DESC, r.id ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";
    const selectCols = query.fields
      ? this.buildWorkflowOuterSelectCols(query.fields)
      : "r.id, r.idempotency_key";

    const res = await exec.query(
      `SELECT ${selectCols}
       FROM (${unionSql}) AS r
       WHERE ${whereSql}
       ${orderSql}
       ${limitSql}`,
      params.params,
    );

    return res.rows.map((r) => ({
      id: r.id as WorkflowId,
      idempotencyKey: r.idempotency_key as string,
      row: query.fields ? this.mapWorkflowRow(r, query.fields) : {},
    }));
  }

  async countWorkflows(
    raw: TRaw,
    definitionName: string,
    where?: Predicate | true,
  ): Promise<number> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      where,
      WORKFLOW_LIVE_STATUSES,
      WORKFLOW_ARCHIVE_STATUSES,
    );
    const unionSql = this.buildRootWorkflowUnionSql(
      definitionName,
      branch,
      params,
    );
    const whereSql = compilePredicateToSql(where, WORKFLOW_COLUMNS, params);

    const res = await exec.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt FROM (${unionSql}) AS r WHERE ${whereSql}`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  // ---------------------------------------------------------------------------
  // ATTACHED CHILD WORKFLOWS
  // ---------------------------------------------------------------------------

  private async resolveWorkflowId(
    exec: SqlExecutor,
    definitionName: string,
    ref: { readonly workflowId?: string; readonly idempotencyKey?: string },
  ): Promise<string | null> {
    if (ref.workflowId) return ref.workflowId;
    if (!ref.idempotencyKey) return null;
    const t = this.naming.workflowTableNames(definitionName);
    const live = await exec.query<{ id: string }>(
      `SELECT id FROM ${this.q(t.live)} WHERE idempotency_key = $1 LIMIT 1`,
      [ref.idempotencyKey],
    );
    if (live.rows[0]) return live.rows[0].id;
    const arch = await exec.query<{ id: string }>(
      `SELECT id FROM ${this.q(t.archive)} WHERE idempotency_key = $1 ORDER BY finished_at DESC LIMIT 1`,
      [ref.idempotencyKey],
    );
    return arch.rows[0]?.id ?? null;
  }

  private buildChildWorkflowUnionSql(
    parentDefinitionName: string,
    branch: "live_only" | "archive_only" | "both",
  ): string {
    const t = this.naming.workflowTableNames(parentDefinitionName);
    const selectList = `
      id,
      parent_id,
      parent_is_comp,
      child_slot,
      definition_name,
      NULL::text AS idempotency_key,
      status,
      args,
      (args IS NULL) AS args_is_null,
      result,
      (result IS NULL) AS result_is_null,
      result_defined,
      metadata,
      (metadata IS NULL) AS metadata_is_null,
      error,
      TRUE AS attached,
      FALSE AS is_compensation,
      NULL::text AS compensation_step_name,
      created_at,
      started_at,
      completed_at,
      failed_at,
      terminated_at,
      scheduled_at,
      deadline_at
    `;
    const liveSql = `SELECT ${selectList} FROM ${this.q(t.childrenLive)}`;
    const archiveSql = `SELECT ${selectList} FROM ${this.q(t.childrenArchive)}`;
    if (branch === "live_only") return liveSql;
    if (branch === "archive_only") return archiveSql;
    return `${liveSql} UNION ALL ${archiveSql}`;
  }

  async fetchChildWorkflowRow(
    raw: TRaw,
    parentDefinitionName: string,
    parentId: string,
    parentIsComp: boolean,
    childSlot: string,
    childId: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<WorkflowRow> | undefined> {
    const exec = this.execFor(raw);
    const unionSql = this.buildChildWorkflowUnionSql(
      parentDefinitionName,
      "both",
    );
    const selectCols = this.buildWorkflowOuterSelectCols(fields);
    const res = await exec.query(
      `SELECT ${selectCols}
       FROM (${unionSql}) AS r
       WHERE r.parent_id = $1 AND r.parent_is_comp = $2 AND r.child_slot = $3 AND r.id = $4
       LIMIT 1`,
      [parentId, parentIsComp, childSlot, childId],
    );
    if (!res.rows[0]) return undefined;
    return this.mapWorkflowRow(res.rows[0], fields);
  }

  async findChildWorkflows(
    raw: TRaw,
    parentDefinitionName: string,
    parentId: string,
    parentIsComp: boolean,
    childSlot: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: string; readonly row: Partial<WorkflowRow> }[]> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      query.where,
      WORKFLOW_LIVE_STATUSES,
      WORKFLOW_ARCHIVE_STATUSES,
    );
    const unionSql = this.buildChildWorkflowUnionSql(
      parentDefinitionName,
      branch,
    );
    const pParent = params.add(parentId);
    const pIsComp = params.add(parentIsComp);
    const pSlot = params.add(childSlot);
    const predSql = compilePredicateToSql(
      query.where,
      WORKFLOW_COLUMNS,
      params,
    );
    const orderSql = compileSortToSql(
      query.sort,
      WORKFLOW_COLUMNS,
      params,
      "r.created_at ASC, r.id ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";
    const selectCols = query.fields
      ? this.buildWorkflowOuterSelectCols(query.fields)
      : "r.id, r.idempotency_key";

    const res = await exec.query(
      `SELECT ${selectCols}
       FROM (${unionSql}) AS r
       WHERE r.parent_id = ${pParent}
         AND r.parent_is_comp = ${pIsComp}::boolean
         AND r.child_slot = ${pSlot}
         AND (${predSql})
       ${orderSql}
       ${limitSql}`,
      params.params,
    );

    return res.rows.map((r) => ({
      id: r.id as string,
      row: query.fields ? this.mapWorkflowRow(r, query.fields) : {},
    }));
  }

  async countChildWorkflows(
    raw: TRaw,
    parentDefinitionName: string,
    parentId: string,
    parentIsComp: boolean,
    childSlot: string,
    where?: Predicate | true,
  ): Promise<number> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      where,
      WORKFLOW_LIVE_STATUSES,
      WORKFLOW_ARCHIVE_STATUSES,
    );
    const unionSql = this.buildChildWorkflowUnionSql(
      parentDefinitionName,
      branch,
    );
    const pParent = params.add(parentId);
    const pIsComp = params.add(parentIsComp);
    const pSlot = params.add(childSlot);
    const predSql = compilePredicateToSql(where, WORKFLOW_COLUMNS, params);

    const res = await exec.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM (${unionSql}) AS r
       WHERE r.parent_id = ${pParent}
         AND r.parent_is_comp = ${pIsComp}::boolean
         AND r.child_slot = ${pSlot}
         AND (${predSql})`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  // ---------------------------------------------------------------------------
  // EXTERNAL WORKFLOW LINEAGE
  // ---------------------------------------------------------------------------

  async findExternalLineageWorkflows(
    raw: TRaw,
    callerDefinitionName: string,
    callerWorkflowKey: {
      readonly id?: string;
      readonly idempotencyKey?: string;
    },
    slot: string,
    targetDefinitionName: string,
    query: BackendQuerySpec,
  ): Promise<
    readonly {
      readonly id: WorkflowId;
      readonly idempotencyKey: string;
      readonly row: Partial<WorkflowRow>;
    }[]
  > {
    const exec = this.execFor(raw);
    const callerId = await this.resolveWorkflowId(exec, callerDefinitionName, {
      workflowId: callerWorkflowKey.id,
      idempotencyKey: callerWorkflowKey.idempotencyKey,
    });
    if (!callerId) return [];

    const callerTables = this.naming.workflowTableNames(callerDefinitionName);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      query.where,
      WORKFLOW_LIVE_STATUSES,
      WORKFLOW_ARCHIVE_STATUSES,
    );
    const targetUnion = this.buildRootWorkflowUnionSql(
      targetDefinitionName,
      branch,
      params,
    );
    const pCallerId = params.add(callerId);
    const pSlot = params.add(slot);
    const predSql = compilePredicateToSql(
      query.where,
      WORKFLOW_COLUMNS,
      params,
    );
    const orderSql = compileSortToSql(
      query.sort,
      WORKFLOW_COLUMNS,
      params,
      "r.created_at DESC, r.id ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";
    const selectCols = query.fields
      ? this.buildWorkflowOuterSelectCols(query.fields)
      : "r.id, r.idempotency_key";

    const linksUnion = `
      SELECT DISTINCT target_workflow_id FROM (
        SELECT target_workflow_id FROM ${this.q(callerTables.linksLive)} WHERE workflow_id = ${pCallerId} AND slot = ${pSlot}
        UNION ALL
        SELECT target_workflow_id FROM ${this.q(callerTables.linksArchive)} WHERE workflow_id = ${pCallerId} AND slot = ${pSlot}
      ) AS lnk
    `;

    const res = await exec.query(
      `SELECT ${selectCols}
       FROM (${targetUnion}) AS r
       INNER JOIN (${linksUnion}) AS l ON l.target_workflow_id = r.id
       WHERE ${predSql}
       ${orderSql}
       ${limitSql}`,
      params.params,
    );

    return res.rows.map((r) => ({
      id: r.id as WorkflowId,
      idempotencyKey: r.idempotency_key as string,
      row: query.fields ? this.mapWorkflowRow(r, query.fields) : {},
    }));
  }

  async countExternalLineageWorkflows(
    raw: TRaw,
    callerDefinitionName: string,
    callerWorkflowKey: {
      readonly id?: string;
      readonly idempotencyKey?: string;
    },
    slot: string,
    targetDefinitionName: string,
    where?: Predicate | true,
  ): Promise<number> {
    const exec = this.execFor(raw);
    const callerId = await this.resolveWorkflowId(exec, callerDefinitionName, {
      workflowId: callerWorkflowKey.id,
      idempotencyKey: callerWorkflowKey.idempotencyKey,
    });
    if (!callerId) return 0;

    const callerTables = this.naming.workflowTableNames(callerDefinitionName);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      where,
      WORKFLOW_LIVE_STATUSES,
      WORKFLOW_ARCHIVE_STATUSES,
    );
    const targetUnion = this.buildRootWorkflowUnionSql(
      targetDefinitionName,
      branch,
      params,
    );
    const pCallerId = params.add(callerId);
    const pSlot = params.add(slot);
    const predSql = compilePredicateToSql(where, WORKFLOW_COLUMNS, params);

    const linksUnion = `
      SELECT DISTINCT target_workflow_id FROM (
        SELECT target_workflow_id FROM ${this.q(callerTables.linksLive)} WHERE workflow_id = ${pCallerId} AND slot = ${pSlot}
        UNION ALL
        SELECT target_workflow_id FROM ${this.q(callerTables.linksArchive)} WHERE workflow_id = ${pCallerId} AND slot = ${pSlot}
      ) AS lnk
    `;

    const res = await exec.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM (${targetUnion}) AS r
       INNER JOIN (${linksUnion}) AS l ON l.target_workflow_id = r.id
       WHERE ${predSql}`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  // ---------------------------------------------------------------------------
  // HALTS
  // ---------------------------------------------------------------------------

  private mapHaltRow(
    rawRow: Record<string, unknown>,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Partial<HaltRecord> {
    const full: HaltRecord = {
      id: Number(rawRow.id),
      workflowId: rawRow.workflow_id as string,
      afterStepId:
        rawRow.after_step_id === null || rawRow.after_step_id === undefined
          ? null
          : Number(rawRow.after_step_id),
      status: rawRow.status as HaltStatus,
      errorType: (rawRow.error_type as string | null) ?? null,
      errorMessage: (rawRow.error_message as string | null) ?? null,
      errorStacktrace: (rawRow.error_stacktrace as string | null) ?? null,
      errorDetails: decodeJsonbValue(
        rawRow.error_details,
        Boolean(rawRow.details_is_null),
      ) as HaltRecord["errorDetails"],
      createdAt: toDate(rawRow.created_at),
      updatedAt: toDate(rawRow.updated_at),
    };
    return pickProjected(full, fields);
  }

  private buildHaltUnionSql(workflowDefinitionName: string): string {
    const t = this.naming.workflowTableNames(workflowDefinitionName);
    const cols = `id, workflow_id, comp_id, after_step_id, status, error_type, error_message, error_stacktrace, error_details, (error_details IS NULL) AS details_is_null, created_at, updated_at`;
    return `SELECT ${cols} FROM ${this.q(t.haltsLive)} UNION ALL SELECT ${cols} FROM ${this.q(t.haltsArchive)}`;
  }

  async fetchHaltRow(
    raw: TRaw,
    workflowDefinitionName: string,
    owner: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
      readonly compId?: string;
    },
    haltId: number,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<HaltRecord> | undefined> {
    const exec = this.execFor(raw);
    const unionSql = this.buildHaltUnionSql(workflowDefinitionName);
    if (owner.compId) {
      const res = await exec.query(
        `SELECT * FROM (${unionSql}) AS r WHERE r.comp_id = $1 AND r.id = $2::int LIMIT 1`,
        [owner.compId, haltId],
      );
      return res.rows[0] ? this.mapHaltRow(res.rows[0], fields) : undefined;
    }
    const wfId = await this.resolveWorkflowId(exec, workflowDefinitionName, owner);
    if (!wfId) return undefined;
    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r WHERE r.workflow_id = $1 AND r.comp_id IS NULL AND r.id = $2::int LIMIT 1`,
      [wfId, haltId],
    );
    return res.rows[0] ? this.mapHaltRow(res.rows[0], fields) : undefined;
  }

  async findHalts(
    raw: TRaw,
    workflowDefinitionName: string,
    owner: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
      readonly compId?: string;
    },
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: number; readonly row: Partial<HaltRecord> }[]> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const unionSql = this.buildHaltUnionSql(workflowDefinitionName);

    let ownerClause: string;
    if (owner.compId) {
      ownerClause = `r.comp_id = ${params.add(owner.compId)}`;
    } else {
      const wfId = await this.resolveWorkflowId(
        exec,
        workflowDefinitionName,
        owner,
      );
      if (!wfId) return [];
      ownerClause = `r.workflow_id = ${params.add(wfId)} AND r.comp_id IS NULL`;
    }

    const predSql = compilePredicateToSql(query.where, HALT_COLUMNS, params);
    const orderSql = compileSortToSql(
      query.sort,
      HALT_COLUMNS,
      params,
      "r.id ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";

    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r
       WHERE ${ownerClause} AND (${predSql})
       ${orderSql}
       ${limitSql}`,
      params.params,
    );
    return res.rows.map((r) => ({
      id: Number(r.id),
      row: query.fields ? this.mapHaltRow(r, query.fields) : {},
    }));
  }

  async countHalts(
    raw: TRaw,
    workflowDefinitionName: string,
    owner: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
      readonly compId?: string;
    },
    where?: Predicate | true,
  ): Promise<number> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const unionSql = this.buildHaltUnionSql(workflowDefinitionName);

    let ownerClause: string;
    if (owner.compId) {
      ownerClause = `r.comp_id = ${params.add(owner.compId)}`;
    } else {
      const wfId = await this.resolveWorkflowId(
        exec,
        workflowDefinitionName,
        owner,
      );
      if (!wfId) return 0;
      ownerClause = `r.workflow_id = ${params.add(wfId)} AND r.comp_id IS NULL`;
    }

    const predSql = compilePredicateToSql(where, HALT_COLUMNS, params);
    const res = await exec.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM (${unionSql}) AS r WHERE ${ownerClause} AND (${predSql})`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  // ---------------------------------------------------------------------------
  // STEP COMPENSATION BLOCKS
  // ---------------------------------------------------------------------------

  private buildStepCompUnionSql(
    workflowDefinitionNames: readonly string[],
    branch: "live_only" | "archive_only" | "both",
    params: SqlParamCollector,
  ): string {
    const branches: string[] = [];
    for (const wfName of workflowDefinitionNames) {
      const t = this.naming.workflowTableNames(wfName);
      const pWf = params.add(wfName);
      const cols = `id, ${pWf}::text AS wf_def_name, workflow_id, step_name, status, args, (args IS NULL) AS args_is_null, result, (result IS NULL) AS result_is_null, result_defined, info, created_at, started_at, completed_at, halted_at, skipped_at`;
      if (branch !== "archive_only") {
        branches.push(`SELECT ${cols} FROM ${this.q(t.compLive)}`);
      }
      if (branch !== "live_only") {
        branches.push(`SELECT ${cols} FROM ${this.q(t.compArchive)}`);
      }
    }
    return branches.join(" UNION ALL ");
  }

  private mapCompBlockRow(
    rawRow: Record<string, unknown>,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Partial<CompensationBlockRow<unknown>> {
    const full: CompensationBlockRow<unknown> = {
      id: rawRow.id as CompensationId<unknown>,
      definitionName: rawRow.step_name as string,
      status: rawRow.status as CompensationBlockStatus,
      args: decodeJsonbValue(rawRow.args, Boolean(rawRow.args_is_null)),
      result: decodeSettledResult(
        rawRow.result,
        Boolean(rawRow.result_is_null),
        Boolean(rawRow.result_defined),
      ),
      info:
        (rawRow.info as CompensationBlockRow<unknown>["info"] | null) ?? null,
      createdAt: toDate(rawRow.created_at),
      startedAt: toDateOrNull(rawRow.started_at),
      completedAt: toDateOrNull(rawRow.completed_at),
      haltedAt: toDateOrNull(rawRow.halted_at),
      skippedAt: toDateOrNull(rawRow.skipped_at),
    };
    return pickProjected(full, fields);
  }

  async fetchStepCompensationRow(
    raw: TRaw,
    workflowDefinitionNames: readonly string[],
    stepName: string,
    compId: string,
    parentFilter?: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
    },
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<
    | {
        readonly workflowDefinitionName: string;
        readonly row: Partial<CompensationBlockRow<unknown>>;
      }
    | undefined
  > {
    if (workflowDefinitionNames.length === 0) return undefined;
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const unionSql = this.buildStepCompUnionSql(
      workflowDefinitionNames,
      "both",
      params,
    );
    const pStep = params.add(stepName);
    const pId = params.add(compId);

    let wfClause = "";
    if (parentFilter && workflowDefinitionNames.length === 1) {
      const wfId = await this.resolveWorkflowId(
        exec,
        workflowDefinitionNames[0]!,
        parentFilter,
      );
      if (!wfId) return undefined;
      wfClause = `AND r.workflow_id = ${params.add(wfId)}`;
    }

    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r WHERE r.step_name = ${pStep} AND r.id = ${pId} ${wfClause} LIMIT 1`,
      params.params,
    );
    if (!res.rows[0]) return undefined;
    return {
      workflowDefinitionName: res.rows[0].wf_def_name as string,
      row: this.mapCompBlockRow(res.rows[0], fields),
    };
  }

  async findStepCompensations(
    raw: TRaw,
    workflowDefinitionNames: readonly string[],
    stepName: string,
    query: BackendQuerySpec,
    parentFilter?: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
    },
  ): Promise<
    readonly {
      readonly id: string;
      readonly workflowDefinitionName: string;
      readonly row: Partial<CompensationBlockRow<unknown>>;
    }[]
  > {
    if (workflowDefinitionNames.length === 0) return [];
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      query.where,
      COMP_LIVE_STATUSES,
      COMP_ARCHIVE_STATUSES,
    );
    const unionSql = this.buildStepCompUnionSql(
      workflowDefinitionNames,
      branch,
      params,
    );
    const pStep = params.add(stepName);

    let wfClause = "";
    if (parentFilter && workflowDefinitionNames.length === 1) {
      const wfId = await this.resolveWorkflowId(
        exec,
        workflowDefinitionNames[0]!,
        parentFilter,
      );
      if (!wfId) return [];
      wfClause = `AND r.workflow_id = ${params.add(wfId)}`;
    }

    const predSql = compilePredicateToSql(
      query.where,
      COMP_BLOCK_COLUMNS,
      params,
    );
    const orderSql = compileSortToSql(
      query.sort,
      COMP_BLOCK_COLUMNS,
      params,
      "r.created_at DESC, r.id ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";

    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r
       WHERE r.step_name = ${pStep} ${wfClause} AND (${predSql})
       ${orderSql}
       ${limitSql}`,
      params.params,
    );

    return res.rows.map((r) => ({
      id: r.id as string,
      workflowDefinitionName: r.wf_def_name as string,
      row: query.fields ? this.mapCompBlockRow(r, query.fields) : {},
    }));
  }

  async countStepCompensations(
    raw: TRaw,
    workflowDefinitionNames: readonly string[],
    stepName: string,
    where?: Predicate | true,
    parentFilter?: {
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
    },
  ): Promise<number> {
    if (workflowDefinitionNames.length === 0) return 0;
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      where,
      COMP_LIVE_STATUSES,
      COMP_ARCHIVE_STATUSES,
    );
    const unionSql = this.buildStepCompUnionSql(
      workflowDefinitionNames,
      branch,
      params,
    );
    const pStep = params.add(stepName);

    let wfClause = "";
    if (parentFilter && workflowDefinitionNames.length === 1) {
      const wfId = await this.resolveWorkflowId(
        exec,
        workflowDefinitionNames[0]!,
        parentFilter,
      );
      if (!wfId) return 0;
      wfClause = `AND r.workflow_id = ${params.add(wfId)}`;
    }

    const predSql = compilePredicateToSql(where, COMP_BLOCK_COLUMNS, params);
    const res = await exec.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM (${unionSql}) AS r WHERE r.step_name = ${pStep} ${wfClause} AND (${predSql})`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  // ---------------------------------------------------------------------------
  // REQUESTS & REQUEST COMPENSATIONS & ATTEMPTS
  // ---------------------------------------------------------------------------

  private buildRequestUnionSql(
    requestName: string,
    branch: "live_only" | "archive_only" | "both",
    params: SqlParamCollector,
  ): string {
    const t = this.naming.requestTableNames(requestName);
    const pReq = params.add(requestName);
    const cols = `id, ${pReq}::text AS request_name, workflow_id, workflow_definition, status, priority, payload, (payload IS NULL) AS payload_is_null, response, (response IS NULL) AS response_is_null, response_defined, cancelled_reason, created_at, claimed_at, resolved_at, manual_at, cancelled_at, deadline_at`;
    const liveSql = `SELECT ${cols} FROM ${this.q(t.live)}`;
    const archSql = `SELECT ${cols} FROM ${this.q(t.archive)}`;
    if (branch === "live_only") return liveSql;
    if (branch === "archive_only") return archSql;
    return `${liveSql} UNION ALL ${archSql}`;
  }

  private mapRequestRow(
    rawRow: Record<string, unknown>,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Partial<RequestRow> {
    const full: RequestRow = {
      id: rawRow.id as RequestId,
      requestName: rawRow.request_name as string,
      status: rawRow.status as RequestStatus,
      priority: Number(rawRow.priority),
      payload: decodeJsonbValue(
        rawRow.payload,
        Boolean(rawRow.payload_is_null),
      ),
      response: decodeSettledResult(
        rawRow.response,
        Boolean(rawRow.response_is_null),
        Boolean(rawRow.response_defined),
      ),
      cancelledReason:
        (rawRow.cancelled_reason as RequestCancellationReason | null) ?? null,
      createdAt: toDate(rawRow.created_at),
      claimedAt: toDateOrNull(rawRow.claimed_at),
      resolvedAt: toDateOrNull(rawRow.resolved_at),
      manualAt: toDateOrNull(rawRow.manual_at),
      cancelledAt: toDateOrNull(rawRow.cancelled_at),
      deadlineAt: toDateOrNull(rawRow.deadline_at),
    };
    return pickProjected(full, fields);
  }

  async fetchRequestRow(
    raw: TRaw,
    requestName: string,
    requestId: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<RequestRow> | undefined> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const unionSql = this.buildRequestUnionSql(requestName, "both", params);
    const pId = params.add(requestId);
    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r WHERE r.id = ${pId} LIMIT 1`,
      params.params,
    );
    return res.rows[0] ? this.mapRequestRow(res.rows[0], fields) : undefined;
  }

  async findRequests(
    raw: TRaw,
    requestName: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: string; readonly row: Partial<RequestRow> }[]> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      query.where,
      REQ_LIVE_STATUSES,
      REQ_ARCHIVE_STATUSES,
    );
    const unionSql = this.buildRequestUnionSql(requestName, branch, params);
    const predSql = compilePredicateToSql(query.where, REQUEST_COLUMNS, params);
    const orderSql = compileSortToSql(
      query.sort,
      REQUEST_COLUMNS,
      params,
      "r.priority DESC, r.created_at ASC, r.id ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";

    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r WHERE ${predSql} ${orderSql} ${limitSql}`,
      params.params,
    );
    return res.rows.map((r) => ({
      id: r.id as string,
      row: query.fields ? this.mapRequestRow(r, query.fields) : {},
    }));
  }

  async countRequests(
    raw: TRaw,
    requestName: string,
    where?: Predicate | true,
  ): Promise<number> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      where,
      REQ_LIVE_STATUSES,
      REQ_ARCHIVE_STATUSES,
    );
    const unionSql = this.buildRequestUnionSql(requestName, branch, params);
    const predSql = compilePredicateToSql(where, REQUEST_COLUMNS, params);
    const res = await exec.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM (${unionSql}) AS r WHERE ${predSql}`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  private buildRequestCompUnionSql(
    requestName: string,
    branch: "live_only" | "archive_only" | "both",
    params: SqlParamCollector,
  ): string {
    const t = this.naming.requestTableNames(requestName);
    const pReq = params.add(requestName);
    const cols = `id, request_id, ${pReq}::text AS request_name, workflow_id, workflow_definition, status, payload, (payload IS NULL) AS payload_is_null, result, (result IS NULL) AS result_is_null, result_defined, created_at, started_at, completed_at, manual_at, skipped_at`;
    const liveSql = `SELECT ${cols} FROM ${this.q(t.compLive)}`;
    const archSql = `SELECT ${cols} FROM ${this.q(t.compArchive)}`;
    if (branch === "live_only") return liveSql;
    if (branch === "archive_only") return archSql;
    return `${liveSql} UNION ALL ${archSql}`;
  }

  private mapRequestCompRow(
    rawRow: Record<string, unknown>,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Partial<RequestCompensationRow> {
    const full: RequestCompensationRow = {
      id: rawRow.id as RequestCompensationInstanceId,
      requestName: rawRow.request_name as string,
      status: rawRow.status as RequestCompensationStatus,
      payload: decodeJsonbValue(
        rawRow.payload,
        Boolean(rawRow.payload_is_null),
      ),
      result: decodeSettledResult(
        rawRow.result,
        Boolean(rawRow.result_is_null),
        Boolean(rawRow.result_defined),
      ),
      createdAt: toDate(rawRow.created_at),
      startedAt: toDateOrNull(rawRow.started_at),
      completedAt: toDateOrNull(rawRow.completed_at),
      manualAt: toDateOrNull(rawRow.manual_at),
      skippedAt: toDateOrNull(rawRow.skipped_at),
    };
    return pickProjected(full, fields);
  }

  async fetchRequestCompensationRow(
    raw: TRaw,
    requestName: string,
    lookup: { readonly compId?: string; readonly requestId?: string },
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<
    { readonly id: string; readonly row: Partial<RequestCompensationRow> } | undefined
  > {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const unionSql = this.buildRequestCompUnionSql(requestName, "both", params);
    const clause = lookup.compId
      ? `r.id = ${params.add(lookup.compId)}`
      : `r.request_id = ${params.add(lookup.requestId ?? "")}`;
    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r WHERE ${clause} LIMIT 1`,
      params.params,
    );
    if (!res.rows[0]) return undefined;
    return {
      id: res.rows[0].id as string,
      row: this.mapRequestCompRow(res.rows[0], fields),
    };
  }

  async findRequestCompensations(
    raw: TRaw,
    requestName: string,
    query: BackendQuerySpec,
    parentFilter?: {
      readonly workflowDefinitionName: string;
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
    },
  ): Promise<
    readonly { readonly id: string; readonly row: Partial<RequestCompensationRow> }[]
  > {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      query.where,
      REQ_COMP_LIVE_STATUSES,
      REQ_COMP_ARCHIVE_STATUSES,
    );
    const unionSql = this.buildRequestCompUnionSql(requestName, branch, params);

    let wfClause = "";
    if (parentFilter) {
      const wfId = await this.resolveWorkflowId(
        exec,
        parentFilter.workflowDefinitionName,
        parentFilter,
      );
      if (!wfId) return [];
      wfClause = `r.workflow_id = ${params.add(wfId)} AND `;
    }

    const predSql = compilePredicateToSql(
      query.where,
      REQUEST_COMP_COLUMNS,
      params,
    );
    const orderSql = compileSortToSql(
      query.sort,
      REQUEST_COMP_COLUMNS,
      params,
      "r.created_at DESC, r.id ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";

    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r WHERE ${wfClause}(${predSql}) ${orderSql} ${limitSql}`,
      params.params,
    );
    return res.rows.map((r) => ({
      id: r.id as string,
      row: query.fields ? this.mapRequestCompRow(r, query.fields) : {},
    }));
  }

  async countRequestCompensations(
    raw: TRaw,
    requestName: string,
    where?: Predicate | true,
    parentFilter?: {
      readonly workflowDefinitionName: string;
      readonly workflowId?: string;
      readonly idempotencyKey?: string;
    },
  ): Promise<number> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      where,
      REQ_COMP_LIVE_STATUSES,
      REQ_COMP_ARCHIVE_STATUSES,
    );
    const unionSql = this.buildRequestCompUnionSql(requestName, branch, params);

    let wfClause = "";
    if (parentFilter) {
      const wfId = await this.resolveWorkflowId(
        exec,
        parentFilter.workflowDefinitionName,
        parentFilter,
      );
      if (!wfId) return 0;
      wfClause = `r.workflow_id = ${params.add(wfId)} AND `;
    }

    const predSql = compilePredicateToSql(where, REQUEST_COMP_COLUMNS, params);
    const res = await exec.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM (${unionSql}) AS r WHERE ${wfClause}(${predSql})`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  private mapRequestAttemptRow(
    rawRow: Record<string, unknown>,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Partial<RequestHandlerAttempt> {
    const code = (rawRow.code as string | null) ?? null;
    const full =
      code === null
        ? {
            attemptNumber: Number(rawRow.attempt_number),
            manual: Boolean(rawRow.manual),
            code: null,
            message: (rawRow.message as string | null) ?? null,
            type: (rawRow.error_type as string | null) ?? null,
            details: { status: "unspecified" as const },
          }
        : {
            attemptNumber: Number(rawRow.attempt_number),
            manual: Boolean(rawRow.manual),
            code,
            message: (rawRow.message as string) ?? "",
            details: decodeJsonbValue(
              rawRow.details,
              Boolean(rawRow.details_is_null),
            ),
          };
    return pickProjected(full as RequestHandlerAttempt, fields);
  }

  private buildRequestAttemptsUnionSql(
    requestName: string,
    owner: {
      readonly requestId?: string;
      readonly compId?: string;
      readonly compByRequestId?: string;
    },
    params: SqlParamCollector,
  ): { readonly unionSql: string; readonly ownerWhere: string } {
    const t = this.naming.requestTableNames(requestName);
    if (owner.requestId !== undefined) {
      const cols = `request_id, attempt_number, manual, code, message, error_type, details, (details IS NULL) AS details_is_null`;
      const pReq = params.add(owner.requestId);
      return {
        unionSql: `SELECT ${cols} FROM ${this.q(t.attemptsLive)} UNION ALL SELECT ${cols} FROM ${this.q(t.attemptsArchive)}`,
        ownerWhere: `r.request_id = ${pReq}`,
      };
    }
    const cols = `comp_id, request_id, attempt_number, manual, code, message, error_type, details, (details IS NULL) AS details_is_null`;
    const unionSql = `SELECT ${cols} FROM ${this.q(t.compAttemptsLive)} UNION ALL SELECT ${cols} FROM ${this.q(t.compAttemptsArchive)}`;
    if (owner.compId !== undefined) {
      return {
        unionSql,
        ownerWhere: `r.comp_id = ${params.add(owner.compId)}`,
      };
    }
    return {
      unionSql,
      ownerWhere: `r.request_id = ${params.add(owner.compByRequestId ?? "")}`,
    };
  }

  async fetchRequestAttemptRow(
    raw: TRaw,
    requestName: string,
    owner: {
      readonly requestId?: string;
      readonly compId?: string;
      readonly compByRequestId?: string;
    },
    attemptNumber: number,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<RequestHandlerAttempt> | undefined> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const { unionSql, ownerWhere } = this.buildRequestAttemptsUnionSql(
      requestName,
      owner,
      params,
    );
    const pNum = params.add(attemptNumber);
    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r WHERE ${ownerWhere} AND r.attempt_number = ${pNum}::int LIMIT 1`,
      params.params,
    );
    return res.rows[0]
      ? this.mapRequestAttemptRow(res.rows[0], fields)
      : undefined;
  }

  async findRequestAttempts(
    raw: TRaw,
    requestName: string,
    owner: {
      readonly requestId?: string;
      readonly compId?: string;
      readonly compByRequestId?: string;
    },
    query: BackendQuerySpec,
  ): Promise<
    readonly { readonly id: number; readonly row: Partial<RequestHandlerAttempt> }[]
  > {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const { unionSql, ownerWhere } = this.buildRequestAttemptsUnionSql(
      requestName,
      owner,
      params,
    );
    const predSql = compilePredicateToSql(
      query.where,
      REQUEST_ATTEMPT_COLUMNS,
      params,
    );
    const orderSql = compileSortToSql(
      query.sort,
      REQUEST_ATTEMPT_COLUMNS,
      params,
      "r.attempt_number ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";
    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r WHERE ${ownerWhere} AND (${predSql}) ${orderSql} ${limitSql}`,
      params.params,
    );
    return res.rows.map((r) => ({
      id: Number(r.attempt_number),
      row: query.fields ? this.mapRequestAttemptRow(r, query.fields) : {},
    }));
  }

  async countRequestAttempts(
    raw: TRaw,
    requestName: string,
    owner: {
      readonly requestId?: string;
      readonly compId?: string;
      readonly compByRequestId?: string;
    },
    where?: Predicate | true,
  ): Promise<number> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const { unionSql, ownerWhere } = this.buildRequestAttemptsUnionSql(
      requestName,
      owner,
      params,
    );
    const predSql = compilePredicateToSql(
      where,
      REQUEST_ATTEMPT_COLUMNS,
      params,
    );
    const res = await exec.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM (${unionSql}) AS r WHERE ${ownerWhere} AND (${predSql})`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  // ---------------------------------------------------------------------------
  // QUEUE DEAD LETTERS & QUEUE ATTEMPTS
  // ---------------------------------------------------------------------------

  private mapDeadLetterRow(
    rawRow: Record<string, unknown>,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Partial<DeadLetterRow> {
    const full: DeadLetterRow = {
      id: rawRow.id as DeadLetterId,
      queueName: rawRow.queue_name as string,
      payload: decodeJsonbValue(
        rawRow.payload,
        Boolean(rawRow.payload_is_null),
      ),
      reason: rawRow.reason as DeadLetterReason,
      priority: Number(rawRow.priority),
      attemptCount: Number(rawRow.attempt_count),
      deadLetteredAt: toDate(rawRow.dead_lettered_at),
      createdAt: toDate(rawRow.created_at),
    };
    return pickProjected(full, fields);
  }

  async fetchDeadLetterRow(
    raw: TRaw,
    queueName: string,
    deadLetterId: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<DeadLetterRow> | undefined> {
    const exec = this.execFor(raw);
    const t = this.naming.queueTableNames(queueName);
    const res = await exec.query(
      `SELECT id, $1::text AS queue_name, payload, (payload IS NULL) AS payload_is_null, reason, priority, attempt_count, dead_lettered_at, created_at
       FROM ${this.q(t.deadLetters)}
       WHERE id = $2
       LIMIT 1`,
      [queueName, deadLetterId],
    );
    return res.rows[0] ? this.mapDeadLetterRow(res.rows[0], fields) : undefined;
  }

  async findDeadLetters(
    raw: TRaw,
    queueName: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: string; readonly row: Partial<DeadLetterRow> }[]> {
    const exec = this.execFor(raw);
    const t = this.naming.queueTableNames(queueName);
    const params = new SqlParamCollector();
    const pQueue = params.add(queueName);
    const baseSql = `SELECT id, ${pQueue}::text AS queue_name, payload, (payload IS NULL) AS payload_is_null, reason, priority, attempt_count, dead_lettered_at, created_at FROM ${this.q(t.deadLetters)}`;
    const predSql = compilePredicateToSql(
      query.where,
      DEAD_LETTER_COLUMNS,
      params,
    );
    const orderSql = compileSortToSql(
      query.sort,
      DEAD_LETTER_COLUMNS,
      params,
      "r.dead_lettered_at DESC, r.id ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";

    const res = await exec.query(
      `SELECT * FROM (${baseSql}) AS r WHERE ${predSql} ${orderSql} ${limitSql}`,
      params.params,
    );
    return res.rows.map((r) => ({
      id: r.id as string,
      row: query.fields ? this.mapDeadLetterRow(r, query.fields) : {},
    }));
  }

  async countDeadLetters(
    raw: TRaw,
    queueName: string,
    where?: Predicate | true,
  ): Promise<number> {
    const exec = this.execFor(raw);
    const t = this.naming.queueTableNames(queueName);
    const params = new SqlParamCollector();
    const pQueue = params.add(queueName);
    const baseSql = `SELECT id, ${pQueue}::text AS queue_name, payload, reason, priority, attempt_count, dead_lettered_at, created_at FROM ${this.q(t.deadLetters)}`;
    const predSql = compilePredicateToSql(where, DEAD_LETTER_COLUMNS, params);
    const res = await exec.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM (${baseSql}) AS r WHERE ${predSql}`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  private mapQueueAttemptRow(
    rawRow: Record<string, unknown>,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Partial<QueueHandlerAttempt> {
    const code = (rawRow.code as string | null) ?? null;
    const full =
      code === null
        ? {
            attemptNumber: Number(rawRow.attempt_number),
            deadLetter: Boolean(rawRow.dead_letter),
            code: null,
            message: (rawRow.message as string | null) ?? null,
            type: (rawRow.error_type as string | null) ?? null,
            details: { status: "unspecified" as const },
          }
        : {
            attemptNumber: Number(rawRow.attempt_number),
            deadLetter: Boolean(rawRow.dead_letter),
            code,
            message: (rawRow.message as string) ?? "",
            details: decodeJsonbValue(
              rawRow.details,
              Boolean(rawRow.details_is_null),
            ),
          };
    return pickProjected(full as QueueHandlerAttempt, fields);
  }

  private buildQueueAttemptsUnionSql(queueName: string): string {
    const t = this.naming.queueTableNames(queueName);
    const cols = `message_id, attempt_number, dead_letter, code, message, error_type, details, (details IS NULL) AS details_is_null`;
    return `SELECT ${cols} FROM ${this.q(t.attemptsLive)} UNION ALL SELECT ${cols} FROM ${this.q(t.attemptsArchive)}`;
  }

  async fetchQueueAttemptRow(
    raw: TRaw,
    queueName: string,
    messageId: string,
    attemptNumber: number,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<QueueHandlerAttempt> | undefined> {
    const exec = this.execFor(raw);
    const unionSql = this.buildQueueAttemptsUnionSql(queueName);
    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r WHERE r.message_id = $1 AND r.attempt_number = $2::int LIMIT 1`,
      [messageId, attemptNumber],
    );
    return res.rows[0]
      ? this.mapQueueAttemptRow(res.rows[0], fields)
      : undefined;
  }

  async findQueueAttempts(
    raw: TRaw,
    queueName: string,
    messageId: string,
    query: BackendQuerySpec,
  ): Promise<
    readonly { readonly id: number; readonly row: Partial<QueueHandlerAttempt> }[]
  > {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const unionSql = this.buildQueueAttemptsUnionSql(queueName);
    const pMsg = params.add(messageId);
    const predSql = compilePredicateToSql(
      query.where,
      QUEUE_ATTEMPT_COLUMNS,
      params,
    );
    const orderSql = compileSortToSql(
      query.sort,
      QUEUE_ATTEMPT_COLUMNS,
      params,
      "r.attempt_number ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";
    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r WHERE r.message_id = ${pMsg} AND (${predSql}) ${orderSql} ${limitSql}`,
      params.params,
    );
    return res.rows.map((r) => ({
      id: Number(r.attempt_number),
      row: query.fields ? this.mapQueueAttemptRow(r, query.fields) : {},
    }));
  }

  async countQueueAttempts(
    raw: TRaw,
    queueName: string,
    messageId: string,
    where?: Predicate | true,
  ): Promise<number> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const unionSql = this.buildQueueAttemptsUnionSql(queueName);
    const pMsg = params.add(messageId);
    const predSql = compilePredicateToSql(where, QUEUE_ATTEMPT_COLUMNS, params);
    const res = await exec.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM (${unionSql}) AS r WHERE r.message_id = ${pMsg} AND (${predSql})`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  // ---------------------------------------------------------------------------
  // TOPIC CONSUMERS & TOPIC ATTEMPTS
  // ---------------------------------------------------------------------------

  private mapTopicConsumerRow(
    rawRow: Record<string, unknown>,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Partial<TopicConsumerRow> {
    const full: TopicConsumerRow = {
      topicName: rawRow.topic_name as string,
      name: rawRow.name as string,
      status: rawRow.status as TopicConsumerStatus,
      lastId: Number(rawRow.last_id ?? 0),
      lastError: (rawRow.last_error as WorkflowErrorEnvelope | null) ?? null,
      updatedAt: toDate(rawRow.updated_at),
    };
    return pickProjected(full, fields);
  }

  async fetchTopicConsumerRow(
    raw: TRaw,
    topicName: string,
    consumerName: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<TopicConsumerRow> | undefined> {
    const exec = this.execFor(raw);
    const t = this.naming.topicTableNames(topicName);
    const res = await exec.query(
      `SELECT $1::text AS topic_name, name, status, last_id, last_error, updated_at
       FROM ${this.q(t.consumers)}
       WHERE name = $2
       LIMIT 1`,
      [topicName, consumerName],
    );
    return res.rows[0]
      ? this.mapTopicConsumerRow(res.rows[0], fields)
      : undefined;
  }

  async findTopicConsumers(
    raw: TRaw,
    topicName: string,
    query: BackendQuerySpec,
  ): Promise<
    readonly { readonly name: string; readonly row: Partial<TopicConsumerRow> }[]
  > {
    const exec = this.execFor(raw);
    const t = this.naming.topicTableNames(topicName);
    const params = new SqlParamCollector();
    const pTopic = params.add(topicName);
    const baseSql = `SELECT ${pTopic}::text AS topic_name, name, status, last_id, last_error, updated_at FROM ${this.q(t.consumers)}`;
    const predSql = compilePredicateToSql(
      query.where,
      TOPIC_CONSUMER_COLUMNS,
      params,
    );
    const orderSql = compileSortToSql(
      query.sort,
      TOPIC_CONSUMER_COLUMNS,
      params,
      "r.name ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";
    const res = await exec.query(
      `SELECT * FROM (${baseSql}) AS r WHERE ${predSql} ${orderSql} ${limitSql}`,
      params.params,
    );
    return res.rows.map((r) => ({
      name: r.name as string,
      row: query.fields ? this.mapTopicConsumerRow(r, query.fields) : {},
    }));
  }

  async countTopicConsumers(
    raw: TRaw,
    topicName: string,
    where?: Predicate | true,
  ): Promise<number> {
    const exec = this.execFor(raw);
    const t = this.naming.topicTableNames(topicName);
    const params = new SqlParamCollector();
    const pTopic = params.add(topicName);
    const baseSql = `SELECT ${pTopic}::text AS topic_name, name, status, last_id, last_error, updated_at FROM ${this.q(t.consumers)}`;
    const predSql = compilePredicateToSql(
      where,
      TOPIC_CONSUMER_COLUMNS,
      params,
    );
    const res = await exec.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM (${baseSql}) AS r WHERE ${predSql}`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  private mapTopicAttemptRow(
    rawRow: Record<string, unknown>,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Partial<Attempt> {
    const full: Attempt = {
      attemptNumber: Number(rawRow.attempt_number),
      startedAt: toDate(rawRow.started_at),
      failedAt: toDate(rawRow.failed_at),
      message: (rawRow.error_message as string | null) ?? null,
      type: (rawRow.error_type as string | null) ?? null,
      details: decodeJsonbValue(
        rawRow.error_details,
        Boolean(rawRow.details_is_null),
      ) as Attempt["details"],
    };
    return pickProjected(full, fields);
  }

  async fetchTopicAttemptRow(
    raw: TRaw,
    topicName: string,
    consumerName: string,
    attemptNumber: number,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<Attempt> | undefined> {
    const exec = this.execFor(raw);
    const t = this.naming.topicTableNames(topicName);
    const res = await exec.query(
      `SELECT attempt_number, started_at, failed_at, error_message, error_type, error_details, (error_details IS NULL) AS details_is_null
       FROM ${this.q(t.attempts)}
       WHERE consumer_name = $1 AND attempt_number = $2::int
       ORDER BY id DESC
       LIMIT 1`,
      [consumerName, attemptNumber],
    );
    return res.rows[0]
      ? this.mapTopicAttemptRow(res.rows[0], fields)
      : undefined;
  }

  async findTopicAttempts(
    raw: TRaw,
    topicName: string,
    consumerName: string,
    query: BackendQuerySpec,
  ): Promise<readonly { readonly id: number; readonly row: Partial<Attempt> }[]> {
    const exec = this.execFor(raw);
    const t = this.naming.topicTableNames(topicName);
    const params = new SqlParamCollector();
    const pName = params.add(consumerName);
    const baseSql = `SELECT attempt_number, started_at, failed_at, error_message, error_type, error_details, (error_details IS NULL) AS details_is_null FROM ${this.q(t.attempts)} WHERE consumer_name = ${pName}`;
    const predSql = compilePredicateToSql(
      query.where,
      TOPIC_ATTEMPT_COLUMNS,
      params,
    );
    const orderSql = compileSortToSql(
      query.sort,
      TOPIC_ATTEMPT_COLUMNS,
      params,
      "r.attempt_number ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";
    const res = await exec.query(
      `SELECT * FROM (${baseSql}) AS r WHERE ${predSql} ${orderSql} ${limitSql}`,
      params.params,
    );
    return res.rows.map((r) => ({
      id: Number(r.attempt_number),
      row: query.fields ? this.mapTopicAttemptRow(r, query.fields) : {},
    }));
  }

  async countTopicAttempts(
    raw: TRaw,
    topicName: string,
    consumerName: string,
    where?: Predicate | true,
  ): Promise<number> {
    const exec = this.execFor(raw);
    const t = this.naming.topicTableNames(topicName);
    const params = new SqlParamCollector();
    const pName = params.add(consumerName);
    const baseSql = `SELECT attempt_number, started_at, failed_at, error_message, error_type, error_details FROM ${this.q(t.attempts)} WHERE consumer_name = ${pName}`;
    const predSql = compilePredicateToSql(
      where,
      TOPIC_ATTEMPT_COLUMNS,
      params,
    );
    const res = await exec.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM (${baseSql}) AS r WHERE ${predSql}`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  // ---------------------------------------------------------------------------
  // SCHEDULES
  // ---------------------------------------------------------------------------

  private buildScheduleUnionSql(
    scheduleName: string,
    branch: "live_only" | "archive_only" | "both",
    params: SqlParamCollector,
  ): string {
    const t = this.naming.scheduleTableNames(scheduleName);
    const pSched = params.add(scheduleName);
    const liveCols = `id, ${pSched}::text AS schedule_name, idempotency_key, status, params, (params IS NULL) AS params_is_null, metadata, (metadata IS NULL) AS metadata_is_null, expression, timezone, last_tick_at, next_tick_at, created_at, NULL::timestamptz AS deleted_at`;
    const archCols = `id, ${pSched}::text AS schedule_name, idempotency_key, status, params, (params IS NULL) AS params_is_null, metadata, (metadata IS NULL) AS metadata_is_null, expression, timezone, last_tick_at, next_tick_at, created_at, deleted_at`;
    const liveSql = `SELECT ${liveCols} FROM ${this.q(t.live)}`;
    const archSql = `SELECT ${archCols} FROM ${this.q(t.archive)}`;
    if (branch === "live_only") return liveSql;
    if (branch === "archive_only") return archSql;
    return `${liveSql} UNION ALL ${archSql}`;
  }

  private mapScheduleRow(
    rawRow: Record<string, unknown>,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Partial<ScheduleRow> {
    const full: ScheduleRow = {
      id: rawRow.id as ScheduleId,
      scheduleName: rawRow.schedule_name as string,
      idempotencyKey: rawRow.idempotency_key as string,
      status: rawRow.status as ScheduleStatus,
      params: decodeJsonbValue(rawRow.params, Boolean(rawRow.params_is_null)),
      metadata: decodeJsonbValue(
        rawRow.metadata,
        Boolean(rawRow.metadata_is_null),
      ),
      expression: rawRow.expression as string,
      timezone: rawRow.timezone as string,
      lastTickAt: toDateOrNull(rawRow.last_tick_at),
      nextTickAt: toDateOrNull(rawRow.next_tick_at),
      createdAt: toDate(rawRow.created_at),
      deletedAt: toDateOrNull(rawRow.deleted_at),
    };
    return pickProjected(full, fields);
  }

  private async createScheduleWithExecutor(
    exec: SqlExecutor,
    input: ScheduleCreateRecordInput,
  ): Promise<ScheduleCreateRecordResult> {
    const t = this.naming.scheduleTableNames(input.scheduleName);

    await exec.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))",
      [`sched:${input.scheduleName}:${input.idempotencyKey}`],
    );

    const existingLive = await exec.query<{ id: string }>(
      `SELECT id FROM ${this.q(t.live)} WHERE idempotency_key = $1 LIMIT 1`,
      [input.idempotencyKey],
    );
    if (existingLive.rows[0]) {
      return {
        id: existingLive.rows[0].id,
        idempotencyKey: input.idempotencyKey,
        created: false,
      };
    }

    const existingArch = await exec.query<{ id: string }>(
      `SELECT id FROM ${this.q(t.archive)} WHERE idempotency_key = $1 ORDER BY finished_at DESC LIMIT 1`,
      [input.idempotencyKey],
    );
    if (existingArch.rows[0]) {
      return {
        id: existingArch.rows[0].id,
        idempotencyKey: input.idempotencyKey,
        created: false,
      };
    }

    const id = randomUUID();
    const resolvedNextTick =
      input.nextTickAt ??
      getNextCronTick(input.expression, input.timezone, new Date());

    await exec.query(
      `INSERT INTO ${this.q(t.live)} (
        id, idempotency_key, status, params, metadata, expression, timezone, next_tick_at
      ) VALUES (
        $1, $2, 'active', $3::jsonb, $4::jsonb, $5, $6, $7::timestamptz
      )`,
      [
        id,
        input.idempotencyKey,
        encodeJsonbParam(input.params),
        encodeJsonbParam(input.metadata),
        input.expression,
        input.timezone,
        resolvedNextTick.toISOString(),
      ],
    );

    await exec.query("SELECT pg_notify($1::text, $2::text)", [
      this.scheduleChannel(input.scheduleName),
      id,
    ]);

    return {
      id,
      idempotencyKey: input.idempotencyKey,
      created: true,
    };
  }

  async createSchedule(
    raw: TRaw,
    input: ScheduleCreateRecordInput,
  ): Promise<ScheduleCreateRecordResult> {
    return this.createScheduleWithExecutor(this.execFor(raw), input);
  }

  async fetchScheduleRowByKey(
    raw: TRaw,
    scheduleName: string,
    idempotencyKey: string,
    fields?: Readonly<Record<string, true | undefined>>,
  ): Promise<Partial<ScheduleRow> | undefined> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const unionSql = this.buildScheduleUnionSql(scheduleName, "both", params);
    const pKey = params.add(idempotencyKey);
    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r WHERE r.idempotency_key = ${pKey} ORDER BY r.created_at DESC LIMIT 1`,
      params.params,
    );
    return res.rows[0] ? this.mapScheduleRow(res.rows[0], fields) : undefined;
  }

  async findSchedules(
    raw: TRaw,
    scheduleName: string,
    query: BackendQuerySpec,
  ): Promise<
    readonly {
      readonly id: string;
      readonly idempotencyKey: string;
      readonly row: Partial<ScheduleRow>;
    }[]
  > {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      query.where,
      SCHED_LIVE_STATUSES,
      SCHED_ARCHIVE_STATUSES,
    );
    const unionSql = this.buildScheduleUnionSql(scheduleName, branch, params);
    const predSql = compilePredicateToSql(
      query.where,
      SCHEDULE_COLUMNS,
      params,
    );
    const orderSql = compileSortToSql(
      query.sort,
      SCHEDULE_COLUMNS,
      params,
      "r.created_at DESC, r.id ASC",
    );
    const limitSql =
      typeof query.limit === "number"
        ? `LIMIT ${params.add(query.limit)}::int`
        : "";
    const res = await exec.query(
      `SELECT * FROM (${unionSql}) AS r WHERE ${predSql} ${orderSql} ${limitSql}`,
      params.params,
    );
    return res.rows.map((r) => ({
      id: r.id as string,
      idempotencyKey: r.idempotency_key as string,
      row: query.fields ? this.mapScheduleRow(r, query.fields) : {},
    }));
  }

  async countSchedules(
    raw: TRaw,
    scheduleName: string,
    where?: Predicate | true,
  ): Promise<number> {
    const exec = this.execFor(raw);
    const params = new SqlParamCollector();
    const branch = selectLiveArchiveBranch(
      where,
      SCHED_LIVE_STATUSES,
      SCHED_ARCHIVE_STATUSES,
    );
    const unionSql = this.buildScheduleUnionSql(scheduleName, branch, params);
    const predSql = compilePredicateToSql(where, SCHEDULE_COLUMNS, params);
    const res = await exec.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM (${unionSql}) AS r WHERE ${predSql}`,
      params.params,
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  private async pauseScheduleWithExecutor(
    exec: SqlExecutor,
    scheduleName: string,
    idempotencyKey: string,
  ): Promise<
    | { readonly status: "paused" }
    | { readonly status: "already_terminal"; readonly current: "deleted" }
    | { readonly status: "not_found" }
  > {
    const t = this.naming.scheduleTableNames(scheduleName);
    const updated = await exec.query(
      `UPDATE ${this.q(t.live)} SET status = 'paused' WHERE idempotency_key = $1 RETURNING id`,
      [idempotencyKey],
    );
    if (updated.rowCount > 0) {
      return { status: "paused" };
    }
    const archived = await exec.query(
      `SELECT 1 FROM ${this.q(t.archive)} WHERE idempotency_key = $1 LIMIT 1`,
      [idempotencyKey],
    );
    if (archived.rowCount > 0) {
      return { status: "already_terminal", current: "deleted" };
    }
    return { status: "not_found" };
  }

  async pauseSchedule(
    raw: TRaw,
    scheduleName: string,
    idempotencyKey: string,
  ): Promise<
    | { readonly status: "paused" }
    | { readonly status: "already_terminal"; readonly current: "deleted" }
    | { readonly status: "not_found" }
  > {
    return this.pauseScheduleWithExecutor(
      this.execFor(raw),
      scheduleName,
      idempotencyKey,
    );
  }

  private async resumeScheduleWithExecutor(
    exec: SqlExecutor,
    scheduleName: string,
    idempotencyKey: string,
    nextTickAt?: Date | null,
  ): Promise<
    | { readonly status: "active" }
    | { readonly status: "already_terminal"; readonly current: "deleted" }
    | { readonly status: "not_found" }
  > {
    const t = this.naming.scheduleTableNames(scheduleName);
    const liveRes = await exec.query<{
      id: string;
      expression: string;
      timezone: string;
      next_tick_at: unknown;
    }>(
      `SELECT id, expression, timezone, next_tick_at
       FROM ${this.q(t.live)}
       WHERE idempotency_key = $1
       FOR UPDATE`,
      [idempotencyKey],
    );
    if (liveRes.rows[0]) {
      const row = liveRes.rows[0];
      const existingNext = toDateOrNull(row.next_tick_at);
      let resolvedNext: Date | null;
      if (nextTickAt !== undefined) {
        resolvedNext = nextTickAt;
      } else if (existingNext && existingNext.getTime() > Date.now()) {
        resolvedNext = existingNext;
      } else {
        resolvedNext = getNextCronTick(row.expression, row.timezone, new Date());
      }
      await exec.query(
        `UPDATE ${this.q(t.live)}
         SET status = 'active', next_tick_at = $2::timestamptz
         WHERE id = $1`,
        [row.id, resolvedNext ? resolvedNext.toISOString() : null],
      );
      await exec.query("SELECT pg_notify($1::text, $2::text)", [
        this.scheduleChannel(scheduleName),
        row.id,
      ]);
      return { status: "active" };
    }
    const archived = await exec.query(
      `SELECT 1 FROM ${this.q(t.archive)} WHERE idempotency_key = $1 LIMIT 1`,
      [idempotencyKey],
    );
    if (archived.rowCount > 0) {
      return { status: "already_terminal", current: "deleted" };
    }
    return { status: "not_found" };
  }

  async resumeSchedule(
    raw: TRaw,
    scheduleName: string,
    idempotencyKey: string,
    nextTickAt?: Date | null,
  ): Promise<
    | { readonly status: "active" }
    | { readonly status: "already_terminal"; readonly current: "deleted" }
    | { readonly status: "not_found" }
  > {
    return this.resumeScheduleWithExecutor(
      this.execFor(raw),
      scheduleName,
      idempotencyKey,
      nextTickAt,
    );
  }

  private async deleteScheduleWithExecutor(
    exec: SqlExecutor,
    scheduleName: string,
    idempotencyKey: string,
  ): Promise<
    | { readonly status: "deleted" }
    | { readonly status: "already_terminal"; readonly current: "deleted" }
    | { readonly status: "not_found" }
  > {
    const t = this.naming.scheduleTableNames(scheduleName);
    const moved = await exec.query(
      `WITH deleted AS (
         DELETE FROM ${this.q(t.live)}
         WHERE idempotency_key = $1
         RETURNING *
       )
       INSERT INTO ${this.q(t.archive)} (
         finished_at, id, idempotency_key, status, params, metadata,
         expression, timezone, tick_index, last_tick_at, next_tick_at,
         created_at, deleted_at
       )
       SELECT
         NOW(), id, idempotency_key, 'deleted', params, metadata,
         expression, timezone, tick_index, last_tick_at, NULL,
         created_at, NOW()
       FROM deleted
       RETURNING id`,
      [idempotencyKey],
    );
    if (moved.rowCount > 0) {
      return { status: "deleted" };
    }
    const archived = await exec.query(
      `SELECT 1 FROM ${this.q(t.archive)} WHERE idempotency_key = $1 LIMIT 1`,
      [idempotencyKey],
    );
    if (archived.rowCount > 0) {
      return { status: "already_terminal", current: "deleted" };
    }
    return { status: "not_found" };
  }

  async deleteSchedule(
    raw: TRaw,
    scheduleName: string,
    idempotencyKey: string,
  ): Promise<
    | { readonly status: "deleted" }
    | { readonly status: "already_terminal"; readonly current: "deleted" }
    | { readonly status: "not_found" }
  > {
    return this.deleteScheduleWithExecutor(
      this.execFor(raw),
      scheduleName,
      idempotencyKey,
    );
  }

  // ---------------------------------------------------------------------------
  // WORKFLOW RUNTIME EXECUTION, SIGNALS & WATCH NOTIFICATIONS
  // ---------------------------------------------------------------------------

  async subscribeEngineWakeup(
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(this.engineChannel, callback);
  }

  async subscribeWorkflowSettlement(
    definitionName: string,
    callback: (idempotencyKey: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(
      this.wfSettlementChannel(definitionName),
      callback,
    );
  }

  async requeueHaltedWorkflows(definitionName: string): Promise<number> {
    const t = this.naming.workflowTableNames(definitionName);
    await this.transport.query(
      `UPDATE ${this.q(t.childrenLive)}
       SET status = 'running'
       WHERE status = 'halted'`,
    );
    await this.transport.query(
      `UPDATE ${this.q(t.compLive)}
       SET status = 'running'
       WHERE status = 'halted'`,
    );
    const res = await this.transport.query(
      `UPDATE ${this.q(t.live)}
       SET status = 'running',
           wake_at = NOW(),
           lease_owner = NULL,
           lease_expires_at = NULL
       WHERE status = 'halted'
       RETURNING id`,
    );
    return res.rowCount;
  }

  private async moveLiveWorkflowChildrenToArchive(
    tx: SqlExecutor,
    definitionName: string,
    workflowId: string,
    finishedAtIso: string,
    haltDisposition: "resolved" | "abandoned",
  ): Promise<void> {
    const t = this.naming.workflowTableNames(definitionName);

    const compIdsRes = await tx.query<{ id: string }>(
      `SELECT id FROM ${this.q(t.compLive)} WHERE workflow_id = $1`,
      [workflowId],
    );
    const compIds = compIdsRes.rows.map((r) => r.id);
    const rootAndCompIds = [workflowId, ...compIds];

    const descRes = await tx.query<{ id: string }>(
      `WITH RECURSIVE descendants AS (
         SELECT id FROM ${this.q(t.childrenLive)} WHERE parent_id = ANY($1::text[])
         UNION ALL
         SELECT c.id FROM ${this.q(t.childrenLive)} c
         INNER JOIN descendants d ON c.parent_id = d.id
       )
       SELECT id FROM descendants`,
      [rootAndCompIds],
    );
    const childIds = descRes.rows.map((r) => r.id);
    const allIds = [workflowId, ...compIds, ...childIds];

    if (childIds.length > 0) {
      await tx.query(
        `WITH moved_children AS (
           DELETE FROM ${this.q(t.childrenLive)}
           WHERE id = ANY($1::text[])
           RETURNING *
         )
         INSERT INTO ${this.q(t.childrenArchive)} (
           finished_at, id, parent_id, parent_is_comp, child_slot, definition_name,
           status, seed, args, metadata, result, result_defined, error,
           termination_reason, attributes, events, patches, created_at, started_at,
           completed_at, failed_at, terminated_at, scheduled_at, deadline_at
         )
         SELECT
           $2::timestamptz,
           id,
           parent_id,
           parent_is_comp,
           child_slot,
           definition_name,
           CASE
             WHEN status IN ('completed', 'failed', 'terminated') THEN status
             ELSE 'terminated'
           END,
           seed,
           args,
           metadata,
           result,
           result_defined,
           error,
           CASE
             WHEN status IN ('completed', 'failed', 'terminated') THEN termination_reason
             ELSE 'terminated_by_parent'
           END,
           attributes,
           events,
           patches,
           created_at,
           started_at,
           completed_at,
           failed_at,
           CASE
             WHEN status IN ('completed', 'failed', 'terminated') THEN terminated_at
             ELSE $2::timestamptz
           END,
           scheduled_at,
           deadline_at
         FROM moved_children`,
        [childIds, finishedAtIso],
      );
    }

    await tx.query(
      `UPDATE ${this.q(t.haltsLive)}
       SET status = $2, updated_at = $3::timestamptz
       WHERE workflow_id = ANY($1::text[]) AND comp_id IS NULL AND status = 'pending'`,
      [allIds, haltDisposition, finishedAtIso],
    );

    await tx.query(
      `WITH moved_events AS (
         DELETE FROM ${this.q(t.eventsLive)}
         WHERE workflow_id = ANY($1::text[])
         RETURNING *
       )
       INSERT INTO ${this.q(t.eventsArchive)} (
         finished_at, workflow_id, seq, kind, slot, payload, created_at
       )
       SELECT $2::timestamptz, workflow_id, seq, kind, slot, payload, created_at
       FROM moved_events`,
      [allIds, finishedAtIso],
    );

    await tx.query(
      `WITH moved_halts AS (
         DELETE FROM ${this.q(t.haltsLive)}
         WHERE workflow_id = ANY($1::text[])
         RETURNING *
       )
       INSERT INTO ${this.q(t.haltsArchive)} (
         finished_at, id, workflow_id, comp_id, after_step_id, status,
         error_type, error_message, error_stacktrace, error_details,
         created_at, updated_at
       )
       SELECT
         $2::timestamptz, id, workflow_id, comp_id, after_step_id, status,
         error_type, error_message, error_stacktrace, error_details,
         created_at, updated_at
       FROM moved_halts`,
      [allIds, finishedAtIso],
    );

    await tx.query(
      `WITH moved_links AS (
         DELETE FROM ${this.q(t.linksLive)}
         WHERE workflow_id = ANY($1::text[])
         RETURNING *
       )
       INSERT INTO ${this.q(t.linksArchive)} (
         finished_at, workflow_id, slot, target_definition_name,
         target_idempotency_key, target_workflow_id, created_at
       )
       SELECT
         $2::timestamptz, workflow_id, slot, target_definition_name,
         target_idempotency_key, target_workflow_id, created_at
       FROM moved_links`,
      [allIds, finishedAtIso],
    );

    await tx.query(
      `WITH moved_comps AS (
         DELETE FROM ${this.q(t.compLive)}
         WHERE workflow_id = ANY($1::text[])
         RETURNING *
       )
       INSERT INTO ${this.q(t.compArchive)} (
         finished_at, id, workflow_id, step_name, status, args, result,
         result_defined, info, attributes, events, patches, created_at,
         started_at, completed_at, halted_at, skipped_at
       )
       SELECT
         $2::timestamptz, id, workflow_id, step_name, status, args, result,
         result_defined, info, attributes, events, patches, created_at,
         started_at, completed_at, halted_at, skipped_at
       FROM moved_comps`,
      [allIds, finishedAtIso],
    );

    await tx.query(
      `DELETE FROM ${this.q(t.channelsLive)} WHERE target_id = ANY($1::text[])`,
      [allIds],
    );

    const watchChannel = this.wfWatchChannel(definitionName);
    await tx.query("SELECT pg_notify($1::text, $2::text)", [
      watchChannel,
      workflowId,
    ]);
    for (const cid of childIds) {
      await tx.query("SELECT pg_notify($1::text, $2::text)", [
        watchChannel,
        cid,
      ]);
    }
  }

  private async insertWorkflowEvents(
    tx: SqlExecutor,
    eventsLiveTable: string,
    workflowId: string,
    newEvents: readonly WorkflowNewEventInput[],
  ): Promise<void> {
    if (newEvents.length === 0) return;
    const params: unknown[] = [workflowId];
    const valueTuples: string[] = [];
    for (const ev of newEvents) {
      params.push(
        ev.seq,
        ev.kind,
        ev.slot ?? null,
        encodeJsonbParam(ev.payload),
      );
      const base = params.length - 3;
      valueTuples.push(
        `($1, $${base}::int, $${base + 1}::text, $${base + 2}::text, $${base + 3}::jsonb)`,
      );
    }
    await tx.query(
      `INSERT INTO ${this.q(eventsLiveTable)} (workflow_id, seq, kind, slot, payload)
       VALUES ${valueTuples.join(", ")}`,
      params,
    );
  }

  async expireOverdueWorkflows(
    definitionName: string,
  ): Promise<readonly string[]> {
    const t = this.naming.workflowTableNames(definitionName);
    const settlementChannel = this.wfSettlementChannel(definitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const finishedAtIso = new Date().toISOString();
      const overdue = await tx.query<{
        id: string;
        idempotency_key: string;
      }>(
        `WITH expired AS (
           DELETE FROM ${this.q(t.live)}
           WHERE deadline_at IS NOT NULL
             AND deadline_at <= NOW()
             AND status IN ('pending', 'running')
           RETURNING *
         )
         INSERT INTO ${this.q(t.archive)} (
           finished_at, id, idempotency_key, status, result, result_defined,
           error, termination_reason, seed, args, metadata, attributes, events,
           patches, created_at, started_at, terminated_at, scheduled_at, deadline_at
         )
         SELECT
           $1::timestamptz, id, idempotency_key, 'terminated', NULL, FALSE,
           NULL, 'deadline_exceeded', seed, args, metadata, attributes, events,
           patches, created_at, started_at, $1::timestamptz, scheduled_at, deadline_at
         FROM expired
         RETURNING id, idempotency_key`,
        [finishedAtIso],
      );

      const expiredIds: string[] = [];
      for (const row of overdue.rows) {
        expiredIds.push(row.id);
        await this.moveLiveWorkflowChildrenToArchive(
          tx,
          definitionName,
          row.id,
          finishedAtIso,
          "abandoned",
        );
        await tx.query("SELECT pg_notify($1::text, $2::text)", [
          settlementChannel,
          row.idempotency_key,
        ]);
      }
      return expiredIds;
    });
  }

  async claimEligibleWorkflows(
    definitionName: string,
    executorId: string,
    leaseSeconds: number,
    limit: number,
  ): Promise<readonly ClaimedWorkflowSnapshot[]> {
    if (limit <= 0) return [];
    const t = this.naming.workflowTableNames(definitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const claimed = await tx.query<Record<string, unknown>>(
        `WITH candidates AS (
           SELECT id
           FROM ${this.q(t.live)}
           WHERE status IN ('pending', 'running')
             AND (wake_at IS NULL OR wake_at <= NOW())
             AND (lease_expires_at IS NULL OR lease_expires_at <= NOW())
             AND (deadline_at IS NULL OR deadline_at > NOW())
           ORDER BY COALESCE(wake_at, created_at) ASC, created_at ASC
           LIMIT $3::int
           FOR UPDATE SKIP LOCKED
         )
         UPDATE ${this.q(t.live)} AS w
         SET status = 'running',
             lease_owner = $1::text,
             lease_epoch = w.lease_epoch + 1,
             lease_expires_at = NOW() + make_interval(secs => $2::double precision),
             started_at = COALESCE(w.started_at, NOW())
         FROM candidates
         WHERE w.id = candidates.id
         RETURNING
           w.id,
           w.idempotency_key,
           w.sigterm_requested,
           w.lease_epoch,
           w.last_seq,
           w.seed,
           w.args,
           (w.args IS NULL) AS args_is_null,
           w.metadata,
           (w.metadata IS NULL) AS metadata_is_null,
           w.attributes,
           w.events,
           w.patches,
           w.created_at,
           w.started_at,
           w.scheduled_at,
           w.deadline_at`,
        [executorId, leaseSeconds, limit],
      );

      const snapshots: ClaimedWorkflowSnapshot[] = [];
      for (const row of claimed.rows) {
        const wfId = row.id as WorkflowId;
        const evRes = await tx.query<Record<string, unknown>>(
          `SELECT seq, kind, slot, payload, (payload IS NULL) AS payload_is_null, created_at
           FROM ${this.q(t.eventsLive)}
           WHERE workflow_id = $1
           ORDER BY seq ASC`,
          [wfId],
        );

        const history: WorkflowReplayEvent[] = evRes.rows.map((ev) => ({
          seq: Number(ev.seq),
          kind: ev.kind as string,
          slot: (ev.slot as string | null) ?? null,
          payload: decodeJsonbValue(
            ev.payload,
            Boolean(ev.payload_is_null),
          ),
          createdAt: toDate(ev.created_at),
        }));

        snapshots.push({
          id: wfId,
          definitionName,
          idempotencyKey: row.idempotency_key as string,
          sigtermRequested: Boolean(row.sigterm_requested),
          leaseEpoch: Number(row.lease_epoch),
          lastSeq: Number(row.last_seq),
          seed: (row.seed as string | null) ?? null,
          args: decodeJsonbValue(row.args, Boolean(row.args_is_null)),
          metadata: decodeJsonbValue(
            row.metadata,
            Boolean(row.metadata_is_null),
          ),
          attributes:
            (row.attributes as Record<string, unknown> | null) ?? {},
          events: (row.events as Record<string, boolean> | null) ?? {},
          patches: (row.patches as Record<string, boolean> | null) ?? {},
          createdAt: toDate(row.created_at),
          startedAt: toDate(row.started_at),
          scheduledAt: toDateOrNull(row.scheduled_at),
          deadlineAt: toDateOrNull(row.deadline_at),
          history,
        });
      }

      return snapshots;
    });
  }

  private hasWatchRelevantEvents(
    newEvents: readonly WorkflowNewEventInput[],
  ): boolean {
    for (const ev of newEvents) {
      if (
        ev.kind === "stream_written" ||
        ev.kind === "event_set" ||
        ev.kind === "attribute_set"
      ) {
        return true;
      }
    }
    return false;
  }

  private async executeOutboundCommands(
    tx: SqlExecutor,
    commands: readonly WorkflowOutboundCommand[] | undefined,
  ): Promise<void> {
    if (!commands || commands.length === 0) return;

    for (const cmd of commands) {
      switch (cmd.kind) {
        case "start_external": {
          const started = await this.startWorkflowWithExecutor(tx, {
            definitionName: cmd.targetDefinitionName,
            idempotencyKey: cmd.idempotencyKey,
            args: cmd.args,
            metadata: cmd.metadata,
            scheduledAt: cmd.scheduledAt,
            deadlineAt: cmd.deadlineAt,
            seed: cmd.seed,
          });
          const callerTables = this.naming.workflowTableNames(cmd.callerRootDefinitionName);
          await tx.query(
            `INSERT INTO ${this.q(callerTables.linksLive)} (
               workflow_id, slot, target_definition_name,
               target_idempotency_key, target_workflow_id
             ) VALUES ($1, $2, $3, $4, $5)`,
            [
              cmd.callerWorkflowId,
              cmd.slot,
              cmd.targetDefinitionName,
              cmd.idempotencyKey,
              started.id,
            ],
          );
          break;
        }
        case "channel_send_external": {
          await this.sendChannelMessageWithExecutor(
            tx,
            {
              kind: "workflow",
              definitionName: cmd.targetDefinitionName,
              idempotencyKey: cmd.targetIdempotencyKey,
            },
            cmd.channel,
            cmd.payload,
          );
          break;
        }
        case "channel_send_child": {
          const t = this.naming.workflowTableNames(cmd.rootDefinitionName);
          // Check if the child already reached a terminal status; otherwise enqueue
          // directly into `_channels_live` even if the child's `upsertChildWorkflow`
          // hasn't committed yet (parent-to-child sends inside `ctx.scope` may race
          // ahead of the child's initial insert!).
          const liveChild = await tx.query<{ status: string }>(
            `SELECT status FROM ${this.q(t.childrenLive)} WHERE id = $1 LIMIT 1`,
            [cmd.childId],
          );
          const liveStatus = liveChild.rows[0]?.status;
          const isTerminalLive =
            liveStatus === "completed" ||
            liveStatus === "failed" ||
            liveStatus === "terminated";
          if (!isTerminalLive) {
            const archChild = liveChild.rows[0]
              ? { rowCount: 0 }
              : await tx.query(
                  `SELECT 1 FROM ${this.q(t.childrenArchive)} WHERE id = $1 LIMIT 1`,
                  [cmd.childId],
                );
            if (archChild.rowCount === 0) {
              await tx.query(
                `INSERT INTO ${this.q(t.channelsLive)} (target_id, channel, payload)
                 VALUES ($1, $2, $3::jsonb)`,
                [cmd.childId, cmd.channel, encodeJsonbParam(cmd.payload)],
              );
              await tx.query("SELECT pg_notify($1::text, $2::text)", [
                this.wfChannelNotifyChannel(cmd.rootDefinitionName),
                cmd.childId,
              ]);
            }
          }
          break;
        }
        case "queue_enqueue": {
          const t = this.naming.queueTableNames(cmd.queueName);
          const msgId = randomUUID();
          await tx.query(
            `WITH base AS (
               SELECT
                 CASE
                   WHEN $4::timestamptz IS NOT NULL THEN $4::timestamptz
                   WHEN $3::double precision IS NOT NULL AND $3::double precision > 0
                     THEN NOW() + make_interval(secs => $3::double precision)
                   ELSE NOW()
                 END AS eligible_at
             ),
             calc AS (
               SELECT
                 eligible_at,
                 CASE
                   WHEN $6::timestamptz IS NOT NULL THEN $6::timestamptz
                   WHEN $5::double precision IS NOT NULL
                     THEN eligible_at + make_interval(secs => $5::double precision)
                   ELSE NULL
                 END AS expires_at,
                 CASE
                   WHEN $6::timestamptz IS NOT NULL
                     THEN GREATEST(0, EXTRACT(EPOCH FROM ($6::timestamptz - eligible_at)))
                   WHEN $5::double precision IS NOT NULL
                     THEN $5::double precision
                   ELSE NULL
                 END AS window_secs
               FROM base
             )
             INSERT INTO ${this.q(t.live)} (
               id, payload, priority, eligible_at, expires_at, original_window_secs
             )
             SELECT
               $1, $2::jsonb, $7::int, calc.eligible_at, calc.expires_at, calc.window_secs
             FROM calc`,
            [
              msgId,
              encodeJsonbParam(cmd.payload),
              cmd.delaySeconds,
              cmd.eligibleAt ? cmd.eligibleAt.toISOString() : null,
              cmd.ttlSeconds,
              cmd.expiresAt ? cmd.expiresAt.toISOString() : null,
              cmd.priority,
            ],
          );
          await tx.query("SELECT pg_notify($1::text, $2::text)", [
            this.queueChannel(cmd.queueName),
            msgId,
          ]);
          break;
        }
        case "topic_publish": {
          const t = this.naming.topicTableNames(cmd.topicName);
          await tx.query(
            `INSERT INTO ${this.q(t.records)} (record, metadata)
             VALUES ($1::jsonb, $2::jsonb)`,
            [encodeJsonbParam(cmd.record), encodeJsonbParam(cmd.metadata)],
          );
          await tx.query("SELECT pg_notify($1::text, 'published')", [
            this.topicChannel(cmd.topicName),
          ]);
          break;
        }
        case "schedule_create": {
          await this.createScheduleWithExecutor(tx, {
            scheduleName: cmd.scheduleName,
            idempotencyKey: cmd.idempotencyKey,
            params: cmd.params,
            metadata: cmd.metadata,
            expression: cmd.expression,
            timezone: cmd.timezone,
            nextTickAt: cmd.nextTickAt,
          });
          break;
        }
        case "schedule_pause": {
          await this.pauseScheduleWithExecutor(
            tx,
            cmd.scheduleName,
            cmd.idempotencyKey,
          );
          break;
        }
        case "schedule_resume": {
          await this.resumeScheduleWithExecutor(
            tx,
            cmd.scheduleName,
            cmd.idempotencyKey,
            cmd.nextTickAt,
          );
          break;
        }
        case "schedule_delete": {
          await this.deleteScheduleWithExecutor(
            tx,
            cmd.scheduleName,
            cmd.idempotencyKey,
          );
          break;
        }
      }
    }
  }

  async commitWorkflowBatch(input: WorkflowBatchCommitInput): Promise<boolean> {
    const t = this.naming.workflowTableNames(input.definitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const leaseExpiresIso =
        input.leaseOwner !== null && input.leaseSeconds !== null
          ? new Date(Date.now() + input.leaseSeconds * 1000).toISOString()
          : null;

      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.q(t.live)}
         SET last_seq = $3::int,
             lease_owner = $4::text,
             lease_expires_at = $5::timestamptz,
             wake_at = $6::timestamptz,
             attributes = $7::jsonb,
             events = $8::jsonb,
             patches = $9::jsonb
         WHERE id = $1 AND lease_epoch = $2::bigint AND lease_owner IS NOT NULL
         RETURNING id`,
        [
          input.workflowId,
          input.expectedLeaseEpoch,
          input.newLastSeq,
          input.leaseOwner,
          leaseExpiresIso,
          input.wakeAt ? input.wakeAt.toISOString() : null,
          JSON.stringify(input.attributes),
          JSON.stringify(input.events),
          JSON.stringify(input.patches),
        ],
      );

      if (updated.rowCount === 0) {
        return false;
      }

      await this.insertWorkflowEvents(
        tx,
        t.eventsLive,
        input.workflowId,
        input.newEvents,
      );

      await this.executeOutboundCommands(tx, input.outboundCommands);

      await tx.query(
        `UPDATE ${this.q(t.haltsLive)}
         SET status = 'resolved', updated_at = NOW()
         WHERE workflow_id = $1
           AND comp_id IS NULL
           AND status = 'pending'
           AND (after_step_id IS NULL OR after_step_id < $2::int)`,
        [input.workflowId, input.newLastSeq],
      );

      if (this.hasWatchRelevantEvents(input.newEvents)) {
        await tx.query("SELECT pg_notify($1::text, $2::text)", [
          this.wfWatchChannel(input.definitionName),
          input.workflowId,
        ]);
      }

      return true;
    });
  }

  async haltWorkflow(input: WorkflowHaltInput): Promise<boolean> {
    const t = this.naming.workflowTableNames(input.definitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.q(t.live)}
         SET status = 'halted',
             last_seq = $3::int,
             lease_owner = NULL,
             lease_expires_at = NULL,
             wake_at = NULL,
             attributes = $4::jsonb,
             events = $5::jsonb,
             patches = $6::jsonb
         WHERE id = $1 AND lease_epoch = $2::bigint AND lease_owner IS NOT NULL
         RETURNING id`,
        [
          input.workflowId,
          input.expectedLeaseEpoch,
          input.lastSeq,
          JSON.stringify(input.attributes),
          JSON.stringify(input.events),
          JSON.stringify(input.patches),
        ],
      );

      if (updated.rowCount === 0) {
        return false;
      }

      await this.insertWorkflowEvents(
        tx,
        t.eventsLive,
        input.workflowId,
        input.newEvents,
      );

      await this.executeOutboundCommands(tx, input.outboundCommands);

      const nextHalt = await tx.query<{ next_id: number }>(
        `SELECT COALESCE(MAX(id), 0)::int + 1 AS next_id
         FROM ${this.q(t.haltsLive)}
         WHERE workflow_id = $1`,
        [input.workflowId],
      );
      const haltId = Number(nextHalt.rows[0]?.next_id ?? 1);

      await tx.query(
        `INSERT INTO ${this.q(t.haltsLive)} (
           id, workflow_id, comp_id, after_step_id, status,
           error_type, error_message, error_stacktrace, error_details
         ) VALUES (
           $1::int, $2, NULL, $3::int, 'pending',
           $4, $5, $6, $7::jsonb
         )`,
        [
          haltId,
          input.workflowId,
          input.lastSeq,
          input.errorType,
          input.errorMessage,
          input.errorStacktrace,
          encodeJsonbParam(input.errorDetails),
        ],
      );

      if (this.hasWatchRelevantEvents(input.newEvents)) {
        await tx.query("SELECT pg_notify($1::text, $2::text)", [
          this.wfWatchChannel(input.definitionName),
          input.workflowId,
        ]);
      }

      return true;
    });
  }

  async finalizeWorkflow(input: WorkflowFinalizeInput): Promise<boolean> {
    const t = this.naming.workflowTableNames(input.definitionName);
    const settlementChannel = this.wfSettlementChannel(input.definitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const finishedAtIso = new Date().toISOString();
      const completedAt =
        input.status === "completed" ? finishedAtIso : null;
      const failedAt = input.status === "failed" ? finishedAtIso : null;
      const terminatedAt =
        input.status === "terminated" ? finishedAtIso : null;

      // Fence on `lease_epoch` FIRST so a zombie worker never inserts events or outbound commands.
      const moved = await tx.query<{ id: string; idempotency_key: string }>(
        `WITH deleted_wf AS (
           DELETE FROM ${this.q(t.live)}
           WHERE id = $1 AND lease_epoch = $2::bigint AND lease_owner IS NOT NULL
           RETURNING *
         )
         INSERT INTO ${this.q(t.archive)} (
           finished_at, id, idempotency_key, status, result, result_defined,
           error, termination_reason, seed, args, metadata, attributes, events,
           patches, created_at, started_at, completed_at, failed_at,
           terminated_at, scheduled_at, deadline_at
         )
         SELECT
           $3::timestamptz,
           id,
           idempotency_key,
           $4::text,
           $5::jsonb,
           $6::boolean,
           $7::jsonb,
           $8::text,
           seed,
           args,
           metadata,
           $9::jsonb,
           $10::jsonb,
           $11::jsonb,
           created_at,
           started_at,
           $12::timestamptz,
           $13::timestamptz,
           $14::timestamptz,
           scheduled_at,
           deadline_at
         FROM deleted_wf
         RETURNING id, idempotency_key`,
        [
          input.workflowId,
          input.expectedLeaseEpoch,
          finishedAtIso,
          input.status,
          encodeJsonbParam(input.result),
          Boolean(input.resultDefined),
          input.error ? JSON.stringify(input.error) : null,
          input.terminationReason ?? null,
          JSON.stringify(input.attributes),
          JSON.stringify(input.events),
          JSON.stringify(input.patches),
          completedAt,
          failedAt,
          terminatedAt,
        ],
      );

      if (moved.rowCount === 0) {
        return false;
      }

      await this.insertWorkflowEvents(
        tx,
        t.eventsLive,
        input.workflowId,
        input.newEvents,
      );

      await this.executeOutboundCommands(tx, input.outboundCommands);

      await this.moveLiveWorkflowChildrenToArchive(
        tx,
        input.definitionName,
        input.workflowId,
        finishedAtIso,
        input.status === "terminated" ? "abandoned" : "resolved",
      );

      await tx.query("SELECT pg_notify($1::text, $2::text)", [
        settlementChannel,
        input.idempotencyKey,
      ]);

      return true;
    });
  }

  async signalWorkflowTerminate(
    raw: TRaw,
    definitionName: string,
    target: { readonly id?: string; readonly idempotencyKey?: string },
    signalKind: "sigkill" | "sigterm",
  ): Promise<SigkillOutcome> {
    const exec = this.execFor(raw);
    const t = this.naming.workflowTableNames(definitionName);
    const settlementChannel = this.wfSettlementChannel(definitionName);
    const finishedAtIso = new Date().toISOString();

    const whereClause = target.id
      ? { sql: "id = $1", param: target.id }
      : { sql: "idempotency_key = $1", param: target.idempotencyKey ?? "" };

    if (signalKind === "sigterm") {
      // Check live row first: if untouched (`pending` with `last_seq = 0`), no
      // compensations can be eligible, so terminate & archive immediately;
      // otherwise set `sigterm_requested = TRUE` and notify the engine to unwind!
      const liveCheck = await exec.query<{
        id: string;
        status: string;
        last_seq: number;
      }>(
        `SELECT id, status, last_seq FROM ${this.q(t.live)} WHERE ${whereClause.sql} LIMIT 1`,
        [whereClause.param],
      );
      if (liveCheck.rows[0]) {
        const lr = liveCheck.rows[0];
        if (!(lr.status === "pending" && Number(lr.last_seq) === 0)) {
          await exec.query(
            `UPDATE ${this.q(t.live)}
             SET sigterm_requested = TRUE,
                 status = 'running',
                 wake_at = NOW()
             WHERE id = $1`,
            [lr.id],
          );
          await exec.query("SELECT pg_notify($1::text, $2::text)", [
            this.engineChannel,
            `sigterm:${definitionName}:${lr.id}`,
          ]);
          return { status: "terminated" };
        }
      }
    }

    const moved = await exec.query<{ id: string; idempotency_key: string }>(
      `WITH deleted_wf AS (
         DELETE FROM ${this.q(t.live)}
         WHERE ${whereClause.sql}
         RETURNING *
       )
       INSERT INTO ${this.q(t.archive)} (
         finished_at, id, idempotency_key, status, result, result_defined,
         error, termination_reason, seed, args, metadata, attributes, events,
         patches, created_at, started_at, completed_at, failed_at,
         terminated_at, scheduled_at, deadline_at
       )
       SELECT
         $2::timestamptz,
         id,
         idempotency_key,
         'terminated',
         NULL,
         FALSE,
         NULL,
         'terminated_by_signal',
         seed,
         args,
         metadata,
         attributes,
         events,
         patches,
         created_at,
         started_at,
         NULL,
         NULL,
         $2::timestamptz,
         scheduled_at,
         deadline_at
       FROM deleted_wf
       RETURNING id, idempotency_key`,
      [whereClause.param, finishedAtIso],
    );

    if (moved.rows[0]) {
      const wfId = moved.rows[0].id;
      const idemKey = moved.rows[0].idempotency_key;
      await this.moveLiveWorkflowChildrenToArchive(
        exec,
        definitionName,
        wfId,
        finishedAtIso,
        "abandoned",
      );
      await exec.query("SELECT pg_notify($1::text, $2::text)", [
        settlementChannel,
        idemKey,
      ]);
      await exec.query("SELECT pg_notify($1::text, $2::text)", [
        this.engineChannel,
        `abort:${definitionName}:${wfId}`,
      ]);
      return { status: "terminated" };
    }

    const archived = await exec.query<{ status: string }>(
      `SELECT status
       FROM ${this.q(t.archive)}
       WHERE ${whereClause.sql}
       ORDER BY finished_at DESC
       LIMIT 1`,
      [whereClause.param],
    );
    if (archived.rows[0]) {
      return {
        status: "already_terminal",
        current: archived.rows[0].status as WorkflowTerminalStatus,
      };
    }

    return { status: "not_found" };
  }

  async fetchWorkflowWaitSnapshot(
    raw: TRaw,
    definitionName: string,
    target: { readonly id?: string; readonly idempotencyKey?: string },
  ): Promise<WorkflowWaitSnapshot> {
    const exec = this.execFor(raw);
    const t = this.naming.workflowTableNames(definitionName);
    const whereClause = target.id
      ? { sql: "id = $1", param: target.id }
      : { sql: "idempotency_key = $1", param: target.idempotencyKey ?? "" };

    const live = await exec.query<{ id: string; idempotency_key: string }>(
      `SELECT id, idempotency_key FROM ${this.q(t.live)} WHERE ${whereClause.sql} LIMIT 1`,
      [whereClause.param],
    );
    if (live.rows[0]) {
      return {
        state: "live",
        id: live.rows[0].id as WorkflowId,
        idempotencyKey: live.rows[0].idempotency_key,
      };
    }

    const arch = await exec.query<Record<string, unknown>>(
      `SELECT
         id,
         idempotency_key,
         status,
         result,
         (result IS NULL) AS result_is_null,
         result_defined,
         error,
         termination_reason
       FROM ${this.q(t.archive)}
       WHERE ${whereClause.sql}
       ORDER BY finished_at DESC
       LIMIT 1`,
      [whereClause.param],
    );
    if (arch.rows[0]) {
      const r = arch.rows[0];
      return {
        state: "terminal",
        id: r.id as WorkflowId,
        idempotencyKey: r.idempotency_key as string,
        status: r.status as WorkflowTerminalStatus,
        result: decodeSettledResult(
          r.result,
          Boolean(r.result_is_null),
          Boolean(r.result_defined),
        ),
        resultDefined: Boolean(r.result_defined),
        error:
          (r.error as {
            readonly type: string | null;
            readonly code?: string | null;
            readonly message: string | null;
            readonly details: unknown;
          } | null) ?? null,
        terminationReason:
          (r.termination_reason as WorkflowTerminationReason | null) ?? null,
      };
    }

    return { state: "not_found" };
  }

  // ---------------------------------------------------------------------------
  // INSTANCE I/O PRIMITIVE PLANE (CHANNELS, STREAMS, EVENTS, ATTRIBUTES)
  // ---------------------------------------------------------------------------

  private async resolveOwningRootWorkflowIdForChild(
    exec: SqlExecutor,
    rootDefinitionName: string,
    childId: string,
  ): Promise<string | null> {
    const t = this.naming.workflowTableNames(rootDefinitionName);
    const res = await exec.query<{ parent_id: string }>(
      `WITH RECURSIVE ancestors AS (
         SELECT id, parent_id
         FROM ${this.q(t.childrenLive)}
         WHERE id = $1
         UNION ALL
         SELECT c.id, c.parent_id
         FROM ${this.q(t.childrenLive)} c
         INNER JOIN ancestors a ON c.id = a.parent_id
       )
       SELECT a.parent_id
       FROM ancestors a
       WHERE NOT EXISTS (
         SELECT 1 FROM ${this.q(t.childrenLive)} c WHERE c.id = a.parent_id
       )
       LIMIT 1`,
      [childId],
    );
    return res.rows[0]?.parent_id ?? null;
  }

  private async resolvePrimitiveTarget(
    exec: SqlExecutor,
    target: PrimitivePlaneTarget,
  ): Promise<
    | { readonly found: false }
    | {
        readonly found: true;
        readonly isTerminal: boolean;
        readonly instanceId: string;
        readonly rootWorkflowId: string | null;
        readonly rootDefinitionName: string;
        readonly attributes: Record<string, unknown>;
        readonly events: Record<string, boolean>;
      }
  > {
    if (target.kind === "workflow") {
      const t = this.naming.workflowTableNames(target.definitionName);
      const whereClause = target.id
        ? { sql: "id = $1", param: target.id }
        : { sql: "idempotency_key = $1", param: target.idempotencyKey ?? "" };

      const live = await exec.query<Record<string, unknown>>(
        `SELECT id, attributes, events FROM ${this.q(t.live)} WHERE ${whereClause.sql} LIMIT 1`,
        [whereClause.param],
      );
      if (live.rows[0]) {
        const r = live.rows[0];
        return {
          found: true,
          isTerminal: false,
          instanceId: r.id as string,
          rootWorkflowId: r.id as string,
          rootDefinitionName: target.definitionName,
          attributes: (r.attributes as Record<string, unknown> | null) ?? {},
          events: (r.events as Record<string, boolean> | null) ?? {},
        };
      }

      const arch = await exec.query<Record<string, unknown>>(
        `SELECT id, attributes, events
         FROM ${this.q(t.archive)}
         WHERE ${whereClause.sql}
         ORDER BY finished_at DESC
         LIMIT 1`,
        [whereClause.param],
      );
      if (arch.rows[0]) {
        const r = arch.rows[0];
        return {
          found: true,
          isTerminal: true,
          instanceId: r.id as string,
          rootWorkflowId: r.id as string,
          rootDefinitionName: target.definitionName,
          attributes: (r.attributes as Record<string, unknown> | null) ?? {},
          events: (r.events as Record<string, boolean> | null) ?? {},
        };
      }

      return { found: false };
    }

    if (target.kind === "child") {
      const t = this.naming.workflowTableNames(target.parentDefinitionName);
      let parentId: string | null = null;
      const filterByParent =
        target.childSlot !== "" &&
        (target.parentId !== undefined ||
          target.parentIdempotencyKey !== undefined);

      if (filterByParent) {
        parentId = await this.resolveWorkflowId(
          exec,
          target.parentDefinitionName,
          {
            workflowId: target.parentId,
            idempotencyKey: target.parentIdempotencyKey,
          },
        );
        if (!parentId) {
          return { found: false };
        }
      }

      const whereSql = filterByParent
        ? "id = $1 AND parent_id = $2 AND parent_is_comp = $3 AND child_slot = $4"
        : "id = $1";
      const whereParams = filterByParent
        ? [target.childId, parentId, target.parentIsComp, target.childSlot]
        : [target.childId];

      const live = await exec.query<Record<string, unknown>>(
        `SELECT id, status, attributes, events
         FROM ${this.q(t.childrenLive)}
         WHERE ${whereSql}
         LIMIT 1`,
        whereParams,
      );
      if (live.rows[0]) {
        const r = live.rows[0];
        const status = r.status as string;
        const isTerminal =
          status === "completed" ||
          status === "failed" ||
          status === "terminated";
        const rootWorkflowId = isTerminal
          ? null
          : await this.resolveOwningRootWorkflowIdForChild(
              exec,
              target.parentDefinitionName,
              r.id as string,
            );
        return {
          found: true,
          isTerminal,
          instanceId: r.id as string,
          rootWorkflowId,
          rootDefinitionName: target.parentDefinitionName,
          attributes: (r.attributes as Record<string, unknown> | null) ?? {},
          events: (r.events as Record<string, boolean> | null) ?? {},
        };
      }

      const arch = await exec.query<Record<string, unknown>>(
        `SELECT id, attributes, events
         FROM ${this.q(t.childrenArchive)}
         WHERE ${whereSql}
         ORDER BY finished_at DESC
         LIMIT 1`,
        whereParams,
      );
      if (arch.rows[0]) {
        const r = arch.rows[0];
        return {
          found: true,
          isTerminal: true,
          instanceId: r.id as string,
          rootWorkflowId: null,
          rootDefinitionName: target.parentDefinitionName,
          attributes: (r.attributes as Record<string, unknown> | null) ?? {},
          events: (r.events as Record<string, boolean> | null) ?? {},
        };
      }

      return { found: false };
    }

    // `kind === "comp"`
    const t = this.naming.workflowTableNames(target.workflowDefinitionName);
    const live = await exec.query<Record<string, unknown>>(
      `SELECT id, workflow_id, status, attributes, events
       FROM ${this.q(t.compLive)}
       WHERE id = $1
       LIMIT 1`,
      [target.compId],
    );
    if (live.rows[0]) {
      const r = live.rows[0];
      const status = r.status as string;
      const isTerminal = status === "completed" || status === "skipped";
      return {
        found: true,
        isTerminal,
        instanceId: r.id as string,
        rootWorkflowId: r.workflow_id as string,
        rootDefinitionName: target.workflowDefinitionName,
        attributes: (r.attributes as Record<string, unknown> | null) ?? {},
        events: (r.events as Record<string, boolean> | null) ?? {},
      };
    }

    const arch = await exec.query<Record<string, unknown>>(
      `SELECT id, workflow_id, attributes, events
       FROM ${this.q(t.compArchive)}
       WHERE id = $1
       ORDER BY finished_at DESC
       LIMIT 1`,
      [target.compId],
    );
    if (arch.rows[0]) {
      const r = arch.rows[0];
      return {
        found: true,
        isTerminal: true,
        instanceId: r.id as string,
        rootWorkflowId: r.workflow_id as string,
        rootDefinitionName: target.workflowDefinitionName,
        attributes: (r.attributes as Record<string, unknown> | null) ?? {},
        events: (r.events as Record<string, boolean> | null) ?? {},
      };
    }

    return { found: false };
  }

  private async sendChannelMessageWithExecutor(
    exec: SqlExecutor,
    target: PrimitivePlaneTarget,
    channel: string,
    payload: unknown,
  ): Promise<ChannelSendResult> {
    const resolved = await this.resolvePrimitiveTarget(exec, target);
    if (!resolved.found) {
      return { ok: false, status: "not_found" };
    }

    // Terminal instances accept the send cleanly as a no-op without bloating `_channels_live`.
    if (resolved.isTerminal) {
      return { ok: true, status: "sent" };
    }

    const t = this.naming.workflowTableNames(resolved.rootDefinitionName);
    await exec.query(
      `INSERT INTO ${this.q(t.channelsLive)} (target_id, channel, payload)
       VALUES ($1, $2, $3::jsonb)`,
      [resolved.instanceId, channel, encodeJsonbParam(payload)],
    );

    if (resolved.rootWorkflowId) {
      // Wake any passivated root workflow cleanly (if currently running in memory,
      // `wfChannelNotifyChannel` wakes its wait loop immediately).
      await exec.query(
        `UPDATE ${this.q(t.live)}
         SET wake_at = NOW()
         WHERE id = $1
           AND status = 'running'
           AND lease_owner IS NULL`,
        [resolved.rootWorkflowId],
      );
      await exec.query("SELECT pg_notify($1::text, $2::text)", [
        this.engineChannel,
        `ch:${resolved.rootDefinitionName}:${resolved.rootWorkflowId}`,
      ]);
    }

    await exec.query("SELECT pg_notify($1::text, $2::text)", [
      this.wfChannelNotifyChannel(resolved.rootDefinitionName),
      resolved.instanceId,
    ]);

    return { ok: true, status: "sent" };
  }

  async sendChannelMessage(
    raw: TRaw,
    target: PrimitivePlaneTarget,
    channel: string,
    payload: unknown,
  ): Promise<ChannelSendResult> {
    return this.sendChannelMessageWithExecutor(
      this.execFor(raw),
      target,
      channel,
      payload,
    );
  }

  async readStreamOffset(
    raw: TRaw,
    target: PrimitivePlaneTarget,
    streamName: string,
    offset: number,
  ): Promise<StreamReadNowaitResult<unknown>> {
    const exec = this.execFor(raw);
    const resolved = await this.resolvePrimitiveTarget(exec, target);
    if (!resolved.found) {
      return { ok: false, status: "not_found" };
    }

    const t = this.naming.workflowTableNames(resolved.rootDefinitionName);
    let evRes = await exec.query<{ payload: Record<string, unknown> | null }>(
      `SELECT payload
       FROM ${this.q(t.eventsLive)}
       WHERE workflow_id = $1
         AND kind = 'stream_written'
         AND slot = $2
         AND (payload->>'offset')::int = $3::int
       LIMIT 1`,
      [resolved.instanceId, streamName, offset],
    );

    if (!evRes.rows[0]) {
      evRes = await exec.query<{ payload: Record<string, unknown> | null }>(
        `SELECT payload
         FROM ${this.q(t.eventsArchive)}
         WHERE workflow_id = $1
           AND kind = 'stream_written'
           AND slot = $2
           AND (payload->>'offset')::int = $3::int
         LIMIT 1`,
        [resolved.instanceId, streamName, offset],
      );
    }

    if (evRes.rows[0]) {
      const p = evRes.rows[0].payload ?? {};
      const data = p.isUndefined === true ? undefined : p.data;
      return { ok: true, status: "read", data, offset };
    }

    if (resolved.isTerminal) {
      return { ok: false, status: "never" };
    }

    return { ok: false, status: "not_set" };
  }

  async checkEventSet(
    raw: TRaw,
    target: PrimitivePlaneTarget,
    eventName: string,
  ): Promise<EventCheckResult> {
    const exec = this.execFor(raw);
    const resolved = await this.resolvePrimitiveTarget(exec, target);
    if (!resolved.found) {
      return { ok: false, status: "not_found" };
    }

    if (resolved.events[eventName] === true) {
      return { ok: true, status: "set" };
    }
    if (resolved.isTerminal) {
      return { ok: false, status: "never" };
    }
    return { ok: false, status: "not_set" };
  }

  async getAttributeSnapshot(
    raw: TRaw,
    target: PrimitivePlaneTarget,
    attrName: string,
    afterVersion?: number,
  ): Promise<AttributeGetNowaitResult<unknown>> {
    const exec = this.execFor(raw);
    const resolved = await this.resolvePrimitiveTarget(exec, target);
    if (!resolved.found) {
      return { ok: false, status: "not_found" };
    }

    const entry = resolved.attributes[attrName] as
      | {
          readonly version?: number;
          readonly value?: unknown;
          readonly isUndefined?: boolean;
        }
      | undefined;

    if (entry && typeof entry === "object" && typeof entry.version === "number") {
      if (afterVersion === undefined || entry.version > afterVersion) {
        return {
          ok: true,
          status: "ok",
          value: entry.isUndefined === true ? undefined : entry.value,
          version: entry.version,
        };
      }
    }

    if (resolved.isTerminal) {
      return { ok: false, status: "never" };
    }
    return { ok: false, status: "not_set" };
  }

  async subscribePrimitiveWatch(
    rootDefinitionName: string,
    callback: (targetId: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(
      this.wfWatchChannel(rootDefinitionName),
      callback,
    );
  }

  async subscribeWorkflowChannel(
    rootDefinitionName: string,
    callback: (targetId: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(
      this.wfChannelNotifyChannel(rootDefinitionName),
      callback,
    );
  }

  async tryPopChannelAndCommitBatch(
    input: TryPopChannelAndCommitInput,
  ): Promise<TryPopChannelAndCommitResult> {
    const rootDefName =
      input.target.kind === "workflow"
        ? input.target.definitionName
        : input.target.rootDefinitionName;
    const rootWorkflowId =
      input.target.kind === "workflow"
        ? input.target.workflowId
        : input.target.rootWorkflowId;
    const rootExpectedLeaseEpoch =
      input.target.kind === "workflow"
        ? input.target.expectedLeaseEpoch
        : input.target.rootExpectedLeaseEpoch;
    const instanceId =
      input.target.kind === "workflow"
        ? input.target.workflowId
        : input.target.kind === "child"
          ? input.target.childId
          : input.target.compId;

    const t = this.naming.workflowTableNames(rootDefName);

    return this.transport.transaction(async (_raw, tx) => {
      // Lock and fence on root workflow's lease_epoch FIRST.
      const fenced = await tx.query<{ id: string }>(
        `SELECT id
         FROM ${this.q(t.live)}
         WHERE id = $1 AND lease_epoch = $2::bigint AND lease_owner IS NOT NULL
         FOR UPDATE`,
        [rootWorkflowId, rootExpectedLeaseEpoch],
      );
      if (fenced.rowCount === 0) {
        return { fenced: true };
      }

      const msgRes =
        input.channels.length > 0
          ? await tx.query<{
              seq: string | number;
              channel: string;
              payload: unknown;
              payload_is_null: boolean;
            }>(
              `SELECT seq, channel, payload, (payload IS NULL) AS payload_is_null
               FROM ${this.q(t.channelsLive)}
               WHERE target_id = $1
                 AND channel = ANY($2::text[])
                 AND consumed = FALSE
               ORDER BY seq ASC
               LIMIT 1
               FOR UPDATE`,
              [instanceId, [...input.channels]],
            )
          : { rows: [] };

      const atMs = Date.now();
      const finalEvents: WorkflowNewEventInput[] = [...input.precedingEvents];
      let newLastSeq = input.currentSeq;

      const msgRow = msgRes.rows[0];
      const leaseExpiresIso =
        input.leaseOwner !== null && input.leaseSeconds !== null
          ? new Date(atMs + input.leaseSeconds * 1000).toISOString()
          : null;

      if (msgRow) {
        await tx.query(
          `DELETE FROM ${this.q(t.channelsLive)} WHERE seq = $1::bigint`,
          [msgRow.seq],
        );
        const payloadIsUndefined = Boolean(msgRow.payload_is_null);
        const payload = decodeJsonbValue(msgRow.payload, payloadIsUndefined);
        newLastSeq += 1;
        finalEvents.push(
          input.buildConsumedEvent({
            seq: newLastSeq,
            channel: msgRow.channel,
            payload,
            payloadIsUndefined,
            atMs,
          }),
        );

        if (input.target.kind === "workflow") {
          await tx.query(
            `UPDATE ${this.q(t.live)}
             SET last_seq = $2::int,
                 lease_owner = $3::text,
                 lease_expires_at = $4::timestamptz,
                 wake_at = NULL,
                 attributes = $5::jsonb,
                 events = $6::jsonb,
                 patches = $7::jsonb
             WHERE id = $1`,
            [
              rootWorkflowId,
              newLastSeq,
              input.leaseOwner,
              leaseExpiresIso,
              JSON.stringify(input.attributes),
              JSON.stringify(input.events),
              JSON.stringify(input.patches),
            ],
          );
        } else {
          await tx.query(
            `UPDATE ${this.q(t.live)}
             SET lease_owner = $2::text,
                 lease_expires_at = $3::timestamptz
             WHERE id = $1`,
            [rootWorkflowId, input.leaseOwner, leaseExpiresIso],
          );
          const subTable =
            input.target.kind === "child" ? t.childrenLive : t.compLive;
          await tx.query(
            `UPDATE ${this.q(subTable)}
             SET last_seq = $2::int,
                 attributes = $3::jsonb,
                 events = $4::jsonb,
                 patches = $5::jsonb
             WHERE id = $1`,
            [
              instanceId,
              newLastSeq,
              JSON.stringify(input.attributes),
              JSON.stringify(input.events),
              JSON.stringify(input.patches),
            ],
          );
        }

        await this.insertWorkflowEvents(tx, t.eventsLive, instanceId, finalEvents);
        await this.executeOutboundCommands(tx, input.outboundCommands);

        await tx.query(
          `UPDATE ${this.q(t.haltsLive)}
           SET status = 'resolved', updated_at = NOW()
           WHERE workflow_id = $1
             AND comp_id IS NULL
             AND status = 'pending'
             AND (after_step_id IS NULL OR after_step_id < $2::int)`,
          [instanceId, newLastSeq],
        );

        if (this.hasWatchRelevantEvents(finalEvents)) {
          await tx.query("SELECT pg_notify($1::text, $2::text)", [
            this.wfWatchChannel(rootDefName),
            instanceId,
          ]);
        }

        return {
          fenced: false,
          found: true,
          channel: msgRow.channel,
          payload,
          payloadIsUndefined,
          atMs,
          newLastSeq,
        };
      }

      // No channel message available right now.
      if (input.buildEmptyEvent) {
        newLastSeq += 1;
        finalEvents.push(input.buildEmptyEvent(atMs, newLastSeq));
      }

      const shouldPark = input.parkIfEmpty !== undefined;
      const rootLeaseOwner = shouldPark ? null : input.leaseOwner;
      const rootLeaseExpires = shouldPark ? null : leaseExpiresIso;
      const rootWakeAt = shouldPark
        ? input.parkIfEmpty!.wakeAt.toISOString()
        : null;

      if (input.target.kind === "workflow") {
        await tx.query(
          `UPDATE ${this.q(t.live)}
           SET last_seq = $2::int,
               lease_owner = $3::text,
               lease_expires_at = $4::timestamptz,
               wake_at = $5::timestamptz,
               attributes = $6::jsonb,
               events = $7::jsonb,
               patches = $8::jsonb
           WHERE id = $1`,
          [
            rootWorkflowId,
            newLastSeq,
            rootLeaseOwner,
            rootLeaseExpires,
            rootWakeAt,
            JSON.stringify(input.attributes),
            JSON.stringify(input.events),
            JSON.stringify(input.patches),
          ],
        );
      } else {
        await tx.query(
          `UPDATE ${this.q(t.live)}
           SET lease_owner = $2::text,
               lease_expires_at = $3::timestamptz,
               wake_at = $4::timestamptz
           WHERE id = $1`,
          [rootWorkflowId, rootLeaseOwner, rootLeaseExpires, rootWakeAt],
        );
        const subTable =
          input.target.kind === "child" ? t.childrenLive : t.compLive;
        await tx.query(
          `UPDATE ${this.q(subTable)}
           SET last_seq = $2::int,
               attributes = $3::jsonb,
               events = $4::jsonb,
               patches = $5::jsonb
           WHERE id = $1`,
          [
            instanceId,
            newLastSeq,
            JSON.stringify(input.attributes),
            JSON.stringify(input.events),
            JSON.stringify(input.patches),
          ],
        );
      }

      await this.insertWorkflowEvents(tx, t.eventsLive, instanceId, finalEvents);
      await this.executeOutboundCommands(tx, input.outboundCommands);

      if (this.hasWatchRelevantEvents(finalEvents)) {
        await tx.query("SELECT pg_notify($1::text, $2::text)", [
          this.wfWatchChannel(rootDefName),
          instanceId,
        ]);
      }

      return {
        fenced: false,
        found: false,
        parked: shouldPark,
        atMs,
        newLastSeq,
      };
    });
  }

  // ---------------------------------------------------------------------------
  // ATTACHED CHILD WORKFLOW RUNTIME LIFECYCLE
  // ---------------------------------------------------------------------------

  async upsertChildWorkflow(
    input: ChildWorkflowUpsertInput,
  ): Promise<ClaimedChildWorkflowSnapshot | null> {
    const t = this.naming.workflowTableNames(input.rootDefinitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const fenced = await tx.query<{ id: string }>(
        `SELECT id FROM ${this.q(t.live)} WHERE id = $1 AND lease_epoch = $2::bigint`,
        [input.rootWorkflowId, input.rootExpectedLeaseEpoch],
      );
      if (fenced.rowCount === 0) {
        return null;
      }

      await tx.query(
        `INSERT INTO ${this.q(t.childrenLive)} (
           id, parent_id, parent_is_comp, child_slot, definition_name,
           status, seed, args, metadata, started_at, scheduled_at, deadline_at
         ) VALUES (
           $1, $2, $3::boolean, $4, $5,
           'running', $6, $7::jsonb, $8::jsonb, NOW(), $9::timestamptz, $10::timestamptz
         )
         ON CONFLICT (id) DO NOTHING`,
        [
          input.childId,
          input.parentId,
          input.parentIsComp,
          input.childSlot,
          input.childDefinitionName,
          input.seed,
          encodeJsonbParam(input.args),
          encodeJsonbParam(input.metadata),
          input.scheduledAt ? input.scheduledAt.toISOString() : null,
          input.deadlineAt ? input.deadlineAt.toISOString() : null,
        ],
      );

      const childRes = await tx.query<Record<string, unknown>>(
        `SELECT
           id, parent_id, child_slot, definition_name, status, last_seq, seed,
           args, (args IS NULL) AS args_is_null,
           metadata, (metadata IS NULL) AS metadata_is_null,
           result, (result IS NULL) AS result_is_null, result_defined,
           error, termination_reason,
           attributes, events, patches,
           created_at, started_at, scheduled_at, deadline_at
         FROM ${this.q(t.childrenLive)}
         WHERE id = $1
         LIMIT 1`,
        [input.childId],
      );

      const row = childRes.rows[0];
      if (!row) {
        return null;
      }

      const evRes = await tx.query<Record<string, unknown>>(
        `SELECT seq, kind, slot, payload, (payload IS NULL) AS payload_is_null, created_at
         FROM ${this.q(t.eventsLive)}
         WHERE workflow_id = $1
         ORDER BY seq ASC`,
        [input.childId],
      );

      const history: WorkflowReplayEvent[] = evRes.rows.map((ev) => ({
        seq: Number(ev.seq),
        kind: ev.kind as string,
        slot: (ev.slot as string | null) ?? null,
        payload: decodeJsonbValue(ev.payload, Boolean(ev.payload_is_null)),
        createdAt: toDate(ev.created_at),
      }));

      return {
        id: row.id as string,
        parentId: row.parent_id as string,
        childSlot: row.child_slot as string,
        definitionName: row.definition_name as string,
        status: row.status as WorkflowStatus,
        lastSeq: Number(row.last_seq),
        seed: (row.seed as string | null) ?? null,
        args: decodeJsonbValue(row.args, Boolean(row.args_is_null)),
        metadata: decodeJsonbValue(row.metadata, Boolean(row.metadata_is_null)),
        result: decodeSettledResult(
          row.result,
          Boolean(row.result_is_null),
          Boolean(row.result_defined),
        ),
        resultDefined: Boolean(row.result_defined),
        error:
          (row.error as {
            readonly type: string | null;
            readonly code?: string | null;
            readonly message: string | null;
            readonly details: unknown;
          } | null) ?? null,
        terminationReason:
          (row.termination_reason as WorkflowTerminationReason | null) ?? null,
        attributes: (row.attributes as Record<string, unknown> | null) ?? {},
        events: (row.events as Record<string, boolean> | null) ?? {},
        patches: (row.patches as Record<string, boolean> | null) ?? {},
        createdAt: toDate(row.created_at),
        startedAt: toDate(row.started_at ?? row.created_at),
        scheduledAt: toDateOrNull(row.scheduled_at),
        deadlineAt: toDateOrNull(row.deadline_at),
        history,
      };
    });
  }

  async commitChildWorkflowBatch(
    input: ChildWorkflowBatchCommitInput,
  ): Promise<boolean> {
    const t = this.naming.workflowTableNames(input.rootDefinitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const fenced = await tx.query<{ id: string }>(
        `SELECT id FROM ${this.q(t.live)} WHERE id = $1 AND lease_epoch = $2::bigint`,
        [input.rootWorkflowId, input.rootExpectedLeaseEpoch],
      );
      if (fenced.rowCount === 0) {
        return false;
      }

      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.q(t.childrenLive)}
         SET last_seq = $2::int,
             attributes = $3::jsonb,
             events = $4::jsonb,
             patches = $5::jsonb
         WHERE id = $1
           AND status NOT IN ('completed', 'failed', 'terminated')
         RETURNING id`,
        [
          input.childId,
          input.newLastSeq,
          JSON.stringify(input.attributes),
          JSON.stringify(input.events),
          JSON.stringify(input.patches),
        ],
      );
      if (updated.rowCount === 0) {
        return false;
      }

      await this.insertWorkflowEvents(
        tx,
        t.eventsLive,
        input.childId,
        input.newEvents,
      );

      await this.executeOutboundCommands(tx, input.outboundCommands);

      await tx.query(
        `UPDATE ${this.q(t.haltsLive)}
         SET status = 'resolved', updated_at = NOW()
         WHERE workflow_id = $1
           AND comp_id IS NULL
           AND status = 'pending'
           AND (after_step_id IS NULL OR after_step_id < $2::int)`,
        [input.childId, input.newLastSeq],
      );

      if (this.hasWatchRelevantEvents(input.newEvents)) {
        await tx.query("SELECT pg_notify($1::text, $2::text)", [
          this.wfWatchChannel(input.rootDefinitionName),
          input.childId,
        ]);
      }

      return true;
    });
  }

  async haltChildWorkflow(input: ChildWorkflowHaltInput): Promise<boolean> {
    const t = this.naming.workflowTableNames(input.rootDefinitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const fenced = await tx.query<{ id: string }>(
        `SELECT id FROM ${this.q(t.live)} WHERE id = $1 AND lease_epoch = $2::bigint`,
        [input.rootWorkflowId, input.rootExpectedLeaseEpoch],
      );
      if (fenced.rowCount === 0) {
        return false;
      }

      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.q(t.childrenLive)}
         SET status = 'halted',
             last_seq = $2::int,
             attributes = $3::jsonb,
             events = $4::jsonb,
             patches = $5::jsonb
         WHERE id = $1
           AND status NOT IN ('completed', 'failed', 'terminated')
         RETURNING id`,
        [
          input.childId,
          input.lastSeq,
          JSON.stringify(input.attributes),
          JSON.stringify(input.events),
          JSON.stringify(input.patches),
        ],
      );
      if (updated.rowCount === 0) {
        return false;
      }

      await this.insertWorkflowEvents(
        tx,
        t.eventsLive,
        input.childId,
        input.newEvents,
      );

      await this.executeOutboundCommands(tx, input.outboundCommands);

      const nextHalt = await tx.query<{ next_id: number }>(
        `SELECT COALESCE(MAX(id), 0)::int + 1 AS next_id
         FROM ${this.q(t.haltsLive)}
         WHERE workflow_id = $1`,
        [input.childId],
      );
      const haltId = Number(nextHalt.rows[0]?.next_id ?? 1);

      await tx.query(
        `INSERT INTO ${this.q(t.haltsLive)} (
           id, workflow_id, comp_id, after_step_id, status,
           error_type, error_message, error_stacktrace, error_details
         ) VALUES (
           $1::int, $2, NULL, $3::int, 'pending',
           $4, $5, $6, $7::jsonb
         )`,
        [
          haltId,
          input.childId,
          input.lastSeq,
          input.errorType,
          input.errorMessage,
          input.errorStacktrace,
          encodeJsonbParam(input.errorDetails),
        ],
      );

      return true;
    });
  }

  async finalizeChildWorkflow(
    input: ChildWorkflowFinalizeInput,
  ): Promise<boolean> {
    const t = this.naming.workflowTableNames(input.rootDefinitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const fenced = await tx.query<{ id: string }>(
        `SELECT id FROM ${this.q(t.live)} WHERE id = $1 AND lease_epoch = $2::bigint`,
        [input.rootWorkflowId, input.rootExpectedLeaseEpoch],
      );
      if (fenced.rowCount === 0) {
        return false;
      }

      const nowIso = new Date().toISOString();
      const completedAt = input.status === "completed" ? nowIso : null;
      const failedAt = input.status === "failed" ? nowIso : null;
      const terminatedAt = input.status === "terminated" ? nowIso : null;

      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.q(t.childrenLive)}
         SET status = $2::text,
             result = $3::jsonb,
             result_defined = $4::boolean,
             error = $5::jsonb,
             termination_reason = $6::text,
             attributes = $7::jsonb,
             events = $8::jsonb,
             patches = $9::jsonb,
             completed_at = $10::timestamptz,
             failed_at = $11::timestamptz,
             terminated_at = $12::timestamptz
         WHERE id = $1
           AND status NOT IN ('completed', 'failed', 'terminated')
         RETURNING id`,
        [
          input.childId,
          input.status,
          encodeJsonbParam(input.result),
          Boolean(input.resultDefined),
          input.error ? JSON.stringify(input.error) : null,
          input.terminationReason ?? null,
          JSON.stringify(input.attributes),
          JSON.stringify(input.events),
          JSON.stringify(input.patches),
          completedAt,
          failedAt,
          terminatedAt,
        ],
      );
      if (updated.rowCount === 0) {
        return false;
      }

      await this.insertWorkflowEvents(
        tx,
        t.eventsLive,
        input.childId,
        input.newEvents,
      );

      await this.executeOutboundCommands(tx, input.outboundCommands);

      await tx.query(
        `UPDATE ${this.q(t.haltsLive)}
         SET status = $2, updated_at = NOW()
         WHERE workflow_id = $1 AND comp_id IS NULL AND status = 'pending'`,
        [
          input.childId,
          input.status === "terminated" ? "abandoned" : "resolved",
        ],
      );

      await tx.query(
        `DELETE FROM ${this.q(t.channelsLive)} WHERE target_id = $1`,
        [input.childId],
      );

      await tx.query("SELECT pg_notify($1::text, $2::text)", [
        this.wfWatchChannel(input.rootDefinitionName),
        input.childId,
      ]);

      return true;
    });
  }

  async terminateChildWorkflow(
    input: ChildWorkflowTerminateInput,
  ): Promise<boolean> {
    const t = this.naming.workflowTableNames(input.rootDefinitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const fenced = await tx.query<{ id: string }>(
        `SELECT id FROM ${this.q(t.live)} WHERE id = $1 AND lease_epoch = $2::bigint`,
        [input.rootWorkflowId, input.rootExpectedLeaseEpoch],
      );
      if (fenced.rowCount === 0) {
        return false;
      }

      const descRes = await tx.query<{ id: string }>(
        `WITH RECURSIVE subtree AS (
           SELECT id FROM ${this.q(t.childrenLive)} WHERE id = $1
           UNION ALL
           SELECT c.id FROM ${this.q(t.childrenLive)} c
           INNER JOIN subtree s ON c.parent_id = s.id
         )
         SELECT id FROM subtree`,
        [input.childId],
      );
      const ids = descRes.rows.map((r) => r.id);
      if (ids.length === 0) {
        return true;
      }

      const nowIso = new Date().toISOString();
      await tx.query(
        `UPDATE ${this.q(t.childrenLive)}
         SET status = 'terminated',
             termination_reason = $2::text,
             terminated_at = $3::timestamptz
         WHERE id = ANY($1::text[])
           AND status NOT IN ('completed', 'failed', 'terminated')`,
        [ids, input.reason, nowIso],
      );

      await tx.query(
        `UPDATE ${this.q(t.haltsLive)}
         SET status = 'abandoned', updated_at = $2::timestamptz
         WHERE workflow_id = ANY($1::text[]) AND comp_id IS NULL AND status = 'pending'`,
        [ids, nowIso],
      );

      await tx.query(
        `DELETE FROM ${this.q(t.channelsLive)} WHERE target_id = ANY($1::text[])`,
        [ids],
      );

      const watchChannel = this.wfWatchChannel(input.rootDefinitionName);
      for (const cid of ids) {
        await tx.query("SELECT pg_notify($1::text, $2::text)", [
          watchChannel,
          cid,
        ]);
      }

      return true;
    });
  }

  // ---------------------------------------------------------------------------
  // STEP COMPENSATION BLOCK RUNTIME & OPERATOR ACTIONS
  // ---------------------------------------------------------------------------

  async upsertStepCompensation(
    input: StepCompensationUpsertInput,
  ): Promise<ClaimedStepCompensationSnapshot | null> {
    const t = this.naming.workflowTableNames(input.rootDefinitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const fenced = await tx.query<{ id: string }>(
        `SELECT id FROM ${this.q(t.live)} WHERE id = $1 AND lease_epoch = $2::bigint`,
        [input.rootWorkflowId, input.rootExpectedLeaseEpoch],
      );
      if (fenced.rowCount === 0) {
        return null;
      }

      await tx.query(
        `INSERT INTO ${this.q(t.compLive)} (
           id, workflow_id, step_name, status, args, info, started_at
         ) VALUES (
           $1, $2, $3, 'running', $4::jsonb, $5::jsonb, NOW()
         )
         ON CONFLICT (id) DO NOTHING`,
        [
          input.compId,
          input.rootWorkflowId,
          input.stepName,
          encodeJsonbParam(input.args),
          encodeJsonbParam(input.info),
        ],
      );

      const compRes = await tx.query<Record<string, unknown>>(
        `SELECT
           id, workflow_id, step_name, status, last_seq,
           args, (args IS NULL) AS args_is_null,
           result, (result IS NULL) AS result_is_null, result_defined,
           info, attributes, events, patches, created_at, started_at
         FROM ${this.q(t.compLive)}
         WHERE id = $1
         LIMIT 1`,
        [input.compId],
      );
      const row = compRes.rows[0];
      if (!row) {
        return null;
      }

      const evRes = await tx.query<Record<string, unknown>>(
        `SELECT seq, kind, slot, payload, (payload IS NULL) AS payload_is_null, created_at
         FROM ${this.q(t.eventsLive)}
         WHERE workflow_id = $1
         ORDER BY seq ASC`,
        [input.compId],
      );

      const history: WorkflowReplayEvent[] = evRes.rows.map((ev) => ({
        seq: Number(ev.seq),
        kind: ev.kind as string,
        slot: (ev.slot as string | null) ?? null,
        payload: decodeJsonbValue(ev.payload, Boolean(ev.payload_is_null)),
        createdAt: toDate(ev.created_at),
      }));

      return {
        id: row.id as string,
        workflowId: row.workflow_id as WorkflowId,
        stepName: row.step_name as string,
        status: row.status as CompensationBlockStatus,
        lastSeq: Number(row.last_seq),
        args: decodeJsonbValue(row.args, Boolean(row.args_is_null)),
        result: decodeSettledResult(
          row.result,
          Boolean(row.result_is_null),
          Boolean(row.result_defined),
        ),
        resultDefined: Boolean(row.result_defined),
        info: row.info ?? null,
        attributes: (row.attributes as Record<string, unknown> | null) ?? {},
        events: (row.events as Record<string, boolean> | null) ?? {},
        patches: (row.patches as Record<string, boolean> | null) ?? {},
        createdAt: toDate(row.created_at),
        startedAt: toDate(row.started_at ?? row.created_at),
        history,
      };
    });
  }

  async commitStepCompensationBatch(
    input: StepCompensationBatchCommitInput,
  ): Promise<boolean> {
    const t = this.naming.workflowTableNames(input.rootDefinitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const fenced = await tx.query<{ id: string }>(
        `SELECT id FROM ${this.q(t.live)} WHERE id = $1 AND lease_epoch = $2::bigint`,
        [input.rootWorkflowId, input.rootExpectedLeaseEpoch],
      );
      if (fenced.rowCount === 0) {
        return false;
      }

      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.q(t.compLive)}
         SET last_seq = $2::int,
             attributes = $3::jsonb,
             events = $4::jsonb,
             patches = $5::jsonb
         WHERE id = $1
           AND status NOT IN ('completed', 'skipped')
         RETURNING id`,
        [
          input.compId,
          input.newLastSeq,
          JSON.stringify(input.attributes),
          JSON.stringify(input.events),
          JSON.stringify(input.patches),
        ],
      );
      if (updated.rowCount === 0) {
        return false;
      }

      await this.insertWorkflowEvents(
        tx,
        t.eventsLive,
        input.compId,
        input.newEvents,
      );

      await this.executeOutboundCommands(tx, input.outboundCommands);

      await tx.query(
        `UPDATE ${this.q(t.haltsLive)}
         SET status = 'resolved', updated_at = NOW()
         WHERE comp_id = $1
           AND status = 'pending'
           AND (after_step_id IS NULL OR after_step_id < $2::int)`,
        [input.compId, input.newLastSeq],
      );

      if (this.hasWatchRelevantEvents(input.newEvents)) {
        await tx.query("SELECT pg_notify($1::text, $2::text)", [
          this.wfWatchChannel(input.rootDefinitionName),
          input.compId,
        ]);
      }

      return true;
    });
  }

  async haltStepCompensation(
    input: StepCompensationHaltInput,
  ): Promise<boolean> {
    const t = this.naming.workflowTableNames(input.rootDefinitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const fenced = await tx.query<{ id: string }>(
        `SELECT id FROM ${this.q(t.live)} WHERE id = $1 AND lease_epoch = $2::bigint`,
        [input.rootWorkflowId, input.rootExpectedLeaseEpoch],
      );
      if (fenced.rowCount === 0) {
        return false;
      }

      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.q(t.compLive)}
         SET status = 'halted',
             last_seq = $2::int,
             halted_at = NOW(),
             attributes = $3::jsonb,
             events = $4::jsonb,
             patches = $5::jsonb
         WHERE id = $1
           AND status NOT IN ('completed', 'skipped')
         RETURNING id`,
        [
          input.compId,
          input.lastSeq,
          JSON.stringify(input.attributes),
          JSON.stringify(input.events),
          JSON.stringify(input.patches),
        ],
      );
      if (updated.rowCount === 0) {
        return false;
      }

      await this.insertWorkflowEvents(
        tx,
        t.eventsLive,
        input.compId,
        input.newEvents,
      );
      await this.executeOutboundCommands(tx, input.outboundCommands);

      const nextHalt = await tx.query<{ next_id: number }>(
        `SELECT COALESCE(MAX(id), 0)::int + 1 AS next_id
         FROM ${this.q(t.haltsLive)}
         WHERE comp_id = $1`,
        [input.compId],
      );
      const haltId = Number(nextHalt.rows[0]?.next_id ?? 1);

      await tx.query(
        `INSERT INTO ${this.q(t.haltsLive)} (
           id, workflow_id, comp_id, after_step_id, status,
           error_type, error_message, error_stacktrace, error_details
         ) VALUES (
           $1::int, $2, $3, $4::int, 'pending',
           $5, $6, $7, $8::jsonb
         )`,
        [
          haltId,
          input.rootWorkflowId,
          input.compId,
          input.lastSeq,
          input.errorType,
          input.errorMessage,
          input.errorStacktrace,
          encodeJsonbParam(input.errorDetails),
        ],
      );

      if (this.hasWatchRelevantEvents(input.newEvents)) {
        await tx.query("SELECT pg_notify($1::text, $2::text)", [
          this.wfWatchChannel(input.rootDefinitionName),
          input.compId,
        ]);
      }

      return true;
    });
  }

  async finalizeStepCompensation(
    input: StepCompensationFinalizeInput,
  ): Promise<boolean> {
    const t = this.naming.workflowTableNames(input.rootDefinitionName);

    return this.transport.transaction(async (_raw, tx) => {
      const fenced = await tx.query<{ id: string }>(
        `SELECT id FROM ${this.q(t.live)} WHERE id = $1 AND lease_epoch = $2::bigint`,
        [input.rootWorkflowId, input.rootExpectedLeaseEpoch],
      );
      if (fenced.rowCount === 0) {
        return false;
      }

      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.q(t.compLive)}
         SET status = 'completed',
             result = $2::jsonb,
             result_defined = $3::boolean,
             attributes = $4::jsonb,
             events = $5::jsonb,
             patches = $6::jsonb,
             completed_at = NOW()
         WHERE id = $1
           AND status NOT IN ('completed', 'skipped')
         RETURNING id`,
        [
          input.compId,
          encodeJsonbParam(input.result),
          Boolean(input.resultDefined),
          JSON.stringify(input.attributes),
          JSON.stringify(input.events),
          JSON.stringify(input.patches),
        ],
      );
      if (updated.rowCount === 0) {
        return false;
      }

      await this.insertWorkflowEvents(
        tx,
        t.eventsLive,
        input.compId,
        input.newEvents,
      );
      await this.executeOutboundCommands(tx, input.outboundCommands);

      await tx.query(
        `UPDATE ${this.q(t.haltsLive)}
         SET status = 'resolved', updated_at = NOW()
         WHERE comp_id = $1 AND status = 'pending'`,
        [input.compId],
      );

      await tx.query(
        `DELETE FROM ${this.q(t.channelsLive)} WHERE target_id = $1`,
        [input.compId],
      );

      await tx.query("SELECT pg_notify($1::text, $2::text)", [
        this.wfWatchChannel(input.rootDefinitionName),
        input.compId,
      ]);

      return true;
    });
  }

  async skipStepCompensation(
    raw: TRaw,
    workflowDefinitionNames: readonly string[],
    stepName: string,
    compId: string,
    result: unknown,
    resultDefined: boolean,
  ): Promise<SkipOutcome<StepCompensationTerminalStatus>> {
    const exec = this.execFor(raw);

    for (const wfName of workflowDefinitionNames) {
      const t = this.naming.workflowTableNames(wfName);

      const skipped = await exec.query<{ workflow_id: string }>(
        `UPDATE ${this.q(t.compLive)}
         SET status = 'skipped',
             result = $3::jsonb,
             result_defined = $4::boolean,
             skipped_at = NOW()
         WHERE id = $1
           AND step_name = $2
           AND status NOT IN ('completed', 'skipped')
         RETURNING workflow_id`,
        [compId, stepName, encodeJsonbParam(result), resultDefined],
      );

      if (skipped.rows[0]) {
        const rootWfId = skipped.rows[0].workflow_id;

        await exec.query(
          `UPDATE ${this.q(t.haltsLive)}
           SET status = 'skipped', updated_at = NOW()
           WHERE comp_id = $1 AND status = 'pending'`,
          [compId],
        );

        await exec.query(
          `DELETE FROM ${this.q(t.channelsLive)} WHERE target_id = $1`,
          [compId],
        );

        // Terminate any active children spawned by this compensation block.
        await exec.query(
          `WITH RECURSIVE descendants AS (
             SELECT id FROM ${this.q(t.childrenLive)} WHERE parent_id = $1
             UNION ALL
             SELECT c.id FROM ${this.q(t.childrenLive)} c
             INNER JOIN descendants d ON c.parent_id = d.id
           )
           UPDATE ${this.q(t.childrenLive)}
           SET status = 'terminated',
               termination_reason = 'terminated_by_parent',
               terminated_at = NOW()
           WHERE id IN (SELECT id FROM descendants)
             AND status NOT IN ('completed', 'failed', 'terminated')`,
          [compId],
        );

        // Wake the owning root workflow (even if it halted waiting on this comp block!).
        await exec.query(
          `UPDATE ${this.q(t.live)}
           SET status = 'running',
               wake_at = NOW()
           WHERE id = $1
             AND (status = 'halted' OR lease_owner IS NULL)`,
          [rootWfId],
        );

        await exec.query("SELECT pg_notify($1::text, $2::text)", [
          this.wfWatchChannel(wfName),
          compId,
        ]);
        await exec.query("SELECT pg_notify($1::text, $2::text)", [
          this.engineChannel,
          `comp_skip:${wfName}:${rootWfId}:${compId}`,
        ]);
        return { status: "skipped" };
      }

      const liveTerm = await exec.query<{ status: string }>(
        `SELECT status FROM ${this.q(t.compLive)} WHERE id = $1 AND step_name = $2 LIMIT 1`,
        [compId, stepName],
      );
      if (liveTerm.rows[0]) {
        return {
          status: "already_terminal",
          current: liveTerm.rows[0].status as StepCompensationTerminalStatus,
        };
      }

      const archTerm = await exec.query<{ status: string }>(
        `SELECT status FROM ${this.q(t.compArchive)} WHERE id = $1 AND step_name = $2 ORDER BY finished_at DESC LIMIT 1`,
        [compId, stepName],
      );
      if (archTerm.rows[0]) {
        return {
          status: "already_terminal",
          current: archTerm.rows[0].status as StepCompensationTerminalStatus,
        };
      }
    }

    return { status: "not_found" };
  }

  // ---------------------------------------------------------------------------
  // REQUESTS RUNTIME & OPERATOR ACTIONS
  // ---------------------------------------------------------------------------

  private async wakeOwningWorkflowForRequest(
    tx: SqlExecutor,
    workflowDefinitionName: string | null,
    workflowId: string | null,
  ): Promise<void> {
    if (!workflowDefinitionName || !workflowId) return;
    const wt = this.naming.workflowTableNames(workflowDefinitionName);
    await tx.query(
      `UPDATE ${this.q(wt.live)}
       SET wake_at = NOW()
       WHERE id = $1
         AND status = 'running'
         AND lease_owner IS NULL`,
      [workflowId],
    );
    await tx.query("SELECT pg_notify($1::text, $2::text)", [
      this.engineChannel,
      `req:${workflowDefinitionName}:${workflowId}`,
    ]);
  }

  private mapRequestStateSnapshot(
    row: Record<string, unknown>,
  ): RequestStateSnapshot {
    return {
      id: row.id as string,
      status: row.status as RequestStatus,
      attemptCount: Number(row.attempt_count ?? 0),
      response: decodeSettledResult(
        row.response,
        Boolean(row.response_is_null),
        Boolean(row.response_defined),
      ),
      responseDefined: Boolean(row.response_defined),
      cancelledReason:
        (row.cancelled_reason as RequestCancellationReason | null) ?? null,
    };
  }

  async upsertRequest(input: RequestUpsertInput): Promise<RequestStateSnapshot> {
    const t = this.naming.requestTableNames(input.requestName);

    return this.transport.transaction(async (_raw, tx) => {
      const arch = await tx.query<Record<string, unknown>>(
        `SELECT id, status, attempt_count, response, (response IS NULL) AS response_is_null, response_defined, cancelled_reason
         FROM ${this.q(t.archive)}
         WHERE id = $1
         ORDER BY finished_at DESC
         LIMIT 1`,
        [input.requestId],
      );
      if (arch.rows[0]) {
        return this.mapRequestStateSnapshot(arch.rows[0]);
      }

      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO ${this.q(t.live)} (
           id, workflow_id, workflow_definition, status, priority, payload, deadline_at
         ) VALUES (
           $1, $2, $3, 'pending', $4::int, $5::jsonb, $6::timestamptz
         )
         ON CONFLICT (id) DO NOTHING
         RETURNING id`,
        [
          input.requestId,
          input.workflowId,
          input.workflowDefinitionName,
          input.priority,
          encodeJsonbParam(input.payload),
          input.deadlineAt ? input.deadlineAt.toISOString() : null,
        ],
      );

      if (inserted.rowCount > 0) {
        await tx.query("SELECT pg_notify($1::text, $2::text)", [
          this.reqChannel("ntr", input.requestName),
          input.requestId,
        ]);
      }

      const live = await tx.query<Record<string, unknown>>(
        `SELECT id, status, attempt_count, response, (response IS NULL) AS response_is_null, response_defined, cancelled_reason
         FROM ${this.q(t.live)}
         WHERE id = $1
         LIMIT 1`,
        [input.requestId],
      );
      if (live.rows[0]) {
        return this.mapRequestStateSnapshot(live.rows[0]);
      }

      const archAfter = await tx.query<Record<string, unknown>>(
        `SELECT id, status, attempt_count, response, (response IS NULL) AS response_is_null, response_defined, cancelled_reason
         FROM ${this.q(t.archive)}
         WHERE id = $1
         ORDER BY finished_at DESC
         LIMIT 1`,
        [input.requestId],
      );
      if (archAfter.rows[0]) {
        return this.mapRequestStateSnapshot(archAfter.rows[0]);
      }

      throw new Error(`Failed to upsert request "${input.requestName}" (${input.requestId})`);
    });
  }

  async fetchRequestState(
    requestName: string,
    requestId: string,
  ): Promise<RequestStateSnapshot | null> {
    const t = this.naming.requestTableNames(requestName);
    const live = await this.transport.query<Record<string, unknown>>(
      `SELECT id, status, attempt_count, response, (response IS NULL) AS response_is_null, response_defined, cancelled_reason
       FROM ${this.q(t.live)}
       WHERE id = $1
       LIMIT 1`,
      [requestId],
    );
    if (live.rows[0]) {
      return this.mapRequestStateSnapshot(live.rows[0]);
    }
    const arch = await this.transport.query<Record<string, unknown>>(
      `SELECT id, status, attempt_count, response, (response IS NULL) AS response_is_null, response_defined, cancelled_reason
       FROM ${this.q(t.archive)}
       WHERE id = $1
       ORDER BY finished_at DESC
       LIMIT 1`,
      [requestId],
    );
    return arch.rows[0] ? this.mapRequestStateSnapshot(arch.rows[0]) : null;
  }

  async claimEligibleRequests(
    requestName: string,
    workerId: string,
    leaseSeconds: number,
    limit: number,
  ): Promise<readonly ClaimedRequestTask[]> {
    if (limit <= 0) return [];
    const t = this.naming.requestTableNames(requestName);

    return this.transport.transaction(async (_raw, tx) => {
      const claimed = await tx.query<Record<string, unknown>>(
        `WITH candidates AS (
           SELECT id
           FROM ${this.q(t.live)}
           WHERE (
             (status = 'pending' AND eligible_at <= NOW())
             OR (status = 'claimed' AND lease_expires_at IS NOT NULL AND lease_expires_at <= NOW())
           )
             AND (deadline_at IS NULL OR deadline_at > NOW())
           ORDER BY priority DESC, created_at ASC, id ASC
           LIMIT $3::int
           FOR UPDATE SKIP LOCKED
         )
         UPDATE ${this.q(t.live)} AS r
         SET status = 'claimed',
             attempt_count = r.attempt_count + 1,
             lease_owner = $1::text,
             lease_expires_at = NOW() + make_interval(secs => $2::double precision),
             claimed_at = COALESCE(r.claimed_at, NOW())
         FROM candidates
         WHERE r.id = candidates.id
         RETURNING
           r.id,
           r.workflow_id,
           r.workflow_definition,
           r.attempt_count,
           r.payload,
           (r.payload IS NULL) AS payload_is_null,
           r.created_at,
           r.deadline_at`,
        [workerId, leaseSeconds, limit],
      );

      const tasks: ClaimedRequestTask[] = [];
      for (const row of claimed.rows) {
        const reqId = row.id as string;
        const attemptNumber = Number(row.attempt_count);
        // Write-ahead attempt start BEFORE returning task to worker!
        await tx.query(
          `INSERT INTO ${this.q(t.attemptsLive)} (
             request_id, attempt_number, manual, started_at
           ) VALUES ($1, $2::int, FALSE, NOW())`,
          [reqId, attemptNumber],
        );

        tasks.push({
          id: reqId,
          requestName,
          workflowId: (row.workflow_id as string | null) ?? null,
          workflowDefinitionName:
            (row.workflow_definition as string | null) ?? null,
          attemptNumber,
          payload: decodeJsonbValue(row.payload, Boolean(row.payload_is_null)),
          createdAt: toDate(row.created_at),
          deadlineAt: toDateOrNull(row.deadline_at),
        });
      }

      return tasks;
    });
  }

  private async moveRequestAttemptsToArchive(
    tx: SqlExecutor,
    requestName: string,
    requestId: string,
    finishedAtIso: string,
  ): Promise<void> {
    const t = this.naming.requestTableNames(requestName);
    await tx.query(
      `WITH moved AS (
         DELETE FROM ${this.q(t.attemptsLive)}
         WHERE request_id = $1
         RETURNING *
       )
       INSERT INTO ${this.q(t.attemptsArchive)} (
         finished_at, request_id, attempt_number, manual, code, message,
         error_type, details, started_at, failed_at
       )
       SELECT
         $2::timestamptz, request_id, attempt_number, manual, code, message,
         error_type, details, started_at, failed_at
       FROM moved`,
      [requestId, finishedAtIso],
    );
  }

  async completeRequestAttempt(
    requestName: string,
    requestId: string,
    attemptNumber: number,
    response: unknown,
    responseDefined: boolean,
  ): Promise<boolean> {
    const t = this.naming.requestTableNames(requestName);

    return this.transport.transaction(async (_raw, tx) => {
      const finishedAtIso = new Date().toISOString();
      const moved = await tx.query<{
        id: string;
        workflow_id: string | null;
        workflow_definition: string | null;
      }>(
        `WITH deleted_req AS (
           DELETE FROM ${this.q(t.live)}
           WHERE id = $1
             AND status = 'claimed'
             AND attempt_count = $2::int
           RETURNING *
         )
         INSERT INTO ${this.q(t.archive)} (
           finished_at, id, workflow_id, workflow_definition, status, priority,
           attempt_count, payload, response, response_defined, cancelled_reason,
           created_at, claimed_at, resolved_at, manual_at, cancelled_at, deadline_at
         )
         SELECT
           $3::timestamptz, id, workflow_id, workflow_definition, 'resolved', priority,
           attempt_count, payload, $4::jsonb, $5::boolean, NULL,
           created_at, claimed_at, $3::timestamptz, manual_at, NULL, deadline_at
         FROM deleted_req
         RETURNING id, workflow_id, workflow_definition`,
        [
          requestId,
          attemptNumber,
          finishedAtIso,
          encodeJsonbParam(response),
          responseDefined,
        ],
      );

      if (!moved.rows[0]) {
        return false;
      }

      await this.moveRequestAttemptsToArchive(
        tx,
        requestName,
        requestId,
        finishedAtIso,
      );
      await this.wakeOwningWorkflowForRequest(
        tx,
        moved.rows[0].workflow_definition,
        moved.rows[0].workflow_id,
      );
      await tx.query("SELECT pg_notify($1::text, $2::text)", [
        this.reqChannel("ntrs", requestName),
        requestId,
      ]);
      return true;
    });
  }

  async recordRequestAttemptFailure(
    input: RequestAttemptFailureInput,
  ): Promise<boolean> {
    const t = this.naming.requestTableNames(input.requestName);

    return this.transport.transaction(async (_raw, tx) => {
      const nextStatus = input.escalateToManual ? "manual" : "pending";
      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.q(t.live)}
         SET status = $3::text,
             lease_owner = NULL,
             lease_expires_at = NULL,
             eligible_at = COALESCE($4::timestamptz, NOW()),
             manual_at = CASE WHEN $3::text = 'manual' THEN COALESCE(manual_at, NOW()) ELSE manual_at END
         WHERE id = $1
           AND status = 'claimed'
           AND attempt_count = $2::int
         RETURNING id`,
        [
          input.requestId,
          input.attemptNumber,
          nextStatus,
          input.nextEligibleAt ? input.nextEligibleAt.toISOString() : null,
        ],
      );

      if (updated.rowCount === 0) {
        return false;
      }

      await tx.query(
        `UPDATE ${this.q(t.attemptsLive)}
         SET manual = $3::boolean,
             code = $4::text,
             message = $5::text,
             error_type = $6::text,
             details = $7::jsonb,
             failed_at = NOW()
         WHERE request_id = $1 AND attempt_number = $2::int`,
        [
          input.requestId,
          input.attemptNumber,
          input.escalateToManual,
          input.code,
          input.message,
          input.errorType,
          encodeJsonbParam(input.details),
        ],
      );

      return true;
    });
  }

  async cancelRequest(
    requestName: string,
    requestId: string,
    reason: RequestCancellationReason,
  ): Promise<RequestCancelResult> {
    const t = this.naming.requestTableNames(requestName);

    return this.transport.transaction(async (_raw, tx) => {
      const finishedAtIso = new Date().toISOString();
      const moved = await tx.query<{ id: string; attempt_count: number }>(
        `WITH deleted_req AS (
           DELETE FROM ${this.q(t.live)}
           WHERE id = $1
           RETURNING *
         )
         INSERT INTO ${this.q(t.archive)} (
           finished_at, id, workflow_id, workflow_definition, status, priority,
           attempt_count, payload, response, response_defined, cancelled_reason,
           created_at, claimed_at, resolved_at, manual_at, cancelled_at, deadline_at
         )
         SELECT
           $2::timestamptz, id, workflow_id, workflow_definition, 'cancelled', priority,
           attempt_count, payload, NULL, FALSE, $3::text,
           created_at, claimed_at, NULL, manual_at, $2::timestamptz, deadline_at
         FROM deleted_req
         RETURNING id, attempt_count`,
        [requestId, finishedAtIso, reason],
      );

      if (moved.rows[0]) {
        await this.moveRequestAttemptsToArchive(
          tx,
          requestName,
          requestId,
          finishedAtIso,
        );
        await tx.query("SELECT pg_notify($1::text, $2::text)", [
          this.reqChannel("ntra", requestName),
          requestId,
        ]);
        await tx.query("SELECT pg_notify($1::text, $2::text)", [
          this.reqChannel("ntrs", requestName),
          requestId,
        ]);
        return {
          status: "cancelled",
          attemptCount: Number(moved.rows[0].attempt_count),
        };
      }

      const arch = await tx.query<Record<string, unknown>>(
        `SELECT status, attempt_count, response, (response IS NULL) AS response_is_null, response_defined
         FROM ${this.q(t.archive)}
         WHERE id = $1
         ORDER BY finished_at DESC
         LIMIT 1`,
        [requestId],
      );
      if (arch.rows[0]) {
        const r = arch.rows[0];
        if (r.status === "resolved") {
          return {
            status: "already_resolved",
            response: decodeSettledResult(
              r.response,
              Boolean(r.response_is_null),
              Boolean(r.response_defined),
            ),
            responseDefined: Boolean(r.response_defined),
            attemptCount: Number(r.attempt_count ?? 0),
          };
        }
        return {
          status: "already_cancelled",
          attemptCount: Number(r.attempt_count ?? 0),
        };
      }

      return { status: "not_found" };
    });
  }

  async resolveRequest(
    raw: TRaw,
    requestName: string,
    requestId: string,
    response: unknown,
    responseDefined: boolean,
  ): Promise<RequestResolveOutcome> {
    const exec = this.execFor(raw);
    const t = this.naming.requestTableNames(requestName);
    const finishedAtIso = new Date().toISOString();

    const moved = await exec.query<{
      id: string;
      workflow_id: string | null;
      workflow_definition: string | null;
    }>(
      `WITH deleted_req AS (
         DELETE FROM ${this.q(t.live)}
         WHERE id = $1
         RETURNING *
       )
       INSERT INTO ${this.q(t.archive)} (
         finished_at, id, workflow_id, workflow_definition, status, priority,
         attempt_count, payload, response, response_defined, cancelled_reason,
         created_at, claimed_at, resolved_at, manual_at, cancelled_at, deadline_at
       )
       SELECT
         $2::timestamptz, id, workflow_id, workflow_definition, 'resolved', priority,
         attempt_count, payload, $3::jsonb, $4::boolean, NULL,
         created_at, claimed_at, $2::timestamptz, manual_at, NULL, deadline_at
       FROM deleted_req
       RETURNING id, workflow_id, workflow_definition`,
      [requestId, finishedAtIso, encodeJsonbParam(response), responseDefined],
    );

    if (moved.rows[0]) {
      await this.moveRequestAttemptsToArchive(
        exec,
        requestName,
        requestId,
        finishedAtIso,
      );
      await this.wakeOwningWorkflowForRequest(
        exec,
        moved.rows[0].workflow_definition,
        moved.rows[0].workflow_id,
      );
      await exec.query("SELECT pg_notify($1::text, $2::text)", [
        this.reqChannel("ntra", requestName),
        requestId,
      ]);
      await exec.query("SELECT pg_notify($1::text, $2::text)", [
        this.reqChannel("ntrs", requestName),
        requestId,
      ]);
      return { status: "resolved" };
    }

    const arch = await exec.query<{ status: string }>(
      `SELECT status FROM ${this.q(t.archive)} WHERE id = $1 ORDER BY finished_at DESC LIMIT 1`,
      [requestId],
    );
    if (arch.rows[0]) {
      return {
        status: "already_terminal",
        current: arch.rows[0].status as "resolved" | "cancelled",
      };
    }

    return { status: "not_found" };
  }

  async escalateRequestToManual(
    raw: TRaw,
    requestName: string,
    requestId: string,
    escalation: RequestManualEscalationRecord,
  ): Promise<RequestEscalateToManualOutcome> {
    const exec = this.execFor(raw);
    const t = this.naming.requestTableNames(requestName);

    const updated = await exec.query<{ attempt_count: number }>(
      `UPDATE ${this.q(t.live)}
       SET status = 'manual',
           lease_owner = NULL,
           lease_expires_at = NULL,
           manual_at = COALESCE(manual_at, NOW())
       WHERE id = $1
       RETURNING attempt_count`,
      [requestId],
    );

    if (updated.rows[0]) {
      const nextNum = await exec.query<{ next_num: number }>(
        `SELECT COALESCE(MAX(attempt_number), 0)::int + 1 AS next_num
         FROM ${this.q(t.attemptsLive)}
         WHERE request_id = $1`,
        [requestId],
      );
      const attemptNum = Number(nextNum.rows[0]?.next_num ?? 1);
      await exec.query(
        `INSERT INTO ${this.q(t.attemptsLive)} (
           request_id, attempt_number, manual, code, message, error_type, details, started_at, failed_at
         ) VALUES ($1, $2::int, TRUE, $3::text, $4::text, $5::text, $6::jsonb, NOW(), NOW())`,
        [
          requestId,
          attemptNum,
          escalation.code,
          escalation.message,
          escalation.errorType,
          encodeJsonbParam(escalation.details),
        ],
      );

      await exec.query("SELECT pg_notify($1::text, $2::text)", [
        this.reqChannel("ntra", requestName),
        requestId,
      ]);
      return { status: "manual" };
    }

    const arch = await exec.query<{ status: string }>(
      `SELECT status FROM ${this.q(t.archive)} WHERE id = $1 ORDER BY finished_at DESC LIMIT 1`,
      [requestId],
    );
    if (arch.rows[0]) {
      return {
        status: "already_terminal",
        current: arch.rows[0].status as "resolved" | "cancelled",
      };
    }

    return { status: "not_found" };
  }

  async subscribeRequestNotify(
    requestName: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(this.reqChannel("ntr", requestName), callback);
  }

  async subscribeRequestSettlement(
    requestName: string,
    callback: (requestId: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(
      this.reqChannel("ntrs", requestName),
      callback,
    );
  }

  async subscribeRequestAbort(
    requestName: string,
    callback: (requestId: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(
      this.reqChannel("ntra", requestName),
      callback,
    );
  }

  // ---------------------------------------------------------------------------
  // REQUEST COMPENSATION RUNTIME & OPERATOR ACTIONS
  // ---------------------------------------------------------------------------

  private mapRequestCompStateSnapshot(
    row: Record<string, unknown>,
  ): RequestCompStateSnapshot {
    return {
      id: row.id as string,
      requestId: row.request_id as string,
      status: row.status as RequestCompensationStatus,
      result: decodeSettledResult(
        row.result,
        Boolean(row.result_is_null),
        Boolean(row.result_defined),
      ),
      resultDefined: Boolean(row.result_defined),
    };
  }

  async upsertRequestCompensation(
    input: RequestCompUpsertInput,
  ): Promise<RequestCompStateSnapshot> {
    const t = this.naming.requestTableNames(input.requestName);

    return this.transport.transaction(async (_raw, tx) => {
      const arch = await tx.query<Record<string, unknown>>(
        `SELECT id, request_id, status, result, (result IS NULL) AS result_is_null, result_defined
         FROM ${this.q(t.compArchive)}
         WHERE id = $1 OR request_id = $2
         ORDER BY finished_at DESC
         LIMIT 1`,
        [input.compId, input.requestId],
      );
      if (arch.rows[0]) {
        return this.mapRequestCompStateSnapshot(arch.rows[0]);
      }

      const inserted = await tx.query<{ id: string }>(
        `INSERT INTO ${this.q(t.compLive)} (
           id, request_id, workflow_id, workflow_definition, status, payload, forward_info
         ) VALUES (
           $1, $2, $3, $4, 'pending', $5::jsonb, $6::jsonb
         )
         ON CONFLICT (request_id) DO NOTHING
         RETURNING id`,
        [
          input.compId,
          input.requestId,
          input.workflowId,
          input.workflowDefinitionName,
          encodeJsonbParam(input.payload),
          JSON.stringify(input.forwardInfo),
        ],
      );

      if (inserted.rowCount > 0) {
        await tx.query("SELECT pg_notify($1::text, $2::text)", [
          this.reqChannel("ntrc", input.requestName),
          input.compId,
        ]);
      }

      const live = await tx.query<Record<string, unknown>>(
        `SELECT id, request_id, status, result, (result IS NULL) AS result_is_null, result_defined
         FROM ${this.q(t.compLive)}
         WHERE request_id = $1
         LIMIT 1`,
        [input.requestId],
      );
      if (live.rows[0]) {
        return this.mapRequestCompStateSnapshot(live.rows[0]);
      }

      const archAfter = await tx.query<Record<string, unknown>>(
        `SELECT id, request_id, status, result, (result IS NULL) AS result_is_null, result_defined
         FROM ${this.q(t.compArchive)}
         WHERE request_id = $1
         ORDER BY finished_at DESC
         LIMIT 1`,
        [input.requestId],
      );
      if (archAfter.rows[0]) {
        return this.mapRequestCompStateSnapshot(archAfter.rows[0]);
      }

      throw new Error(
        `Failed to upsert request compensation "${input.requestName}" (${input.requestId})`,
      );
    });
  }

  async fetchRequestCompState(
    requestName: string,
    compId: string,
  ): Promise<RequestCompStateSnapshot | null> {
    const t = this.naming.requestTableNames(requestName);
    const live = await this.transport.query<Record<string, unknown>>(
      `SELECT id, request_id, status, result, (result IS NULL) AS result_is_null, result_defined
       FROM ${this.q(t.compLive)}
       WHERE id = $1
       LIMIT 1`,
      [compId],
    );
    if (live.rows[0]) {
      return this.mapRequestCompStateSnapshot(live.rows[0]);
    }
    const arch = await this.transport.query<Record<string, unknown>>(
      `SELECT id, request_id, status, result, (result IS NULL) AS result_is_null, result_defined
       FROM ${this.q(t.compArchive)}
       WHERE id = $1
       ORDER BY finished_at DESC
       LIMIT 1`,
      [compId],
    );
    return arch.rows[0] ? this.mapRequestCompStateSnapshot(arch.rows[0]) : null;
  }

  async claimEligibleRequestComps(
    requestName: string,
    workerId: string,
    leaseSeconds: number,
    limit: number,
  ): Promise<readonly ClaimedRequestCompTask[]> {
    if (limit <= 0) return [];
    const t = this.naming.requestTableNames(requestName);

    return this.transport.transaction(async (_raw, tx) => {
      const claimed = await tx.query<Record<string, unknown>>(
        `WITH candidates AS (
           SELECT id
           FROM ${this.q(t.compLive)}
           WHERE (
             (status = 'pending' AND eligible_at <= NOW())
             OR (status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= NOW())
           )
           ORDER BY created_at ASC, id ASC
           LIMIT $3::int
           FOR UPDATE SKIP LOCKED
         )
         UPDATE ${this.q(t.compLive)} AS c
         SET status = 'running',
             attempt_count = c.attempt_count + 1,
             lease_owner = $1::text,
             lease_expires_at = NOW() + make_interval(secs => $2::double precision),
             started_at = COALESCE(c.started_at, NOW())
         FROM candidates
         WHERE c.id = candidates.id
         RETURNING
           c.id,
           c.request_id,
           c.workflow_id,
           c.workflow_definition,
           c.attempt_count,
           c.payload,
           (c.payload IS NULL) AS payload_is_null,
           c.forward_info,
           c.created_at`,
        [workerId, leaseSeconds, limit],
      );

      const tasks: ClaimedRequestCompTask[] = [];
      for (const row of claimed.rows) {
        const compId = row.id as string;
        const reqId = row.request_id as string;
        const attemptNumber = Number(row.attempt_count);
        await tx.query(
          `INSERT INTO ${this.q(t.compAttemptsLive)} (
             comp_id, request_id, attempt_number, manual, started_at
           ) VALUES ($1, $2, $3::int, FALSE, NOW())`,
          [compId, reqId, attemptNumber],
        );

        tasks.push({
          id: compId,
          requestId: reqId,
          requestName,
          workflowId: (row.workflow_id as string | null) ?? null,
          workflowDefinitionName:
            (row.workflow_definition as string | null) ?? null,
          attemptNumber,
          payload: decodeJsonbValue(row.payload, Boolean(row.payload_is_null)),
          forwardInfo: row.forward_info as ClaimedRequestCompTask["forwardInfo"],
          createdAt: toDate(row.created_at),
        });
      }

      return tasks;
    });
  }

  private async moveRequestCompAttemptsToArchive(
    tx: SqlExecutor,
    requestName: string,
    compId: string,
    finishedAtIso: string,
  ): Promise<void> {
    const t = this.naming.requestTableNames(requestName);
    await tx.query(
      `WITH moved AS (
         DELETE FROM ${this.q(t.compAttemptsLive)}
         WHERE comp_id = $1
         RETURNING *
       )
       INSERT INTO ${this.q(t.compAttemptsArchive)} (
         finished_at, comp_id, request_id, attempt_number, manual, code, message,
         error_type, details, started_at, failed_at
       )
       SELECT
         $2::timestamptz, comp_id, request_id, attempt_number, manual, code, message,
         error_type, details, started_at, failed_at
       FROM moved`,
      [compId, finishedAtIso],
    );
  }

  async completeRequestCompAttempt(
    requestName: string,
    compId: string,
    attemptNumber: number,
    result: unknown,
    resultDefined: boolean,
  ): Promise<boolean> {
    const t = this.naming.requestTableNames(requestName);

    return this.transport.transaction(async (_raw, tx) => {
      const finishedAtIso = new Date().toISOString();
      const moved = await tx.query<{
        id: string;
        workflow_id: string | null;
        workflow_definition: string | null;
      }>(
        `WITH deleted_comp AS (
           DELETE FROM ${this.q(t.compLive)}
           WHERE id = $1
             AND status = 'running'
             AND attempt_count = $2::int
           RETURNING *
         )
         INSERT INTO ${this.q(t.compArchive)} (
           finished_at, id, request_id, workflow_id, workflow_definition, status,
           attempt_count, payload, forward_info, result, result_defined,
           created_at, started_at, completed_at, manual_at, skipped_at
         )
         SELECT
           $3::timestamptz, id, request_id, workflow_id, workflow_definition, 'completed',
           attempt_count, payload, forward_info, $4::jsonb, $5::boolean,
           created_at, started_at, $3::timestamptz, manual_at, NULL
         FROM deleted_comp
         RETURNING id, workflow_id, workflow_definition`,
        [
          compId,
          attemptNumber,
          finishedAtIso,
          encodeJsonbParam(result),
          resultDefined,
        ],
      );

      if (!moved.rows[0]) {
        return false;
      }

      await this.moveRequestCompAttemptsToArchive(
        tx,
        requestName,
        compId,
        finishedAtIso,
      );
      await this.wakeOwningWorkflowForRequest(
        tx,
        moved.rows[0].workflow_definition,
        moved.rows[0].workflow_id,
      );
      await tx.query("SELECT pg_notify($1::text, $2::text)", [
        this.reqChannel("ntrcs", requestName),
        compId,
      ]);
      return true;
    });
  }

  async recordRequestCompAttemptFailure(
    input: RequestCompAttemptFailureInput,
  ): Promise<boolean> {
    const t = this.naming.requestTableNames(input.requestName);

    return this.transport.transaction(async (_raw, tx) => {
      const nextStatus = input.escalateToManual ? "manual" : "pending";
      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.q(t.compLive)}
         SET status = $3::text,
             lease_owner = NULL,
             lease_expires_at = NULL,
             eligible_at = COALESCE($4::timestamptz, NOW()),
             manual_at = CASE WHEN $3::text = 'manual' THEN COALESCE(manual_at, NOW()) ELSE manual_at END
         WHERE id = $1
           AND status = 'running'
           AND attempt_count = $2::int
         RETURNING id`,
        [
          input.compId,
          input.attemptNumber,
          nextStatus,
          input.nextEligibleAt ? input.nextEligibleAt.toISOString() : null,
        ],
      );

      if (updated.rowCount === 0) {
        return false;
      }

      await tx.query(
        `UPDATE ${this.q(t.compAttemptsLive)}
         SET manual = $3::boolean,
             code = $4::text,
             message = $5::text,
             error_type = $6::text,
             details = $7::jsonb,
             failed_at = NOW()
         WHERE comp_id = $1 AND attempt_number = $2::int`,
        [
          input.compId,
          input.attemptNumber,
          input.escalateToManual,
          input.code,
          input.message,
          input.errorType,
          encodeJsonbParam(input.details),
        ],
      );

      return true;
    });
  }

  async skipRequestComp(
    raw: TRaw,
    requestName: string,
    lookup: { readonly compId?: string; readonly requestId?: string },
    result: unknown,
    resultDefined: boolean,
  ): Promise<SkipOutcome<RequestCompensationTerminalStatus>> {
    const exec = this.execFor(raw);
    const t = this.naming.requestTableNames(requestName);
    const finishedAtIso = new Date().toISOString();

    const where = lookup.compId
      ? { sql: "id = $1", param: lookup.compId }
      : { sql: "request_id = $1", param: lookup.requestId ?? "" };

    const moved = await exec.query<{
      id: string;
      workflow_id: string | null;
      workflow_definition: string | null;
    }>(
      `WITH deleted_comp AS (
         DELETE FROM ${this.q(t.compLive)}
         WHERE ${where.sql}
         RETURNING *
       )
       INSERT INTO ${this.q(t.compArchive)} (
         finished_at, id, request_id, workflow_id, workflow_definition, status,
         attempt_count, payload, forward_info, result, result_defined,
         created_at, started_at, completed_at, manual_at, skipped_at
       )
       SELECT
         $2::timestamptz, id, request_id, workflow_id, workflow_definition, 'skipped',
         attempt_count, payload, forward_info, $3::jsonb, $4::boolean,
         created_at, started_at, NULL, manual_at, $2::timestamptz
       FROM deleted_comp
       RETURNING id, workflow_id, workflow_definition`,
      [where.param, finishedAtIso, encodeJsonbParam(result), resultDefined],
    );

    if (moved.rows[0]) {
      const compId = moved.rows[0].id;
      await this.moveRequestCompAttemptsToArchive(
        exec,
        requestName,
        compId,
        finishedAtIso,
      );
      await this.wakeOwningWorkflowForRequest(
        exec,
        moved.rows[0].workflow_definition,
        moved.rows[0].workflow_id,
      );
      await exec.query("SELECT pg_notify($1::text, $2::text)", [
        this.reqChannel("ntrca", requestName),
        compId,
      ]);
      await exec.query("SELECT pg_notify($1::text, $2::text)", [
        this.reqChannel("ntrcs", requestName),
        compId,
      ]);
      return { status: "skipped" };
    }

    const arch = await exec.query<{ status: string }>(
      `SELECT status FROM ${this.q(t.compArchive)} WHERE ${where.sql} ORDER BY finished_at DESC LIMIT 1`,
      [where.param],
    );
    if (arch.rows[0]) {
      return {
        status: "already_terminal",
        current: arch.rows[0].status as RequestCompensationTerminalStatus,
      };
    }

    return { status: "not_found" };
  }

  async escalateRequestCompToManual(
    raw: TRaw,
    requestName: string,
    lookup: { readonly compId?: string; readonly requestId?: string },
    escalation: RequestManualEscalationRecord,
  ): Promise<RequestCompensationEscalateToManualOutcome> {
    const exec = this.execFor(raw);
    const t = this.naming.requestTableNames(requestName);

    const where = lookup.compId
      ? { sql: "id = $1", param: lookup.compId }
      : { sql: "request_id = $1", param: lookup.requestId ?? "" };

    const updated = await exec.query<{ id: string; request_id: string }>(
      `UPDATE ${this.q(t.compLive)}
       SET status = 'manual',
           lease_owner = NULL,
           lease_expires_at = NULL,
           manual_at = COALESCE(manual_at, NOW())
       WHERE ${where.sql}
       RETURNING id, request_id`,
      [where.param],
    );

    if (updated.rows[0]) {
      const { id: compId, request_id: reqId } = updated.rows[0];
      const nextNum = await exec.query<{ next_num: number }>(
        `SELECT COALESCE(MAX(attempt_number), 0)::int + 1 AS next_num
         FROM ${this.q(t.compAttemptsLive)}
         WHERE comp_id = $1`,
        [compId],
      );
      const attemptNum = Number(nextNum.rows[0]?.next_num ?? 1);
      await exec.query(
        `INSERT INTO ${this.q(t.compAttemptsLive)} (
           comp_id, request_id, attempt_number, manual, code, message, error_type, details, started_at, failed_at
         ) VALUES ($1, $2, $3::int, TRUE, $4::text, $5::text, $6::text, $7::jsonb, NOW(), NOW())`,
        [
          compId,
          reqId,
          attemptNum,
          escalation.code,
          escalation.message,
          escalation.errorType,
          encodeJsonbParam(escalation.details),
        ],
      );

      await exec.query("SELECT pg_notify($1::text, $2::text)", [
        this.reqChannel("ntrca", requestName),
        compId,
      ]);
      return { status: "manual" };
    }

    const arch = await exec.query<{ status: string }>(
      `SELECT status FROM ${this.q(t.compArchive)} WHERE ${where.sql} ORDER BY finished_at DESC LIMIT 1`,
      [where.param],
    );
    if (arch.rows[0]) {
      return {
        status: "already_terminal",
        current: arch.rows[0].status as RequestCompensationTerminalStatus,
      };
    }

    return { status: "not_found" };
  }

  async subscribeRequestCompNotify(
    requestName: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(
      this.reqChannel("ntrc", requestName),
      callback,
    );
  }

  async subscribeRequestCompSettlement(
    requestName: string,
    callback: (compId: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(
      this.reqChannel("ntrcs", requestName),
      callback,
    );
  }

  async subscribeRequestCompAbort(
    requestName: string,
    callback: (compId: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(
      this.reqChannel("ntrca", requestName),
      callback,
    );
  }

  // ---------------------------------------------------------------------------
  // QUEUE RUNTIME & DEAD-LETTER OPERATOR ACTIONS
  // ---------------------------------------------------------------------------

  async expireOverdueQueueMessages(queueName: string): Promise<number> {
    const t = this.naming.queueTableNames(queueName);
    return this.transport.transaction(async (_raw, tx) => {
      const res = await tx.query<{ cnt: number }>(
        `WITH expired AS (
           DELETE FROM ${this.q(t.live)}
           WHERE expires_at IS NOT NULL
             AND expires_at <= NOW()
             AND (lease_expires_at IS NULL OR lease_expires_at <= NOW())
           RETURNING *
         ),
         ins AS (
           INSERT INTO ${this.q(t.deadLetters)} (
             id, payload, reason, priority, attempt_count,
             original_window_secs, dead_lettered_at, created_at
           )
           SELECT
             id, payload, 'ttl_expired', priority, attempt_count,
             original_window_secs, NOW(), created_at
           FROM expired
           ON CONFLICT (id) DO NOTHING
           RETURNING id
         )
         SELECT COUNT(*)::int AS cnt FROM ins`,
      );
      return Number(res.rows[0]?.cnt ?? 0);
    });
  }

  async claimEligibleQueueMessages(
    queueName: string,
    workerId: string,
    leaseSeconds: number,
    limit: number,
  ): Promise<readonly ClaimedQueueTask[]> {
    if (limit <= 0) return [];
    const t = this.naming.queueTableNames(queueName);

    return this.transport.transaction(async (_raw, tx) => {
      const claimed = await tx.query<Record<string, unknown>>(
        `WITH candidates AS (
           SELECT id
           FROM ${this.q(t.live)}
           WHERE eligible_at <= NOW()
             AND (expires_at IS NULL OR expires_at > NOW())
             AND (lease_expires_at IS NULL OR lease_expires_at <= NOW())
           ORDER BY priority DESC, eligible_at ASC, id ASC
           LIMIT $3::int
           FOR UPDATE SKIP LOCKED
         )
         UPDATE ${this.q(t.live)} AS m
         SET attempt_count = m.attempt_count + 1,
             cycle_attempts = m.cycle_attempts + 1,
             lease_owner = $1::text,
             lease_expires_at = NOW() + make_interval(secs => $2::double precision)
         FROM candidates
         WHERE m.id = candidates.id
         RETURNING
           m.id,
           m.payload,
           (m.payload IS NULL) AS payload_is_null,
           m.priority,
           m.attempt_count,
           m.cycle_attempts,
           m.created_at,
           m.expires_at`,
        [workerId, leaseSeconds, limit],
      );

      const tasks: ClaimedQueueTask[] = [];
      for (const row of claimed.rows) {
        const msgId = row.id as string;
        const attemptNumber = Number(row.attempt_count);
        // Write-ahead attempt row before handler executes
        await tx.query(
          `INSERT INTO ${this.q(t.attemptsLive)} (
             message_id, attempt_number, dead_letter, started_at
           ) VALUES ($1, $2::int, FALSE, NOW())`,
          [msgId, attemptNumber],
        );
        tasks.push({
          id: msgId,
          queueName,
          payload: decodeJsonbValue(row.payload, Boolean(row.payload_is_null)),
          priority: Number(row.priority),
          attemptNumber,
          cycleAttemptNumber: Number(row.cycle_attempts),
          createdAt: toDate(row.created_at),
          expiresAt: toDateOrNull(row.expires_at),
        });
      }
      return tasks;
    });
  }

  async completeQueueMessageAttempt(
    queueName: string,
    messageId: string,
    attemptNumber: number,
  ): Promise<boolean> {
    const t = this.naming.queueTableNames(queueName);
    return this.transport.transaction(async (_raw, tx) => {
      const finishedAtIso = new Date().toISOString();
      const moved = await tx.query<{ id: string }>(
        `WITH deleted AS (
           DELETE FROM ${this.q(t.live)}
           WHERE id = $1
             AND attempt_count = $2::int
           RETURNING *
         )
         INSERT INTO ${this.q(t.archive)} (
           finished_at, id, payload, priority, attempt_count, created_at
         )
         SELECT
           $3::timestamptz, id, payload, priority, attempt_count, created_at
         FROM deleted
         RETURNING id`,
        [messageId, attemptNumber, finishedAtIso],
      );
      if (moved.rowCount === 0) return false;

      // Delete the successful attempt row (which never failed) and archive prior failed attempts
      await tx.query(
        `DELETE FROM ${this.q(t.attemptsLive)}
         WHERE message_id = $1 AND attempt_number = $2::int AND failed_at IS NULL`,
        [messageId, attemptNumber],
      );
      await tx.query(
        `WITH moved_att AS (
           DELETE FROM ${this.q(t.attemptsLive)}
           WHERE message_id = $1
           RETURNING *
         )
         INSERT INTO ${this.q(t.attemptsArchive)} (
           finished_at, message_id, attempt_number, dead_letter,
           code, message, error_type, details, started_at, failed_at
         )
         SELECT
           $2::timestamptz, message_id, attempt_number, dead_letter,
           code, message, error_type, details, started_at, failed_at
         FROM moved_att`,
        [messageId, finishedAtIso],
      );
      return true;
    });
  }

  async recordQueueAttemptFailure(
    input: QueueAttemptFailureInput,
  ): Promise<boolean> {
    const t = this.naming.queueTableNames(input.queueName);
    return this.transport.transaction(async (_raw, tx) => {
      await tx.query(
        `UPDATE ${this.q(t.attemptsLive)}
         SET dead_letter = $3::boolean,
             code = $4::text,
             message = $5::text,
             error_type = $6::text,
             details = $7::jsonb,
             failed_at = NOW()
         WHERE message_id = $1 AND attempt_number = $2::int`,
        [
          input.messageId,
          input.attemptNumber,
          input.deadLetter,
          input.code,
          input.message,
          input.errorType,
          encodeJsonbParam(input.details),
        ],
      );

      if (input.deadLetter) {
        const reason = input.deadLetterReason ?? "max_attempts";
        const moved = await tx.query<{ id: string }>(
          `WITH deleted AS (
             DELETE FROM ${this.q(t.live)}
             WHERE id = $1 AND attempt_count = $2::int
             RETURNING *
           )
           INSERT INTO ${this.q(t.deadLetters)} (
             id, payload, reason, priority, attempt_count,
             original_window_secs, dead_lettered_at, created_at
           )
           SELECT
             id, payload, $3::text, priority, attempt_count,
             original_window_secs, NOW(), created_at
           FROM deleted
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [input.messageId, input.attemptNumber, reason],
        );
        return moved.rowCount > 0;
      }

      const eligibleIso = input.nextEligibleAt
        ? input.nextEligibleAt.toISOString()
        : new Date().toISOString();
      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.q(t.live)}
         SET lease_owner = NULL,
             lease_expires_at = NULL,
             eligible_at = $3::timestamptz
         WHERE id = $1 AND attempt_count = $2::int
         RETURNING id`,
        [input.messageId, input.attemptNumber, eligibleIso],
      );
      return updated.rowCount > 0;
    });
  }

  async retryDeadLetter(
    raw: TRaw,
    queueName: string,
    deadLetterId: string,
    spec?: DeadLetterRetrySpec,
  ): Promise<DeadLetterRetryOutcome> {
    const exec = this.execFor(raw);
    const t = this.naming.queueTableNames(queueName);

    const ttlSpecified = Boolean(spec?.ttlSpecified);
    const ttlSeconds = spec?.ttlSeconds ?? null;
    const expiresAtIso = spec?.expiresAt ? spec.expiresAt.toISOString() : null;

    const moved = await exec.query<{ id: string }>(
      `WITH deleted AS (
         DELETE FROM ${this.q(t.deadLetters)}
         WHERE id = $1
         RETURNING *
       ),
       calc AS (
         SELECT
           d.id,
           d.payload,
           d.priority,
           d.attempt_count,
           d.created_at,
           CASE
             WHEN $2::boolean THEN
               CASE
                 WHEN $4::timestamptz IS NOT NULL THEN $4::timestamptz
                 WHEN $3::double precision IS NOT NULL
                   THEN NOW() + make_interval(secs => $3::double precision)
                 ELSE NULL
               END
             ELSE
               CASE
                 WHEN d.original_window_secs IS NOT NULL
                   THEN NOW() + make_interval(secs => d.original_window_secs)
                 ELSE NULL
               END
           END AS new_expires_at,
           CASE
             WHEN $2::boolean THEN
               CASE
                 WHEN $4::timestamptz IS NOT NULL
                   THEN GREATEST(0, EXTRACT(EPOCH FROM ($4::timestamptz - NOW())))
                 WHEN $3::double precision IS NOT NULL
                   THEN $3::double precision
                 ELSE NULL
               END
             ELSE d.original_window_secs
           END AS new_window_secs
         FROM deleted d
       )
       INSERT INTO ${this.q(t.live)} (
         id, payload, priority, attempt_count, cycle_attempts,
         lease_owner, lease_expires_at, eligible_at, expires_at,
         original_window_secs, created_at
       )
       SELECT
         id, payload, priority, attempt_count, 0,
         NULL, NULL, NOW(), new_expires_at,
         new_window_secs, created_at
       FROM calc
       RETURNING id`,
      [deadLetterId, ttlSpecified, ttlSeconds, expiresAtIso],
    );

    if (moved.rowCount === 0) {
      return { status: "not_found" };
    }

    await exec.query("SELECT pg_notify($1::text, $2::text)", [
      this.queueChannel(queueName),
      deadLetterId,
    ]);
    return { status: "retried" };
  }

  async purgeDeadLetter(
    raw: TRaw,
    queueName: string,
    deadLetterId: string,
  ): Promise<DeadLetterPurgeOutcome> {
    const exec = this.execFor(raw);
    const t = this.naming.queueTableNames(queueName);

    const deleted = await exec.query<{ id: string }>(
      `DELETE FROM ${this.q(t.deadLetters)} WHERE id = $1 RETURNING id`,
      [deadLetterId],
    );
    if (deleted.rowCount === 0) {
      return { status: "not_found" };
    }
    await exec.query(
      `DELETE FROM ${this.q(t.attemptsLive)} WHERE message_id = $1`,
      [deadLetterId],
    );
    return { status: "purged" };
  }

  async subscribeQueueNotify(
    queueName: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(this.queueChannel(queueName), callback);
  }

  // ---------------------------------------------------------------------------
  // TOPIC RUNTIME & CONSUMER OPERATOR ACTIONS
  // ---------------------------------------------------------------------------

  async ensureTopicConsumer(
    topicName: string,
    consumerName: string,
  ): Promise<TopicConsumerState> {
    const t = this.naming.topicTableNames(topicName);
    const lockId = deriveStableInt32(
      `${this.schemaName}:${topicName}:${consumerName}`,
    );

    const res = await this.transport.query<Record<string, unknown>>(
      `INSERT INTO ${this.q(t.consumers)} (name, lock_id)
       VALUES ($1, $2::int)
       ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
       RETURNING name, lock_id, status, last_xid::text AS last_xid, last_id, updated_at`,
      [consumerName, lockId],
    );

    const row = res.rows[0]!;
    return {
      name: row.name as string,
      lockId: Number(row.lock_id),
      status: row.status as TopicConsumerStatus,
      lastXid: String(row.last_xid ?? "0"),
      lastId: Number(row.last_id ?? 0),
      updatedAt: toDate(row.updated_at),
    };
  }

  async tryAcquireTopicConsumerLock(
    _topicName: string,
    lockId: number,
  ): Promise<(() => Promise<void>) | null> {
    // Namespace 2 reserved for topic consumer singleton locks per `topics-postgresql.md`.
    return this.transport.acquireAdvisoryLock(2, lockId);
  }

  async fetchTopicConsumerState(
    topicName: string,
    consumerName: string,
  ): Promise<TopicConsumerState | null> {
    const t = this.naming.topicTableNames(topicName);
    const res = await this.transport.query<Record<string, unknown>>(
      `SELECT name, lock_id, status, last_xid::text AS last_xid, last_id, updated_at
       FROM ${this.q(t.consumers)}
       WHERE name = $1
       LIMIT 1`,
      [consumerName],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      name: row.name as string,
      lockId: Number(row.lock_id),
      status: row.status as TopicConsumerStatus,
      lastXid: String(row.last_xid ?? "0"),
      lastId: Number(row.last_id ?? 0),
      updatedAt: toDate(row.updated_at),
    };
  }

  async checkAndHandleTopicOffsetExpiry(
    topicName: string,
    consumerName: string,
    policy: TopicFailureDisposition,
    retentionSeconds: number | null | undefined,
  ): Promise<{
    readonly expired: boolean;
    readonly status: TopicConsumerStatus;
    readonly lastXid: string;
    readonly lastId: number;
  } | null> {
    const t = this.naming.topicTableNames(topicName);
    return this.transport.transaction(async (_raw, tx) => {
      const cRes = await tx.query<Record<string, unknown>>(
        `SELECT status, last_xid::text AS last_xid, last_id, updated_at
         FROM ${this.q(t.consumers)}
         WHERE name = $1
         FOR UPDATE`,
        [consumerName],
      );
      const cRow = cRes.rows[0];
      if (!cRow) return null;

      const status = cRow.status as TopicConsumerStatus;
      const lastXid = String(cRow.last_xid ?? "0");
      const lastId = Number(cRow.last_id ?? 0);

      if (status !== "active" || lastId <= 0) {
        return { expired: false, status, lastXid, lastId };
      }

      const metaRes = await tx.query<{
        purged_xid: string;
        purged_id: string | number;
        is_behind_purged: boolean;
      }>(
        `SELECT
           purged_xid::text AS purged_xid,
           purged_id,
           (purged_id > 0 AND ($1::xid8, $2::bigint) < (purged_xid, purged_id)) AS is_behind_purged
         FROM ${this.q(t.meta)}
         WHERE singleton = TRUE`,
        [lastXid, lastId],
      );

      let expired = Boolean(metaRes.rows[0]?.is_behind_purged);
      let targetXid = String(metaRes.rows[0]?.purged_xid ?? "0");
      let targetId = Number(metaRes.rows[0]?.purged_id ?? 0);

      // Also detect TimescaleDB chunk drops where `meta.purged_id` wasn't updated by the plain-PG sweeper.
      if (
        !expired &&
        typeof retentionSeconds === "number" &&
        retentionSeconds > 0
      ) {
        const updatedAt = toDate(cRow.updated_at);
        if (Date.now() - updatedAt.getTime() > retentionSeconds * 1000) {
          const oldest = await tx.query<{
            xid: string;
            id: string | number;
            behind: boolean;
          }>(
            `SELECT
               xid::text AS xid,
               id,
               (($1::xid8, $2::bigint) < (xid, GREATEST(0, id - 1))) AS behind
             FROM ${this.q(t.records)}
             ORDER BY xid ASC, id ASC
             LIMIT 1`,
            [lastXid, lastId],
          );
          if (oldest.rows[0]?.behind) {
            expired = true;
            targetXid = oldest.rows[0].xid;
            targetId = Math.max(0, Number(oldest.rows[0].id) - 1);
          }
        }
      }

      if (!expired) {
        return { expired: false, status, lastXid, lastId };
      }

      // Compute safe resume watermark just before the oldest surviving record (or at `purged`).
      const oldestRes = await tx.query<{
        xid: string;
        id: string | number;
        gt_target: boolean;
      }>(
        `SELECT
           xid::text AS xid,
           id,
           ((xid, GREATEST(0, id - 1)) > ($1::xid8, $2::bigint)) AS gt_target
         FROM ${this.q(t.records)}
         ORDER BY xid ASC, id ASC
         LIMIT 1`,
        [targetXid, targetId],
      );
      if (oldestRes.rows[0]?.gt_target) {
        targetXid = oldestRes.rows[0].xid;
        targetId = Math.max(0, Number(oldestRes.rows[0].id) - 1);
      }

      if (policy === "skip") {
        await tx.query(
          `UPDATE ${this.q(t.consumers)}
           SET last_xid = $2::xid8,
               last_id = $3::bigint,
               last_error = NULL,
               halted_to_xid = NULL,
               halted_to_id = NULL,
               updated_at = NOW()
           WHERE name = $1`,
          [consumerName, targetXid, targetId],
        );
        return {
          expired: true,
          status: "active",
          lastXid: targetXid,
          lastId: targetId,
        };
      }

      // policy === "halt"
      const errEnvelope: WorkflowErrorEnvelope = {
        type: "OffsetExpired",
        message: `Topic "${topicName}" records after cursor (${lastXid}, ${lastId}) expired before consumer "${consumerName}" read them`,
        details: {
          lastId,
          targetId,
        },
      };
      await tx.query(
        `UPDATE ${this.q(t.consumers)}
         SET status = 'offset_expired',
             last_error = $2::jsonb,
             halted_to_xid = $3::xid8,
             halted_to_id = $4::bigint,
             updated_at = NOW()
         WHERE name = $1`,
        [consumerName, encodeJsonbParam(errEnvelope), targetXid, targetId],
      );
      return {
        expired: true,
        status: "offset_expired",
        lastXid,
        lastId,
      };
    });
  }

  async fetchNextTopicRecords(
    input: FetchTopicRecordsInput,
  ): Promise<FetchTopicRecordsResult> {
    const t = this.naming.topicTableNames(input.topicName);
    const params = new SqlParamCollector();
    const pAfterXid = params.add(input.afterXid);
    const pAfterId = params.add(input.afterId);
    const filterSql = compilePredicateToSql(
      input.filter,
      TOPIC_RECORD_COLUMNS,
      params,
    );
    const limitPlusOne = Math.max(1, input.limit) + 1;
    const pLimit = params.add(limitPlusOne);

    const res = await this.transport.query<Record<string, unknown>>(
      `WITH snap AS (
         SELECT pg_snapshot_xmin(pg_current_snapshot()) AS xmin
       ),
       ceiling AS (
         SELECT xid::text AS max_xid, id AS max_id
         FROM ${this.q(t.records)}, snap
         WHERE xid < snap.xmin
           AND (xid, id) > (${pAfterXid}::xid8, ${pAfterId}::bigint)
         ORDER BY xid DESC, id DESC
         LIMIT 1
       ),
       matched AS (
         SELECT
           r.xid::text AS xid,
           r.id,
           r.record,
           (r.record IS NULL) AS record_is_null,
           r.metadata,
           (r.metadata IS NULL) AS metadata_is_null
         FROM ${this.q(t.records)} r, snap
         WHERE r.xid < snap.xmin
           AND (r.xid, r.id) > (${pAfterXid}::xid8, ${pAfterId}::bigint)
           AND (${filterSql})
         ORDER BY r.xid ASC, r.id ASC
         LIMIT ${pLimit}::int
       )
       SELECT
         c.max_xid AS ceiling_xid,
         c.max_id AS ceiling_id,
         m.xid,
         m.id,
         m.record,
         m.record_is_null,
         m.metadata,
         m.metadata_is_null
       FROM ceiling c
       LEFT JOIN matched m ON TRUE
       ORDER BY m.xid::xid8 ASC NULLS LAST, m.id ASC NULLS LAST`,
      params.params,
    );

    if (res.rows.length === 0) {
      return {
        records: [],
        ceilingXid: null,
        ceilingId: null,
        reachedCeiling: true,
      };
    }

    const ceilingXid = String(res.rows[0]!.ceiling_xid);
    const ceilingId = Number(res.rows[0]!.ceiling_id);

    const allMatched: TopicFetchedRecord[] = [];
    for (const r of res.rows) {
      if (r.id === null || r.id === undefined) continue;
      allMatched.push({
        xid: String(r.xid),
        id: Number(r.id),
        record: decodeJsonbValue(r.record, Boolean(r.record_is_null)),
        metadata: decodeJsonbValue(r.metadata, Boolean(r.metadata_is_null)),
      });
    }

    const hasMore = allMatched.length > input.limit;
    const records = hasMore ? allMatched.slice(0, input.limit) : allMatched;

    return {
      records,
      ceilingXid,
      ceilingId,
      reachedCeiling: !hasMore,
    };
  }

  async commitTopicConsumerCursor(
    topicName: string,
    consumerName: string,
    xid: string,
    id: number,
  ): Promise<boolean> {
    const t = this.naming.topicTableNames(topicName);
    const res = await this.transport.query(
      `UPDATE ${this.q(t.consumers)}
       SET last_xid = $2::xid8,
           last_id = $3::bigint,
           updated_at = NOW()
       WHERE name = $1
         AND status = 'active'
         AND ($2::xid8, $3::bigint) >= (last_xid, last_id)
       RETURNING name`,
      [consumerName, xid, id],
    );
    return res.rowCount > 0;
  }

  async recordTopicConsumerAttemptFailure(
    input: TopicAttemptFailureInput,
  ): Promise<boolean> {
    const t = this.naming.topicTableNames(input.topicName);
    return this.transport.transaction(async (_raw, tx) => {
      const exists = await tx.query<{ name: string }>(
        `SELECT name FROM ${this.q(t.consumers)} WHERE name = $1 FOR UPDATE`,
        [input.consumerName],
      );
      if (exists.rowCount === 0) return false;

      await tx.query(
        `INSERT INTO ${this.q(t.attempts)} (
           consumer_name, from_xid, from_id, to_xid, to_id,
           attempt_number, error_type, error_message, error_details,
           started_at, failed_at
         ) VALUES (
           $1, $2::xid8, $3::bigint, $4::xid8, $5::bigint,
           $6::int, $7::text, $8::text, $9::jsonb,
           $10::timestamptz, NOW()
         )`,
        [
          input.consumerName,
          input.fromXid,
          input.fromId,
          input.toXid,
          input.toId,
          input.attemptNumber,
          input.errorType,
          input.errorMessage,
          encodeJsonbParam(input.errorDetails),
          input.startedAt.toISOString(),
        ],
      );

      if (input.disposition === "skip") {
        await tx.query(
          `UPDATE ${this.q(t.consumers)}
           SET last_xid = $2::xid8,
               last_id = $3::bigint,
               last_error = NULL,
               halted_to_xid = NULL,
               halted_to_id = NULL,
               updated_at = NOW()
           WHERE name = $1`,
          [input.consumerName, input.toXid, input.toId],
        );
      } else if (input.disposition === "halt") {
        const errEnvelope: WorkflowErrorEnvelope = {
          type: input.errorType,
          message: input.errorMessage,
          details: input.errorDetails as WorkflowErrorEnvelope["details"],
        };
        await tx.query(
          `UPDATE ${this.q(t.consumers)}
           SET status = 'halted',
               last_error = $2::jsonb,
               halted_to_xid = $3::xid8,
               halted_to_id = $4::bigint,
               updated_at = NOW()
           WHERE name = $1`,
          [
            input.consumerName,
            encodeJsonbParam(errEnvelope),
            input.toXid,
            input.toId,
          ],
        );
      }

      return true;
    });
  }

  async skipTopicConsumer(
    raw: TRaw,
    topicName: string,
    consumerName: string,
  ): Promise<TopicConsumerSkipOutcome> {
    const exec = this.execFor(raw);
    const t = this.naming.topicTableNames(topicName);

    const cRes = await exec.query<{
      status: string;
      last_xid: string;
      last_id: string | number;
      halted_to_xid: string | null;
      halted_to_id: string | number | null;
    }>(
      `SELECT
         status,
         last_xid::text AS last_xid,
         last_id,
         halted_to_xid::text AS halted_to_xid,
         halted_to_id
       FROM ${this.q(t.consumers)}
       WHERE name = $1
       FOR UPDATE`,
      [consumerName],
    );
    const row = cRes.rows[0];
    if (!row) {
      return { status: "not_found" };
    }

    let nextXid = row.last_xid;
    let nextId = Number(row.last_id);

    if (row.halted_to_xid !== null && row.halted_to_id !== null) {
      nextXid = row.halted_to_xid;
      nextId = Number(row.halted_to_id);
    } else if (row.status === "offset_expired") {
      const meta = await exec.query<{ purged_xid: string; purged_id: string | number }>(
        `SELECT purged_xid::text AS purged_xid, purged_id FROM ${this.q(t.meta)} WHERE singleton = TRUE`,
      );
      if (meta.rows[0]) {
        nextXid = meta.rows[0].purged_xid;
        nextId = Number(meta.rows[0].purged_id);
      }
      const oldest = await exec.query<{ xid: string; id: string | number }>(
        `SELECT xid::text AS xid, id FROM ${this.q(t.records)} ORDER BY xid ASC, id ASC LIMIT 1`,
      );
      if (oldest.rows[0]) {
        const predId = Math.max(0, Number(oldest.rows[0].id) - 1);
        const cmp = await exec.query<{ gt: boolean }>(
          `SELECT (($1::xid8, $2::bigint) > ($3::xid8, $4::bigint)) AS gt`,
          [oldest.rows[0].xid, predId, nextXid, nextId],
        );
        if (cmp.rows[0]?.gt) {
          nextXid = oldest.rows[0].xid;
          nextId = predId;
        }
      }
    } else {
      const nextRec = await exec.query<{ xid: string; id: string | number }>(
        `SELECT xid::text AS xid, id
         FROM ${this.q(t.records)}
         WHERE (xid, id) > ($1::xid8, $2::bigint)
         ORDER BY xid ASC, id ASC
         LIMIT 1`,
        [nextXid, nextId],
      );
      if (nextRec.rows[0]) {
        nextXid = nextRec.rows[0].xid;
        nextId = Number(nextRec.rows[0].id);
      }
    }

    await exec.query(
      `UPDATE ${this.q(t.consumers)}
       SET status = 'active',
           last_xid = $2::xid8,
           last_id = $3::bigint,
           last_error = NULL,
           halted_to_xid = NULL,
           halted_to_id = NULL,
           updated_at = NOW()
       WHERE name = $1`,
      [consumerName, nextXid, nextId],
    );

    await exec.query("SELECT pg_notify($1::text, $2::text)", [
      this.topicChannel(topicName),
      `skipped:${consumerName}`,
    ]);

    return { status: "skipped" };
  }

  async deleteTopicConsumer(
    raw: TRaw,
    topicName: string,
    consumerName: string,
  ): Promise<TopicConsumerDeleteOutcome> {
    const exec = this.execFor(raw);
    const t = this.naming.topicTableNames(topicName);

    const deleted = await exec.query<{ name: string }>(
      `DELETE FROM ${this.q(t.consumers)} WHERE name = $1 RETURNING name`,
      [consumerName],
    );
    if (deleted.rowCount === 0) {
      return { status: "not_found" };
    }
    await exec.query(
      `DELETE FROM ${this.q(t.attempts)} WHERE consumer_name = $1`,
      [consumerName],
    );
    await exec.query("SELECT pg_notify($1::text, $2::text)", [
      this.topicChannel(topicName),
      `deleted:${consumerName}`,
    ]);
    return { status: "deleted" };
  }

  async subscribeTopicNotify(
    topicName: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(this.topicChannel(topicName), callback);
  }

  // ---------------------------------------------------------------------------
  // SCHEDULE RUNTIME WORKER ACTIONS
  // ---------------------------------------------------------------------------

  async claimDueSchedules(
    scheduleName: string,
    workerId: string,
    leaseSeconds: number,
    limit: number,
  ): Promise<readonly ClaimedScheduleTask[]> {
    if (limit <= 0) return [];
    const t = this.naming.scheduleTableNames(scheduleName);

    return this.transport.transaction(async (_raw, tx) => {
      const claimed = await tx.query<Record<string, unknown>>(
        `WITH candidates AS (
           SELECT id
           FROM ${this.q(t.live)}
           WHERE status = 'active'
             AND next_tick_at IS NOT NULL
             AND next_tick_at <= NOW()
             AND (lease_expires_at IS NULL OR lease_expires_at <= NOW())
           ORDER BY next_tick_at ASC, id ASC
           LIMIT $3::int
           FOR UPDATE SKIP LOCKED
         )
         UPDATE ${this.q(t.live)} AS s
         SET lease_owner = $1::text,
             lease_expires_at = NOW() + make_interval(secs => $2::double precision)
         FROM candidates
         WHERE s.id = candidates.id
         RETURNING
           s.id,
           s.idempotency_key,
           s.params,
           (s.params IS NULL) AS params_is_null,
           s.metadata,
           (s.metadata IS NULL) AS metadata_is_null,
           s.expression,
           s.timezone,
           s.tick_index,
           s.next_tick_at`,
        [workerId, leaseSeconds, limit],
      );

      return claimed.rows.map((r) => ({
        id: r.id as string,
        scheduleName,
        idempotencyKey: r.idempotency_key as string,
        params: decodeJsonbValue(r.params, Boolean(r.params_is_null)),
        metadata: decodeJsonbValue(r.metadata, Boolean(r.metadata_is_null)),
        expression: r.expression as string,
        timezone: r.timezone as string,
        tickIndex: Number(r.tick_index ?? 0),
        scheduledAt: toDate(r.next_tick_at),
      }));
    });
  }

  async completeScheduleTick(input: CompleteScheduleTickInput): Promise<boolean> {
    const t = this.naming.scheduleTableNames(input.scheduleName);
    return this.transport.transaction(async (_raw, tx) => {
      const updated = await tx.query<{ id: string }>(
        `UPDATE ${this.q(t.live)}
         SET last_tick_at = $3::timestamptz,
             next_tick_at = $4::timestamptz,
             tick_index = tick_index + 1,
             lease_owner = NULL,
             lease_expires_at = NULL
         WHERE id = $1
           AND lease_owner = $2::text
           AND status = 'active'
         RETURNING id`,
        [
          input.scheduleId,
          input.workerId,
          input.scheduledAt.toISOString(),
          input.nextScheduledAt.toISOString(),
        ],
      );
      if (updated.rowCount === 0) {
        return false;
      }

      await this.startWorkflowWithExecutor(tx, input.targetWorkflowStart);
      return true;
    });
  }

  async releaseScheduleLease(
    scheduleName: string,
    scheduleId: string,
    workerId: string,
  ): Promise<void> {
    const t = this.naming.scheduleTableNames(scheduleName);
    await this.transport.query(
      `UPDATE ${this.q(t.live)}
       SET lease_owner = NULL,
           lease_expires_at = NULL
       WHERE id = $1 AND lease_owner = $2::text`,
      [scheduleId, workerId],
    );
  }

  async subscribeScheduleNotify(
    scheduleName: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>> {
    return this.transport.listen(this.scheduleChannel(scheduleName), callback);
  }
}

// =============================================================================
// DRIVER WRAPPER OVER `SqlTransport<TRaw>`
// =============================================================================

const POSTGRES_CAPABILITIES: SessionCapabilities = {
  atomic: true,
  isolated: true,
};

function createGuardedOperatorSession<TRaw, TOrigin extends "engine" | "adopted">(
  raw: TRaw,
  origin: TOrigin,
  isClosed: () => boolean,
): OperatorSession<TRaw, TOrigin> {
  return {
    capabilities: POSTGRES_CAPABILITIES,
    origin,
    get raw(): TRaw {
      if (isClosed()) {
        throw new SessionClosedError();
      }
      return raw;
    },
  };
}

export function createSqlStorageDriver<TRaw>(
  transport: SqlTransport<TRaw>,
  schemaName = "workflows",
  tableNames: TableNameOverrides = {},
): BackendStorageDriver<TRaw> {
  const backend = new PostgresStorageBackend(transport, schemaName, tableNames);

  return {
    [STORAGE_BACKEND_SYMBOL]: backend,

    async session<R>(
      fn: (session: OperatorSession<TRaw, "engine">) => Promise<R>,
    ): Promise<R> {
      return transport.transaction(async (raw) => {
        let closed = false;
        const opSession = createGuardedOperatorSession(
          raw,
          "engine",
          () => closed,
        );
        try {
          return await fn(opSession);
        } finally {
          closed = true;
        }
      });
    },

    adoptSession(raw: TRaw): OperatorSession<TRaw, "adopted"> {
      return {
        capabilities: POSTGRES_CAPABILITIES,
        origin: "adopted",
        raw,
      };
    },

    async ensureSchema(
      catalog: StorageSchemaCatalog,
      session?: OperatorSession<TRaw>,
    ): Promise<void> {
      await backend.ensureSchema(catalog, session?.raw);
    },

    async close(): Promise<void> {
      await backend.close();
    },
  };
}
