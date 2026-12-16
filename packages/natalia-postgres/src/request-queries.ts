import { sql, type AliasedSelectQueryBuilder, type Kysely } from "kysely";
import type {
  RequestAttemptCancelReason,
  RequestCancellationReason,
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
  ATTEMPT_ROW_COLUMNS,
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
import { requestDb, type RequestTables } from "./schema";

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
  db: Kysely<RequestTables>,
  requestName: string,
  branch: TableBranchSelection,
) {
  const columns = [
    "id",
    text(requestName).as("request_name"),
    "workflow_id",
    "workflow_definition",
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
  ] as const;
  const live = db.selectFrom("live").select(columns);
  const archive = db.selectFrom("archive").select(columns);
  if (branch === "live_only") return live.as("r");
  if (branch === "archive_only") return archive.as("r");
  return live.unionAll(archive).as("r");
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

/**
 * Live and archived attempts as subquery `r`: those of a request, or those of
 * a request compensation given by its id or by the request it compensates.
 */
function requestAttemptRows(
  db: Kysely<RequestTables>,
  owner: RequestAttemptOwner,
) {
  const columns = [
    "request_id",
    "manual",
    ...ATTEMPT_ROW_COLUMNS,
    isNull("details").as("details_is_null"),
    ATTEMPT_ERROR_JSONB.as("error"),
  ] as const;

  if (owner.requestId !== undefined) {
    const requestId = owner.requestId;
    return db
      .selectFrom("attempts_live")
      .select(columns)
      .where("request_id", "=", requestId)
      .unionAll(
        db
          .selectFrom("attempts_archive")
          .select(columns)
          .where("request_id", "=", requestId),
      )
      .as("r");
  }

  const [ownerColumn, ownerId] =
    owner.compId !== undefined
      ? (["comp_id", owner.compId] as const)
      : (["request_id", owner.compByRequestId ?? ""] as const);
  return db
    .selectFrom("comp_attempts_live")
    .select(columns)
    .where(ownerColumn, "=", ownerId)
    .unionAll(
      db
        .selectFrom("comp_attempts_archive")
        .select(columns)
        .where(ownerColumn, "=", ownerId),
    )
    .as("r");
}

function mapRequestAttemptRow(
  row: SubqueryRow<ReturnType<typeof requestAttemptRows>>,
  fields?: FieldSelection,
): Partial<RequestHandlerAttempt> {
  // The shape of `error.details` depends on the request's declared errors.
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
      const db = requestDb(ctx, requestName);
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
      const db = requestDb(ctx, requestName);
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
      const db = requestDb(ctx, requestName);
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
      requestName,
      owner,
      attemptNumber,
      fields,
    ) {
      const db = requestDb(ctx, requestName);
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(requestAttemptRows(db, owner))
          .selectAll()
          .where("r.attempt_number", "=", attemptNumber)
          .limit(1),
      );
      return res.rows[0] ? mapRequestAttemptRow(res.rows[0], fields) : undefined;
    },

    async findRequestAttempts(raw, requestName, owner, query) {
      const db = requestDb(ctx, requestName);
      const sort = compileSort(query.sort, REQUEST_ATTEMPT_COLUMNS);

      let rows = db
        .selectFrom(requestAttemptRows(db, owner))
        .selectAll()
        .where(compilePredicate(query.where, REQUEST_ATTEMPT_COLUMNS));
      rows =
        sort.length > 0
          ? sort.reduce((qb, item) => qb.orderBy(item), rows)
          : rows.orderBy("r.attempt_number", "asc");
      if (typeof query.limit === "number") rows = rows.limit(query.limit);

      const res = await run(ctx.readFor(raw), rows);
      return res.rows.map((r) => ({
        id: Number(r.attempt_number),
        row: query.fields ? mapRequestAttemptRow(r, query.fields) : {},
      }));
    },

    async countRequestAttempts(raw, requestName, owner, where) {
      const db = requestDb(ctx, requestName);
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(requestAttemptRows(db, owner))
          .select((eb) => eb.fn.countAll().as("cnt"))
          .where(compilePredicate(where, REQUEST_ATTEMPT_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },
  };
}
