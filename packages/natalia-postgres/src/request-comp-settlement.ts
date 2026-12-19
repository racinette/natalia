import { sql } from "kysely";
import type {
  RequestCompensationStatus,
  RequestCompensationTerminalStatus,
  RequestEscalation,
} from "natalia";
import type { RequestCompStateSnapshot } from "natalia/driver";
import { requestAttemptEndingColumns } from "./attempts";
import { decodeSettledResult } from "./codec";
import type { BackendContext } from "./context";
import { faultJsonb, jsonb, notify, now, run, timestampOrNull } from "./kysely";
import {
  compLookupKey,
  lockLiveComp,
  queueSignal,
  takeSignals,
  type CompSignal,
  type CompensationLookup,
} from "./request-inbox";
import { isNull, text } from "./request-queries";
import {
  boolean,
  REQUEST_ARCHIVE_COLUMNS,
  REQUEST_ATTEMPT_ROW,
  wakeOwningWorkflowForRequest,
} from "./request-settlement";
import { nataliaDb, type NataliaDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import { freeOfWorkers } from "./workers";

export const COMP_LIVE_STATE_COLUMNS = [
  "id",
  "forward_request_id",
  "status",
  sql<unknown>`null::jsonb`.as("result"),
  sql<boolean>`true`.as("result_is_null"),
  sql<boolean>`false`.as("result_defined"),
] as const;

export const COMP_ARCHIVE_STATE_COLUMNS = [
  "id",
  "forward_request_id",
  "status",
  "response as result",
  isNull("response").as("result_is_null"),
  "response_defined as result_defined",
] as const;

export const COMP_STATE_SELECT = [
  "id",
  "forward_request_id",
  "status",
  "result",
  "result_is_null",
  "result_defined",
] as const;

export function mapRequestCompStateSnapshot(row: {
  id: string;
  forward_request_id: string | null;
  status: string;
  result: unknown;
  result_is_null: boolean;
  result_defined: boolean;
}): RequestCompStateSnapshot {
  return {
    id: row.id,
    requestId: row.forward_request_id ?? "",
    status: row.status as RequestCompensationStatus,
    result: decodeSettledResult(
      row.result,
      Boolean(row.result_is_null),
      Boolean(row.result_defined),
    ),
    resultDefined: Boolean(row.result_defined),
  };
}

function archivedCompStatus(
  db: NataliaDb,
  requestName: string,
  lookup: CompensationLookup,
) {
  const [column, value] = compLookupKey(lookup);
  return db
    .selectFrom("requests_archive")
    .select("status")
    .where("kind", "=", "compensation")
    .where("definition_name", "=", requestName)
    .where(column, "=", value)
    .orderBy("finished_at", "desc")
    .limit(1);
}

/**
 * Archive the live compensation `compId` as skipped with `result`, ending its
 * running attempt as cancelled, tell its handler and those waiting on it, and
 * wake its workflow. Returns whether it was live.
 */
async function skipComp<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  compId: string,
  result: unknown,
  resultDefined: boolean,
): Promise<boolean> {
  const db = nataliaDb(ctx);
  const finishedAt = now;
  const ntrca = ctx.channels.request("ntrca", requestName);
  const ntrcs = ctx.channels.request("ntrcs", requestName);

  const moved = await run(
    exec,
    db
      .with("deleted_comp", (qb) =>
        qb
          .deleteFrom("requests_live")
          .where("id", "=", compId)
          .where("kind", "=", "compensation")
          .returningAll(),
      )
      .with("archived_comp", (qb) =>
        qb
          .insertInto("requests_archive")
          .columns([...REQUEST_ARCHIVE_COLUMNS])
          .expression((eb) =>
            eb
              .selectFrom("deleted_comp")
              .select([
                finishedAt.as("finished_at"),
                "id",
                "kind",
                "definition_name",
                "forward_request_id",
                "workflow_id",
                "workflow_definition_name",
                text("skipped").as("status"),
                "priority",
                "attempt_count",
                "payload",
                "forward_info",
                jsonb(result).as("response"),
                boolean(resultDefined).as("response_defined"),
                text(null).as("cancelled_reason"),
                "created_at",
                "claimed_at",
                timestampOrNull(null).as("resolved_at"),
                "manual_at",
                timestampOrNull(finishedAt).as("cancelled_at"),
                "deadline_at",
                "escalation",
              ]),
          )
          .returning(["id", "workflow_id", "workflow_definition_name"]),
      )
      .with("moved_attempts", (qb) =>
        qb
          .deleteFrom("request_attempts_live")
          .where("request_id", "in", (eb) =>
            eb.selectFrom("archived_comp").select("id"),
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
              sql<string | null>`case when status = 'running' then 'skipped'::text else cancel_reason end`.as(
                "cancel_reason",
              ),
            ]),
          ),
      )
      .selectFrom("archived_comp")
      .select([
        "id",
        "workflow_id",
        "workflow_definition_name",
        sql<void>`pg_notify(${ntrca}::text, ${compId}::text)`.as("notified_abort"),
        sql<void>`pg_notify(${ntrcs}::text, ${compId}::text)`.as("notified_settled"),
      ]),
  );
  const comp = moved.rows[0];
  if (!comp) return false;
  await wakeOwningWorkflowForRequest(
    ctx,
    exec,
    comp.workflow_definition_name,
    comp.workflow_id,
  );
  return true;
}

