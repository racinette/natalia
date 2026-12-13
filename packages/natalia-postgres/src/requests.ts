import { sql, type AliasedSelectQueryBuilder, type Kysely, type RawBuilder } from "kysely";
import type {
  RequestCancellationReason,
  RequestHandlerAttempt,
  RequestId,
  RequestRow,
  RequestStatus,
} from "natalia";
import type { RequestStateSnapshot, StorageBackend } from "natalia/driver";
import { LEASE_EXPIRED_FAILURE } from "natalia/driver";
import {
  decodeJsonbValue,
  decodeSettledResult,
  pickProjected,
  toDate,
  toDateOrNull,
} from "./codec";
import type { BackendContext } from "./context";
import { jsonb, notify, now, run, secondsFromNow, timestampOrNull, timestamptz } from "./kysely";
import {
  compilePredicate,
  compileSort,
  selectLiveArchiveBranch,
  type TableBranchSelection,
  type TableColumnMap,
} from "./predicate-compiler";
import { requestDb, type RequestTables } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import { quotePgIdentifier } from "./table-names";
import { wakeWorkflow } from "./workflow-wake";

type RequestMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "fetchRequestRow"
  | "findRequests"
  | "countRequests"
  | "fetchRequestAttemptRow"
  | "findRequestAttempts"
  | "countRequestAttempts"
  | "upsertRequest"
  | "fetchRequestState"
  | "claimEligibleRequests"
  | "completeRequestAttempt"
  | "recordRequestAttemptFailure"
  | "renewRequestClaim"
  | "cancelRequest"
  | "resolveRequest"
  | "escalateRequestToManual"
  | "subscribeRequestNotify"
  | "subscribeRequestSettlement"
  | "subscribeRequestAbort"
>;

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
};

const REQUEST_ATTEMPT_COLUMNS: TableColumnMap = {
  attemptNumber: {
    kind: "scalar",
    column: "r.attempt_number",
    scalarType: "int",
  },
  manual: { kind: "scalar", column: "r.manual", scalarType: "boolean" },
  code: { kind: "scalar", column: "r.code", scalarType: "text" },
  message: { kind: "scalar", column: "r.message", scalarType: "text" },
  type: { kind: "scalar", column: "r.error_type", scalarType: "text" },
  details: { kind: "jsonb", column: "r.details" },
};

const REQ_LIVE_STATUSES = new Set(["pending", "claimed", "manual"]);
const REQ_ARCHIVE_STATUSES = new Set(["resolved", "cancelled"]);

/** Whether `column` is SQL NULL, as opposed to holding a JSON null. */
export function isNull(column: string) {
  return sql<boolean>`${sql.ref(column)} is null`;
}

function text<T extends string | null>(value: T) {
  return sql<T>`${value}::text`;
}

function boolean(value: boolean) {
  return sql<boolean>`${value}::boolean`;
}

/**
 * Make the workflow waiting on a request or request compensation runnable
 * again and tell the engines about it.
 */
export async function wakeOwningWorkflowForRequest<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  workflowDefinitionName: string | null,
  workflowId: string | null,
): Promise<void> {
  if (!workflowDefinitionName || !workflowId) return;
  await wakeWorkflow(ctx, exec, workflowDefinitionName, workflowId);
  await notify(
    exec,
    ctx.channels.engine,
    `req:${workflowDefinitionName}:${workflowId}`,
  );
}

// -----------------------------------------------------------------------------
// Operator queries
// -----------------------------------------------------------------------------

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
    "attempt_number",
    "manual",
    "code",
    "message",
    "error_type",
    "details",
    isNull("details").as("details_is_null"),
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
  const full =
    row.code === null
      ? {
          attemptNumber: Number(row.attempt_number),
          manual: Boolean(row.manual),
          code: null,
          message: row.message ?? null,
          type: row.error_type ?? null,
          details: { status: "unspecified" as const },
        }
      : {
          attemptNumber: Number(row.attempt_number),
          manual: Boolean(row.manual),
          code: row.code,
          message: row.message ?? "",
          details: decodeJsonbValue(row.details, Boolean(row.details_is_null)),
        };
  return pickProjected(full as RequestHandlerAttempt, fields);
}

