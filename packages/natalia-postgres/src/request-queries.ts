import { sql, type AliasedSelectQueryBuilder } from "kysely";
import type {
  RequestAttemptCancelReason,
  RequestCancellationReason,
  RequestCompensationInstanceId,
  RequestCompensationRow,
  RequestCompensationStatus,
  RequestEscalation,
  RequestHandlerAttempt,
  RequestId,
  RequestRow,
  RequestStatus,
} from "natalia";
import type { StorageBackend } from "natalia/driver";
import {
  ATTEMPT_ERROR_JSONB,
  ATTEMPT_QUERY_COLUMNS,
  REQUEST_ATTEMPT_ROW_COLUMNS,
  attemptRowBase,
} from "./attempts";
import {
  decodeJsonbValue,
  decodeSettledResult,
  pickProjected,
  toDate,
  toDateOrNull,
} from "./codec";
import type { BackendContext } from "./context";
import { run } from "./kysely";
import {
  compilePredicate,
  compileSort,
  selectLiveArchiveBranch,
  type TableBranchSelection,
  type TableColumnMap,
} from "./predicate-compiler";
import { nataliaDb, type NataliaDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";

type FieldSelection = Readonly<Record<string, true | undefined>>;

/** The row type of an aliased subquery. */
export type SubqueryRow<T> =
  T extends AliasedSelectQueryBuilder<infer O, string> ? O : never;

const REQUEST_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", column: "r.id", scalarType: "text" },
  requestName: {
    kind: "scalar",
    column: "r.request_name",
    scalarType: "text",
  },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  priority: { kind: "scalar", column: "r.priority", scalarType: "int" },
  payload: { kind: "jsonb", column: "r.payload" },
  response: {
    kind: "jsonb",
    column: "r.response",
    unset: { definedColumn: "r.response_defined" },
  },
  cancelledReason: {
    kind: "scalar",
    column: "r.cancelled_reason",
    scalarType: "text",
  },
  createdAt: {
    kind: "scalar",
    column: "r.created_at",
    scalarType: "timestamptz",
  },
  claimedAt: {
    kind: "scalar",
    column: "r.claimed_at",
    scalarType: "timestamptz",
  },
  resolvedAt: {
    kind: "scalar",
    column: "r.resolved_at",
    scalarType: "timestamptz",
  },
  manualAt: {
    kind: "scalar",
    column: "r.manual_at",
    scalarType: "timestamptz",
  },
  cancelledAt: {
    kind: "scalar",
    column: "r.cancelled_at",
    scalarType: "timestamptz",
  },
  deadlineAt: {
    kind: "scalar",
    column: "r.deadline_at",
    scalarType: "timestamptz",
  },
  escalation: { kind: "jsonb", column: "r.escalation", unset: "null" },
};

export const REQUEST_ATTEMPT_COLUMNS: TableColumnMap = {
  ...ATTEMPT_QUERY_COLUMNS,
  manual: { kind: "scalar", column: "r.manual", scalarType: "boolean" },
  cancelReason: { kind: "scalar", column: "r.cancel_reason", scalarType: "text" },
};

const REQ_LIVE_STATUSES = new Set(["pending", "claimed", "manual"]);
const REQ_ARCHIVE_STATUSES = new Set(["resolved", "cancelled"]);

/** Whether `column` is SQL NULL, as opposed to holding a JSON null. */
export function isNull(column: string) {
  return sql<boolean>`${sql.ref(column)} is null`;
}

export function text<T extends string | null>(value: T) {
  return sql<T>`${value}::text`;
}

