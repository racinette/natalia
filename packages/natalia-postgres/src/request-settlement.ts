import { sql, type Kysely, type RawBuilder } from "kysely";
import type {
  RequestCancellationReason,
  RequestEscalation,
  RequestStatus,
} from "natalia";
import {
  MS_PER_SECOND,
  type AttemptLimits,
  type RequestManualEscalationRecord,
  type RequestStateSnapshot,
} from "natalia/driver";
import { ATTEMPT_ROW_COLUMNS, attemptEndingColumns } from "./attempts";
import { decodeSettledResult, toDate } from "./codec";
import type { BackendContext } from "./context";
import { faultJsonb, jsonb, notify, now, run, timestampOrNull } from "./kysely";
import { sanitizePgText, sanitizePgTextOrNull } from "./pg-storable";
import {
  lockLiveRequest,
  queueSignal,
  takeSignals,
  type RequestSignal,
} from "./request-inbox";
import { isNull, text } from "./request-queries";
import { requestDb, workflowDb, type RequestTables } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import { quotePgIdentifier } from "./table-names";
import { freeOfWorkers } from "./workers";

export function boolean(value: boolean) {
  return sql<boolean>`${value}::boolean`;
}

/** The stored columns of a request attempt, as moved to the archive. */
export const REQUEST_ATTEMPT_ROW = [
  "request_id",
  "manual",
  ...ATTEMPT_ROW_COLUMNS,
] as const;

export const REQUEST_ARCHIVE_COLUMNS = [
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
  "escalation",
] as const;

export const REQUEST_STATE_COLUMNS = [
  "id",
  "status",
  "attempt_count",
  "response",
  isNull("response").as("response_is_null"),
  "response_defined",
  "cancelled_reason",
] as const;

export function archivedRequestState(
  db: Kysely<RequestTables>,
  requestId: string,
) {
  return db
    .selectFrom("archive")
    .select(REQUEST_STATE_COLUMNS)
    .where("id", "=", requestId)
    .orderBy("finished_at", "desc")
    .limit(1);
}

export function archivedRequestStatus(
  db: Kysely<RequestTables>,
  requestId: string,
) {
  return db
    .selectFrom("archive")
    .select("status")
    .where("id", "=", requestId)
    .orderBy("finished_at", "desc")
    .limit(1);
}

export function mapRequestStateSnapshot(row: {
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

export type RequestOutcome =
  | {
      readonly status: "resolved";
      readonly response: unknown;
      readonly responseDefined: boolean;
    }
  | { readonly status: "cancelled"; readonly reason: RequestCancellationReason };

/**
 * Make the workflow waiting on a request or request compensation runnable
 * again and tell the engines about it in one statement.
 */
export async function wakeOwningWorkflowForRequest<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  workflowDefinitionName: string | null,
  workflowId: string | null,
): Promise<void> {
  if (!workflowDefinitionName || !workflowId) return;
  const db = workflowDb(ctx, workflowDefinitionName);
  const payload = `req:${workflowDefinitionName}:${workflowId}`;
  await run(
    exec,
    db
      .with("woken", (qb) =>
        qb
          .insertInto("inbox")
          .columns(["workflow_id", "kind"])
          .expression(
            qb
              .selectFrom("live")
              .select((eb) => ["id", eb.val("wake").as("kind")])
              .where("id", "=", workflowId),
          ),
      )
      .selectNoFrom(
        sql<void>`pg_notify(${ctx.channels.engine}::text, ${payload}::text)`.as(
          "notified",
        ),
      ),
  );
}

/**
 * Archive the live request `requestId` as cancelled or resolved, ending its
 * running attempt as cancelled, and tell its handler and those waiting on it;
 * a resolve also wakes its workflow. Returns the archived row, or nothing if
 * the request is not live.
 */
export async function settleRequest<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  requestId: string,
  outcome: RequestOutcome,
  finishedAt: RawBuilder<Date> = now,
) {
  const db = requestDb(ctx, requestName);
  const settled =
    outcome.status === "resolved"
      ? {
          response: outcome.response,
          responseDefined: outcome.responseDefined,
          cancelledReason: null,
          resolvedAt: finishedAt,
          cancelledAt: null,
          cancelReason: "resolved",
        }
      : {
          response: undefined,
          responseDefined: false,
          cancelledReason: outcome.reason,
          resolvedAt: null,
          cancelledAt: finishedAt,
          cancelReason: "request_cancelled",
        };
  const ntra = ctx.channels.request("ntra", requestName);
  const ntrs = ctx.channels.request("ntrs", requestName);

  const moved = await run(
    exec,
    db
      .with("deleted_req", (qb) =>
        qb.deleteFrom("live").where("id", "=", requestId).returningAll(),
      )
      .with("archived_req", (qb) =>
        qb
          .insertInto("archive")
          .columns([...REQUEST_ARCHIVE_COLUMNS])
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
                "escalation",
              ]),
          )
          .returning(["id", "workflow_id", "workflow_definition", "attempt_count"]),
      )
      .with("moved_attempts", (qb) =>
        qb
          .deleteFrom("attempts_live")
          .where("request_id", "in", (eb) =>
            eb.selectFrom("archived_req").select("id"),
          )
          .returningAll(),
      )
      .with("archived_attempts", (qb) =>
        qb
          .insertInto("attempts_archive")
          .columns(["finished_at", ...REQUEST_ATTEMPT_ROW])
          .expression((eb) =>
            eb.selectFrom("moved_attempts").select([
              finishedAt.as("finished_at"),
              "request_id",
              "manual",
              "attempt_number",
              sql<string>`case when status = 'running' then 'cancelled' else status end`.as(
                "status",
              ),
              "started_at",
              sql<Date | null>`case when status = 'running' then ${finishedAt} else ended_at end`.as(
                "ended_at",
              ),
              "code",
              "message",
              "error_type",
              "details",
              sql<string | null>`case when status = 'running' then null else interruption end`.as(
                "interruption",
              ),
              sql<string | null>`case when status = 'running' then ${settled.cancelReason}::text else cancel_reason end`.as(
                "cancel_reason",
              ),
            ]),
          ),
      )
      .selectFrom("archived_req")
      .select([
        "id",
        "workflow_id",
        "workflow_definition",
        "attempt_count",
        sql<void>`pg_notify(${ntra}::text, ${requestId}::text)`.as("notified_abort"),
        sql<void>`pg_notify(${ntrs}::text, ${requestId}::text)`.as("notified_settled"),
      ]),
  );

  const request = moved.rows[0];
  if (!request) return undefined;
  if (outcome.status === "resolved") {
    await wakeOwningWorkflowForRequest(
      ctx,
      exec,
      request.workflow_definition,
      request.workflow_id,
    );
  }
  return request;
}

