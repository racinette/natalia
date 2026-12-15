import {
  sql,
  type ExpressionBuilder,
  type InferResult,
  type Kysely,
  type RawBuilder,
} from "kysely";
import type {
  AttemptInterruption,
  JsonInput,
  TopicConsumerAttempt,
  TopicConsumerRow,
  TopicConsumerStatus,
  WorkflowErrorEnvelope,
} from "natalia";
import {
  RETRY_LIMIT_ERROR,
  deriveStableInt32,
  type AttemptEnding,
  type StorageBackend,
  type TopicConsumerState,
  type TopicFetchedRecord,
} from "natalia/driver";
import { decodeJsonbValue, pickProjected, toDate, toDateOrNull } from "./codec";
import type { BackendContext } from "./context";
import { jsonb, notify, now, run } from "./kysely";
import {
  compilePredicate,
  compileSort,
  type TableColumnMap,
} from "./predicate-compiler";
import { topicDb, type TopicTables } from "./schema";
import type { SqlExecutor } from "./sql-transport";

type Fields = Readonly<Record<string, true | undefined>>;

const TOPIC_RECORD_COLUMNS: TableColumnMap = {
  record: { kind: "jsonb", column: "r.record" },
  metadata: { kind: "jsonb", column: "r.metadata" },
};

const TOPIC_CONSUMER_COLUMNS: TableColumnMap = {
  topicName: { kind: "scalar", column: "r.topic_name", scalarType: "text" },
  name: { kind: "scalar", column: "r.name", scalarType: "text" },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  lastId: { kind: "scalar", column: "r.last_id", scalarType: "bigint" },
  lastError: { kind: "jsonb", column: "r.last_error", unset: "null" },
  updatedAt: {
    kind: "scalar",
    column: "r.updated_at",
    scalarType: "timestamptz",
  },
};

const TOPIC_ATTEMPT_COLUMNS: TableColumnMap = {
  attemptNumber: {
    kind: "scalar",
    column: "r.attempt_number",
    scalarType: "int",
  },
  status: { kind: "scalar", column: "r.status", scalarType: "text" },
  startedAt: {
    kind: "scalar",
    column: "r.started_at",
    scalarType: "timestamptz",
  },
  endedAt: {
    kind: "scalar",
    column: "r.ended_at",
    scalarType: "timestamptz",
  },
  error: { kind: "jsonb", column: "r.error", unset: "null" },
  interruption: { kind: "scalar", column: "r.interruption", scalarType: "text" },
};

/** The error of a failed topic attempt as one JSONB value, for predicates. */
const TOPIC_ATTEMPT_ERROR_JSONB = sql<unknown>`CASE WHEN status = 'failed' THEN jsonb_build_object('type', error_type, 'message', error_message, 'details', error_details) END`;

/** Any way a stored topic attempt ends. */
type TopicAttemptEnding =
  | AttemptEnding
  | { readonly status: "succeeded" }
  | { readonly status: "interrupted"; readonly interruption: AttemptInterruption };

/** The columns a topic attempt's ending sets. */
function topicAttemptEndingColumns(ending: TopicAttemptEnding) {
  return {
    status: ending.status,
    ended_at: now,
    ...(ending.status === "failed"
      ? {
          error_type: ending.errorType,
          error_message: ending.message,
          error_details: jsonb(ending.details),
        }
      : {}),
    interruption: ending.status === "interrupted" ? ending.interruption : null,
  };
}

type TopicDb = Kysely<TopicTables>;

function xid8(value: string): RawBuilder<string> {
  return sql<string>`${value}::xid8`;
}

/** A place in a topic's record order, which is by `(xid, id)`. */
function position(
  xid: string,
  id: number,
): RawBuilder<[string, string | number | bigint]> {
  return sql`(${xid}::xid8, ${id}::bigint)`;
}

// -----------------------------------------------------------------------------
// Operator reads
// -----------------------------------------------------------------------------

/** The consumers of a topic, each carrying the topic's name. */
function consumerRows(db: TopicDb, topicName: string) {
  return db
    .selectFrom("consumers")
    .select((eb) => [
      eb.cast<string>(eb.val(topicName), "text").as("topic_name"),
      "name",
      "status",
      "last_id",
      "last_error",
      "updated_at",
    ]);
}

function mapTopicConsumerRow(
  row: InferResult<ReturnType<typeof consumerRows>>[number],
  fields?: Fields,
): Partial<TopicConsumerRow> {
  const full: TopicConsumerRow = {
    topicName: row.topic_name,
    name: row.name,
    status: row.status as TopicConsumerStatus,
    lastId: Number(row.last_id),
    lastError: (row.last_error as WorkflowErrorEnvelope | null) ?? null,
    updatedAt: toDate(row.updated_at),
  };
  return pickProjected(full, fields);
}

