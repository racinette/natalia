import { sql, type InferResult } from "kysely";
import type {
  DeadLetterId,
  DeadLetterReason,
  DeadLetterRow,
  QueueHandlerAttempt,
} from "natalia";
import type { StorageBackend } from "natalia/driver";
import {
  ATTEMPT_ERROR_JSONB,
  ATTEMPT_QUERY_COLUMNS,
  QUEUE_ATTEMPT_ROW_COLUMNS,
  attemptRowBase,
  queueAttemptEndingColumns,
} from "./attempts";
import {
  decodeJsonbValue,
  pickProjected,
  toDate,
  toDateOrNull,
} from "./codec";
import type { BackendContext } from "./context";
import { notify, now, run, secondsFromNow, timestamptz } from "./kysely";
import {
  compilePredicate,
  compileSort,
  type TableColumnMap,
} from "./predicate-compiler";
import { nataliaDb, type NataliaDb } from "./schema";
import { freeOfWorkers } from "./workers";

type Fields = Readonly<Record<string, true | undefined>>;

const DEAD_LETTER_COLUMNS: TableColumnMap = {
  id: { kind: "scalar", column: "r.id", scalarType: "text" },
  queueName: { kind: "scalar", column: "r.queue_name", scalarType: "text" },
  payload: { kind: "jsonb", column: "r.payload" },
  reason: { kind: "scalar", column: "r.reason", scalarType: "text" },
  priority: { kind: "scalar", column: "r.priority", scalarType: "int" },
  attemptCount: {
    kind: "scalar",
    column: "r.attempt_count",
    scalarType: "int",
  },
  deadLetteredAt: {
    kind: "scalar",
    column: "r.dead_lettered_at",
    scalarType: "timestamptz",
  },
  createdAt: {
    kind: "scalar",
    column: "r.created_at",
    scalarType: "timestamptz",
  },
};

const QUEUE_ATTEMPT_COLUMNS: TableColumnMap = {
  ...ATTEMPT_QUERY_COLUMNS,
  deadLetter: {
    kind: "scalar",
    column: "r.dead_letter",
    scalarType: "boolean",
  },
};

/** The dead letters of a queue. */
function deadLetterRows(db: NataliaDb, queueName: string) {
  return db
    .selectFrom("queue_messages")
    .select((eb) => [
      "id",
      "queue_name",
      "payload",
      eb("payload", "is", null).as("payload_is_null"),
      eb.ref("dead_letter_reason").as("reason"),
      "priority",
      "attempt_count",
      "dead_lettered_at",
      "created_at",
    ])
    .where("queue_name", "=", queueName)
    .where("dead_lettered_at", "is not", null);
}

function mapDeadLetterRow(
  row: InferResult<ReturnType<typeof deadLetterRows>>[number],
  fields?: Fields,
): Partial<DeadLetterRow> {
  const full: DeadLetterRow = {
    id: row.id as DeadLetterId,
    queueName: row.queue_name,
    payload: decodeJsonbValue(row.payload, Boolean(row.payload_is_null)),
    reason: row.reason as DeadLetterReason,
    priority: Number(row.priority),
    attemptCount: Number(row.attempt_count),
    deadLetteredAt: toDate(row.dead_lettered_at!),
    createdAt: toDate(row.created_at),
  };
  return pickProjected(full, fields);
}

const QUEUE_ATTEMPT_ROW = [
  "message_id",
  "dead_letter",
  ...QUEUE_ATTEMPT_ROW_COLUMNS,
] as const;

/** Every recorded attempt of a queue's live or dead-lettered messages. */
function queueAttemptRows(db: NataliaDb, queueName: string) {
  return db
    .selectFrom("queue_attempts")
    .select(QUEUE_ATTEMPT_ROW)
    .select((eb) => [
      eb("error_details", "is", null).as("error_details_is_null"),
      ATTEMPT_ERROR_JSONB.as("error"),
    ])
    .where("queue_name", "=", queueName);
}

function mapQueueAttemptRow(
  row: InferResult<ReturnType<typeof queueAttemptRows>>[number],
  fields?: Fields,
): Partial<QueueHandlerAttempt> {
  // The shape of `error.details` depends on the queue's declared errors.
  const full = {
    ...attemptRowBase(row),
    deadLetter: Boolean(row.dead_letter),
  } as QueueHandlerAttempt;
  return pickProjected(full, fields);
}

/**
 * Mark live messages dead-lettered for `reason`, with `attemptCount` attempts
 * behind them: `attempt_count` itself, or one fewer for messages this
 * transaction claimed and is handing straight on.
 */
