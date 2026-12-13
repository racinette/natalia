import { randomUUID } from "node:crypto";
import type {
  Attempt,
  AttributeGetNowaitResult,
  ChannelSendResult,
  CompensationBlockRow,
  CompensationBlockStatus,
  CompensationId,
  DeadLetterId,
  DeadLetterReason,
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
  type ClaimedRequestCompTask,
  type ClaimedRequestTask,
  type ClaimedScheduleTask,
  type ClaimedStepCompensationSnapshot,
  type ClaimedWorkflowSnapshot,
  type CompleteScheduleTickInput,
  type FetchTopicRecordsInput,
  type FetchTopicRecordsResult,
  type PrimitivePlaneTarget,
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
  decodeJsonbValue,
  decodeSettledResult,
  encodeJsonbParam,
  toDate,
  toDateOrNull,
} from "./codec";
import {
  createBackendContext,
  type BackendContext,
  type RequestChannelPrefix,
} from "./context";
import { childWorkflowRuntimeMethods } from "./child-workflow-runtime";
import { primitiveMethods, sendChannelMessage } from "./primitives";
import {
  executeOutboundCommands,
  hasWatchRelevantEvents,
  insertWorkflowEvents,
  type OutboundCommandDeps,
} from "./outbound-commands";
import { queueMethods } from "./queues";
import { moveLiveWorkflowChildrenToArchive } from "./workflow-archive";
import { workflowRuntimeMethods } from "./workflow-runtime";
import { stepCompensationRuntimeMethods } from "./step-compensation-runtime";
import { requestCompensationMethods } from "./request-compensations";
import { requestMethods } from "./requests";
import { topicMethods } from "./topics";
import {
  createSchedule,
  deleteSchedule,
  pauseSchedule,
  resumeSchedule,
  scheduleMethods,
} from "./schedules";
import {
  quotePgIdentifier,
  type TableNameOverrides,
  type TableNaming,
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

const WORKFLOW_LIVE_STATUSES = new Set(["pending", "running", "halted"]);
const WORKFLOW_ARCHIVE_STATUSES = new Set([
  "completed",
  "failed",
  "terminated",
]);

const COMP_LIVE_STATUSES = new Set(["pending", "running", "halted"]);
const COMP_ARCHIVE_STATUSES = new Set(["completed", "skipped"]);

// =============================================================================
// POSTGRES STORAGE BACKEND IMPLEMENTATION
// =============================================================================

export class PostgresStorageBackend<TRaw> {
  private readonly transport: SqlTransport<TRaw>;
  private readonly schemaName: string;
  private readonly engineChannel: string;
  private readonly naming: TableNaming;

  constructor(private readonly ctx: BackendContext<TRaw>) {
    this.transport = ctx.transport;
    this.schemaName = ctx.schemaName;
    this.naming = ctx.naming;
    this.engineChannel = ctx.channels.engine;
  }

  private wfSettlementChannel(definitionName: string): string {
    return this.ctx.channels.workflowSettlement(definitionName);
  }

  private wfWatchChannel(definitionName: string): string {
    return this.ctx.channels.workflowWatch(definitionName);
  }

  private wfChannelNotifyChannel(definitionName: string): string {
    return this.ctx.channels.workflowChannelMessage(definitionName);
  }

  private topicChannel(topicName: string): string {
    return this.ctx.channels.topic(topicName);
  }

  private scheduleChannel(scheduleName: string): string {
    return this.ctx.channels.schedule(scheduleName);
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

  async startWorkflowWithExecutor(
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

  async resolveWorkflowId(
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
  // SCHEDULES
  // ---------------------------------------------------------------------------

  private createScheduleWithExecutor(
    exec: SqlExecutor,
    input: ScheduleCreateRecordInput,
  ): Promise<ScheduleCreateRecordResult> {
    return createSchedule(this.ctx, exec, input);
  }

  private pauseScheduleWithExecutor(
    exec: SqlExecutor,
    scheduleName: string,
    idempotencyKey: string,
  ) {
    return pauseSchedule(this.ctx, exec, scheduleName, idempotencyKey);
  }

  private resumeScheduleWithExecutor(
    exec: SqlExecutor,
    scheduleName: string,
    idempotencyKey: string,
    nextTickAt?: Date | null,
  ) {
    return resumeSchedule(this.ctx, exec, scheduleName, idempotencyKey, nextTickAt);
  }

  private deleteScheduleWithExecutor(
    exec: SqlExecutor,
    scheduleName: string,
    idempotencyKey: string,
  ) {
    return deleteSchedule(this.ctx, exec, scheduleName, idempotencyKey);
  }

  // ---------------------------------------------------------------------------
  // WORKFLOW RUNTIME HELPERS SHARED WITH INSTANCE EXECUTION
  // ---------------------------------------------------------------------------

  /** What outbound commands need from the workflow, channel and schedule parts. */
  readonly outboundCommandDeps: OutboundCommandDeps = {
    startWorkflow: (exec, input) => this.startWorkflowWithExecutor(exec, input),
    sendChannelMessage: (exec, target, channel, payload) =>
      this.sendChannelMessageWithExecutor(exec, target, channel, payload),
    createSchedule: (exec, input) =>
      this.createScheduleWithExecutor(exec, input),
    pauseSchedule: (exec, scheduleName, idempotencyKey) =>
      this.pauseScheduleWithExecutor(exec, scheduleName, idempotencyKey),
    resumeSchedule: (exec, scheduleName, idempotencyKey, nextTickAt) =>
      this.resumeScheduleWithExecutor(
        exec,
        scheduleName,
        idempotencyKey,
        nextTickAt,
      ),
    deleteSchedule: (exec, scheduleName, idempotencyKey) =>
      this.deleteScheduleWithExecutor(exec, scheduleName, idempotencyKey),
  };

  async moveLiveWorkflowChildrenToArchive(
    tx: SqlExecutor,
    definitionName: string,
    workflowId: string,
    finishedAtIso: string,
    haltDisposition: "resolved" | "abandoned",
  ): Promise<void> {
    return moveLiveWorkflowChildrenToArchive(
      this.ctx,
      tx,
      definitionName,
      workflowId,
      new Date(finishedAtIso),
      haltDisposition,
    );
  }

  async insertWorkflowEvents(
    tx: SqlExecutor,
    eventsLiveTable: string,
    workflowId: string,
    newEvents: readonly WorkflowNewEventInput[],
  ): Promise<void> {
    return insertWorkflowEvents(
      this.ctx,
      tx,
      eventsLiveTable,
      workflowId,
      newEvents,
    );
  }

  hasWatchRelevantEvents(
    newEvents: readonly WorkflowNewEventInput[],
  ): boolean {
    return hasWatchRelevantEvents(newEvents);
  }

  async executeOutboundCommands(
    tx: SqlExecutor,
    commands: readonly WorkflowOutboundCommand[] | undefined,
  ): Promise<void> {
    return executeOutboundCommands(
      this.ctx,
      this.outboundCommandDeps,
      tx,
      commands,
    );
  }

  async sendChannelMessageWithExecutor(
    exec: SqlExecutor,
    target: PrimitivePlaneTarget,
    channel: string,
    payload: unknown,
  ): Promise<ChannelSendResult> {
    return sendChannelMessage(this.ctx, this, exec, target, channel, payload);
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
  const ctx = createBackendContext(transport, schemaName, tableNames);
  const legacy = new PostgresStorageBackend(ctx);
  const instanceDeps = {
    resolveWorkflowId: (
      ...args: Parameters<typeof legacy.resolveWorkflowId>
    ) => legacy.resolveWorkflowId(...args),
    insertWorkflowEvents: (
      ...args: Parameters<typeof legacy.insertWorkflowEvents>
    ) => legacy.insertWorkflowEvents(...args),
    executeOutboundCommands: (
      ...args: Parameters<typeof legacy.executeOutboundCommands>
    ) => legacy.executeOutboundCommands(...args),
    hasWatchRelevantEvents: (
      ...args: Parameters<typeof legacy.hasWatchRelevantEvents>
    ) => legacy.hasWatchRelevantEvents(...args),
  };
  const backend: StorageBackend<TRaw> = Object.assign(
    legacy,
    queueMethods(ctx),
    topicMethods(ctx),
    workflowRuntimeMethods(ctx, legacy.outboundCommandDeps),
    primitiveMethods(ctx, instanceDeps),
    childWorkflowRuntimeMethods(ctx, instanceDeps),
    stepCompensationRuntimeMethods(ctx, instanceDeps),
    requestMethods(ctx),
    requestCompensationMethods(ctx, {
      resolveWorkflowId: (exec, definitionName, ref) =>
        legacy.resolveWorkflowId(exec, definitionName, ref),
    }),
    scheduleMethods(ctx, {
      startWorkflow: (exec, input) =>
        legacy.startWorkflowWithExecutor(exec, input),
    }),
  );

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
      await transport.close();
    },
  };
}