/** The attempts recorded for one consumer. */
function attemptRows(db: TopicDb, consumerName: string) {
  return db
    .selectFrom("attempts")
    .select((eb) => [
      "id",
      "attempt_number",
      "status",
      "started_at",
      "ended_at",
      "error_message",
      "error_type",
      "error_details",
      eb("error_details", "is", null).as("details_is_null"),
      "interruption",
      TOPIC_ATTEMPT_ERROR_JSONB.as("error"),
    ])
    .where("consumer_name", "=", consumerName);
}

function mapTopicAttemptRow(
  row: InferResult<ReturnType<typeof attemptRows>>[number],
  fields?: Fields,
): Partial<TopicConsumerAttempt> {
  const status = row.status as TopicConsumerAttempt["status"];
  const full: TopicConsumerAttempt = {
    attemptNumber: Number(row.attempt_number),
    status,
    startedAt: toDate(row.started_at),
    endedAt: toDateOrNull(row.ended_at),
    error:
      status === "failed"
        ? {
            type: row.error_type,
            message: row.error_message,
            details: decodeJsonbValue(
              row.error_details,
              Boolean(row.details_is_null),
            ) as JsonInput | undefined,
          }
        : null,
    interruption: row.interruption as AttemptInterruption | null,
  };
  return pickProjected(full, fields);
}

/** End a consumer's latest attempt, if it is still running. */
function endLatestAttempt(
  db: TopicDb,
  consumerName: string,
  ending: TopicAttemptEnding,
  attemptNumber?: number,
) {
  let latest = db
    .selectFrom("consumers")
    .select("attempt_id")
    .where("name", "=", consumerName);
  if (attemptNumber !== undefined) {
    latest = latest.where("attempt_number", "=", attemptNumber);
  }
  return db
    .updateTable("attempts")
    .set(topicAttemptEndingColumns(ending))
    .where("id", "=", (eb) => eb.selectFrom(latest.as("l")).select("l.attempt_id"))
    .where("status", "=", "running");
}

// -----------------------------------------------------------------------------
// Consumer cursor
// -----------------------------------------------------------------------------

function consumerStateColumns(eb: ExpressionBuilder<TopicTables, "consumers">) {
  return [
    "name",
    "lock_id",
    "status",
    eb.cast<string>("last_xid", "text").as("last_xid"),
    "last_id",
    "updated_at",
  ] as const;
}

function toConsumerState(row: {
  name: string;
  lock_id: number;
  status: string;
  last_xid: string;
  last_id: string | number | bigint;
  updated_at: Date;
}): TopicConsumerState {
  return {
    name: row.name,
    lockId: Number(row.lock_id),
    status: row.status as TopicConsumerStatus,
    lastXid: row.last_xid,
    lastId: Number(row.last_id),
    updatedAt: toDate(row.updated_at),
  };
}

/**
 * The oldest record of a topic, and whether the position just before it lies
 * after `(xid, id)` — that is, whether a cursor there has a gap ahead of it.
 * The text form of `xid` is selected under another name so that ORDER BY
 * sorts by the column, numerically, and not by its text.
 */
function oldestRecord(db: TopicDb, xid: string, id: number) {
  return db
    .selectFrom("records")
    .select((eb) => [
      eb.cast<string>("xid", "text").as("xid_text"),
      "id",
      eb(
        eb.tuple(
          eb.ref("xid"),
          sql<string | number | bigint>`greatest(0, ${eb.ref("id")} - 1)`,
        ),
        ">",
        position(xid, id),
      ).as("starts_after"),
    ])
    .orderBy("xid", "asc")
    .orderBy("id", "asc")
    .limit(1);
}

/** Column changes that move a consumer's cursor to `(xid, id)` and clear its halt. */
function resumeAt(xid: string, id: number) {
  return {
    last_xid: xid8(xid),
    last_id: id,
    last_error: null,
    halted_to_xid: null,
    halted_to_id: null,
    updated_at: now,
  };
}

/** Stop a consumer with `error`; an operator skip later resumes it at `(toXid, toId)`. */
function haltConsumer(
  db: TopicDb,
  consumerName: string,
  status: "halted" | "offset_expired",
  error: WorkflowErrorEnvelope,
  toXid: string,
  toId: number,
) {
  return db
    .updateTable("consumers")
    .set({
      status,
      last_error: jsonb(error),
      halted_to_xid: xid8(toXid),
      halted_to_id: toId,
      updated_at: now,
    })
    .where("name", "=", consumerName);
}

