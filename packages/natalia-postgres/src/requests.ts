import { sql } from "kysely";
import {
  RETRY_LIMIT_ESCALATION,
  type StorageBackend,
} from "natalia/driver";
import { attemptEndingColumns } from "./attempts";
import {
  decodeJsonbValue,
  decodeSettledResult,
  toDate,
  toDateOrNull,
} from "./codec";
import { decodeTargetEvent, type BackendContext } from "./context";
import {
  faultJsonb,
  jsonb,
  notify,
  now,
  queryBuilder,
  run,
  secondsFromNow,
  timestampOrNull,
  timestamptz,
} from "./kysely";
import {
  lockHeldRequest,
  takeSignals,
  type RequestSignal,
} from "./request-inbox";
import { requestQueryMethods, text } from "./request-queries";
import {
  actOnRequest,
  applyRequestSignals,
  applyStrandedRequestSignals,
  archivedRequestState,
  boolean,
  limitsReached,
  mapRequestStateSnapshot,
  operatorEscalation,
  REQUEST_ARCHIVE_COLUMNS,
  REQUEST_ATTEMPT_ROW,
  REQUEST_STATE_COLUMNS,
  settledRequestStatus,
} from "./request-settlement";
import {
  requestDb,
  type RequestTables,
  type WorkflowInboxTable,
  type WorkflowLiveTable,
} from "./schema";
import { freeOfWorkers } from "./workers";

export { isNull, REQUEST_ATTEMPT_COLUMNS, type SubqueryRow } from "./request-queries";
export {
  cancelRequestsOwnedBy,
  limitsReached,
  operatorEscalation,
  wakeOwningWorkflowForRequest,
} from "./request-settlement";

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

interface CompleteAttemptTables extends RequestTables {
  wf_live: WorkflowLiveTable;
  wf_inbox: WorkflowInboxTable;
}

