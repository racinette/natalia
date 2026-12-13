import { sql, type InferResult, type Kysely } from "kysely";
import type {
  DeadLetterId,
  DeadLetterReason,
  DeadLetterRow,
  QueueHandlerAttempt,
} from "natalia";
import type { StorageBackend } from "natalia/driver";
import { LEASE_EXPIRED_FAILURE } from "natalia/driver";
import {
  decodeJsonbValue,
  pickProjected,
  toDate,
  toDateOrNull,
} from "./codec";
import type { BackendContext } from "./context";
import { jsonb, notify, now, run, secondsFromNow, timestamptz } from "./kysely";
import {
  compilePredicate,
  compileSort,
  type TableColumnMap,
} from "./predicate-compiler";
import { queueDb, type QueueTables } from "./schema";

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
  attemptNumber: {
    kind: "scalar",
    column: "r.attempt_number",
    scalarType: "int",
  },
  deadLetter: {
    kind: "scalar",
    column: "r.dead_letter",
    scalarType: "boolean",
  },
  code: { kind: "scalar", column: "r.code", scalarType: "text" },
  message: { kind: "scalar", column: "r.message", scalarType: "text" },
  type: { kind: "scalar", column: "r.error_type", scalarType: "text" },
  details: { kind: "jsonb", column: "r.details" },
};

/** The dead letters of a queue, each carrying the queue's name. */
function deadLetterRows(db: Kysely<QueueTables>, queueName: string) {
  return db
    .selectFrom("dead_letters")
    .select((eb) => [
      "id",
      eb.cast<string>(eb.val(queueName), "text").as("queue_name"),
      "payload",
      eb("payload", "is", null).as("payload_is_null"),
      "reason",
      "priority",
      "attempt_count",
      "dead_lettered_at",
      "created_at",
    ]);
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
    deadLetteredAt: toDate(row.dead_lettered_at),
    createdAt: toDate(row.created_at),
  };
  return pickProjected(full, fields);
}

const QUEUE_ATTEMPT_ROW = [
  "message_id",
  "attempt_number",
  "dead_letter",
  "code",
  "message",
  "error_type",
  "details",
] as const;

/** Every recorded attempt of a queue, for pending and finished messages alike. */
function queueAttemptRows(db: Kysely<QueueTables>) {
  return db
    .selectFrom("attempts_live")
    .select(QUEUE_ATTEMPT_ROW)
    .select((eb) => eb("details", "is", null).as("details_is_null"))
    .unionAll(
      db
        .selectFrom("attempts_archive")
        .select(QUEUE_ATTEMPT_ROW)
        .select((eb) => eb("details", "is", null).as("details_is_null")),
    );
}

function mapQueueAttemptRow(
  row: InferResult<ReturnType<typeof queueAttemptRows>>[number],
  fields?: Fields,
): Partial<QueueHandlerAttempt> {
  const full =
    row.code === null
      ? {
          attemptNumber: Number(row.attempt_number),
          deadLetter: Boolean(row.dead_letter),
          code: null,
          message: row.message,
          type: row.error_type,
          details: { status: "unspecified" as const },
        }
      : {
          attemptNumber: Number(row.attempt_number),
          deadLetter: Boolean(row.dead_letter),
          code: row.code,
          message: row.message ?? "",
          details: decodeJsonbValue(row.details, Boolean(row.details_is_null)),
        };
  // The shape of `details` depends on the queue's declared errors.
  return pickProjected(full as QueueHandlerAttempt, fields);
}

type QueueMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "expireOverdueQueueMessages"
  | "claimEligibleQueueMessages"
  | "completeQueueMessageAttempt"
  | "recordQueueAttemptFailure"
  | "renewQueueClaim"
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
    /** Move unleased messages past their TTL to the dead letters; returns how many. */
    async expireOverdueQueueMessages(queueName) {
      const query = queueDb(ctx, queueName)
        .with("expired", (db) =>
          db
            .deleteFrom("live")
            .where("expires_at", "is not", null)
            .where("expires_at", "<=", now)
            .where((eb) =>
              eb.or([
                eb("lease_expires_at", "is", null),
                eb("lease_expires_at", "<=", now),
              ]),
            )
            .returningAll(),
        )
        .with("inserted", (db) =>
          db
            .insertInto("dead_letters")
            .columns([
              "id",
              "payload",
              "reason",
              "priority",
              "attempt_count",
              "original_window_secs",
              "dead_lettered_at",
              "created_at",
            ])
            .expression((eb) =>
              eb
                .selectFrom("expired")
                .select([
                  "id",
                  "payload",
                  eb.val("ttl_expired").as("reason"),
                  "priority",
                  "attempt_count",
                  "original_window_secs",
                  now.as("dead_lettered_at"),
                  "created_at",
                ]),
            )
            .onConflict((oc) => oc.column("id").doNothing())
            .returning("id"),
        )
        .selectFrom("inserted")
        .select((eb) => eb.fn.countAll().as("count"));

      const res = await ctx.transport.transaction((_raw, tx) => run(tx, query));
      return Number(res.rows[0]?.count ?? 0);
    },

    /**
     * Lease up to `limit` deliverable messages to `workerId`, highest priority
     * first, and record the start of an attempt for each before it is handled.
     */
    async claimEligibleQueueMessages(queueName, workerId, leaseSeconds, limit) {
      if (limit <= 0) return [];
      const db = queueDb(ctx, queueName);

      const claim = db
        .with("candidates", (qb) =>
          qb
            .selectFrom("live")
            .select("id")
            .where("eligible_at", "<=", now)
            .where((eb) =>
              eb.or([eb("expires_at", "is", null), eb("expires_at", ">", now)]),
            )
            .where((eb) =>
              eb.or([
                eb("lease_expires_at", "is", null),
                eb("lease_expires_at", "<=", now),
              ]),
            )
            .orderBy("priority", "desc")
            .orderBy("eligible_at", "asc")
            .orderBy("id", "asc")
            .limit(limit)
            .forUpdate()
            .skipLocked(),
        )
        .updateTable("live as m")
        .from("candidates")
        .set((eb) => ({
          attempt_count: eb("m.attempt_count", "+", 1),
          cycle_attempts: eb("m.cycle_attempts", "+", 1),
          lease_owner: workerId,
          lease_expires_at: secondsFromNow(leaseSeconds),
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

        // An attempt still open on a claimed row was abandoned: its lease ran out.
        await run(
          tx,
          db
            .updateTable("attempts_live")
            .set({
              code: LEASE_EXPIRED_FAILURE.code,
              message: LEASE_EXPIRED_FAILURE.message,
              error_type: LEASE_EXPIRED_FAILURE.errorType,
              details: jsonb(LEASE_EXPIRED_FAILURE.details),
              failed_at: now,
            })
            .where("message_id", "in", claimed.rows.map((row) => row.id))
            .where("failed_at", "is", null),
        );

        await run(
          tx,
          db.insertInto("attempts_live").values(
            claimed.rows.map((row) => ({
              message_id: row.id,
              attempt_number: Number(row.attempt_count),
              dead_letter: false,
              started_at: now,
            })),
          ),
        );

        return claimed.rows.map((row) => ({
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

    /**
     * Archive a message whose handler succeeded on `attemptNumber`, together
     * with its earlier failed attempts. Returns `false` if the message is no
     * longer on that attempt.
     */
    async renewQueueClaim(queueName, messageId, attemptNumber, leaseSeconds) {
      const renewed = await run(
        ctx.transport,
        queueDb(ctx, queueName)
          .updateTable("live")
          .set({ lease_expires_at: secondsFromNow(leaseSeconds) })
          .where("id", "=", messageId)
          .where("attempt_count", "=", attemptNumber)
          .where("lease_owner", "is not", null),
      );
      return renewed.rowCount > 0;
    },

    async completeQueueMessageAttempt(queueName, messageId, attemptNumber) {
      const db = queueDb(ctx, queueName);
      const finishedAt = new Date();

      const archiveMessage = db
        .with("deleted", (qb) =>
          qb
            .deleteFrom("live")
            .where("id", "=", messageId)
            .where("attempt_count", "=", attemptNumber)
            .returningAll(),
        )
        .insertInto("archive")
        .columns([
          "finished_at",
          "id",
          "payload",
          "priority",
          "attempt_count",
          "created_at",
        ])
        .expression((eb) =>
          eb
            .selectFrom("deleted")
            .select([
              timestamptz(finishedAt).as("finished_at"),
              "id",
              "payload",
              "priority",
              "attempt_count",
              "created_at",
            ]),
        )
        .returning("id");

      // The successful attempt carries no failure and is not kept.
      const dropSuccessfulAttempt = db
        .deleteFrom("attempts_live")
        .where("message_id", "=", messageId)
        .where("attempt_number", "=", attemptNumber)
        .where("failed_at", "is", null);

      const archiveFailedAttempts = db
        .with("moved", (qb) =>
          qb
            .deleteFrom("attempts_live")
            .where("message_id", "=", messageId)
            .returningAll(),
        )
        .insertInto("attempts_archive")
        .columns([
          "finished_at",
          "message_id",
          "attempt_number",
          "dead_letter",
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
              timestamptz(finishedAt).as("finished_at"),
              "message_id",
              "attempt_number",
              "dead_letter",
              "code",
              "message",
              "error_type",
              "details",
              "started_at",
              "failed_at",
            ]),
        );

      return ctx.transport.transaction(async (_raw, tx) => {
        const moved = await run(tx, archiveMessage);
        if (moved.rowCount === 0) return false;
        await run(tx, dropSuccessfulAttempt);
        await run(tx, archiveFailedAttempts);
        return true;
      });
    },

    /**
     * Record a failed attempt, then either dead-letter the message or release
     * it for redelivery at `nextEligibleAt`. Returns `false` if the message is
     * no longer on that attempt.
     */
    async recordQueueAttemptFailure(input) {
      const db = queueDb(ctx, input.queueName);

      const markAttemptFailed = db
        .updateTable("attempts_live")
        .set({
          dead_letter: input.deadLetter,
          code: input.code,
          message: input.message,
          error_type: input.errorType,
          details: jsonb(input.details),
          failed_at: now,
        })
        .where("message_id", "=", input.messageId)
        .where("attempt_number", "=", input.attemptNumber);

      const settleMessage = input.deadLetter
        ? db
            .with("deleted", (qb) =>
              qb
                .deleteFrom("live")
                .where("id", "=", input.messageId)
                .where("attempt_count", "=", input.attemptNumber)
                .returningAll(),
            )
            .insertInto("dead_letters")
            .columns([
              "id",
              "payload",
              "reason",
              "priority",
              "attempt_count",
              "original_window_secs",
              "dead_lettered_at",
              "created_at",
            ])
            .expression((eb) =>
              eb
                .selectFrom("deleted")
                .select([
                  "id",
                  "payload",
                  eb
                    .cast<string>(
                      eb.val(input.deadLetterReason ?? "max_attempts"),
                      "text",
                    )
                    .as("reason"),
                  "priority",
                  "attempt_count",
                  "original_window_secs",
                  now.as("dead_lettered_at"),
                  "created_at",
                ]),
            )
            .onConflict((oc) => oc.column("id").doNothing())
            .returning("id")
        : db
            .updateTable("live")
            .set({
              lease_owner: null,
              lease_expires_at: null,
              eligible_at: input.nextEligibleAt
                ? timestamptz(input.nextEligibleAt)
                : now,
            })
            .where("id", "=", input.messageId)
            .where("attempt_count", "=", input.attemptNumber)
            .returning("id");

      return ctx.transport.transaction(async (_raw, tx) => {
        await run(tx, markAttemptFailed);
        const settled = await run(tx, settleMessage);
        if (settled.rowCount === 0) return false;
        // Eligible at once: tell the workers rather than leave it to a poll.
        if (!input.deadLetter && input.nextEligibleAt === null) {
          await notify(tx, ctx.channels.queue(input.queueName), input.messageId);
        }
        return true;
      });
    },

    /**
     * Put a dead letter back on the queue for immediate delivery. Its TTL is
     * the one in `spec` when given, otherwise the window it was enqueued with.
     * 
     */
    async retryDeadLetter(raw, queueName, deadLetterId, spec) {
      const exec = ctx.execFor(raw);
      const ttlSeconds = spec?.ttlSeconds ?? null;
      const expiresAt = spec?.expiresAt ?? null;

      const query = queueDb(ctx, queueName)
        .with("deleted", (qb) =>
          qb.deleteFrom("dead_letters").where("id", "=", deadLetterId).returningAll(),
        )
        .insertInto("live")
        .columns([
          "id",
          "payload",
          "priority",
          "attempt_count",
          "cycle_attempts",
          "eligible_at",
          "expires_at",
          "original_window_secs",
          "created_at",
        ])
        .expression((eb) => {
          const base = eb.selectFrom("deleted as d");
          const common = [
            "d.id",
            "d.payload",
            "d.priority",
            "d.attempt_count",
            eb.val(0).as("cycle_attempts"),
            now.as("eligible_at"),
          ] as const;

          if (!spec?.ttlSpecified) {
            // Restart the window the message was originally enqueued with.
            return base.select([
              ...common,
              sql<Date | null>`now() + make_interval(secs => d.original_window_secs)`.as(
                "expires_at",
              ),
              "d.original_window_secs",
              "d.created_at",
            ]);
          }
          if (expiresAt !== null) {
            return base.select([
              ...common,
              timestamptz(expiresAt).as("expires_at"),
              sql<number>`greatest(0, extract(epoch from (${timestamptz(expiresAt)} - now())))`.as(
                "original_window_secs",
              ),
              "d.created_at",
            ]);
          }
          if (ttlSeconds !== null) {
            return base.select([
              ...common,
              secondsFromNow(ttlSeconds).as("expires_at"),
              sql<number>`${ttlSeconds}::double precision`.as("original_window_secs"),
              "d.created_at",
            ]);
          }
          return base.select([
            ...common,
            sql<Date | null>`null::timestamptz`.as("expires_at"),
            sql<number | null>`null::double precision`.as("original_window_secs"),
            "d.created_at",
          ]);
        })
        .returning("id");

      const moved = await run(exec, query);
      if (moved.rowCount === 0) return { status: "not_found" };
      await notify(exec, ctx.channels.queue(queueName), deadLetterId);
      return { status: "retried" };
    },

    /** Delete a dead letter and its attempts. */
    async purgeDeadLetter(raw, queueName, deadLetterId) {
      const exec = ctx.execFor(raw);
      const db = queueDb(ctx, queueName);
      const deleted = await run(
        exec,
        db.deleteFrom("dead_letters").where("id", "=", deadLetterId).returning("id"),
      );
      if (deleted.rowCount === 0) return { status: "not_found" };
      await run(
        exec,
        db.deleteFrom("attempts_live").where("message_id", "=", deadLetterId),
      );
      return { status: "purged" };
    },

    subscribeQueueNotify(queueName, callback) {
      return ctx.transport.listen(ctx.channels.queue(queueName), callback);
    },

    async fetchDeadLetterRow(raw, queueName, deadLetterId, fields) {
      const res = await run(
        ctx.execFor(raw),
        deadLetterRows(queueDb(ctx, queueName), queueName)
          .where("id", "=", deadLetterId)
          .limit(1),
      );
      return res.rows[0] ? mapDeadLetterRow(res.rows[0], fields) : undefined;
    },

    /** Dead letters matching `query`, most recently dead-lettered first by default. */
    async findDeadLetters(raw, queueName, query) {
      const db = queueDb(ctx, queueName);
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

      const res = await run(ctx.execFor(raw), select);
      return res.rows.map((row) => ({
        id: row.id,
        row: query.fields ? mapDeadLetterRow(row, query.fields) : {},
      }));
    },

    async countDeadLetters(raw, queueName, where) {
      const db = queueDb(ctx, queueName);
      const res = await run(
        ctx.execFor(raw),
        db
          .selectFrom(deadLetterRows(db, queueName).as("r"))
          .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"))
          .where(compilePredicate(where, DEAD_LETTER_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },

    async fetchQueueAttemptRow(raw, queueName, messageId, attemptNumber, fields) {
      const db = queueDb(ctx, queueName);
      const res = await run(
        ctx.execFor(raw),
        db
          .selectFrom(queueAttemptRows(db).as("r"))
          .selectAll("r")
          .where("r.message_id", "=", messageId)
          .where("r.attempt_number", "=", attemptNumber)
          .limit(1),
      );
      return res.rows[0] ? mapQueueAttemptRow(res.rows[0], fields) : undefined;
    },

    /** Attempts of one message matching `query`, oldest first by default. */
    async findQueueAttempts(raw, queueName, messageId, query) {
      const db = queueDb(ctx, queueName);
      const order = compileSort(query.sort, QUEUE_ATTEMPT_COLUMNS);
      let select = db
        .selectFrom(queueAttemptRows(db).as("r"))
        .selectAll("r")
        .where("r.message_id", "=", messageId)
        .where(compilePredicate(query.where, QUEUE_ATTEMPT_COLUMNS));
      select =
        order.length > 0
          ? order.reduce((qb, item) => qb.orderBy(item), select)
          : select.orderBy("r.attempt_number", "asc");
      if (typeof query.limit === "number") select = select.limit(query.limit);

      const res = await run(ctx.execFor(raw), select);
      return res.rows.map((row) => ({
        id: Number(row.attempt_number),
        row: query.fields ? mapQueueAttemptRow(row, query.fields) : {},
      }));
    },

    async countQueueAttempts(raw, queueName, messageId, where) {
      const db = queueDb(ctx, queueName);
      const res = await run(
        ctx.execFor(raw),
        db
          .selectFrom(queueAttemptRows(db).as("r"))
          .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"))
          .where("r.message_id", "=", messageId)
          .where(compilePredicate(where, QUEUE_ATTEMPT_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },
  };
}