type TopicMethods<TRaw> = Pick<
  StorageBackend<TRaw>,
  | "fetchTopicConsumerRow"
  | "findTopicConsumers"
  | "countTopicConsumers"
  | "fetchTopicAttemptRow"
  | "findTopicAttempts"
  | "countTopicAttempts"
  | "ensureTopicConsumer"
  | "tryAcquireTopicConsumerLock"
  | "fetchTopicConsumerState"
  | "checkAndHandleTopicOffsetExpiry"
  | "fetchNextTopicRecords"
  | "commitTopicConsumerCursor"
  | "endTopicConsumerAttempt"
  | "startTopicConsumerAttempt"
  | "skipTopicConsumer"
  | "deleteTopicConsumer"
  | "applyTopicConsumerInbox"
  | "settleTopicConsumerInbox"
  | "subscribeTopicNotify"
>;

/** Record delivery to topic consumers, and the operator's view of them. */
// -----------------------------------------------------------------------------
// Consumer inbox
//
// The worker holding a consumer's advisory lock is the only one that changes
// it. An outsider's skip or delete of a held consumer waits in the inbox until
// the holder applies it, between batches; one nobody holds is applied by the
// outsider, after anything a lost holder left behind.
// -----------------------------------------------------------------------------

/** What an outsider left for the worker holding a consumer. */
type ConsumerSignal = "skip" | "delete";

/** Lock consumer `consumerName`'s row, waiting for any transaction that has it. */
async function lockConsumer(
  exec: SqlExecutor,
  db: Kysely<TopicTables>,
  consumerName: string,
) {
  const res = await run(
    exec,
    db.selectFrom("consumers").select("lock_id").where("name", "=", consumerName).forUpdate(),
  );
  return res.rows[0];
}

/**
 * Whether a worker holds the consumer lock `lockId`. When none does, the
 * lock is taken for the rest of the transaction, so none can start holding
 * it before the caller's changes commit. The lock table is read first: on a
 * single shared connection (PGlite) taking a lock the session already holds
 * succeeds.
 */
async function consumerHeld(exec: SqlExecutor, lockId: number): Promise<boolean> {
  const res = await exec.query<{ held: boolean }>(
    `SELECT CASE
       WHEN EXISTS (
         SELECT 1 FROM pg_locks
         WHERE locktype = 'advisory' AND granted
           AND classid = 2 AND objid = $1::int4::oid AND objsubid = 2
       ) THEN TRUE
       ELSE NOT pg_try_advisory_xact_lock(2, $1::int4)
     END AS held`,
    [lockId],
  );
  return res.rows[0]?.held === true;
}

/**
 * Leave `signal` for the worker holding `consumerName`, unless one of its
 * kind already waits, and tell it.
 */
async function queueConsumerSignal<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  topicName: string,
  consumerName: string,
  signal: ConsumerSignal,
): Promise<void> {
  const db = topicDb(ctx, topicName);
  await run(
    exec,
    db
      .insertInto("inbox")
      .columns(["consumer_name", "kind"])
      .expression(
        db
          .selectNoFrom((eb) => [eb.val(consumerName).as("consumer_name"), eb.val(signal).as("kind")])
          .where(({ not, exists, selectFrom }) =>
            not(
              exists(
                selectFrom("inbox")
                  .select("seq")
                  .where("consumer_name", "=", consumerName)
                  .where("kind", "=", signal),
              ),
            ),
          ),
      ),
  );
  await notify(exec, ctx.channels.topic(topicName), `inbox:${consumerName}`);
}

/** Empty the inbox of `consumerName`, returning its signals in arrival order. */
async function takeConsumerSignals(
  exec: SqlExecutor,
  db: Kysely<TopicTables>,
  consumerName: string,
): Promise<ConsumerSignal[]> {
  const taken = await run(
    exec,
    db.deleteFrom("inbox").where("consumer_name", "=", consumerName).returning(["seq", "kind"]),
  );
  return [...taken.rows]
    .sort((a, b) => Number(a.seq) - Number(b.seq))
    .map((row) => row.kind as ConsumerSignal);
}

/**
 * Apply `signals` to consumer `consumerName`, locked by the caller, in order.
 * Returns whether the consumer still exists.
 */
async function applyConsumerSignals<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  topicName: string,
  consumerName: string,
  signals: readonly ConsumerSignal[],
): Promise<boolean> {
  const db = topicDb(ctx, topicName);
  for (const signal of signals) {
    if (signal === "delete") {
      const deleted = await run(
        exec,
        db.deleteFrom("consumers").where("name", "=", consumerName).returning("name"),
      );
      if (deleted.rowCount === 0) return false;
      await run(exec, db.deleteFrom("attempts").where("consumer_name", "=", consumerName));
      await notify(exec, ctx.channels.topic(topicName), `deleted:${consumerName}`);
      return false;
    }
    if (!(await skipConsumer(ctx, exec, topicName, consumerName))) return false;
  }
  return true;
}