const REQUEST_STATE_SELECT = [
  "id",
  "status",
  "attempt_count",
  "response",
  "response_is_null",
  "response_defined",
  "cancelled_reason",
] as const;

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
      const ntrChannel = ctx.channels.request("ntr", input.requestName);

      const attempt = db
        .with("arch_before", (qb) =>
          qb
            .selectFrom("archive")
            .select(REQUEST_STATE_COLUMNS)
            .where("id", "=", input.requestId)
            .orderBy("finished_at", "desc")
            .limit(1),
        )
        .with("inserted", (qb) =>
          qb
            .insertInto("live")
            .columns([
              "created_at",
              "eligible_at",
              "id",
              "workflow_id",
              "workflow_definition",
              "status",
              "priority",
              "payload",
              "deadline_at",
            ])
            .expression(
              qb
                .selectNoFrom((eb) => [
                  now.as("created_at"),
                  now.as("eligible_at"),
                  eb.cast<string>(eb.val(input.requestId), "text").as("id"),
                  eb
                    .cast<string | null>(eb.val(input.workflowId), "text")
                    .as("workflow_id"),
                  eb
                    .cast<string | null>(
                      eb.val(input.workflowDefinitionName),
                      "text",
                    )
                    .as("workflow_definition"),
                  eb.cast<string>(eb.val("pending"), "text").as("status"),
                  eb.cast<number>(eb.val(input.priority), "integer").as("priority"),
                  jsonb(input.payload).as("payload"),
                  timestamptz(input.deadlineAt).as("deadline_at"),
                ])
                .where((eb) =>
                  eb.not(
                    eb.exists(
                      eb.selectFrom("arch_before").select(eb.lit(1).as("one")),
                    ),
                  ),
                ),
            )
            .onConflict((oc) => oc.column("id").doNothing())
            .returning(REQUEST_STATE_COLUMNS),
        )
        .with("live_existing", (qb) =>
          qb
            .selectFrom("live")
            .select(REQUEST_STATE_COLUMNS)
            .where("id", "=", input.requestId)
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb.selectFrom("arch_before").select(eb.lit(1).as("one")),
                ),
              ),
            )
            .where((eb) =>
              eb.not(
                eb.exists(eb.selectFrom("inserted").select(eb.lit(1).as("one"))),
              ),
            )
            .limit(1),
        )
        .selectFrom("arch_before")
        .select([...REQUEST_STATE_SELECT, sql<boolean>`false`.as("created")])
        .unionAll((eb) =>
          eb
            .selectFrom("inserted")
            .select([...REQUEST_STATE_SELECT, sql<boolean>`true`.as("created")]),
        )
        .unionAll((eb) =>
          eb
            .selectFrom("live_existing")
            .select([...REQUEST_STATE_SELECT, sql<boolean>`false`.as("created")]),
        );

      return ctx.transport.transaction(async (_raw, tx) => {
        const first = await run(tx, attempt);
        const row = first.rows[0];
        if (row) {
          if (!row.created) return mapRequestStateSnapshot(row);

          // A separate statement gets a fresh READ COMMITTED snapshot: if the
          // insert waited for a transaction settling the same request and then
          // succeeded, the archived row is visible now; revert the duplicate
          // insert, otherwise announce the new request to workers.
          const check = await run(
            tx,
            db
              .with("settled", (qb) =>
                qb
                  .selectFrom("archive")
                  .select(REQUEST_STATE_COLUMNS)
                  .where("id", "=", input.requestId)
                  .orderBy("finished_at", "desc")
                  .limit(1),
              )
              .with("reverted", (qb) =>
                qb
                  .deleteFrom("live")
                  .where("id", "=", input.requestId)
                  .where((eb) =>
                    eb.exists(
                      eb.selectFrom("settled").select(eb.lit(1).as("one")),
                    ),
                  ),
              )
              .with("seed", (qb) => qb.selectNoFrom((eb) => eb.lit(1).as("one")))
              .selectFrom("seed")
              .leftJoin("settled as s", (join) => join.onTrue())
              .select([
                "s.id",
                "s.status",
                "s.attempt_count",
                "s.response",
                "s.response_is_null",
                "s.response_defined",
                "s.cancelled_reason",
                sql<void>`case when s.id is null then pg_notify(${ntrChannel}::text, ${input.requestId}::text) end`.as(
                  "notified",
                ),
              ]),
          );
          const settled = check.rows[0];
          if (settled?.id) {
            return mapRequestStateSnapshot({
              id: settled.id,
              status: settled.status!,
              attempt_count: settled.attempt_count,
              response: settled.response,
              response_is_null: Boolean(settled.response_is_null),
              response_defined: Boolean(settled.response_defined),
              cancelled_reason: settled.cancelled_reason,
            });
          }
          return mapRequestStateSnapshot(row);
        }

        // Another session inserted or settled the row while ON CONFLICT waited,
        // invisible in the first statement's snapshot.
        const fallback = await run(
          tx,
          db
            .with("live_row", (qb) =>
              qb
                .selectFrom("live")
                .select(REQUEST_STATE_COLUMNS)
                .where("id", "=", input.requestId)
                .limit(1),
            )
            .with("arch_row", (qb) =>
              qb
                .selectFrom("archive")
                .select(REQUEST_STATE_COLUMNS)
                .where("id", "=", input.requestId)
                .where((eb) =>
                  eb.not(
                    eb.exists(
                      eb.selectFrom("live_row").select(eb.lit(1).as("one")),
                    ),
                  ),
                )
                .orderBy("finished_at", "desc")
                .limit(1),
            )
            .selectFrom("live_row")
            .selectAll()
            .unionAll((eb) => eb.selectFrom("arch_row").selectAll()),
        );
        if (fallback.rows[0]) return mapRequestStateSnapshot(fallback.rows[0]);

        throw new Error(
          `Failed to upsert request "${input.requestName}" (${input.requestId})`,
        );
      });
    },

    async fetchRequestState(requestName, requestId) {
      const db = requestDb(ctx, requestName);
      const res = await run(
        ctx.transport,
        db
          .with("live_row", (qb) =>
            qb
              .selectFrom("live")
              .select(REQUEST_STATE_COLUMNS)
              .where("id", "=", requestId)
              .limit(1),
          )
          .with("arch_row", (qb) =>
            qb
              .selectFrom("archive")
              .select(REQUEST_STATE_COLUMNS)
              .where("id", "=", requestId)
              .where((eb) =>
                eb.not(
                  eb.exists(
                    eb.selectFrom("live_row").select(eb.lit(1).as("one")),
                  ),
                ),
              )
              .orderBy("finished_at", "desc")
              .limit(1),
          )
          .selectFrom("live_row")
          .selectAll()
          .unionAll((eb) => eb.selectFrom("arch_row").selectAll()),
      );
      return res.rows[0] ? mapRequestStateSnapshot(res.rows[0]) : null;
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

        // An attempt still running on a claimed row was abandoned: its worker
        // was lost. Rows on their first attempt have no prior attempt to mark.
        const retriedIds = claimed.rows
          .filter((row) => Number(row.attempt_count) > 1)
          .map((row) => row.id);
        if (retriedIds.length > 0) {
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
              .where("request_id", "in", retriedIds)
              .where("status", "=", "running"),
          );
        }

        // A request whose earlier attempts used up the limits goes to manual
        // without another attempt.
        const exhausted = claimed.rows.filter((row) =>
          limitsReached(
            limits,
            Number(row.attempt_count) - 1,
            row.created_at,
            row.now,
          ),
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

        return started.map((row) => {
          const createdAt = toDate(row.created_at);
          return {
            id: row.id,
            requestName,
            workflowId: row.workflow_id ?? null,
            workflowDefinitionName: row.workflow_definition ?? null,
            attemptNumber: Number(row.attempt_count),
            payload: decodeJsonbValue(row.payload, Boolean(row.payload_is_null)),
            createdAt,
            elapsedMs: Math.max(0, toDate(row.now).getTime() - createdAt.getTime()),
            deadlineAt: toDateOrNull(row.deadline_at),
          };
        });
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
      const reqTables = ctx.naming.requestTableNames(requestName);
      const ntrsChannel = ctx.channels.request("ntrs", requestName);

      return ctx.transport.transaction(async (_raw, tx) => {
        // Acquire the row lock first so the CTE below takes a fresh READ
        // COMMITTED snapshot guaranteed to observe any signal an outsider
        // queued under the same lock.
        const locked = await run(
          tx,
          db
            .selectFrom("live")
            .select(["id", "workflow_id", "workflow_definition"])
            .where("id", "=", requestId)
            .where("status", "=", "claimed")
            .where("attempt_count", "=", attemptNumber)
            .forUpdate(),
        );
        const held = locked.rows[0];
        if (!held) return false;

        const wfDef = held.workflow_definition;
        const wfId = held.workflow_id;
        const wfTables = wfDef ? ctx.naming.workflowTableNames(wfDef) : null;
        const cdb = queryBuilder<CompleteAttemptTables>(ctx.schemaName, {
          live: reqTables.live,
          archive: reqTables.archive,
          attempts_live: reqTables.attemptsLive,
          attempts_archive: reqTables.attemptsArchive,
          comp_live: reqTables.compLive,
          comp_archive: reqTables.compArchive,
          comp_attempts_live: reqTables.compAttemptsLive,
          comp_attempts_archive: reqTables.compAttemptsArchive,
          inbox: reqTables.inbox,
          wf_live: wfTables?.live ?? "",
          wf_inbox: wfTables?.inbox ?? "",
        });

        const finishedAt = now;
        const base = cdb
          .with("taken_inbox", (qb) =>
            qb
              .deleteFrom("inbox")
              .where("target", "=", "request")
              .where("target_id", "=", requestId)
              .returning(["seq", "payload"]),
          )
          .with("inbox_list", (qb) =>
            qb
              .selectFrom("taken_inbox")
              .select(
                sql<RequestSignal[] | null>`jsonb_agg(payload order by seq asc)`.as(
                  "signals",
                ),
              ),
          )
          .with("deleted_req", (qb) =>
            qb
              .deleteFrom("live")
              .where("id", "=", requestId)
              .where("status", "=", "claimed")
              .where("attempt_count", "=", attemptNumber)
              .where((eb) =>
                eb.not(
                  eb.exists(
                    eb.selectFrom("taken_inbox").select(eb.lit(1).as("one")),
                  ),
                ),
              )
              .returningAll(),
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
                    text("resolved").as("status"),
                    "priority",
                    "attempt_count",
                    "payload",
                    jsonb(response).as("response"),
                    boolean(responseDefined).as("response_defined"),
                    text(null).as("cancelled_reason"),
                    "created_at",
                    "claimed_at",
                    timestampOrNull(finishedAt).as("resolved_at"),
                    "manual_at",
                    timestampOrNull(null).as("cancelled_at"),
                    "deadline_at",
                    "escalation",
                  ]),
              )
              .returning("id"),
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
                  sql<string>`case when status = 'running' then 'succeeded' else status end`.as(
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
                  sql<string | null>`case when status = 'running' then null else cancel_reason end`.as(
                    "cancel_reason",
                  ),
                ]),
              ),
          );

        const res =
          wfDef && wfId
            ? await run(
                tx,
                base
                  .with("woken_wf", (qb) =>
                    qb
                      .insertInto("wf_inbox")
                      .columns(["workflow_id", "kind"])
                      .expression(
                        qb
                          .selectFrom("wf_live")
                          .select((eb) => ["id", eb.val("wake").as("kind")])
                          .where("id", "=", wfId)
                          .where((eb) =>
                            eb.exists(
                              eb
                                .selectFrom("archived_req")
                                .select(eb.lit(1).as("one")),
                            ),
                          ),
                      ),
                  )
                  .selectFrom("inbox_list as i")
                  .leftJoin("archived_req as a", (join) => join.onTrue())
                  .select([
                    "i.signals",
                    "a.id as archived_id",
                    sql<void>`case when a.id is not null then pg_notify(${ntrsChannel}::text, ${requestId}::text) end`.as(
                      "notified_settled",
                    ),
                    sql<void>`case when a.id is not null then pg_notify(${ctx.channels.engine}::text, ${`req:${wfDef}:${wfId}`}::text) end`.as(
                      "notified_engine",
                    ),
                  ]),
              )
            : await run(
                tx,
                base
                  .selectFrom("inbox_list as i")
                  .leftJoin("archived_req as a", (join) => join.onTrue())
                  .select([
                    "i.signals",
                    "a.id as archived_id",
                    sql<void>`case when a.id is not null then pg_notify(${ntrsChannel}::text, ${requestId}::text) end`.as(
                      "notified_settled",
                    ),
                  ]),
              );

        const outcome = res.rows[0];
        const signals = outcome?.signals;
        if (Array.isArray(signals) && signals.length > 0) {
          await applyRequestSignals(ctx, tx, requestName, requestId, signals);
          return false;
        }
        return Boolean(outcome?.archived_id);
      });
    },

    /**
     * End an attempt that did not succeed and release the request, either for
     * redelivery after `retryAfterSeconds` or to manual handling. Returns
     * `false` if the request is no longer claimed on that attempt.
     */
    async endRequestAttempt(input) {
      const db = requestDb(ctx, input.requestName);
      const manual = input.escalation !== null;
      const delaySecs =
        !manual && input.retryAfterSeconds !== null && input.retryAfterSeconds > 0
          ? input.retryAfterSeconds
          : null;

      const release = db
        .updateTable("live")
        .set((eb) => ({
          status: manual ? "manual" : "pending",
          lease_owner: null,
          eligible_at: delaySecs !== null ? secondsFromNow(delaySecs) : now,
          ...(manual && {
            manual_at: eb.fn.coalesce("manual_at", now),
            escalation: faultJsonb(input.escalation),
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
        const left = await takeSignals<RequestSignal>(
          tx,
          db,
          "request",
          input.requestId,
        );
        if (left.length > 0) {
          await applyRequestSignals(
            ctx,
            tx,
            input.requestName,
            input.requestId,
            left,
          );
          return false;
        }
        const released = await run(tx, release);
        if (released.rowCount === 0) return false;
        await run(tx, endAttempt);
        // Eligible at once: tell the workers rather than leave it to a poll.
        if (!manual && delaySecs === null) {
          await notify(
            tx,
            ctx.channels.request("ntr", input.requestName),
            input.requestId,
          );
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
        () => callback(),
      );
    },

    subscribeRequestSettlement(requestName, callback) {
      return ctx.transport.listen(
        ctx.channels.request("ntrs", requestName),
        (payload) => callback(decodeTargetEvent(payload)),
      );
    },

    subscribeRequestAbort(requestName, callback) {
      return ctx.transport.listen(
        ctx.channels.request("ntra", requestName),
        (payload) => callback(decodeTargetEvent(payload)),
      );
    },
  };
}