/** Live and archived requests of one definition as subquery `r`. */
function requestRows(
  db: NataliaDb,
  requestName: string,
  branch: TableBranchSelection,
) {
  const live = () =>
    db
      .selectFrom("requests_live")
      .select([
        "id",
        "definition_name as request_name",
        "workflow_id",
        "workflow_definition_name",
        "status",
        "priority",
        "payload",
        isNull("payload").as("payload_is_null"),
        sql<unknown>`null::jsonb`.as("response"),
        sql<boolean>`true`.as("response_is_null"),
        sql<boolean>`false`.as("response_defined"),
        sql<string | null>`null::text`.as("cancelled_reason"),
        "created_at",
        "claimed_at",
        sql<Date | null>`null::timestamptz`.as("resolved_at"),
        "manual_at",
        sql<Date | null>`null::timestamptz`.as("cancelled_at"),
        "deadline_at",
        "escalation",
      ])
      .where("kind", "=", "request")
      .where("definition_name", "=", requestName);

  const archive = () =>
    db
      .selectFrom("requests_archive")
      .select([
        "id",
        "definition_name as request_name",
        "workflow_id",
        "workflow_definition_name",
        "status",
        "priority",
        "payload",
        isNull("payload").as("payload_is_null"),
        "response",
        isNull("response").as("response_is_null"),
        "response_defined",
        "cancelled_reason",
        "created_at",
        "claimed_at",
        "resolved_at",
        "manual_at",
        "cancelled_at",
        "deadline_at",
        "escalation",
      ])
      .where("kind", "=", "request")
      .where("definition_name", "=", requestName);

  if (branch === "live_only") return live().as("r");
  if (branch === "archive_only") return archive().as("r");
  return live().unionAll(archive()).as("r");
}

function mapRequestRow(
  row: SubqueryRow<ReturnType<typeof requestRows>>,
  fields?: FieldSelection,
): Partial<RequestRow> {
  const full: RequestRow = {
    id: row.id as RequestId,
    requestName: row.request_name,
    status: row.status as RequestStatus,
    priority: Number(row.priority),
    payload: decodeJsonbValue(row.payload, Boolean(row.payload_is_null)),
    response: decodeSettledResult(
      row.response,
      Boolean(row.response_is_null),
      Boolean(row.response_defined),
    ),
    cancelledReason:
      (row.cancelled_reason as RequestCancellationReason | null) ?? null,
    createdAt: toDate(row.created_at),
    claimedAt: toDateOrNull(row.claimed_at),
    resolvedAt: toDateOrNull(row.resolved_at),
    manualAt: toDateOrNull(row.manual_at),
    cancelledAt: toDateOrNull(row.cancelled_at),
    deadlineAt: toDateOrNull(row.deadline_at),
    escalation: (row.escalation as RequestEscalation | null) ?? null,
  };
  return pickProjected(full, fields);
}

interface RequestAttemptOwner {
  readonly requestId?: string;
  readonly compId?: string;
  readonly compByRequestId?: string;
}

/** Resolve the owning `requests_live` / `requests_archive` id for an attempt query. */
async function resolveAttemptOwnerId(
  exec: SqlExecutor,
  db: NataliaDb,
  owner: RequestAttemptOwner,
): Promise<string | null> {
  if (owner.requestId !== undefined) return owner.requestId;
  if (owner.compId !== undefined) return owner.compId;
  if (owner.compByRequestId === undefined) return null;
  const forwardId = owner.compByRequestId;
  const res = await run(
    exec,
    db
      .selectFrom("requests_live")
      .select("id")
      .where("kind", "=", "compensation")
      .where("forward_request_id", "=", forwardId)
      .unionAll(
        db
          .selectFrom("requests_archive")
          .select("id")
          .where("kind", "=", "compensation")
          .where("forward_request_id", "=", forwardId),
      )
      .limit(1),
  );
  return res.rows[0]?.id ?? null;
}

/**
 * Live and archived attempts of one request or request compensation instance
 * (`ownerId`), as subquery `r`.
 */
function requestAttemptRows(db: NataliaDb, ownerId: string) {
  const columns = [
    "request_id",
    "manual",
    ...REQUEST_ATTEMPT_ROW_COLUMNS,
    isNull("error_details").as("error_details_is_null"),
    ATTEMPT_ERROR_JSONB.as("error"),
  ] as const;

  return db
    .selectFrom("request_attempts_live")
    .select(columns)
    .where("request_id", "=", ownerId)
    .unionAll(
      db
        .selectFrom("request_attempts_archive")
        .select(columns)
        .where("request_id", "=", ownerId),
    )
    .as("r");
}

