import { sql } from "kysely";
import {
  RETRY_LIMIT_ESCALATION,
  type ClaimedRequestCompTask,
  type StorageBackend,
} from "natalia/driver";
import { requestAttemptEndingColumns } from "./attempts";
import { decodeJsonbValue, toDate } from "./codec";
import type { BackendContext } from "./context";
import type { PostgresEventHub } from "./event-hub";
import {
  faultJsonb,
  jsonb,
  notify,
  now,
  run,
  secondsFromNow,
  timestampOrNull,
} from "./kysely";
import {
  actOnComp,
  applyCompSignals,
  applyStrandedCompSignals,
  COMP_STATE_COLUMNS,
  COMP_STATE_SELECT,
  mapRequestCompStateSnapshot,
  settledCompStatus,
} from "./request-comp-settlement";
import {
  lockHeldComp,
  takeSignals,
  type CompSignal,
} from "./request-inbox";
import {
  requestCompensationQueryMethods,
  text,
  type RequestCompensationQueryDeps,
} from "./request-queries";
import { limitsReached, operatorEscalation } from "./requests";
import {
  boolean,
  REQUEST_ARCHIVE_COLUMNS,
  REQUEST_ATTEMPT_ROW,
} from "./request-settlement";
import { nataliaDb } from "./schema";
import { freeOfWorkers } from "./workers";

type RequestCompensationMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "fetchRequestCompensationRow"
  | "findRequestCompensations"
  | "countRequestCompensations"
  | "upsertRequestCompensation"
  | "fetchRequestCompState"
  | "claimEligibleRequestComps"
  | "completeRequestCompAttempt"
  | "endRequestCompAttempt"
  | "applyRequestCompInbox"
  | "skipRequestComp"
  | "escalateRequestCompToManual"
  | "subscribeRequestCompNotify"
  | "subscribeRequestCompSettlement"
  | "subscribeRequestCompAbort"
>;

export type RequestCompensationDeps = RequestCompensationQueryDeps;