/**
 * Hand the live request `requestId` to manual handling, ending its running
 * attempt as cancelled, and tell its handler and those waiting on it. An
 * already-manual request keeps its first escalation.
 */
async function escalateRequest<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  requestId: string,
  escalation: RequestEscalation,
): Promise<void> {
  const db = requestDb(ctx, requestName);
  const updated = await run(
    exec,
    db
      .updateTable("live")
      .set((eb) => ({
        status: "manual",
        lease_owner: null,
        manual_at: eb.fn.coalesce("manual_at", now),
        escalation: faultJsonb(escalation),
      }))
      .where("id", "=", requestId)
      .where("status", "!=", "manual")
      .returning("id"),
  );
  if (updated.rowCount === 0) return;
  await run(
    exec,
    db
      .updateTable("attempts_live")
      .set(attemptEndingColumns({ status: "cancelled", cancelReason: "escalated" }))
      .where("request_id", "=", requestId)
      .where("status", "=", "running"),
  );
  await notify(exec, ctx.channels.request("ntra", requestName), requestId);
  await notify(exec, ctx.channels.request("ntrs", requestName), requestId);
}

/**
 * Apply `signals` to the live request `requestId`, locked by the caller, in
 * order. Returns whether one of them settled it.
 */
export async function applyRequestSignals<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  requestId: string,
  signals: readonly RequestSignal[],
  finishedAt: RawBuilder<Date> = now,
): Promise<boolean> {
  for (const signal of signals) {
    if (signal.kind === "escalate") {
      await escalateRequest(ctx, exec, requestName, requestId, signal.escalation);
      continue;
    }
    await settleRequest(
      ctx,
      exec,
      requestName,
      requestId,
      signal.kind === "cancel"
        ? { status: "cancelled", reason: signal.reason }
        : {
            status: "resolved",
            response: signal.response,
            responseDefined: signal.responseDefined,
          },
      finishedAt,
    );
    return true;
  }
  return false;
}

/**
 * End the attempt a lost worker left running on a request no registered
 * worker holds, as abandoned. Does nothing if no attempt is running.
 */
async function endAbandonedRequestAttempt(
  exec: SqlExecutor,
  db: Kysely<RequestTables>,
  requestId: string,
): Promise<void> {
  await run(
    exec,
    db
      .updateTable("attempts_live")
      .set(attemptEndingColumns({ status: "interrupted", interruption: "worker_lost" }))
      .where("request_id", "=", requestId)
      .where("status", "=", "running"),
  );
}