function mapRequestAttemptRow(
  row: SubqueryRow<ReturnType<typeof requestAttemptRows>>,
  fields?: FieldSelection,
): Partial<RequestHandlerAttempt> {
  const full = {
    ...attemptRowBase(row),
    manual: Boolean(row.manual),
    cancelReason: (row.cancel_reason as RequestAttemptCancelReason | null) ?? null,
  } as RequestHandlerAttempt;
  return pickProjected(full, fields);
}

type RequestQueryMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "fetchRequestRow"
  | "findRequests"
  | "countRequests"
  | "fetchRequestAttemptRow"
  | "findRequestAttempts"
  | "countRequestAttempts"
>;

/** Operator queries over request rows and request/compensation attempts. */
export function requestQueryMethods<TRaw>(
  ctx: BackendContext<TRaw>,
): RequestQueryMethods<TRaw> {
  return {
    async fetchRequestRow(raw, requestName, requestId, fields) {
      const db = nataliaDb(ctx);
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(requestRows(db, requestName, "both"))
          .selectAll()
          .where("r.id", "=", requestId)
          .limit(1),
      );
      return res.rows[0] ? mapRequestRow(res.rows[0], fields) : undefined;
    },

    async findRequests(raw, requestName, query) {
      const db = nataliaDb(ctx);
      const branch = selectLiveArchiveBranch(
        query.where,
        REQ_LIVE_STATUSES,
        REQ_ARCHIVE_STATUSES,
      );
      const sort = compileSort(query.sort, REQUEST_COLUMNS);

      let rows = db
        .selectFrom(requestRows(db, requestName, branch))
        .selectAll()
        .where(compilePredicate(query.where, REQUEST_COLUMNS));
      rows =
        sort.length > 0
          ? sort.reduce((qb, item) => qb.orderBy(item), rows)
          : rows
              .orderBy("r.priority", "desc")
              .orderBy("r.created_at", "asc")
              .orderBy("r.id", "asc");
      if (typeof query.limit === "number") rows = rows.limit(query.limit);

      const res = await run(ctx.readFor(raw), rows);
      return res.rows.map((r) => ({
        id: r.id,
        row: query.fields ? mapRequestRow(r, query.fields) : {},
      }));
    },

    async countRequests(raw, requestName, where) {
      const db = nataliaDb(ctx);
      const branch = selectLiveArchiveBranch(
        where,
        REQ_LIVE_STATUSES,
        REQ_ARCHIVE_STATUSES,
      );
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(requestRows(db, requestName, branch))
          .select((eb) => eb.fn.countAll().as("cnt"))
          .where(compilePredicate(where, REQUEST_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },

    async fetchRequestAttemptRow(
      raw,
      _requestName,
      owner,
      attemptNumber,
      fields,
    ) {
      const exec = ctx.readFor(raw);
      const db = nataliaDb(ctx);
      const ownerId = await resolveAttemptOwnerId(exec, db, owner);
      if (!ownerId) return undefined;
      const res = await run(
        exec,
        db
          .selectFrom(requestAttemptRows(db, ownerId))
          .selectAll()
          .where("r.attempt_number", "=", attemptNumber)
          .limit(1),
      );
      return res.rows[0] ? mapRequestAttemptRow(res.rows[0], fields) : undefined;
    },

    async findRequestAttempts(raw, _requestName, owner, query) {
      const exec = ctx.readFor(raw);
      const db = nataliaDb(ctx);
      const ownerId = await resolveAttemptOwnerId(exec, db, owner);
      if (!ownerId) return [];
      const sort = compileSort(query.sort, REQUEST_ATTEMPT_COLUMNS);

      let rows = db
        .selectFrom(requestAttemptRows(db, ownerId))
        .selectAll()
        .where(compilePredicate(query.where, REQUEST_ATTEMPT_COLUMNS));
      rows =
        sort.length > 0
          ? sort.reduce((qb, item) => qb.orderBy(item), rows)
          : rows.orderBy("r.attempt_number", "asc");
      if (typeof query.limit === "number") rows = rows.limit(query.limit);

      const res = await run(exec, rows);
      return res.rows.map((r) => ({
        id: Number(r.attempt_number),
        row: query.fields ? mapRequestAttemptRow(r, query.fields) : {},
      }));
    },

    async countRequestAttempts(raw, _requestName, owner, where) {
      const exec = ctx.readFor(raw);
      const db = nataliaDb(ctx);
      const ownerId = await resolveAttemptOwnerId(exec, db, owner);
      if (!ownerId) return 0;
      const res = await run(
        exec,
        db
          .selectFrom(requestAttemptRows(db, ownerId))
          .select((eb) => eb.fn.countAll().as("cnt"))
          .where(compilePredicate(where, REQUEST_ATTEMPT_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },
  };
}

export interface RequestCompensationQueryDeps {
  /** The id of the workflow `ref` names, or `null` when there is none. */
  resolveWorkflowId(
    exec: SqlExecutor,
    definitionName: string,
    ref: { readonly workflowId?: string; readonly idempotencyKey?: string },
  ): Promise<string | null>;
}

const REQUEST_COMP_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", column: "r.id", scalarType: "text" },
  requestName: {
    kind: "scalar",
    column: "r.request_name",
    scalarType: "text",
  },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  payload: { kind: "jsonb", column: "r.payload" },
  result: {
    kind: "jsonb",
    column: "r.result",
    unset: { definedColumn: "r.result_defined" },
  },
  createdAt: {
    kind: "scalar",
    column: "r.created_at",
    scalarType: "timestamptz",
  },
  startedAt: {
    kind: "scalar",
    column: "r.started_at",
    scalarType: "timestamptz",
  },
  completedAt: {
    kind: "scalar",
    column: "r.completed_at",
    scalarType: "timestamptz",
  },
  manualAt: {
    kind: "scalar",
    column: "r.manual_at",
    scalarType: "timestamptz",
  },
  skippedAt: {
    kind: "scalar",
    column: "r.skipped_at",
    scalarType: "timestamptz",
  },
  escalation: { kind: "jsonb", column: "r.escalation", unset: "null" },
};

const REQ_COMP_LIVE_STATUSES = new Set(["pending", "running", "manual"]);
const REQ_COMP_ARCHIVE_STATUSES = new Set(["completed", "skipped"]);

/** Live and archived request compensations of one definition as subquery `r`. */
function requestCompRows(
  db: NataliaDb,
  requestName: string,
  branch: TableBranchSelection,
) {
  const live = () =>
    db
      .selectFrom("requests_live")
      .select([
        "id",
        "forward_request_id",
        "definition_name as request_name",
        "workflow_id",
        "workflow_definition_name",
        "status",
        "payload",
        isNull("payload").as("payload_is_null"),
        sql<unknown>`null::jsonb`.as("result"),
        sql<boolean>`true`.as("result_is_null"),
        sql<boolean>`false`.as("result_defined"),
        "created_at",
        "claimed_at as started_at",
        sql<Date | null>`null::timestamptz`.as("completed_at"),
        "manual_at",
        sql<Date | null>`null::timestamptz`.as("skipped_at"),
        "escalation",
      ])
      .where("kind", "=", "compensation")
      .where("definition_name", "=", requestName);

  const archive = () =>
    db
      .selectFrom("requests_archive")
      .select([
        "id",
        "forward_request_id",
        "definition_name as request_name",
        "workflow_id",
        "workflow_definition_name",
        "status",
        "payload",
        isNull("payload").as("payload_is_null"),
        "response as result",
        isNull("response").as("result_is_null"),
        "response_defined as result_defined",
        "created_at",
        "claimed_at as started_at",
        "resolved_at as completed_at",
        "manual_at",
        "cancelled_at as skipped_at",
        "escalation",
      ])
      .where("kind", "=", "compensation")
      .where("definition_name", "=", requestName);

  if (branch === "live_only") return live().as("r");
  if (branch === "archive_only") return archive().as("r");
  return live().unionAll(archive()).as("r");
}

function mapRequestCompRow(
  row: SubqueryRow<ReturnType<typeof requestCompRows>>,
  fields?: FieldSelection,
): Partial<RequestCompensationRow> {
  const full: RequestCompensationRow = {
    id: row.id as RequestCompensationInstanceId,
    requestName: row.request_name,
    status: row.status as RequestCompensationStatus,
    payload: decodeJsonbValue(row.payload, Boolean(row.payload_is_null)),
    result: decodeSettledResult(
      row.result,
      Boolean(row.result_is_null),
      Boolean(row.result_defined),
    ),
    createdAt: toDate(row.created_at),
    startedAt: toDateOrNull(row.started_at),
    completedAt: toDateOrNull(row.completed_at),
    manualAt: toDateOrNull(row.manual_at),
    skippedAt: toDateOrNull(row.skipped_at),
    escalation: (row.escalation as RequestEscalation | null) ?? null,
  };
  return pickProjected(full, fields);
}

type RequestCompensationQueryMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "fetchRequestCompensationRow"
  | "findRequestCompensations"
  | "countRequestCompensations"
>;

/** Operator queries over request compensation rows. */
export function requestCompensationQueryMethods<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: RequestCompensationQueryDeps,
): RequestCompensationQueryMethods<TRaw> {
  return {
    async fetchRequestCompensationRow(raw, requestName, lookup, fields) {
      const db = nataliaDb(ctx);
      const [column, value] = lookup.compId
        ? (["r.id", lookup.compId] as const)
        : (["r.forward_request_id", lookup.requestId ?? ""] as const);
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(requestCompRows(db, requestName, "both"))
          .selectAll()
          .where(column, "=", value)
          .limit(1),
      );
      const row = res.rows[0];
      return row ? { id: row.id, row: mapRequestCompRow(row, fields) } : undefined;
    },

    async findRequestCompensations(raw, requestName, query, parentFilter) {
      const exec = ctx.readFor(raw);
      const db = nataliaDb(ctx);
      const branch = selectLiveArchiveBranch(
        query.where,
        REQ_COMP_LIVE_STATUSES,
        REQ_COMP_ARCHIVE_STATUSES,
      );
      let rows = db
        .selectFrom(requestCompRows(db, requestName, branch))
        .selectAll();

      if (parentFilter) {
        const wfId = await deps.resolveWorkflowId(
          exec,
          parentFilter.workflowDefinitionName,
          parentFilter,
        );
        if (!wfId) return [];
        rows = rows.where("r.workflow_id", "=", wfId);
      }

      const sort = compileSort(query.sort, REQUEST_COMP_COLUMNS);
      rows = rows.where(compilePredicate(query.where, REQUEST_COMP_COLUMNS));
      rows =
        sort.length > 0
          ? sort.reduce((qb, item) => qb.orderBy(item), rows)
          : rows.orderBy("r.created_at", "desc").orderBy("r.id", "asc");
      if (typeof query.limit === "number") rows = rows.limit(query.limit);

      const res = await run(exec, rows);
      return res.rows.map((r) => ({
        id: r.id,
        row: query.fields ? mapRequestCompRow(r, query.fields) : {},
      }));
    },

    async countRequestCompensations(raw, requestName, where, parentFilter) {
      const exec = ctx.readFor(raw);
      const db = nataliaDb(ctx);
      const branch = selectLiveArchiveBranch(
        where,
        REQ_COMP_LIVE_STATUSES,
        REQ_COMP_ARCHIVE_STATUSES,
      );
      let count = db
        .selectFrom(requestCompRows(db, requestName, branch))
        .select((eb) => eb.fn.countAll().as("cnt"));

      if (parentFilter) {
        const wfId = await deps.resolveWorkflowId(
          exec,
          parentFilter.workflowDefinitionName,
          parentFilter,
        );
        if (!wfId) return 0;
        count = count.where("r.workflow_id", "=", wfId);
      }

      const res = await run(
        exec,
        count.where(compilePredicate(where, REQUEST_COMP_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },
  };
}
