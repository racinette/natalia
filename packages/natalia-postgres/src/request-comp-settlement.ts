import { sql, type Kysely } from "kysely";
import type {
  RequestCompensationStatus,
  RequestCompensationTerminalStatus,
  RequestEscalation,
} from "natalia";
import type { RequestCompStateSnapshot } from "natalia/driver";
import { ATTEMPT_ROW_COLUMNS, attemptEndingColumns } from "./attempts";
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
import { boolean, wakeOwningWorkflowForRequest } from "./request-settlement";
import { requestDb, type RequestTables } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import { freeOfWorkers } from "./workers";

export const COMP_STATE_COLUMNS = [
  "id",
  "request_id",
  "status",
  "result",
  isNull("result").as("result_is_null"),
  "result_defined",
] as const;

export const COMP_STATE_SELECT = [
  "id",
  "request_id",
  "status",
  "result",
  "result_is_null",
  "result_defined",
] as const;

export const COMP_ARCHIVE_COLUMNS = [
  "finished_at",
  "id",
  "request_id",
  "workflow_id",
  "workflow_definition",
  "status",
  "attempt_count",
  "payload",
  "forward_info",
  "result",
  "result_defined",
  "created_at",
  "started_at",
  "completed_at",
  "manual_at",
  "skipped_at",
  "escalation",
] as const;

/** The stored columns of a compensation attempt, as moved to the archive. */
export const COMP_ATTEMPT_ROW = [
  "comp_id",
  "request_id",
  "manual",
  ...ATTEMPT_ROW_COLUMNS,
] as const;

export function mapRequestCompStateSnapshot(row: {
  id: string;
  request_id: string;
  status: string;
  result: unknown;
  result_is_null: boolean;
  result_defined: boolean;
}): RequestCompStateSnapshot {
  return {
    id: row.id,
    requestId: row.request_id,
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
  db: Kysely<RequestTables>,
  lookup: CompensationLookup,
) {
  const [column, value] = compLookupKey(lookup);
  return db
    .selectFrom("comp_archive")
    .select("status")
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
  const db = requestDb(ctx, requestName);
  const finishedAt = now;
  const ntrca = ctx.channels.request("ntrca", requestName);
  const ntrcs = ctx.channels.request("ntrcs", requestName);

  const moved = await run(
    exec,
    db
      .with("deleted_comp", (qb) =>
        qb.deleteFrom("comp_live").where("id", "=", compId).returningAll(),
      )
      .with("archived_comp", (qb) =>
        qb
          .insertInto("comp_archive")
          .columns([...COMP_ARCHIVE_COLUMNS])
          .expression((eb) =>
            eb
              .selectFrom("deleted_comp")
              .select([
                finishedAt.as("finished_at"),
                "id",
                "request_id",
                "workflow_id",
                "workflow_definition",
                text("skipped").as("status"),
                "attempt_count",
                "payload",
                "forward_info",
                jsonb(result).as("result"),
                boolean(resultDefined).as("result_defined"),
                "created_at",
                "started_at",
                timestampOrNull(null).as("completed_at"),
                "manual_at",
                timestampOrNull(finishedAt).as("skipped_at"),
                "escalation",
              ]),
          )
          .returning(["id", "workflow_id", "workflow_definition"]),
      )
      .with("moved_attempts", (qb) =>
        qb
          .deleteFrom("comp_attempts_live")
          .where("comp_id", "in", (eb) =>
            eb.selectFrom("archived_comp").select("id"),
          )
          .returningAll(),
      )
      .with("archived_attempts", (qb) =>
        qb
          .insertInto("comp_attempts_archive")
          .columns(["finished_at", ...COMP_ATTEMPT_ROW])
          .expression((eb) =>
            eb.selectFrom("moved_attempts").select([
              finishedAt.as("finished_at"),
              "comp_id",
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
        "workflow_definition",
        sql<void>`pg_notify(${ntrca}::text, ${compId}::text)`.as("notified_abort"),
        sql<void>`pg_notify(${ntrcs}::text, ${compId}::text)`.as("notified_settled"),
      ]),
  );
  const comp = moved.rows[0];
  if (!comp) return false;
  await wakeOwningWorkflowForRequest(
    ctx,
    exec,
    comp.workflow_definition,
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
  const db = requestDb(ctx, requestName);
  const updated = await run(
    exec,
    db
      .updateTable("comp_live")
      .set((eb) => ({
        status: "manual",
        lease_owner: null,
        manual_at: eb.fn.coalesce("manual_at", now),
        escalation: faultJsonb(escalation),
      }))
      .where("id", "=", compId)
      .where("status", "!=", "manual")
      .returning("id"),
  );
  if (updated.rowCount === 0) return;
  await run(
    exec,
    db
      .updateTable("comp_attempts_live")
      .set(attemptEndingColumns({ status: "cancelled", cancelReason: "escalated" }))
      .where("comp_id", "=", compId)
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
  db: Kysely<RequestTables>,
  compId: string,
): Promise<void> {
  await run(
    exec,
    db
      .updateTable("comp_attempts_live")
      .set(attemptEndingColumns({ status: "interrupted", interruption: "worker_lost" }))
      .where("comp_id", "=", compId)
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
  const db = requestDb(ctx, requestName);
  const comp = await lockLiveComp(ctx, exec, db, lookup);
  if (!comp) return "settled";
  if (comp.held) {
    await queueSignal(ctx, exec, requestName, "comp", comp.id, signal);
    return "signalled";
  }
  await endAbandonedCompAttempt(exec, db, comp.id);
  const leftBehind = await takeSignals<CompSignal>(exec, db, "comp", comp.id);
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
  const db = requestDb(ctx, requestName);
  const stranded = await run(
    exec,
    db
      .selectFrom("comp_live")
      .select("id")
      .where("status", "=", "running")
      .where(freeOfWorkers(ctx, "lease_owner"))
      .where(({ exists, selectFrom }) =>
        exists(
          selectFrom("inbox")
            .select("seq")
            .where("inbox.target", "=", "comp")
            .whereRef("inbox.target_id", "=", "comp_live.id"),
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
      await takeSignals<CompSignal>(exec, db, "comp", id),
    );
  }
}

/** How a compensation that is no longer live settled, for an operator. */
export async function settledCompStatus(
  exec: SqlExecutor,
  db: Kysely<RequestTables>,
  lookup: CompensationLookup,
) {
  const arch = await run(exec, archivedCompStatus(db, lookup));
  if (arch.rows[0]) {
    return {
      status: "already_terminal",
      current: arch.rows[0].status as RequestCompensationTerminalStatus,
    } as const;
  }
  return { status: "not_found" } as const;
}