/**
 * Take an outsider's action on a request: lock it, and leave the action for
 * the worker holding it, if one does (`signalled`); otherwise apply what a
 * lost holder left behind and then the action itself. Resolves `settled`
 * when the request was settled already or by what was left behind, and
 * `applied` when the action was applied.
 */
export async function actOnRequest<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  requestId: string,
  signal: RequestSignal,
): Promise<
  | { readonly status: "signalled" | "settled" }
  | { readonly status: "applied"; readonly attemptCount: number }
> {
  const db = requestDb(ctx, requestName);
  const request = await lockLiveRequest(ctx, exec, db, requestId);
  if (!request) return { status: "settled" };
  if (request.held) {
    await queueSignal(ctx, exec, requestName, "request", requestId, signal);
    return { status: "signalled" };
  }
  await endAbandonedRequestAttempt(exec, db, requestId);
  const leftBehind = await takeSignals<RequestSignal>(exec, db, "request", requestId);
  if (await applyRequestSignals(ctx, exec, requestName, requestId, leftBehind)) {
    return { status: "settled" };
  }
  await applyRequestSignals(ctx, exec, requestName, requestId, [signal]);
  return { status: "applied", attemptCount: Number(request.attempt_count) };
}

/**
 * Apply what lost holders left for up to `limit` requests no registered
 * worker holds, ending the attempts they abandoned first.
 */
export async function applyStrandedRequestSignals<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  limit: number,
): Promise<void> {
  const db = requestDb(ctx, requestName);
  const stranded = await run(
    exec,
    db
      .selectFrom("live")
      .select("id")
      .where("status", "=", "claimed")
      .where(freeOfWorkers(ctx, "lease_owner"))
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("inbox")
            .select("seq")
            .where("inbox.target", "=", "request")
            .whereRef("inbox.target_id", "=", "live.id"),
        ),
      )
      .limit(limit)
      .forUpdate()
      .skipLocked(),
  );
  for (const { id } of stranded.rows) {
    await endAbandonedRequestAttempt(exec, db, id);
    await applyRequestSignals(
      ctx,
      exec,
      requestName,
      id,
      await takeSignals<RequestSignal>(exec, db, "request", id),
    );
  }
}

/** How a request that is no longer live settled, for an operator. */
export async function settledRequestStatus(
  exec: SqlExecutor,
  db: Kysely<RequestTables>,
  requestId: string,
) {
  const arch = await run(exec, archivedRequestStatus(db, requestId));
  if (arch.rows[0]) {
    return {
      status: "already_terminal",
      current: arch.rows[0].status as "resolved" | "cancelled",
    } as const;
  }
  return { status: "not_found" } as const;
}

/**
 * Cancel every live request owned by the root workflow `workflowId` as
 * `workflow_ended` and tell its handler to abort. Only request tables that exist
 * are searched: a client may register definitions no engine has provisioned yet.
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
    const cancel = { kind: "cancel", reason: "workflow_ended" } as const;
    for (const { id } of owned.rows) {
      const request = await lockLiveRequest(ctx, tx, db, id);
      if (!request) continue;
      if (request.held) {
        await queueSignal(ctx, tx, requestName, "request", id, cancel);
        continue;
      }
      await endAbandonedRequestAttempt(tx, db, id);
      await applyRequestSignals(
        ctx,
        tx,
        requestName,
        id,
        [...(await takeSignals<RequestSignal>(tx, db, "request", id)), cancel],
        finishedAt,
      );
    }
  }
}

/** The escalation an operator's move to manual records. */
export function operatorEscalation(
  escalation: RequestManualEscalationRecord,
): RequestEscalation {
  return {
    source: "operator",
    code: escalation.code,
    type: sanitizePgTextOrNull(escalation.errorType),
    message: sanitizePgText(escalation.message),
    details: escalation.details,
  };
}

/**
 * Whether work with `attemptCount` attempts behind it, created at
 * `createdAt`, already reached the claiming worker's limits.
 */
export function limitsReached(
  limits: AttemptLimits,
  attemptCount: number,
  createdAt: Date,
  nowDate: Date,
): boolean {
  return (
    (limits.maxAttempts !== null && attemptCount >= limits.maxAttempts) ||
    (limits.totalTimeoutSeconds !== null &&
      attemptCount >= 1 &&
      toDate(nowDate).getTime() - toDate(createdAt).getTime() >=
        limits.totalTimeoutSeconds * MS_PER_SECOND)
  );
}