/**
 * Hand the live compensation `compId` to manual handling, ending its running
 * attempt as cancelled, and tell its handler and those waiting on it. An
 * already-manual compensation keeps its first escalation.
 */
async function escalateComp<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  compId: string,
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
      .where("id", "=", compId)
      .where("kind", "=", "compensation")
      .where("status", "!=", "manual")
      .returning("id"),
  );
  if (updated.rowCount === 0) return;
  await run(
    exec,
    db
      .updateTable("request_attempts_live")
      .set(requestAttemptEndingColumns({ status: "cancelled", cancelReason: "escalated" }))
      .where("request_id", "=", compId)
      .where("status", "=", "running"),
  );
  await notify(exec, ctx.channels.request("ntrca", requestName), compId);
  await notify(exec, ctx.channels.request("ntrcs", requestName), compId);
}

/**
 * Apply `signals` to the live compensation `compId`, locked by the caller,
 * in order. Returns whether one of them settled it.
 */
export async function applyCompSignals<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  compId: string,
  signals: readonly CompSignal[],
): Promise<boolean> {
  for (const signal of signals) {
    if (signal.kind === "escalate") {
      await escalateComp(ctx, exec, requestName, compId, signal.escalation);
      continue;
    }
    await skipComp(ctx, exec, requestName, compId, signal.result, signal.resultDefined);
    return true;
  }
  return false;
}

/**
 * End the attempt a lost worker left running on a compensation no registered
 * worker holds, as abandoned. Does nothing if no attempt is running.
 */
async function endAbandonedCompAttempt(
  exec: SqlExecutor,
  db: NataliaDb,
  compId: string,
): Promise<void> {
  await run(
    exec,
    db
      .updateTable("request_attempts_live")
      .set(requestAttemptEndingColumns({ status: "interrupted", interruption: "worker_lost" }))
      .where("request_id", "=", compId)
      .where("status", "=", "running"),
  );
}

/**
 * Take an outsider's action on a compensation: lock it, and leave the action
 * for the worker holding it, if one does (`signalled`); otherwise apply what
 * a lost holder left behind and then the action itself (`applied`).
 * Resolves `settled` when the compensation was settled already or by what was
 * left behind.
 */
export async function actOnComp<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  lookup: CompensationLookup,
  signal: CompSignal,
): Promise<"signalled" | "settled" | "applied"> {
  const db = nataliaDb(ctx);
  const comp = await lockLiveComp(ctx, exec, db, requestName, lookup);
  if (!comp) return "settled";
  if (comp.held) {
    await queueSignal(ctx, exec, requestName, "comp", comp.id, signal);
    return "signalled";
  }
  await endAbandonedCompAttempt(exec, db, comp.id);
  const leftBehind = await takeSignals<CompSignal>(exec, db, comp.id);
  if (await applyCompSignals(ctx, exec, requestName, comp.id, leftBehind)) {
    return "settled";
  }
  await applyCompSignals(ctx, exec, requestName, comp.id, [signal]);
  return "applied";
}

/**
 * Apply what lost holders left for up to `limit` compensations no
 * registered worker holds, ending the attempts they abandoned first.
 */
export async function applyStrandedCompSignals<TRaw>(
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
      .where("kind", "=", "compensation")
      .where("definition_name", "=", requestName)
      .where("status", "=", "running")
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
    await endAbandonedCompAttempt(exec, db, id);
    await applyCompSignals(
      ctx,
      exec,
      requestName,
      id,
      await takeSignals<CompSignal>(exec, db, id),
    );
  }
}

/** How a compensation that is no longer live settled, for an operator. */
export async function settledCompStatus(
  exec: SqlExecutor,
  db: NataliaDb,
  requestName: string,
  lookup: CompensationLookup,
) {
  const arch = await run(exec, archivedCompStatus(db, requestName, lookup));
  if (arch.rows[0]) {
    return {
      status: "already_terminal",
      current: arch.rows[0].status as RequestCompensationTerminalStatus,
    } as const;
  }
  return { status: "not_found" } as const;
}