// -----------------------------------------------------------------------------
// Runtime
// -----------------------------------------------------------------------------

const REQUEST_STATE_COLUMNS = [
  "id",
  "status",
  "attempt_count",
  "response",
  isNull("response").as("response_is_null"),
  "response_defined",
  "cancelled_reason",
] as const;

function liveRequestState(db: Kysely<RequestTables>, requestId: string) {
  return db
    .selectFrom("live")
    .select(REQUEST_STATE_COLUMNS)
    .where("id", "=", requestId)
    .limit(1);
}

function archivedRequestState(db: Kysely<RequestTables>, requestId: string) {
  return db
    .selectFrom("archive")
    .select(REQUEST_STATE_COLUMNS)
    .where("id", "=", requestId)
    .orderBy("finished_at", "desc")
    .limit(1);
}

function archivedRequestStatus(db: Kysely<RequestTables>, requestId: string) {
  return db
    .selectFrom("archive")
    .select("status")
    .where("id", "=", requestId)
    .orderBy("finished_at", "desc")
    .limit(1);
}

function mapRequestStateSnapshot(row: {
  id: string;
  status: string;
  attempt_count: number | null;
  response: unknown;
  response_is_null: boolean;
  response_defined: boolean;
  cancelled_reason: string | null;
}): RequestStateSnapshot {
  return {
    id: row.id,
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

type RequestOutcome =
  | {
      readonly status: "resolved";
      readonly response: unknown;
      readonly responseDefined: boolean;
    }
  | { readonly status: "cancelled"; readonly reason: RequestCancellationReason };

/**
 * Move a live request to the archive with its outcome. With `claimedAttempt`
 * the request moves only while it is claimed on that attempt.
 */
function archiveRequest(
  db: Kysely<RequestTables>,
  requestId: string,
  claimedAttempt: number | null,
  finishedAt: RawBuilder<Date>,
  outcome: RequestOutcome,
) {
  const settled =
    outcome.status === "resolved"
      ? {
          response: outcome.response,
          responseDefined: outcome.responseDefined,
          cancelledReason: null,
          resolvedAt: finishedAt,
          cancelledAt: null,
        }
      : {
          response: undefined,
          responseDefined: false,
          cancelledReason: outcome.reason,
          resolvedAt: null,
          cancelledAt: finishedAt,
        };

  return db
    .with("deleted_req", (qb) => {
      const deleted = qb.deleteFrom("live").where("id", "=", requestId);
      return (
        claimedAttempt === null
          ? deleted
          : deleted
              .where("status", "=", "claimed")
              .where("attempt_count", "=", claimedAttempt)
      ).returningAll();
    })
    .insertInto("archive")
    .columns([
      "finished_at",
      "id",
      "workflow_id",
      "workflow_definition",
      "status",
      "priority",
      "attempt_count",
      "payload",
      "response",
      "response_defined",
      "cancelled_reason",
      "created_at",
      "claimed_at",
      "resolved_at",
      "manual_at",
      "cancelled_at",
      "deadline_at",
    ])
    .expression((eb) =>
      eb
        .selectFrom("deleted_req")
        .select([
          finishedAt.as("finished_at"),
          "id",
          "workflow_id",
          "workflow_definition",
          text(outcome.status).as("status"),
          "priority",
          "attempt_count",
          "payload",
          jsonb(settled.response).as("response"),
          boolean(settled.responseDefined).as("response_defined"),
          text(settled.cancelledReason).as("cancelled_reason"),
          "created_at",
          "claimed_at",
          timestampOrNull(settled.resolvedAt).as("resolved_at"),
          "manual_at",
          timestampOrNull(settled.cancelledAt).as("cancelled_at"),
          "deadline_at",
        ]),
    )
    .returning(["id", "workflow_id", "workflow_definition", "attempt_count"]);
}

function moveRequestAttemptsToArchive(
  db: Kysely<RequestTables>,
  requestId: string,
  finishedAt: RawBuilder<Date>,
) {
  return db
    .with("moved", (qb) =>
      qb
        .deleteFrom("attempts_live")
        .where("request_id", "=", requestId)
        .returningAll(),
    )
    .insertInto("attempts_archive")
    .columns([
      "finished_at",
      "request_id",
      "attempt_number",
      "manual",
      "code",
      "message",
      "error_type",
      "details",
      "started_at",
      "failed_at",
    ])
    .expression((eb) =>
      eb
        .selectFrom("moved")
        .select([
          finishedAt.as("finished_at"),
          "request_id",
          "attempt_number",
          "manual",
          "code",
          "message",
          "error_type",
          "details",
          "started_at",
          "failed_at",
        ]),
    );
}

/**
 * Cancel every live request owned by the root workflow `workflowId` as
 * `workflow_ended` and tell its handler to abort. Only request tables that exist are searched:
 * a client may register definitions no engine has provisioned yet.
 */
export async function cancelRequestsOwnedBy<TRaw>(
  ctx: BackendContext<TRaw>,
  tx: SqlExecutor,
  workflowId: string,
  finishedAt: RawBuilder<Date>,
): Promise<void> {
  if (ctx.requestNames.size === 0) return;
  const byTable = new Map<string, string>();
  for (const requestName of ctx.requestNames) {
    const live = ctx.naming.requestTableNames(requestName).live;
    byTable.set(
      `${quotePgIdentifier(ctx.schemaName)}.${quotePgIdentifier(live)}`,
      requestName,
    );
  }
  const existing = await tx.query<{ table_name: string }>(
    "SELECT table_name FROM unnest($1::text[]) AS table_name WHERE to_regclass(table_name) IS NOT NULL",
    [[...byTable.keys()]],
  );

  for (const { table_name } of existing.rows) {
    const requestName = byTable.get(table_name)!;
    const db = requestDb(ctx, requestName);
    const owned = await run(
      tx,
      db.selectFrom("live").select("id").where("workflow_id", "=", workflowId),
    );
    for (const { id } of owned.rows) {
      await run(
        tx,
        archiveRequest(db, id, null, finishedAt, {
          status: "cancelled",
          reason: "workflow_ended",
        }),
      );
      await run(tx, moveRequestAttemptsToArchive(db, id, finishedAt));
      await notify(tx, ctx.channels.request("ntra", requestName), id);
      await notify(tx, ctx.channels.request("ntrs", requestName), id);
    }
  }
}

/** Request records, their attempts, and their handling by workers and operators. */
export function requestMethods<TRaw>(
  ctx: BackendContext<TRaw>,
): RequestMethods<TRaw> {
  return {
    async fetchRequestRow(raw, requestName, requestId, fields) {
      const db = requestDb(ctx, requestName);
      const res = await run(
        ctx.execFor(raw),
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

      const res = await run(ctx.execFor(raw), rows);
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
        ctx.execFor(raw),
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
        ctx.execFor(raw),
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

      const res = await run(ctx.execFor(raw), rows);
      return res.rows.map((r) => ({
        id: Number(r.attempt_number),
        row: query.fields ? mapRequestAttemptRow(r, query.fields) : {},
      }));
    },

    async countRequestAttempts(raw, requestName, owner, where) {
      const db = requestDb(ctx, requestName);
      const res = await run(
        ctx.execFor(raw),
        db
          .selectFrom(requestAttemptRows(db, owner))
          .select((eb) => eb.fn.countAll().as("cnt"))
          .where(compilePredicate(where, REQUEST_ATTEMPT_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },

    /**
     * Create the request unless it already exists, live or archived, and
     * return its current state. A new request is announced to workers.
     */
    async upsertRequest(input) {
      const db = requestDb(ctx, input.requestName);
      const archived = archivedRequestState(db, input.requestId);

      const insert = db
        .insertInto("live")
        .values({
          created_at: now,
          eligible_at: now,
          id: input.requestId,
          workflow_id: input.workflowId,
          workflow_definition: input.workflowDefinitionName,
          status: "pending",
          priority: input.priority,
          payload: jsonb(input.payload),
          deadline_at: timestamptz(input.deadlineAt),
        })
        .onConflict((oc) => oc.column("id").doNothing())
        .returning("id");

      return ctx.transport.transaction(async (_raw, tx) => {
        const arch = await run(tx, archived);
        if (arch.rows[0]) return mapRequestStateSnapshot(arch.rows[0]);

        const inserted = await run(tx, insert);
        if (inserted.rowCount > 0) {
          // The insert waits for a transaction that is settling the same
          // request and then succeeds, because the live row is gone by then.
          const settled = await run(tx, archived);
          if (settled.rows[0]) {
            await run(
              tx,
              db.deleteFrom("live").where("id", "=", input.requestId),
            );
            return mapRequestStateSnapshot(settled.rows[0]);
          }
          await notify(
            tx,
            ctx.channels.request("ntr", input.requestName),
            input.requestId,
          );
        }

        const live = await run(tx, liveRequestState(db, input.requestId));
        if (live.rows[0]) return mapRequestStateSnapshot(live.rows[0]);

        // Settled by another session between the two reads above.
        const archAfter = await run(tx, archived);
        if (archAfter.rows[0]) return mapRequestStateSnapshot(archAfter.rows[0]);

        throw new Error(
          `Failed to upsert request "${input.requestName}" (${input.requestId})`,
        );
      });
    },

    async fetchRequestState(requestName, requestId) {
      const db = requestDb(ctx, requestName);
      const live = await run(ctx.transport, liveRequestState(db, requestId));
      if (live.rows[0]) return mapRequestStateSnapshot(live.rows[0]);
      const arch = await run(ctx.transport, archivedRequestState(db, requestId));
      return arch.rows[0] ? mapRequestStateSnapshot(arch.rows[0]) : null;
    },

    /**
     * Lease up to `limit` requests to `workerId` — pending ones that are due
     * and claimed ones whose lease ran out, skipping those past their
     * deadline — and record the start of an attempt for each before it is
     * handled.
     */
    async claimEligibleRequests(requestName, workerId, leaseSeconds, limit) {
      if (limit <= 0) return [];
      const db = requestDb(ctx, requestName);

      const claim = db
        .with("candidates", (qb) =>
          qb
            .selectFrom("live")
            .select("id")
            .where((eb) =>
              eb.or([
                eb.and([
                  eb("status", "=", "pending"),
                  eb("eligible_at", "<=", now),
                ]),
                eb.and([
                  eb("status", "=", "claimed"),
                  eb("lease_expires_at", "is not", null),
                  eb("lease_expires_at", "<=", now),
                ]),
              ]),
            )
            .where((eb) =>
              eb.or([eb("deadline_at", "is", null), eb("deadline_at", ">", now)]),
            )
            .orderBy("priority", "desc")
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .limit(limit)
            .forUpdate()
            .skipLocked(),
        )
        .updateTable("live as r")
        .from("candidates")
        .set((eb) => ({
          status: "claimed",
          attempt_count: eb("r.attempt_count", "+", 1),
          lease_owner: workerId,
          lease_expires_at: secondsFromNow(leaseSeconds),
          claimed_at: eb.fn.coalesce("r.claimed_at", now),
        }))
        .whereRef("r.id", "=", "candidates.id")
        .returning((eb) => [
          "r.id",
          "r.workflow_id",
          "r.workflow_definition",
          "r.attempt_count",
          "r.payload",
          eb("r.payload", "is", null).as("payload_is_null"),
          "r.created_at",
          "r.deadline_at",
        ]);

      return ctx.transport.transaction(async (_raw, tx) => {
        const claimed = await run(tx, claim);
        if (claimed.rows.length === 0) return [];

        // An attempt still open on a claimed row was abandoned: its lease ran out.
        await run(
          tx,
          db
            .updateTable("attempts_live")
            .set({
              manual: false,
              code: LEASE_EXPIRED_FAILURE.code,
              message: LEASE_EXPIRED_FAILURE.message,
              error_type: LEASE_EXPIRED_FAILURE.errorType,
              details: jsonb(LEASE_EXPIRED_FAILURE.details),
              failed_at: now,
            })
            .where("request_id", "in", claimed.rows.map((row) => row.id))
            .where("failed_at", "is", null),
        );

        await run(
          tx,
          db.insertInto("attempts_live").values(
            claimed.rows.map((row) => ({
              request_id: row.id,
              attempt_number: Number(row.attempt_count),
              manual: false,
              started_at: now,
            })),
          ),
        );

        return claimed.rows.map((row) => ({
          id: row.id,
          requestName,
          workflowId: row.workflow_id ?? null,
          workflowDefinitionName: row.workflow_definition ?? null,
          attemptNumber: Number(row.attempt_count),
          payload: decodeJsonbValue(row.payload, Boolean(row.payload_is_null)),
          createdAt: toDate(row.created_at),
          deadlineAt: toDateOrNull(row.deadline_at),
        }));
      });
    },

    /**
     * Archive a request whose handler succeeded on `attemptNumber` and wake
     * the workflow waiting on it. Returns `false` if the request is no longer
     * claimed on that attempt.
     */
    async completeRequestAttempt(
      requestName,
      requestId,
      attemptNumber,
      response,
      responseDefined,
    ) {
      const db = requestDb(ctx, requestName);

      return ctx.transport.transaction(async (_raw, tx) => {
        const finishedAt = now;
        const moved = await run(
          tx,
          archiveRequest(db, requestId, attemptNumber, finishedAt, {
            status: "resolved",
            response,
            responseDefined,
          }),
        );
        const request = moved.rows[0];
        if (!request) return false;

        await run(tx, moveRequestAttemptsToArchive(db, requestId, finishedAt));
        await wakeOwningWorkflowForRequest(
          ctx,
          tx,
          request.workflow_definition,
          request.workflow_id,
        );
        await notify(tx, ctx.channels.request("ntrs", requestName), requestId);
        return true;
      });
    },

    async renewRequestClaim(requestName, requestId, attemptNumber, leaseSeconds) {
      const renewed = await run(
        ctx.transport,
        requestDb(ctx, requestName)
          .updateTable("live")
          .set({ lease_expires_at: secondsFromNow(leaseSeconds) })
          .where("id", "=", requestId)
          .where("status", "=", "claimed")
          .where("attempt_count", "=", attemptNumber),
      );
      return renewed.rowCount > 0;
    },

    /**
     * Record a failed attempt and release the request, either for redelivery
     * at `nextEligibleAt` or to manual handling. Returns `false` if the
     * request is no longer claimed on that attempt.
     */
    async recordRequestAttemptFailure(input) {
      const db = requestDb(ctx, input.requestName);

      const release = db
        .updateTable("live")
        .set((eb) => ({
          status: input.escalateToManual ? "manual" : "pending",
          lease_owner: null,
          lease_expires_at: null,
          eligible_at: input.nextEligibleAt
            ? timestamptz(input.nextEligibleAt)
            : now,
          ...(input.escalateToManual && {
            manual_at: eb.fn.coalesce("manual_at", now),
          }),
        }))
        .where("id", "=", input.requestId)
        .where("status", "=", "claimed")
        .where("attempt_count", "=", input.attemptNumber)
        .returning("id");

      const markAttemptFailed = db
        .updateTable("attempts_live")
        .set({
          manual: input.escalateToManual,
          code: input.code,
          message: input.message,
          error_type: input.errorType,
          details: jsonb(input.details),
          failed_at: now,
        })
        .where("request_id", "=", input.requestId)
        .where("attempt_number", "=", input.attemptNumber);

      return ctx.transport.transaction(async (_raw, tx) => {
        const released = await run(tx, release);
        if (released.rowCount === 0) return false;
        await run(tx, markAttemptFailed);
        // Eligible at once: tell the workers rather than leave it to a poll.
        if (!input.escalateToManual && input.nextEligibleAt === null) {
          await notify(tx, ctx.channels.request("ntr", input.requestName), input.requestId);
        }
        return true;
      });
    },

    /**
     * Archive a live request as cancelled and tell its handler to abort.
     * Otherwise report how the request had already settled.
     */
    async cancelRequest(requestName, requestId, reason) {
      const db = requestDb(ctx, requestName);

      return ctx.transport.transaction(async (_raw, tx) => {
        const finishedAt = now;
        const moved = await run(
          tx,
          archiveRequest(db, requestId, null, finishedAt, {
            status: "cancelled",
            reason,
          }),
        );

        if (moved.rows[0]) {
          await run(tx, moveRequestAttemptsToArchive(db, requestId, finishedAt));
          await notify(tx, ctx.channels.request("ntra", requestName), requestId);
          await notify(tx, ctx.channels.request("ntrs", requestName), requestId);
          return {
            status: "cancelled",
            attemptCount: Number(moved.rows[0].attempt_count),
          };
        }

        const arch = await run(tx, archivedRequestState(db, requestId));
        const settled = arch.rows[0];
        if (!settled) return { status: "not_found" };
        if (settled.status === "resolved") {
          return {
            status: "already_resolved",
            response: decodeSettledResult(
              settled.response,
              Boolean(settled.response_is_null),
              Boolean(settled.response_defined),
            ),
            responseDefined: Boolean(settled.response_defined),
            attemptCount: Number(settled.attempt_count ?? 0),
          };
        }
        return {
          status: "already_cancelled",
          attemptCount: Number(settled.attempt_count ?? 0),
        };
      });
    },

    /**
     * Archive a live request as resolved with an operator-supplied response,
     * whatever state it is in, and wake the workflow waiting on it.
     */
    async resolveRequest(raw, requestName, requestId, response, responseDefined) {
      const exec = ctx.execFor(raw);
      const db = requestDb(ctx, requestName);
      const finishedAt = now;

      const moved = await run(
        exec,
        archiveRequest(db, requestId, null, finishedAt, {
          status: "resolved",
          response,
          responseDefined,
        }),
      );

      const request = moved.rows[0];
      if (request) {
        await run(exec, moveRequestAttemptsToArchive(db, requestId, finishedAt));
        await wakeOwningWorkflowForRequest(
          ctx,
          exec,
          request.workflow_definition,
          request.workflow_id,
        );
        await notify(exec, ctx.channels.request("ntra", requestName), requestId);
        await notify(exec, ctx.channels.request("ntrs", requestName), requestId);
        return { status: "resolved" };
      }

      const arch = await run(exec, archivedRequestStatus(db, requestId));
      if (arch.rows[0]) {
        return {
          status: "already_terminal",
          current: arch.rows[0].status as "resolved" | "cancelled",
        };
      }
      return { status: "not_found" };
    },

    /**
     * Hand a live request over to manual handling, recording the escalation
     * as a failed attempt, and tell its handler to abort.
     */
    async escalateRequestToManual(raw, requestName, requestId, escalation) {
      const exec = ctx.execFor(raw);
      const db = requestDb(ctx, requestName);

      const updated = await run(
        exec,
        db
          .updateTable("live")
          .set((eb) => ({
            status: "manual",
            lease_owner: null,
            lease_expires_at: null,
            manual_at: eb.fn.coalesce("manual_at", now),
          }))
          .where("id", "=", requestId)
          .where("status", "!=", "manual")
          .returning("attempt_count"),
      );

      if (updated.rows[0]) {
        const last = await run(
          exec,
          db
            .selectFrom("attempts_live")
            .select((eb) => eb.fn.max("attempt_number").as("attempt_number"))
            .where("request_id", "=", requestId),
        );
        await run(
          exec,
          db.insertInto("attempts_live").values({
            request_id: requestId,
            attempt_number: Number(last.rows[0]?.attempt_number ?? 0) + 1,
            manual: true,
            code: escalation.code,
            message: escalation.message,
            error_type: escalation.errorType,
            details: jsonb(escalation.details),
            started_at: now,
            failed_at: now,
          }),
        );

        await notify(exec, ctx.channels.request("ntra", requestName), requestId);
        return { status: "manual" };
      }

      // An already-manual request keeps its escalation and attempt history.
      const manual = await run(
        exec,
        db
          .selectFrom("live")
          .select("id")
          .where("id", "=", requestId)
          .where("status", "=", "manual"),
      );
      if (manual.rows[0]) return { status: "manual" };

      const arch = await run(exec, archivedRequestStatus(db, requestId));
      if (arch.rows[0]) {
        return {
          status: "already_terminal",
          current: arch.rows[0].status as "resolved" | "cancelled",
        };
      }
      return { status: "not_found" };
    },

    subscribeRequestNotify(requestName, callback) {
      return ctx.transport.listen(
        ctx.channels.request("ntr", requestName),
        callback,
      );
    },

    subscribeRequestSettlement(requestName, callback) {
      return ctx.transport.listen(
        ctx.channels.request("ntrs", requestName),
        callback,
      );
    },

    subscribeRequestAbort(requestName, callback) {
      return ctx.transport.listen(
        ctx.channels.request("ntra", requestName),
        callback,
      );
    },
  };
}
