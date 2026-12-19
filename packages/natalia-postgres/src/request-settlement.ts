import { sql, type RawBuilder } from "kysely";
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
import {
  REQUEST_ATTEMPT_ROW_COLUMNS,
  requestAttemptEndingColumns,
} from "./attempts";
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
import { nataliaDb, type NataliaDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import { freeOfWorkers } from "./workers";

export function boolean(value: boolean) {
  return sql<boolean>`${value}::boolean`;
}

/** The stored columns of a request/compensation attempt, as moved to the archive. */
export const REQUEST_ATTEMPT_ROW = [
  "request_id",
  "manual",
  ...REQUEST_ATTEMPT_ROW_COLUMNS,
] as const;

export const REQUEST_ARCHIVE_COLUMNS = [
  "finished_at",
  "id",
  "kind",
  "definition_name",
  "forward_request_id",
  "workflow_id",
  "workflow_definition_name",
  "status",
  "priority",
  "attempt_count",
  "payload",
  "forward_info",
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

export const REQUEST_LIVE_STATE_COLUMNS = [
  "id",
  "status",
  "attempt_count",
  sql<unknown>`null::jsonb`.as("response"),
  sql<boolean>`true`.as("response_is_null"),
  sql<boolean>`false`.as("response_defined"),
  sql<string | null>`null::text`.as("cancelled_reason"),
] as const;

export const REQUEST_ARCHIVE_STATE_COLUMNS = [
  "id",
  "status",
  "attempt_count",
  "response",
  isNull("response").as("response_is_null"),
  "response_defined",
  "cancelled_reason",
] as const;

export function archivedRequestState(
  db: NataliaDb,
  requestName: string,
  requestId: string,
) {
  return db
    .selectFrom("requests_archive")
    .select(REQUEST_ARCHIVE_STATE_COLUMNS)
    .where("id", "=", requestId)
    .where("kind", "=", "request")
    .where("definition_name", "=", requestName)
    .orderBy("finished_at", "desc")
    .limit(1);
}

export function archivedRequestStatus(
  db: NataliaDb,
  requestName: string,
  requestId: string,
) {
  return db
    .selectFrom("requests_archive")
    .select("status")
    .where("id", "=", requestId)
    .where("kind", "=", "request")
    .where("definition_name", "=", requestName)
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
  const db = nataliaDb(ctx);
  const payload = `req:${workflowDefinitionName}:${workflowId}`;
  await run(
    exec,
    db
      .with("woken", (qb) =>
        qb
          .insertInto("workflow_inbox")
          .columns(["workflow_id", "kind"])
          .expression(
            qb
              .selectFrom("workflows_live")
              .select((eb) => ["id", eb.val("wake").as("kind")])
              .where("id", "=", workflowId)
              .where("kind", "=", "workflow")
              .forKeyShare(),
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
  const db = nataliaDb(ctx);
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
        qb
          .deleteFrom("requests_live")
          .where("id", "=", requestId)
          .where("kind", "=", "request")
          .returningAll(),
      )
      .with("archived_req", (qb) =>
        qb
          .insertInto("requests_archive")
          .columns([...REQUEST_ARCHIVE_COLUMNS])
          .expression((eb) =>
            eb
              .selectFrom("deleted_req")
              .select([
                finishedAt.as("finished_at"),
                "id",
                "kind",
                "definition_name",
                "forward_request_id",
                "workflow_id",
                "workflow_definition_name",
                text(outcome.status).as("status"),
                "priority",
                "attempt_count",
                "payload",
                "forward_info",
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
          .returning(["id", "workflow_id", "workflow_definition_name", "attempt_count"]),
      )
      .with("moved_attempts", (qb) =>
        qb
          .deleteFrom("request_attempts_live")
          .where("request_id", "in", (eb) =>
            eb.selectFrom("archived_req").select("id"),
          )
          .returningAll(),
      )
      .with("archived_attempts", (qb) =>
        qb
          .insertInto("request_attempts_archive")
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
              "error_code",
              "error_message",
              "error_type",
              "error_details",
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
        "workflow_definition_name",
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
      request.workflow_definition_name,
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
  const db = nataliaDb(ctx);
  const updated = await run(
    exec,
    db
      .updateTable("requests_live")
      .set((eb) => ({
        status: "manual",
        lease_owner: null,
        manual_at: eb.fn.coalesce("manual_at", now),
        escalation: faultJsonb(escalation),
      }))
      .where("id", "=", requestId)
      .where("kind", "=", "request")
      .where("status", "!=", "manual")
      .returning("id"),
  );
  if (updated.rowCount === 0) return;
  await run(
    exec,
    db
      .updateTable("request_attempts_live")
      .set(requestAttemptEndingColumns({ status: "cancelled", cancelReason: "escalated" }))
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
  db: NataliaDb,
  requestId: string,
): Promise<void> {
  await run(
    exec,
    db
      .updateTable("request_attempts_live")
      .set(requestAttemptEndingColumns({ status: "interrupted", interruption: "worker_lost" }))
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
  const db = nataliaDb(ctx);
  const request = await lockLiveRequest(ctx, exec, db, requestName, requestId);
  if (!request) return { status: "settled" };
  if (request.held) {
    await queueSignal(ctx, exec, requestName, "request", requestId, signal);
    return { status: "signalled" };
  }
  await endAbandonedRequestAttempt(exec, db, requestId);
  const leftBehind = await takeSignals<RequestSignal>(exec, db, requestId);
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
  const db = nataliaDb(ctx);
  const stranded = await run(
    exec,
    db
      .selectFrom("requests_live")
      .select("id")
      .where("kind", "=", "request")
      .where("definition_name", "=", requestName)
      .where("status", "=", "claimed")
      .where(freeOfWorkers(ctx, "lease_owner"))
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("request_inbox")
            .select("seq")
            .whereRef("request_inbox.request_id", "=", "requests_live.id"),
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
      await takeSignals<RequestSignal>(exec, db, id),
    );
  }
}

/** How a request that is no longer live settled, for an operator. */
export async function settledRequestStatus(
  exec: SqlExecutor,
  db: NataliaDb,
  requestName: string,
  requestId: string,
) {
  const arch = await run(exec, archivedRequestStatus(db, requestName, requestId));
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
 * `workflow_ended` and tell its handler to abort.
 */
export async function cancelRequestsOwnedBy<TRaw>(
  ctx: BackendContext<TRaw>,
  tx: SqlExecutor,
  workflowId: string,
  finishedAt: RawBuilder<Date>,
): Promise<void> {
  const db = nataliaDb(ctx);
  const owned = await run(
    tx,
    db
      .selectFrom("requests_live")
      .select(["id", "definition_name"])
      .where("kind", "=", "request")
      .where("workflow_id", "=", workflowId),
  );
  const cancel = { kind: "cancel", reason: "workflow_ended" } as const;
  for (const { id, definition_name: requestName } of owned.rows) {
    const request = await lockLiveRequest(ctx, tx, db, requestName, id);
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
      [...(await takeSignals<RequestSignal>(tx, db, id)), cancel],
      finishedAt,
    );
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
