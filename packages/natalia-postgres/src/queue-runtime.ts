import { sql, type ColumnType, type Kysely } from "kysely";
import type {
  ClaimedQueueTask,
  DeadLetterRetrySpec,
  QueueAttemptFailureInput,
} from "natalia/driver";
import { decodeJsonbValue, encodeJsonbParam, toDate, toDateOrNull } from "./codec";
import { queryBuilder, run } from "./kysely";
import type { SqlExecutor, SqlTransport } from "./sql-transport";
import type { TableNaming } from "./table-names";

/** JSONB column: read as a parsed value, written as JSON text. */
type Jsonb = ColumnType<unknown, string | null, string | null>;

interface QueueMessageColumns {
  id: string;
  payload: Jsonb;
  priority: number;
  attempt_count: number;
  created_at: Date;
}

interface QueueAttemptColumns {
  message_id: string;
  attempt_number: number;
  dead_letter: boolean;
  code: string | null;
  message: string | null;
  error_type: string | null;
  details: Jsonb;
  started_at: Date;
  failed_at: Date | null;
}

/** Tables of one queue definition, by the names queries refer to them. */
interface QueueTables {
  live: QueueMessageColumns & {
    cycle_attempts: number;
    lease_owner: string | null;
    lease_expires_at: Date | null;
    eligible_at: Date;
    expires_at: Date | null;
    original_window_secs: number | null;
  };
  archive: QueueMessageColumns & { finished_at: Date };
  dead_letters: QueueMessageColumns & {
    reason: string;
    original_window_secs: number | null;
    dead_lettered_at: Date;
  };
  attempts_live: QueueAttemptColumns;
  attempts_archive: QueueAttemptColumns & { finished_at: Date };
}

const now = sql<Date>`now()`;
const secondsFromNow = (seconds: number) =>
  sql<Date>`now() + make_interval(secs => ${seconds}::double precision)`;

/** Message delivery and dead-letter handling for queue workers and operators. */
export class QueueRuntime<TRaw> {
  constructor(
    private readonly transport: SqlTransport<TRaw>,
    private readonly schemaName: string,
    private readonly naming: TableNaming,
  ) {}

  private db(queueName: string): Kysely<QueueTables> {
    const t = this.naming.queueTableNames(queueName);
    return queryBuilder<QueueTables>(this.schemaName, {
      live: t.live,
      archive: t.archive,
      dead_letters: t.deadLetters,
      attempts_live: t.attemptsLive,
      attempts_archive: t.attemptsArchive,
    });
  }

  /** Move unleased messages past their TTL to the dead letters; returns how many. */
  async expireOverdueMessages(queueName: string): Promise<number> {
    const query = this.db(queueName)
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

    const res = await this.transport.transaction((_raw, tx) => run(tx, query));
    return Number(res.rows[0]?.count ?? 0);
  }

  /**
   * Lease up to `limit` deliverable messages to `workerId`, highest priority
   * first, and record the start of an attempt for each before it is handled.
   */
  async claimEligibleMessages(
    queueName: string,
    workerId: string,
    leaseSeconds: number,
    limit: number,
  ): Promise<readonly ClaimedQueueTask[]> {
    if (limit <= 0) return [];
    const db = this.db(queueName);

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

    return this.transport.transaction(async (_raw, tx) => {
      const claimed = await run(tx, claim);
      if (claimed.rows.length === 0) return [];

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
  }

  /**
   * Archive a message whose handler succeeded on `attemptNumber`, together
   * with its earlier failed attempts. Returns `false` if the message is no
   * longer on that attempt.
   */
  async completeMessageAttempt(
    queueName: string,
    messageId: string,
    attemptNumber: number,
  ): Promise<boolean> {
    const db = this.db(queueName);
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
            eb.cast<Date>(eb.val(finishedAt), "timestamptz").as("finished_at"),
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
            eb.cast<Date>(eb.val(finishedAt), "timestamptz").as("finished_at"),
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

    return this.transport.transaction(async (_raw, tx) => {
      const moved = await run(tx, archiveMessage);
      if (moved.rowCount === 0) return false;
      await run(tx, dropSuccessfulAttempt);
      await run(tx, archiveFailedAttempts);
      return true;
    });
  }

  /**
   * Record a failed attempt, then either dead-letter the message or release
   * it for redelivery at `nextEligibleAt`. Returns `false` if the message is
   * no longer on that attempt.
   */
  async recordAttemptFailure(input: QueueAttemptFailureInput): Promise<boolean> {
    const db = this.db(input.queueName);

    const markAttemptFailed = db
      .updateTable("attempts_live")
      .set({
        dead_letter: input.deadLetter,
        code: input.code,
        message: input.message,
        error_type: input.errorType,
        details: sql<string | null>`${encodeJsonbParam(input.details)}::jsonb`,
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
            eligible_at: input.nextEligibleAt ?? new Date(),
          })
          .where("id", "=", input.messageId)
          .where("attempt_count", "=", input.attemptNumber)
          .returning("id");

    return this.transport.transaction(async (_raw, tx) => {
      await run(tx, markAttemptFailed);
      const settled = await run(tx, settleMessage);
      return settled.rowCount > 0;
    });
  }

  /**
   * Put a dead letter back on the queue for immediate delivery. Its TTL is
   * the one in `spec` when given, otherwise the window it was enqueued with.
   * Returns `false` if the dead letter does not exist.
   */
  async retryDeadLetter(
    exec: SqlExecutor,
    queueName: string,
    deadLetterId: string,
    spec?: DeadLetterRetrySpec,
  ): Promise<boolean> {
    const ttlSeconds = spec?.ttlSeconds ?? null;
    const expiresAt = spec?.expiresAt ?? null;

    const query = this.db(queueName)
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
            sql<Date>`${expiresAt}::timestamptz`.as("expires_at"),
            sql<number>`greatest(0, extract(epoch from (${expiresAt}::timestamptz - now())))`.as(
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
    return moved.rowCount > 0;
  }

  /** Delete a dead letter and its attempts. Returns `false` if it does not exist. */
  async purgeDeadLetter(
    exec: SqlExecutor,
    queueName: string,
    deadLetterId: string,
  ): Promise<boolean> {
    const db = this.db(queueName);
    const deleted = await run(
      exec,
      db.deleteFrom("dead_letters").where("id", "=", deadLetterId).returning("id"),
    );
    if (deleted.rowCount === 0) return false;
    await run(
      exec,
      db.deleteFrom("attempts_live").where("message_id", "=", deadLetterId),
    );
    return true;
  }
}
