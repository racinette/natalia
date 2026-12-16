import { sql, type Kysely, type RawBuilder } from "kysely";
import type {
  RequestCancellationReason,
  RequestEscalation,
  RequestStatus,
} from "natalia";
import {
  RETRY_LIMIT_ESCALATION,
  type AttemptLimits,
  type RequestManualEscalationRecord,
  type RequestStateSnapshot,
  type StorageBackend,
} from "natalia/driver";
import {
  ATTEMPT_ROW_COLUMNS,
  attemptEndingColumns,
  type StoredAttemptEnding,
} from "./attempts";
import {
  decodeJsonbValue,
  decodeSettledResult,
  toDate,
  toDateOrNull,
} from "./codec";
import type { BackendContext } from "./context";
import { jsonb, notify, now, run, timestampOrNull, timestamptz } from "./kysely";
import {
  lockHeldRequest,
  lockLiveRequest,
  queueSignal,
  takeSignals,
  type RequestSignal,
} from "./request-inbox";
import {
  isNull,
  requestQueryMethods,
  text,
} from "./request-queries";
import { requestDb, type RequestTables } from "./schema";
import type { SqlExecutor } from "./sql-transport";
import { quotePgIdentifier } from "./table-names";
import { wakeWorkflow } from "./workflow-wake";
import { freeOfWorkers } from "./workers";

export { isNull, REQUEST_ATTEMPT_COLUMNS, type SubqueryRow } from "./request-queries";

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
  | "endRequestAttempt"
  | "applyRequestInbox"
  | "cancelRequest"
  | "resolveRequest"
  | "escalateRequestToManual"
  | "subscribeRequestNotify"
  | "subscribeRequestSettlement"
  | "subscribeRequestAbort"
>;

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
      "escalation",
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
          "escalation",
        ]),
    )
    .returning(["id", "workflow_id", "workflow_definition", "attempt_count"]);
}

/**
 * Move a settling request's attempts to the archive, first ending the one
 * still running, if any, as `runningAttempt` says.
 */
async function archiveRequestAttempts(
  exec: SqlExecutor,
  db: Kysely<RequestTables>,
  requestId: string,
  finishedAt: RawBuilder<Date>,
  runningAttempt: StoredAttemptEnding,
): Promise<void> {
  await run(
    exec,
    db
      .updateTable("attempts_live")
      .set(attemptEndingColumns(runningAttempt))
      .where("request_id", "=", requestId)
      .where("status", "=", "running"),
  );
  await run(
    exec,
    db
      .with("moved", (qb) =>
        qb
          .deleteFrom("attempts_live")
          .where("request_id", "=", requestId)
          .returningAll(),
      )
      .insertInto("attempts_archive")
      .columns(["finished_at", ...REQUEST_ATTEMPT_ROW])
      .expression((eb) =>
        eb
          .selectFrom("moved")
          .select([finishedAt.as("finished_at"), ...REQUEST_ATTEMPT_ROW]),
      ),
  );
}

/** The stored columns of a request attempt, as moved to the archive. */
const REQUEST_ATTEMPT_ROW = ["request_id", "manual", ...ATTEMPT_ROW_COLUMNS] as const;

/**
 * Archive the live request `requestId` as cancelled or resolved, ending its
 * running attempt as cancelled, and tell its handler and those waiting on it;
 * a resolve also wakes its workflow. Returns the archived row, or nothing if
 * the request is not live.
 */