/**
 * Reactivate a consumer past whatever stopped it: the batch it halted on,
 * the purged gap of an expired offset, or otherwise its next record. Returns
 * whether the consumer exists.
 */
async function skipConsumer<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  topicName: string,
  consumerName: string,
): Promise<boolean> {
  const db = topicDb(ctx, topicName);
  const consumers = await run(
    exec,
    db
      .selectFrom("consumers")
      .select((eb) => [
        "status",
        eb.cast<string>("last_xid", "text").as("last_xid"),
        "last_id",
        eb.cast<string | null>("halted_to_xid", "text").as("halted_to_xid"),
        "halted_to_id",
      ])
      .where("name", "=", consumerName),
  );
  const consumer = consumers.rows[0];
  if (!consumer) return false;

  let nextXid = consumer.last_xid;
  let nextId = Number(consumer.last_id);

  if (consumer.halted_to_xid !== null && consumer.halted_to_id !== null) {
    nextXid = consumer.halted_to_xid;
    nextId = Number(consumer.halted_to_id);
  } else if (consumer.status === "offset_expired") {
    const meta = await run(
      exec,
      db
        .selectFrom("meta")
        .select((eb) => [
          eb.cast<string>("purged_xid", "text").as("purged_xid"),
          "purged_id",
        ])
        .where("singleton", "=", true),
    );
    if (meta.rows[0]) {
      nextXid = meta.rows[0].purged_xid;
      nextId = Number(meta.rows[0].purged_id);
    }
    const oldest = await run(exec, oldestRecord(db, nextXid, nextId));
    if (oldest.rows[0]?.starts_after) {
      nextXid = oldest.rows[0].xid_text;
      nextId = Math.max(0, Number(oldest.rows[0].id) - 1);
    }
  } else {
    const next = await run(
      exec,
      db
        .selectFrom("records")
        .select((eb) => [
          eb.cast<string>("xid", "text").as("xid_text"),
          "id",
        ])
        .where((eb) =>
          eb(eb.refTuple("xid", "id"), ">", position(nextXid, nextId)),
        )
        .orderBy("xid", "asc")
        .orderBy("id", "asc")
        .limit(1),
    );
    if (next.rows[0]) {
      nextXid = next.rows[0].xid_text;
      nextId = Number(next.rows[0].id);
    }
  }

  await run(
    exec,
    db
      .updateTable("consumers")
      .set({ status: "active", ...resumeAt(nextXid, nextId) })
      .where("name", "=", consumerName),
  );
  await notify(exec, ctx.channels.topic(topicName), `skipped:${consumerName}`);

  return true;
}