/** Compensations of requests, and their handling by workers and operators. */
export function requestCompensationMethods<TRaw>(
  ctx: BackendContext<TRaw>,
  deps: RequestCompensationDeps,
  events: PostgresEventHub,
): RequestCompensationMethods<TRaw> {
  return {
    ...requestCompensationQueryMethods(ctx, deps),

    /**
     * Create the compensation of a request unless one already exists, live or
     * archived, and return its current state. A new compensation is announced
     * to workers.
     */
    async upsertRequestCompensation(input) {
      const db = nataliaDb(ctx);
      const ntrcChannel = ctx.channels.request("ntrc", input.requestName);

      const attempt = db
        .with("arch_before", (qb) =>
          qb
            .selectFrom("requests_archive")
            .select(COMP_STATE_COLUMNS)
            .where("kind", "=", "compensation")
            .where((eb) =>
              eb.or([
                eb("id", "=", input.compId),
                eb("forward_request_id", "=", input.requestId),
              ]),
            )
            .orderBy("finished_at", "desc")
            .limit(1),
        )
        .with("inserted", (qb) =>
          qb
            .insertInto("requests_live")
            .columns([
              "created_at",
              "eligible_at",
              "id",
              "kind",
              "definition_name",
              "forward_request_id",
              "workflow_id",
              "workflow_definition_name",
              "status",
              "payload",
              "forward_info",
            ])
            .expression(
              qb
                .selectNoFrom((eb) => [
                  now.as("created_at"),
                  now.as("eligible_at"),
                  eb.cast<string>(eb.val(input.compId), "text").as("id"),
                  eb.cast<string>(eb.val("compensation"), "text").as("kind"),
                  eb
                    .cast<string>(eb.val(input.requestName), "text")
                    .as("definition_name"),
                  eb
                    .cast<string>(eb.val(input.requestId), "text")
                    .as("forward_request_id"),
                  eb
                    .cast<string | null>(eb.val(input.workflowId), "text")
                    .as("workflow_id"),
                  eb
                    .cast<string | null>(
                      eb.val(input.workflowDefinitionName),
                      "text",
                    )
                    .as("workflow_definition_name"),
                  eb.cast<string>(eb.val("pending"), "text").as("status"),
                  jsonb(input.payload).as("payload"),
                  jsonb(input.forwardInfo).as("forward_info"),
                ])
                .where((eb) =>
                  eb.not(
                    eb.exists(
                      eb.selectFrom("arch_before").select(eb.lit(1).as("one")),
                    ),
                  ),
                ),
            )
            .onConflict((oc) => oc.doNothing())
            .returning(COMP_STATE_COLUMNS),
        )
        .with("live_existing", (qb) =>
          qb
            .selectFrom("requests_live")
            .select(COMP_STATE_COLUMNS)
            .where("kind", "=", "compensation")
            .where("forward_request_id", "=", input.requestId)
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
        .select([...COMP_STATE_SELECT, sql<boolean>`false`.as("created")])
        .unionAll((eb) =>
          eb
            .selectFrom("inserted")
            .select([...COMP_STATE_SELECT, sql<boolean>`true`.as("created")]),
        )
        .unionAll((eb) =>
          eb
            .selectFrom("live_existing")
            .select([...COMP_STATE_SELECT, sql<boolean>`false`.as("created")]),
        );

      return ctx.transport.transaction(async (_raw, tx) => {
        const first = await run(tx, attempt);
        const row = first.rows[0];
        if (row) {
          if (!row.created) return mapRequestCompStateSnapshot(row);

          const check = await run(
            tx,
            db
              .with("settled", (qb) =>
                qb
                  .selectFrom("requests_archive")
                  .select(COMP_STATE_COLUMNS)
                  .where("kind", "=", "compensation")
                  .where("forward_request_id", "=", input.requestId)
                  .orderBy("finished_at", "desc")
                  .limit(1),
              )
              .with("reverted", (qb) =>
                qb
                  .deleteFrom("requests_live")
                  .where("kind", "=", "compensation")
                  .where("forward_request_id", "=", input.requestId)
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
                "s.forward_request_id",
                "s.status",
                "s.result",
                "s.result_is_null",
                "s.result_defined",
                sql<void>`case when s.id is null then pg_notify(${ntrcChannel}::text, ${input.compId}::text) end`.as(
                  "notified",
                ),
              ]),
          );
          const settled = check.rows[0];
          if (settled?.id) {
            return mapRequestCompStateSnapshot({
              id: settled.id,
              forward_request_id: settled.forward_request_id,
              status: settled.status!,
              result: settled.result,
              result_is_null: Boolean(settled.result_is_null),
              result_defined: Boolean(settled.result_defined),
            });
          }
          return mapRequestCompStateSnapshot(row);
        }

        const fallback = await run(
          tx,
          db
            .with("live_row", (qb) =>
              qb
                .selectFrom("requests_live")
                .select(COMP_STATE_COLUMNS)
                .where("kind", "=", "compensation")
                .where("forward_request_id", "=", input.requestId)
                .limit(1),
            )
            .with("arch_row", (qb) =>
              qb
                .selectFrom("requests_archive")
                .select(COMP_STATE_COLUMNS)
                .where("kind", "=", "compensation")
                .where("forward_request_id", "=", input.requestId)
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
        if (fallback.rows[0]) return mapRequestCompStateSnapshot(fallback.rows[0]);

        throw new Error(
          `Failed to upsert request compensation "${input.requestName}" (${input.requestId})`,
        );
      });
    },

    async fetchRequestCompState(requestName, compId) {
      const db = nataliaDb(ctx);
      const res = await run(
        ctx.transport,
        db
          .with("live_row", (qb) =>
            qb
              .selectFrom("requests_live")
              .select(COMP_STATE_COLUMNS)
              .where("id", "=", compId)
              .where("kind", "=", "compensation")
              .where("definition_name", "=", requestName)
              .limit(1),
          )
          .with("arch_row", (qb) =>
            qb
              .selectFrom("requests_archive")
              .select(COMP_STATE_COLUMNS)
              .where("id", "=", compId)
              .where("kind", "=", "compensation")
              .where("definition_name", "=", requestName)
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
      return res.rows[0] ? mapRequestCompStateSnapshot(res.rows[0]) : null;
    },

    /**
     * Lease up to `limit` compensations to `workerId` — pending ones that are
     * due and running ones no registered worker holds, oldest first — and record the
     * start of an attempt for each before it is handled.
     */
    async claimEligibleRequestComps(requestName, workerId, limit, limits) {
      if (limit <= 0) return [];
      const db = nataliaDb(ctx);

      const claim = db
        .with("candidates", (qb) =>
          qb
            .selectFrom("requests_live")
            .select("id")
            .where("kind", "=", "compensation")
            .where("definition_name", "=", requestName)
            .where((eb) =>
              eb.or([
                eb.and([
                  eb("status", "=", "pending"),
                  eb("eligible_at", "<=", now),
                ]),
                eb.and([
                  eb("status", "=", "running"),
                  freeOfWorkers(ctx, "lease_owner"),
                ]),
              ]),
            )
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .limit(limit)
            .forUpdate()
            .skipLocked(),
        )
        .updateTable("requests_live as c")
        .from("candidates")
        .set((eb) => ({
          status: "running",
          attempt_count: eb("c.attempt_count", "+", 1),
          lease_owner: workerId,
          claimed_at: eb.fn.coalesce("c.claimed_at", now),
        }))
        .whereRef("c.id", "=", "candidates.id")
        .returning((eb) => [
          "c.id",
          "c.forward_request_id",
          "c.workflow_id",
          "c.workflow_definition_name",
          "c.attempt_count",
          "c.payload",
          eb("c.payload", "is", null).as("payload_is_null"),
          "c.forward_info",
          "c.created_at",
          now.as("now"),
        ]);

      return ctx.transport.transaction(async (_raw, tx) => {
        await applyStrandedCompSignals(ctx, tx, requestName, limit);
        const claimed = await run(tx, claim);
        if (claimed.rows.length === 0) return [];

        const retriedIds = claimed.rows
          .filter((row) => Number(row.attempt_count) > 1)
          .map((row) => row.id);
        if (retriedIds.length > 0) {
          await run(
            tx,
            db
              .updateTable("request_attempts_live")
              .set(
                requestAttemptEndingColumns({
                  status: "interrupted",
                  interruption: "worker_lost",
                }),
              )
              .where("request_id", "in", retriedIds)
              .where("status", "=", "running"),
          );
        }

        const exhausted = claimed.rows.filter((row) =>
          limitsReached(limits, Number(row.attempt_count) - 1, row.created_at, row.now),
        );
        if (exhausted.length > 0) {
          await run(
            tx,
            db
              .updateTable("requests_live")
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
          db.insertInto("request_attempts_live").values(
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
            requestId: row.forward_request_id ?? "",
            requestName,
            workflowId: row.workflow_id ?? null,
            workflowDefinitionName: row.workflow_definition_name ?? null,
            attemptNumber: Number(row.attempt_count),
            payload: decodeJsonbValue(row.payload, Boolean(row.payload_is_null)),
            forwardInfo: row.forward_info as ClaimedRequestCompTask["forwardInfo"],
            createdAt,
            elapsedMs: Math.max(0, toDate(row.now).getTime() - createdAt.getTime()),
          };
        });
      });
    },

    async completeRequestCompAttempt(
      requestName,
      compId,
      attemptNumber,
      result,
      resultDefined,
    ) {
      const db = nataliaDb(ctx);
      const ntrcsChannel = ctx.channels.request("ntrcs", requestName);

      return ctx.transport.transaction(async (_raw, tx) => {
        const locked = await run(
          tx,
          db
            .selectFrom("requests_live")
            .select(["id", "workflow_id", "workflow_definition_name"])
            .where("id", "=", compId)
            .where("kind", "=", "compensation")
            .where("status", "=", "running")
            .where("attempt_count", "=", attemptNumber)
            .forUpdate(),
        );
        const held = locked.rows[0];
        if (!held) return false;

        const wfDef = held.workflow_definition_name;
        const wfId = held.workflow_id;
        const finishedAt = now;

        const base = db
          .with("taken_inbox", (qb) =>
            qb
              .deleteFrom("request_inbox")
              .where("request_id", "=", compId)
              .returning(["seq", "payload"]),
          )
          .with("inbox_list", (qb) =>
            qb
              .selectFrom("taken_inbox")
              .select(
                sql<CompSignal[] | null>`jsonb_agg(payload order by seq asc)`.as(
                  "signals",
                ),
              ),
          )
          .with("deleted_comp", (qb) =>
            qb
              .deleteFrom("requests_live")
              .where("id", "=", compId)
              .where("kind", "=", "compensation")
              .where("status", "=", "running")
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
                    text("completed").as("status"),
                    "priority",
                    "attempt_count",
                    "payload",
                    "forward_info",
                    jsonb(result).as("response"),
                    boolean(resultDefined).as("response_defined"),
                    "cancelled_reason",
                    "created_at",
                    "claimed_at",
                    timestampOrNull(finishedAt).as("resolved_at"),
                    "manual_at",
                    "cancelled_at",
                    "deadline_at",
                    "escalation",
                  ]),
              )
              .returning("id"),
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
                  sql<string>`case when status = 'running' then 'succeeded' else status end`.as(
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
                      .insertInto("workflow_inbox")
                      .columns(["workflow_id", "kind"])
                      .expression(
                        qb
                          .selectFrom("workflows_live")
                          .select((eb) => ["id", eb.val("wake").as("kind")])
                          .where("id", "=", wfId)
                          .where("kind", "=", "workflow")
                          .where((eb) =>
                            eb.exists(
                              eb
                                .selectFrom("archived_comp")
                                .select(eb.lit(1).as("one")),
                            ),
                          )
                          .forKeyShare(),
                      ),
                  )
                  .selectFrom("inbox_list as i")
                  .leftJoin("archived_comp as a", (join) => join.onTrue())
                  .select([
                    "i.signals",
                    "a.id as archived_id",
                    sql<void>`case when a.id is not null then pg_notify(${ntrcsChannel}::text, ${compId}::text) end`.as(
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
                  .leftJoin("archived_comp as a", (join) => join.onTrue())
                  .select([
                    "i.signals",
                    "a.id as archived_id",
                    sql<void>`case when a.id is not null then pg_notify(${ntrcsChannel}::text, ${compId}::text) end`.as(
                      "notified_settled",
                    ),
                  ]),
              );

        const outcome = res.rows[0];
        const signals = outcome?.signals;
        if (Array.isArray(signals) && signals.length > 0) {
          await applyCompSignals(ctx, tx, requestName, compId, signals);
          return false;
        }
        return Boolean(outcome?.archived_id);
      });
    },

    /**
     * End an attempt that did not succeed and release the compensation,
     * either for redelivery after `retryAfterSeconds` or to manual handling.
     * Returns `false` if the compensation is no longer running on that
     * attempt.
     */
    async endRequestCompAttempt(input) {
      const db = nataliaDb(ctx);
      const manual = input.escalation !== null;
      const delaySecs =
        !manual && input.retryAfterSeconds !== null && input.retryAfterSeconds > 0
          ? input.retryAfterSeconds
          : null;

      const release = db
        .updateTable("requests_live")
        .set((eb) => ({
          status: manual ? "manual" : "pending",
          lease_owner: null,
          eligible_at: delaySecs !== null ? secondsFromNow(delaySecs) : now,
          ...(manual && {
            manual_at: eb.fn.coalesce("manual_at", now),
            escalation: faultJsonb(input.escalation),
          }),
        }))
        .where("id", "=", input.compId)
        .where("kind", "=", "compensation")
        .where("status", "=", "running")
        .where("attempt_count", "=", input.attemptNumber)
        .returning("id");

      const endAttempt = db
        .updateTable("request_attempts_live")
        .set({ ...requestAttemptEndingColumns(input.ending), manual })
        .where("request_id", "=", input.compId)
        .where("attempt_number", "=", input.attemptNumber)
        .where("status", "=", "running");

      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await lockHeldComp(tx, db, input.compId, input.attemptNumber))) return false;
        const left = await takeSignals<CompSignal>(tx, db, input.compId);
        if (left.length > 0) {
          await applyCompSignals(ctx, tx, input.requestName, input.compId, left);
          return false;
        }
        const released = await run(tx, release);
        if (released.rowCount === 0) return false;
        await run(tx, endAttempt);
        if (!manual && delaySecs === null) {
          await notify(tx, ctx.channels.request("ntrc", input.requestName), input.compId);
        }
        return true;
      });
    },

    async applyRequestCompInbox(requestName, compId, attemptNumber) {
      const db = nataliaDb(ctx);
      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await lockHeldComp(tx, db, compId, attemptNumber))) return false;
        const left = await takeSignals<CompSignal>(tx, db, compId);
        if (left.length === 0) return true;
        await applyCompSignals(ctx, tx, requestName, compId, left);
        return false;
      });
    },

    /**
     * Archive a live compensation as skipped with an operator-supplied
     * result, whatever state it is in, tell its handler to abort and wake the
     * workflow waiting on it; a held one is left the skip.
     */
    async skipRequestComp(raw, requestName, lookup, result, resultDefined) {
      const db = nataliaDb(ctx);
      return ctx.atomic(raw, async (exec) => {
        const taken = await actOnComp(ctx, exec, requestName, lookup, {
          kind: "skip",
          result,
          resultDefined,
        });
        if (taken === "signalled") return { status: "signalled" };
        if (taken === "applied") return { status: "skipped" };
        return settledCompStatus(exec, db, requestName, lookup);
      });
    },

    /**
     * Hand a live compensation over to manual handling, recording the
     * operator's escalation on it, and tell its handler to abort; a held one
     * is left the escalation. An already-manual compensation keeps its first
     * escalation.
     */
    async escalateRequestCompToManual(raw, requestName, lookup, escalation) {
      const db = nataliaDb(ctx);
      return ctx.atomic(raw, async (exec) => {
        const taken = await actOnComp(ctx, exec, requestName, lookup, {
          kind: "escalate",
          escalation: operatorEscalation(escalation),
        });
        if (taken === "signalled") return { status: "signalled" };
        if (taken === "applied") return { status: "manual" };
        return settledCompStatus(exec, db, requestName, lookup);
      });
    },

    subscribeRequestCompNotify(requestName, callback) {
      return ctx.transport.listen(
        ctx.channels.request("ntrc", requestName),
        () => callback(),
      );
    },

    subscribeRequestCompSettlement(requestName, compId, callback) {
      return events.subscribeTarget(
        ctx.channels.request("ntrcs", requestName),
        compId,
        callback,
      );
    },

    subscribeRequestCompAbort(requestName, callback) {
      return events.subscribeRequestAbort(requestName, "comp", callback);
    },
  };
}