function deadLetterMessages(
  db: NataliaDb,
  queueName: string,
  ids: readonly string[],
  reason: DeadLetterReason,
  claimedInThisTransaction: boolean,
) {
  return db
    .updateTable("queue_messages")
    .set((eb) => ({
      dead_letter_reason: reason,
      dead_lettered_at: now,
      lease_owner: null,
      ...(claimedInThisTransaction
        ? { attempt_count: eb("attempt_count", "-", 1) }
        : {}),
    }))
    .where("id", "in", ids)
    .where("queue_name", "=", queueName)
    .where("dead_lettered_at", "is", null);
}

type QueueMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "expireOverdueQueueMessages"
  | "claimEligibleQueueMessages"
  | "completeQueueMessageAttempt"
  | "endQueueAttempt"
  | "retryDeadLetter"
  | "purgeDeadLetter"
  | "subscribeQueueNotify"
  | "fetchDeadLetterRow"
  | "findDeadLetters"
  | "countDeadLetters"
  | "fetchQueueAttemptRow"
  | "findQueueAttempts"
  | "countQueueAttempts"
>;

/** Message delivery and dead-letter handling for queue workers and operators. */
export function queueMethods<TRaw>(
  ctx: BackendContext<TRaw>,
): QueueMethods<TRaw> {
  return {
    /** Mark unleased live messages past their TTL as dead-lettered; returns how many. */
    async expireOverdueQueueMessages(queueName) {
      const query = nataliaDb(ctx)
        .updateTable("queue_messages")
        .set({
          dead_letter_reason: "ttl_expired",
          dead_lettered_at: now,
          lease_owner: null,
        })
        .where("queue_name", "=", queueName)
        .where("dead_lettered_at", "is", null)
        .where("expires_at", "is not", null)
        .where("expires_at", "<=", now)
        .where(freeOfWorkers(ctx, "lease_owner"))
        .returning("id");

      const res = await ctx.transport.transaction((_raw, tx) => run(tx, query));
      return res.rowCount;
    },

    /**
     * Lease up to `limit` deliverable messages to `workerId`, highest priority
     * first, and record the start of an attempt for each before it is handled.
     */
    async claimEligibleQueueMessages(queueName, workerId, limit, limits) {
      if (limit <= 0) return [];
      const db = nataliaDb(ctx);

      const claim = db
        .with("candidates", (qb) =>
          qb
            .selectFrom("queue_messages")
            .select("id")
            .where("queue_name", "=", queueName)
            .where("dead_lettered_at", "is", null)
            .where("eligible_at", "<=", now)
            .where((eb) =>
              eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]),
            )
            .where(freeOfWorkers(ctx, "lease_owner"))
            .orderBy("priority", "desc")
            .orderBy("eligible_at", "asc")
            .orderBy("id", "asc")
            .limit(limit)
            .forUpdate()
            .skipLocked(),
        )
        .updateTable("queue_messages as m")
        .from("candidates")
        .set((eb) => ({
          attempt_count: eb("m.attempt_count", "+", 1),
          cycle_attempts: eb("m.cycle_attempts", "+", 1),
          lease_owner: workerId,
        }))
        .whereRef("m.id", "=", "candidates.id")
        .returning((eb) => [
          "m.id",
          "m.payload",
          eb("m.payload", "is", null).as("payload_is_null"),
          "m.priority",
          "m.attempt_count",
          "m.cycle_attempts",
          "m.created_at",
          "m.expires_at",
        ]);

      return ctx.transport.transaction(async (_raw, tx) => {
        const claimed = await run(tx, claim);
        if (claimed.rows.length === 0) return [];

        // An attempt still running on a claimed row was abandoned: its lease
        // ran out. Rows on their first attempt have no prior attempt to mark.
        const retriedIds = claimed.rows
          .filter((row) => Number(row.attempt_count) > 1)
          .map((row) => row.id);
        if (retriedIds.length > 0) {
          await run(
            tx,
            db
              .updateTable("queue_attempts")
              .set(
                queueAttemptEndingColumns({
                  status: "interrupted",
                  interruption: "worker_lost",
                }),
              )
              .where("message_id", "in", retriedIds)
              .where("status", "=", "running"),
          );
        }

        // A message whose earlier attempts (the last one interrupted) used up
        // the limit is dead-lettered without starting another attempt.
        const exhausted = claimed.rows.filter(
          (row) =>
            limits.maxAttempts !== null &&
            Number(row.cycle_attempts) - 1 >= limits.maxAttempts,
        );
        if (exhausted.length > 0) {
          await run(
            tx,
            deadLetterMessages(
              db,
              queueName,
              exhausted.map((row) => row.id),
              "max_attempts",
              true,
            ),
          );
        }
        const started = claimed.rows.filter((row) => !exhausted.includes(row));
        if (started.length === 0) return [];

        await run(
          tx,
          db.insertInto("queue_attempts").values(
            started.map((row) => ({
              message_id: row.id,
              queue_name: queueName,
              attempt_number: Number(row.attempt_count),
              dead_letter: false,
              started_at: now,
            })),
          ),
        );

        return started.map((row) => ({
          id: row.id,
          queueName,
          payload: decodeJsonbValue(row.payload, Boolean(row.payload_is_null)),
          priority: Number(row.priority),
          attemptNumber: Number(row.attempt_count),
          cycleAttemptNumber: Number(row.cycle_attempts),
          createdAt: toDate(row.created_at),
          expiresAt: toDateOrNull(row.expires_at),
        }));
      });
    },

    async completeQueueMessageAttempt(queueName, messageId, attemptNumber) {
      const db = nataliaDb(ctx);
      // Deleting the message cascades to `queue_attempts` via FK ON DELETE CASCADE.
      const deleted = await ctx.transport.transaction((_raw, tx) =>
        run(
          tx,
          db
            .deleteFrom("queue_messages")
            .where("id", "=", messageId)
            .where("queue_name", "=", queueName)
            .where("dead_lettered_at", "is", null)
            .where("attempt_count", "=", attemptNumber)
            .returning("id"),
        ),
      );
      return deleted.rowCount > 0;
    },

    /**
     * End an attempt that did not succeed, then either dead-letter the message
     * or release it for redelivery after `retryAfterSeconds`. Returns `false`
     * if the message is no longer on that attempt.
     */
    async endQueueAttempt(input) {
      const db = nataliaDb(ctx);
      const deadLetter = input.deadLetterReason !== null;
      const delaySecs =
        input.retryAfterSeconds !== null && input.retryAfterSeconds > 0
          ? input.retryAfterSeconds
          : null;

      const endAttempt = db
        .updateTable("queue_attempts")
        .set({ ...queueAttemptEndingColumns(input.ending), dead_letter: deadLetter })
        .where("message_id", "=", input.messageId)
        .where("queue_name", "=", input.queueName)
        .where("attempt_number", "=", input.attemptNumber)
        .where("status", "=", "running");

      const onAttempt = db
        .selectFrom("queue_messages")
        .select("id")
        .where("id", "=", input.messageId)
        .where("queue_name", "=", input.queueName)
        .where("dead_lettered_at", "is", null)
        .where("attempt_count", "=", input.attemptNumber);

      return ctx.transport.transaction(async (_raw, tx) => {
        await run(tx, endAttempt);
        if ((await run(tx, onAttempt.forUpdate())).rows.length === 0) return false;
        if (input.deadLetterReason !== null) {
          await run(
            tx,
            deadLetterMessages(
              db,
              input.queueName,
              [input.messageId],
              input.deadLetterReason,
              false,
            ),
          );
          return true;
        }
        await run(
          tx,
          db
            .updateTable("queue_messages")
            .set({
              lease_owner: null,
              eligible_at: delaySecs !== null ? secondsFromNow(delaySecs) : now,
            })
            .where("id", "=", input.messageId),
        );
        // Eligible at once: tell the workers rather than leave it to a poll.
        if (delaySecs === null) {
          await notify(tx, ctx.channels.queue(input.queueName), input.messageId);
        }
        return true;
      });
    },

    /**
     * Put a dead letter back on the queue for immediate delivery. Its TTL is
     * the one in `spec` when given, otherwise the window it was enqueued with.
     */
    async retryDeadLetter(raw, queueName, deadLetterId, spec) {
      const exec = ctx.execFor(raw);
      const ttlSeconds = spec?.ttlSeconds ?? null;
      const expiresAt = spec?.expiresAt ?? null;

      const ttlUpdates = !spec?.ttlSpecified
        ? {
            // Restart the window the message was originally enqueued with.
            expires_at: sql<Date | null>`now() + make_interval(secs => original_window_secs)`,
          }
        : expiresAt !== null
          ? {
              expires_at: timestamptz(expiresAt),
              original_window_secs: sql<number>`greatest(0, extract(epoch from (${timestamptz(expiresAt)} - now())))`,
            }
          : ttlSeconds !== null
            ? {
                expires_at: secondsFromNow(ttlSeconds),
                original_window_secs: sql<number>`${ttlSeconds}::double precision`,
              }
            : {
                expires_at: null,
                original_window_secs: null,
              };

      const query = nataliaDb(ctx)
        .updateTable("queue_messages")
        .set({
          dead_letter_reason: null,
          dead_lettered_at: null,
          lease_owner: null,
          cycle_attempts: 0,
          eligible_at: now,
          ...ttlUpdates,
        })
        .where("id", "=", deadLetterId)
        .where("queue_name", "=", queueName)
        .where("dead_lettered_at", "is not", null)
        .returning("id");

      const moved = await run(exec, query);
      if (moved.rowCount === 0) return { status: "not_found" };
      await notify(exec, ctx.channels.queue(queueName), deadLetterId);
      return { status: "retried" };
    },

    /** Delete a dead letter; its `queue_attempts` cascade via FK ON DELETE CASCADE. */
    async purgeDeadLetter(raw, queueName, deadLetterId) {
      const exec = ctx.execFor(raw);
      const deleted = await run(
        exec,
        nataliaDb(ctx)
          .deleteFrom("queue_messages")
          .where("id", "=", deadLetterId)
          .where("queue_name", "=", queueName)
          .where("dead_lettered_at", "is not", null)
          .returning("id"),
      );
      return deleted.rowCount === 0
        ? { status: "not_found" }
        : { status: "purged" };
    },

    subscribeQueueNotify(queueName, callback) {
      return ctx.transport.listen(ctx.channels.queue(queueName), () =>
        callback(),
      );
    },

    async fetchDeadLetterRow(raw, queueName, deadLetterId, fields) {
      const res = await run(
        ctx.readFor(raw),
        deadLetterRows(nataliaDb(ctx), queueName)
          .where("id", "=", deadLetterId)
          .limit(1),
      );
      return res.rows[0] ? mapDeadLetterRow(res.rows[0], fields) : undefined;
    },

    /** Dead letters matching `query`, most recently dead-lettered first by default. */
    async findDeadLetters(raw, queueName, query) {
      const db = nataliaDb(ctx);
      const order = compileSort(query.sort, DEAD_LETTER_COLUMNS);
      let select = db
        .selectFrom(deadLetterRows(db, queueName).as("r"))
        .selectAll("r")
        .where(compilePredicate(query.where, DEAD_LETTER_COLUMNS));
      select =
        order.length > 0
          ? order.reduce((qb, item) => qb.orderBy(item), select)
          : select.orderBy("r.dead_lettered_at", "desc").orderBy("r.id", "asc");
      if (typeof query.limit === "number") select = select.limit(query.limit);

      const res = await run(ctx.readFor(raw), select);
      return res.rows.map((row) => ({
        id: row.id,
        row: query.fields ? mapDeadLetterRow(row, query.fields) : {},
      }));
    },

    async countDeadLetters(raw, queueName, where) {
      const db = nataliaDb(ctx);
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(deadLetterRows(db, queueName).as("r"))
          .select((eb) =>
            eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"),
          )
          .where(compilePredicate(where, DEAD_LETTER_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },

    async fetchQueueAttemptRow(
      raw,
      queueName,
      messageId,
      attemptNumber,
      fields,
    ) {
      const db = nataliaDb(ctx);
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(queueAttemptRows(db, queueName).as("r"))
          .selectAll("r")
          .where("r.message_id", "=", messageId)
          .where("r.attempt_number", "=", attemptNumber)
          .limit(1),
      );
      return res.rows[0] ? mapQueueAttemptRow(res.rows[0], fields) : undefined;
    },

    /** Attempts of one message matching `query`, oldest first by default. */
    async findQueueAttempts(raw, queueName, messageId, query) {
      const db = nataliaDb(ctx);
      const order = compileSort(query.sort, QUEUE_ATTEMPT_COLUMNS);
      let select = db
        .selectFrom(queueAttemptRows(db, queueName).as("r"))
        .selectAll("r")
        .where("r.message_id", "=", messageId)
        .where(compilePredicate(query.where, QUEUE_ATTEMPT_COLUMNS));
      select =
        order.length > 0
          ? order.reduce((qb, item) => qb.orderBy(item), select)
          : select.orderBy("r.attempt_number", "asc");
      if (typeof query.limit === "number") select = select.limit(query.limit);

      const res = await run(ctx.readFor(raw), select);
      return res.rows.map((row) => ({
        id: Number(row.attempt_number),
        row: query.fields ? mapQueueAttemptRow(row, query.fields) : {},
      }));
    },

    async countQueueAttempts(raw, queueName, messageId, where) {
      const db = nataliaDb(ctx);
      const res = await run(
        ctx.readFor(raw),
        db
          .selectFrom(queueAttemptRows(db, queueName).as("r"))
          .select((eb) =>
            eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"),
          )
          .where("r.message_id", "=", messageId)
          .where(compilePredicate(where, QUEUE_ATTEMPT_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },
  };
}