export function topicMethods<TRaw>(
  ctx: BackendContext<TRaw>,
): TopicMethods<TRaw> {
  return {
    async fetchTopicConsumerRow(raw, topicName, consumerName, fields) {
      const res = await run(
        ctx.execFor(raw),
        consumerRows(topicDb(ctx, topicName), topicName)
          .where("name", "=", consumerName)
          .limit(1),
      );
      return res.rows[0] ? mapTopicConsumerRow(res.rows[0], fields) : undefined;
    },

    /** Consumers matching `query`, by name by default. */
    async findTopicConsumers(raw, topicName, query) {
      const db = topicDb(ctx, topicName);
      const order = compileSort(query.sort, TOPIC_CONSUMER_COLUMNS);
      let select = db
        .selectFrom(consumerRows(db, topicName).as("r"))
        .selectAll("r")
        .where(compilePredicate(query.where, TOPIC_CONSUMER_COLUMNS));
      select =
        order.length > 0
          ? order.reduce((qb, item) => qb.orderBy(item), select)
          : select.orderBy("r.name", "asc");
      if (typeof query.limit === "number") select = select.limit(query.limit);

      const res = await run(ctx.execFor(raw), select);
      return res.rows.map((row) => ({
        name: row.name,
        row: query.fields ? mapTopicConsumerRow(row, query.fields) : {},
      }));
    },

    async countTopicConsumers(raw, topicName, where) {
      const db = topicDb(ctx, topicName);
      const res = await run(
        ctx.execFor(raw),
        db
          .selectFrom(consumerRows(db, topicName).as("r"))
          .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"))
          .where(compilePredicate(where, TOPIC_CONSUMER_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },

    async fetchTopicAttemptRow(raw, topicName, consumerName, attemptId, fields) {
      const res = await run(
        ctx.execFor(raw),
        attemptRows(topicDb(ctx, topicName), consumerName).where("id", "=", attemptId),
      );
      return res.rows[0] ? mapTopicAttemptRow(res.rows[0], fields) : undefined;
    },

    /** Failed attempts of a consumer matching `query`, oldest first by default. */
    async findTopicAttempts(raw, topicName, consumerName, query) {
      const db = topicDb(ctx, topicName);
      const order = compileSort(query.sort, TOPIC_ATTEMPT_COLUMNS);
      let select = db
        .selectFrom(attemptRows(db, consumerName).as("r"))
        .selectAll("r")
        .where(compilePredicate(query.where, TOPIC_ATTEMPT_COLUMNS));
      select =
        order.length > 0
          ? order.reduce((qb, item) => qb.orderBy(item), select)
          : select.orderBy("r.attempt_number", "asc").orderBy("r.id", "asc");
      if (typeof query.limit === "number") select = select.limit(query.limit);

      const res = await run(ctx.execFor(raw), select);
      return res.rows.map((row) => ({
        id: Number(row.id),
        row: query.fields ? mapTopicAttemptRow(row, query.fields) : {},
      }));
    },

    async countTopicAttempts(raw, topicName, consumerName, where) {
      const db = topicDb(ctx, topicName);
      const res = await run(
        ctx.execFor(raw),
        db
          .selectFrom(attemptRows(db, consumerName).as("r"))
          .select((eb) => eb.cast<number>(eb.fn.countAll(), "integer").as("cnt"))
          .where(compilePredicate(where, TOPIC_ATTEMPT_COLUMNS)),
      );
      return Number(res.rows[0]?.cnt ?? 0);
    },

    /** Register a consumer if it is new, and return its current state. */
    async ensureTopicConsumer(topicName, consumerName) {
      const lockId = deriveStableInt32(
        `${ctx.schemaName}:${topicName}:${consumerName}`,
      );
      const res = await run(
        ctx.transport,
        topicDb(ctx, topicName)
          .insertInto("consumers")
          .values({ name: consumerName, lock_id: lockId, updated_at: now })
          // A no-op update, so that RETURNING yields the existing row too.
          .onConflict((oc) =>
            oc
              .column("name")
              .doUpdateSet((eb) => ({ name: eb.ref("excluded.name") })),
          )
          .returning(consumerStateColumns),
      );
      return toConsumerState(res.rows[0]!);
    },

    /** Session advisory lock (namespace 2) that keeps a consumer single-instance. */
    async tryAcquireTopicConsumerLock(topicName, lockId) {
      const release = await ctx.transport.acquireAdvisoryLock(2, lockId);
      if (!release) return null;
      return async () => {
        await release();
        // A standby instance of the consumer can take over now. A holder
        // that dies releases the lock with its connection, unannounced:
        // standbys find that on their fallback wake.
        await notify(ctx.transport, ctx.channels.topic(topicName), "released").catch(
          () => undefined,
        );
      };
    },

    async fetchTopicConsumerState(topicName, consumerName) {
      const res = await run(
        ctx.transport,
        topicDb(ctx, topicName)
          .selectFrom("consumers")
          .select(consumerStateColumns)
          .where("name", "=", consumerName)
          .limit(1),
      );
      return res.rows[0] ? toConsumerState(res.rows[0]) : null;
    },

    /**
     * Detect that records after an active consumer's cursor were purged before
     * it read them, and apply `policy`: move the cursor past the gap, or stop
     * the consumer as `offset_expired`.
     */
    async checkAndHandleTopicOffsetExpiry(
      topicName,
      consumerName,
      policy,
    ) {
      const db = topicDb(ctx, topicName);
      return ctx.transport.transaction(async (_raw, tx) => {
        const consumers = await run(
          tx,
          db
            .selectFrom("consumers")
            .select((eb) => [
              "status",
              eb.cast<string>("last_xid", "text").as("last_xid"),
              "last_id",
              "updated_at",
            ])
            .where("name", "=", consumerName)
            .forUpdate(),
        );
        const consumer = consumers.rows[0];
        if (!consumer) return null;

        const status = consumer.status as TopicConsumerStatus;
        const lastXid = consumer.last_xid;
        const lastId = Number(consumer.last_id);

        if (status !== "active" || lastId <= 0) {
          return { expired: false, status, lastXid, lastId };
        }

        const meta = await run(
          tx,
          db
            .selectFrom("meta")
            .select((eb) => [
              eb.cast<string>("purged_xid", "text").as("purged_xid"),
              "purged_id",
              eb
                .and([
                  eb("purged_id", ">", 0),
                  eb(
                    position(lastXid, lastId),
                    "<",
                    eb.refTuple("purged_xid", "purged_id"),
                  ),
                ])
                .as("is_behind_purged"),
            ])
            .where("singleton", "=", true),
        );

        const expired = Boolean(meta.rows[0]?.is_behind_purged);
        let targetXid = meta.rows[0]?.purged_xid ?? "0";
        let targetId = Number(meta.rows[0]?.purged_id ?? 0);

        if (!expired) {
          return { expired: false, status, lastXid, lastId };
        }

        // Resume just before the oldest surviving record, or at the purge
        // watermark when that is further along.
        const oldest = await run(tx, oldestRecord(db, targetXid, targetId));
        if (oldest.rows[0]?.starts_after) {
          targetXid = oldest.rows[0].xid_text;
          targetId = Math.max(0, Number(oldest.rows[0].id) - 1);
        }

        if (policy === "skip") {
          await run(
            tx,
            db
              .updateTable("consumers")
              .set(resumeAt(targetXid, targetId))
              .where("name", "=", consumerName),
          );
          return {
            expired: true,
            status: "active",
            lastXid: targetXid,
            lastId: targetId,
          };
        }

        await run(
          tx,
          haltConsumer(
            db,
            consumerName,
            "offset_expired",
            {
              type: "OffsetExpired",
              message: `Topic "${topicName}" records after cursor (${lastXid}, ${lastId}) expired before consumer "${consumerName}" read them`,
              details: { lastId, targetId },
            },
            targetXid,
            targetId,
          ),
        );
        return { expired: true, status: "offset_expired", lastXid, lastId };
      });
    },

    /**
     * Read up to `limit` records after the cursor that match the filter. Only
     * records of transactions older than every transaction still in progress
     * are visible, so a record committed late can never appear behind the
     * cursor. The ceiling is the last such record, matching or not.
     */
    async fetchNextTopicRecords(input) {
      const after = position(input.afterXid, input.afterId);
      // One extra row tells whether more matches remain below the ceiling.
      const limitPlusOne = Math.max(1, input.limit) + 1;

      const query = topicDb(ctx, input.topicName)
        .with("snap", (qb) =>
          qb.selectNoFrom(
            sql<string>`pg_snapshot_xmin(pg_current_snapshot())`.as("xmin"),
          ),
        )
        .with("ceiling", (qb) =>
          qb
            .selectFrom(["records", "snap"])
            .select((eb) => [
              eb.cast<string>("xid", "text").as("max_xid"),
              "id as max_id",
            ])
            .whereRef("xid", "<", "snap.xmin")
            .where((eb) => eb(eb.refTuple("xid", "id"), ">", after))
            .orderBy("xid", "desc")
            .orderBy("id", "desc")
            .limit(1),
        )
        .with("matched", (qb) =>
          qb
            .selectFrom(["records as r", "snap"])
            .select((eb) => [
              eb.cast<string>("r.xid", "text").as("xid"),
              "r.id",
              "r.record",
              eb("r.record", "is", null).as("record_is_null"),
              "r.metadata",
              eb("r.metadata", "is", null).as("metadata_is_null"),
            ])
            .whereRef("r.xid", "<", "snap.xmin")
            .where((eb) => eb(eb.refTuple("r.xid", "r.id"), ">", after))
            .where(compilePredicate(input.filter, TOPIC_RECORD_COLUMNS))
            .orderBy("r.xid", "asc")
            .orderBy("r.id", "asc")
            .limit(limitPlusOne),
        )
        .selectFrom("ceiling as c")
        .leftJoin("matched as m", (join) => join.onTrue())
        .select([
          "c.max_xid as ceiling_xid",
          "c.max_id as ceiling_id",
          "m.xid",
          "m.id",
          "m.record",
          "m.record_is_null",
          "m.metadata",
          "m.metadata_is_null",
        ])
        .orderBy(sql`${sql.ref("m.xid")}::xid8`, (ob) => ob.asc().nullsLast())
        .orderBy("m.id", (ob) => ob.asc().nullsLast());

      const res = await run(ctx.transport, query);

      // Records this snapshot sees committed at or past its xmin wait on an
      // older, still-open transaction.
      const heldBackQuery = topicDb(ctx, input.topicName)
        .selectFrom("records")
        .select(sql<number>`1`.as("held"))
        .where(sql<boolean>`xid >= pg_snapshot_xmin(pg_current_snapshot())`)
        .where((eb) => eb(eb.refTuple("xid", "id"), ">", after))
        .limit(1);
      const heldBack = async () =>
        (await run(ctx.transport, heldBackQuery)).rows.length > 0;

      if (res.rows.length === 0) {
        return {
          records: [],
          ceilingXid: null,
          ceilingId: null,
          reachedCeiling: true,
          heldBack: await heldBack(),
        };
      }

      const matched: TopicFetchedRecord[] = [];
      for (const row of res.rows) {
        if (row.id === null || row.xid === null) continue;
        matched.push({
          xid: row.xid,
          id: Number(row.id),
          record: decodeJsonbValue(row.record, Boolean(row.record_is_null)),
          metadata: decodeJsonbValue(
            row.metadata,
            Boolean(row.metadata_is_null),
          ),
        });
      }

      const hasMore = matched.length > input.limit;
      return {
        records: hasMore ? matched.slice(0, input.limit) : matched,
        ceilingXid: res.rows[0]!.ceiling_xid,
        ceilingId: Number(res.rows[0]!.ceiling_id),
        reachedCeiling: !hasMore,
        heldBack: hasMore ? false : await heldBack(),
      };
    },

    /** Advance an active consumer's cursor; it never moves backwards. */
    async commitTopicConsumerCursor(topicName, consumerName, xid, id, succeededAttempt) {
      const db = topicDb(ctx, topicName);
      if (succeededAttempt !== null) {
        await run(
          ctx.transport,
          endLatestAttempt(db, consumerName, { status: "succeeded" }, succeededAttempt),
        );
      }
      const res = await run(
        ctx.transport,
        db
          .updateTable("consumers")
          .set({ last_xid: xid8(xid), last_id: id, updated_at: now })
          .where("name", "=", consumerName)
          .where("status", "=", "active")
          .where((eb) =>
            eb(position(xid, id), ">=", eb.refTuple("last_xid", "last_id")),
          )
          .returning("name"),
      );
      return res.rowCount > 0;
    },

    /**
     * Record the start of an attempt at a batch, numbered on from earlier
     * attempts at the same position; or, when those already reached the
     * limits, skip or halt the consumer as `onRetriesExhausted` says without
     * starting one. Returns `null` if the consumer no longer exists.
     */
    async startTopicConsumerAttempt(input) {
      const db = topicDb(ctx, input.topicName);
      return ctx.transport.transaction(async (_raw, tx) => {
        const found = await run(
          tx,
          db
            .selectFrom("consumers")
            .select((eb) => [
              eb
                .and([
                  eb("attempt_from_xid", "=", xid8(input.fromXid)),
                  eb("attempt_from_id", "=", input.fromId),
                ])
                .as("same_position"),
              "attempt_number",
              now.as("now"),
              sql<number>`extract(epoch from now() - first_attempt_at) * 1000`.as(
                "elapsed_ms",
              ),
            ])
            .where("name", "=", input.consumerName)
            .forUpdate(),
        );
        const consumer = found.rows[0];
        if (!consumer) return null;

        // An attempt still running was abandoned by a worker that stopped
        // without recording an outcome.
        await run(
          tx,
          endLatestAttempt(db, input.consumerName, {
            status: "interrupted",
            interruption: "worker_lost",
          }),
        );

        const samePosition = consumer.same_position === true;
        const attemptsSoFar = samePosition ? Number(consumer.attempt_number) : 0;
        const elapsedMs = samePosition ? Number(consumer.elapsed_ms ?? 0) : 0;
        const { maxAttempts, totalTimeoutSeconds } = input.limits;
        const exhausted =
          attemptsSoFar >= 1 &&
          ((maxAttempts !== null && attemptsSoFar >= maxAttempts) ||
            (totalTimeoutSeconds !== null && elapsedMs >= totalTimeoutSeconds * 1000));
        if (exhausted) {
          await run(
            tx,
            input.onRetriesExhausted === "skip"
              ? db
                  .updateTable("consumers")
                  .set(resumeAt(input.toXid, input.toId))
                  .where("name", "=", input.consumerName)
              : haltConsumer(
                  db,
                  input.consumerName,
                  "halted",
                  RETRY_LIMIT_ERROR,
                  input.toXid,
                  input.toId,
                ),
          );
          return { kind: "exhausted", disposition: input.onRetriesExhausted };
        }

        const attemptNumber = attemptsSoFar + 1;
        const inserted = await run(
          tx,
          db
            .insertInto("attempts")
            .values({
              consumer_name: input.consumerName,
              from_xid: xid8(input.fromXid),
              from_id: input.fromId,
              to_xid: xid8(input.toXid),
              to_id: input.toId,
              attempt_number: attemptNumber,
              status: "running",
              started_at: now,
            })
            .returning("id"),
        );
        await run(
          tx,
          db
            .updateTable("consumers")
            .set((eb) => ({
              attempt_from_xid: xid8(input.fromXid),
              attempt_from_id: input.fromId,
              attempt_to_xid: xid8(input.toXid),
              attempt_to_id: input.toId,
              attempt_number: attemptNumber,
              first_attempt_at: samePosition
                ? eb.fn.coalesce("first_attempt_at", now)
                : now,
              attempt_id: inserted.rows[0]!.id,
            }))
            .where("name", "=", input.consumerName),
        );
        return {
          kind: "started",
          attemptNumber,
          startedAt: toDate(consumer.now),
          elapsedMs,
        };
      });
    },

    /**
     * End an attempt that did not succeed, then try the batch again, move
     * the cursor past it, or halt the consumer, as `disposition` says.
     * Returns `false` if the consumer no longer exists.
     */
    async endTopicConsumerAttempt(input) {
      const db = topicDb(ctx, input.topicName);
      return ctx.transport.transaction(async (_raw, tx) => {
        const found = await run(
          tx,
          db
            .selectFrom("consumers")
            .select((eb) => [
              "attempt_number",
              eb.cast<string | null>("attempt_to_xid", "text").as("to_xid"),
              "attempt_to_id",
            ])
            .where("name", "=", input.consumerName)
            .forUpdate(),
        );
        const consumer = found.rows[0];
        if (!consumer) return false;

        await run(
          tx,
          endLatestAttempt(db, input.consumerName, input.ending, input.attemptNumber),
        );

        const batchEnd =
          Number(consumer.attempt_number) === input.attemptNumber &&
          consumer.to_xid !== null &&
          consumer.attempt_to_id !== null
            ? { xid: consumer.to_xid, id: Number(consumer.attempt_to_id) }
            : null;
        if (batchEnd && input.disposition === "skip") {
          await run(
            tx,
            db
              .updateTable("consumers")
              .set(resumeAt(batchEnd.xid, batchEnd.id))
              .where("name", "=", input.consumerName),
          );
        } else if (batchEnd && input.disposition === "halt") {
          await run(
            tx,
            haltConsumer(
              db,
              input.consumerName,
              "halted",
              input.ending.status === "failed"
                ? {
                    type: input.ending.errorType,
                    message: input.ending.message,
                    details: input.ending.details as WorkflowErrorEnvelope["details"],
                  }
                : RETRY_LIMIT_ERROR,
              batchEnd.xid,
              batchEnd.id,
            ),
          );
        }
        return true;
      });
    },

    async skipTopicConsumer(raw, topicName, consumerName) {
      return ctx.atomic(raw, async (exec) => {
        const db = topicDb(ctx, topicName);
        const consumer = await lockConsumer(exec, db, consumerName);
        if (!consumer) return { status: "not_found" };
        if (await consumerHeld(exec, consumer.lock_id)) {
          await queueConsumerSignal(ctx, exec, topicName, consumerName, "skip");
          return { status: "signalled" };
        }
        const exists = await applyConsumerSignals(ctx, exec, topicName, consumerName, [
          ...(await takeConsumerSignals(exec, db, consumerName)),
          "skip",
        ]);
        return exists ? { status: "skipped" } : { status: "not_found" };
      });
    },

    async deleteTopicConsumer(raw, topicName, consumerName) {
      return ctx.atomic(raw, async (exec) => {
        const db = topicDb(ctx, topicName);
        const consumer = await lockConsumer(exec, db, consumerName);
        if (!consumer) return { status: "not_found" };
        if (await consumerHeld(exec, consumer.lock_id)) {
          await queueConsumerSignal(ctx, exec, topicName, consumerName, "delete");
          return { status: "signalled" };
        }
        await applyConsumerSignals(ctx, exec, topicName, consumerName, [
          ...(await takeConsumerSignals(exec, db, consumerName)),
          "delete",
        ]);
        return { status: "deleted" };
      });
    },

    async applyTopicConsumerInbox(topicName, consumerName) {
      const db = topicDb(ctx, topicName);
      return ctx.transport.transaction(async (_raw, tx) => {
        if (!(await lockConsumer(tx, db, consumerName))) return null;
        const signals = await takeConsumerSignals(tx, db, consumerName);
        if (!(await applyConsumerSignals(ctx, tx, topicName, consumerName, signals))) {
          return null;
        }
        const res = await run(
          tx,
          db
            .selectFrom("consumers")
            .select(consumerStateColumns)
            .where("name", "=", consumerName),
        );
        return res.rows[0] ? toConsumerState(res.rows[0]) : null;
      });
    },

    async settleTopicConsumerInbox(topicName, consumerName) {
      const db = topicDb(ctx, topicName);
      return ctx.transport.transaction(async (_raw, tx) => {
        const consumer = await lockConsumer(tx, db, consumerName);
        const waiting = await run(
          tx,
          db.selectFrom("inbox").select("seq").where("consumer_name", "=", consumerName).limit(1),
        );
        if (waiting.rows.length === 0) return true;
        if (consumer && (await consumerHeld(tx, consumer.lock_id))) return false;
        await applyConsumerSignals(
          ctx,
          tx,
          topicName,
          consumerName,
          await takeConsumerSignals(tx, db, consumerName),
        );
        return true;
      });
    },

    subscribeTopicNotify(topicName, callback) {
      return ctx.transport.listen(ctx.channels.topic(topicName), callback);
    },
  };
}