async function settleRequest<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  requestId: string,
  outcome: RequestOutcome,
  finishedAt: RawBuilder<Date> = now,
) {
  const db = requestDb(ctx, requestName);
  const moved = await run(exec, archiveRequest(db, requestId, null, finishedAt, outcome));
  const request = moved.rows[0];
  if (!request) return undefined;
  await archiveRequestAttempts(
    exec,
    db,
    requestId,
    finishedAt,
    outcome.status === "resolved"
      ? { status: "cancelled", cancelReason: "resolved" }
      : { status: "cancelled", cancelReason: "request_cancelled" },
  );
  if (outcome.status === "resolved") {
    await wakeOwningWorkflowForRequest(
      ctx,
      exec,
      request.workflow_definition,
      request.workflow_id,
    );
  }
  await notify(exec, ctx.channels.request("ntra", requestName), requestId);
  await notify(exec, ctx.channels.request("ntrs", requestName), requestId);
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
        escalation: jsonb(escalation),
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
async function applyRequestSignals<TRaw>(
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
 * Take an outsider's action on a request: lock it, and leave the action for
 * the worker holding it, if one does (`signalled`); otherwise apply what a
 * lost holder left behind and then the action itself. Resolves `settled`
 * when the request was settled already or by what was left behind, and
 * `applied` when the action was applied.
 */
async function actOnRequest<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  requestName: string,
  requestId: string,
  signal: RequestSignal,
): Promise<{ readonly status: "signalled" | "settled" } | {
  readonly status: "applied";
  readonly attemptCount: number;
}> {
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
 * Apply what lost holders left for up to `limit` requests no registered
 * worker holds, ending the attempts they abandoned first.
 */
async function applyStrandedRequestSignals<TRaw>(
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
async function settledRequestStatus(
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
    const cancel = { kind: "cancel", reason: "workflow_ended" } as const;
    for (const { id } of owned.rows) {
      const request = await lockLiveRequest(ctx, tx, db, id);
      if (!request) continue;
      if (request.held) {
        await queueSignal(ctx, tx, requestName, "request", id, cancel);
        continue;
      }
      await endAbandonedRequestAttempt(tx, db, id);
      await applyRequestSignals(ctx, tx, requestName, id, [
        ...(await takeSignals<RequestSignal>(tx, db, "request", id)),
        cancel,
      ], finishedAt);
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
    type: escalation.errorType,
    message: escalation.message,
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
  now: Date,
): boolean {
  return (
    (limits.maxAttempts !== null && attemptCount >= limits.maxAttempts) ||
    (limits.totalTimeoutSeconds !== null &&
      attemptCount >= 1 &&
      toDate(now).getTime() - toDate(createdAt).getTime() >=
        limits.totalTimeoutSeconds * 1000)
  );
}

/** Request records, their attempts, and their handling by workers and operators. */
export function requestMethods<TRaw>(
  ctx: BackendContext<TRaw>,
): RequestMethods<TRaw> {
  return {
    ...requestQueryMethods(ctx),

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
     * and claimed ones no registered worker holds, skipping those past their
     * deadline — and record the start of an attempt for each before it is
     * handled.
     */
    async claimEligibleRequests(requestName, workerId, limit, limits) {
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
                  freeOfWorkers(ctx, "lease_owner"),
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
          now.as("now"),
        ]);

      return ctx.transport.transaction(async (_raw, tx) => {
        await applyStrandedRequestSignals(ctx, tx, requestName, limit);
        const claimed = await run(tx, claim);
        if (claimed.rows.length === 0) return [];

        // An attempt still running on a claimed row was abandoned: its
        // worker was lost.
        await run(
          tx,
          db
            .updateTable("attempts_live")
            .set(
              attemptEndingColumns({
                status: "interrupted",
                interruption: "worker_lost",
              }),
            )
            .where("request_id", "in", claimed.rows.map((row) => row.id))
            .where("status", "=", "running"),
        );

        // A request whose earlier attempts used up the limits goes to manual
        // without another attempt.
        const exhausted = claimed.rows.filter((row) =>
          limitsReached(limits, Number(row.attempt_count) - 1, row.created_at, row.now),
        );
        if (exhausted.length > 0) {
          await run(
            tx,
            db
              .updateTable("live")
              .set((eb) => ({
                status: "manual",
                attempt_count: eb("attempt_count", "-", 1),
                lease_owner: null,
                manual_at: eb.fn.coalesce("manual_at", now),
                escalation: jsonb(RETRY_LIMIT_ESCALATION),
              }))
              .where("id", "in", exhausted.map((row) => row.id)),
          );
        }
        const started = claimed.rows.filter((row) => !exhausted.includes(row));
        if (started.length === 0) return [];

        await run(
          tx,
          db.insertInto("attempts_live").values(
            started.map((row) => ({
              request_id: row.id,
              attempt_number: Number(row.attempt_count),
              manual: false,
              started_at: now,
            })),
          ),
        );

        return started.map((row) => ({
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
        if (!(await lockHeldRequest(tx, db, requestId, attemptNumber))) return false;
        const left = await takeSignals<RequestSignal>(tx, db, "request", requestId);
        if (left.length > 0) {
          await applyRequestSignals(ctx, tx, requestName, requestId, left);
          return false;
        }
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

        await archiveRequestAttempts(tx, db, requestId, finishedAt, {
          status: "succeeded",
        });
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

    /**
     * End an attempt that did not succeed and release the request, either for
     * redelivery at `nextEligibleAt` or to manual handling. Returns `false` if
     * the request is no longer claimed on that attempt.
     */
    async endRequestAttempt(input) {
      const db = requestDb(ctx, input.requestName);
      const manual = input.escalation !== null;

      const release = db
        .updateTable("live")
        .set((eb) => ({
          status: manual ? "manual" : "pending",
          lease_owner: null,
          eligible_at: input.nextEligibleAt
            ? timestamptz(input.nextEligibleAt)
            : now,
          ...(manual && {
            manual_at: eb.fn.coalesce("manual_at", now),
            escalation: jsonb(input.escalation),
          }),
        }))
        .where("id", "=", input.requestId)
        .where("status", "=", "claimed")
        .where("attempt_count", "=", input.attemptNumber)
        .returning("id");

      const endAttempt = db
        .updateTable("attempts_live")
        .set({ ...attemptEndingColumns(input.ending), manual })
        .where("request_id", "=", input.requestId)
        .where("attempt_number", "=", input.attemptNumber)
        .where("status", "=", "running");

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await lockHeldRequest(tx, db, input.requestId, input.attemptNumber))) {
          return false;
        }
        const left = await takeSignals<RequestSignal>(tx, db, "request", input.requestId);
        if (left.length > 0) {
          await applyRequestSignals(ctx, tx, input.requestName, input.requestId, left);
          return false;
        }
        const released = await run(tx, release);
        if (released.rowCount === 0) return false;
        await run(tx, endAttempt);
        // Eligible at once: tell the workers rather than leave it to a poll.
        if (!manual && input.nextEligibleAt === null) {
          await notify(tx, ctx.channels.request("ntr", input.requestName), input.requestId);
        }
        return true;
      });
    },

    async applyRequestInbox(requestName, requestId, attemptNumber) {
      const db = requestDb(ctx, requestName);
      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await lockHeldRequest(tx, db, requestId, attemptNumber))) return false;
        const left = await takeSignals<RequestSignal>(tx, db, "request", requestId);
        if (left.length === 0) return true;
        await applyRequestSignals(ctx, tx, requestName, requestId, left);
        return false;
      });
    },

    /**
     * Archive a live request as cancelled and tell its handler to abort; a
     * held one is left the cancel. Otherwise report how the request had
     * already settled.
     */
    async cancelRequest(requestName, requestId, reason) {
      const db = requestDb(ctx, requestName);

      return ctx.transport.transaction(async (_raw, tx) => {
        const taken = await actOnRequest(ctx, tx, requestName, requestId, {
          kind: "cancel",
          reason,
        });
        if (taken.status === "signalled") return { status: "signalled" };
        if (taken.status === "applied") {
          return { status: "cancelled", attemptCount: taken.attemptCount };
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
     * whatever state it is in, and wake the workflow waiting on it; a held
     * one is left the resolve.
     */
    async resolveRequest(raw, requestName, requestId, response, responseDefined) {
      const db = requestDb(ctx, requestName);
      return ctx.atomic(raw, async (exec) => {
        const taken = await actOnRequest(ctx, exec, requestName, requestId, {
          kind: "resolve",
          response,
          responseDefined,
        });
        if (taken.status === "signalled") return { status: "signalled" };
        if (taken.status === "applied") return { status: "resolved" };
        return settledRequestStatus(exec, db, requestId);
      });
    },

    /**
     * Hand a live request over to manual handling, recording the operator's
     * escalation on it, and tell its handler to abort; a held one is left
     * the escalation. An already-manual request keeps its first escalation.
     */
    async escalateRequestToManual(raw, requestName, requestId, escalation) {
      const db = requestDb(ctx, requestName);
      return ctx.atomic(raw, async (exec) => {
        const taken = await actOnRequest(ctx, exec, requestName, requestId, {
          kind: "escalate",
          escalation: operatorEscalation(escalation),
        });
        if (taken.status === "signalled") return { status: "signalled" };
        if (taken.status === "applied") return { status: "manual" };
        return settledRequestStatus(exec, db, requestId);
      });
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
