import {
  sql,
  type ExpressionBuilder,
} from "kysely";
import type {
  AttemptInterruption,
  TopicConsumerStatus,
  WorkflowErrorEnvelope,
} from "natalia";
import {
  MS_PER_SECOND,
  RETRY_LIMIT_ERROR,
  deriveStableInt32,
  type AttemptEnding,
  type ClockTimerHandle,
  type StorageBackend,
  type TopicConsumerState,
  type TopicFetchedRecord,
} from "natalia/driver";
import { decodeJsonbValue, toDate } from "./codec";
import { decodeTopicEvent, type BackendContext } from "./context";
import { faultJsonb, notify, now, run } from "./kysely";
import { sanitizePgTextOrNull } from "./pg-storable";
import {
  compilePredicate,
  type TableColumnMap,
} from "./predicate-compiler";
import { topicDb, type TopicTables } from "./schema";
import {
  applyConsumerSignals,
  consumerHeld,
  haltConsumer,
  lockConsumer,
  oldestRecord,
  position,
  queueConsumerSignal,
  resumeAt,
  takeConsumerSignals,
  xid8,
  type ConsumerSignal,
  type TopicDb,
} from "./topic-inbox";
import { topicQueryMethods } from "./topic-queries";

const TOPIC_CONSUMER_LOCK_NAMESPACE = 2;
/** Backoff for waking topic subscribers when records are held behind an older open tx. */
const HELD_BACK_FIRST_RETRY_MS = 25;
const HELD_BACK_MAX_RETRY_MS = 1_000;
const HELD_BACK_BACKOFF_MULTIPLIER = 2;

const TOPIC_RECORD_COLUMNS: TableColumnMap = {
  record: { kind: "jsonb", column: "r.record" },
  metadata: { kind: "jsonb", column: "r.metadata" },
};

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
          error_type: sanitizePgTextOrNull(ending.errorType),
          error_message: sanitizePgTextOrNull(ending.message),
          error_details: faultJsonb(ending.details),
        }
      : {}),
    interruption: ending.status === "interrupted" ? ending.interruption : null,
  };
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

/** PostgreSQL topic cursor ordered by `(xid, id)`. */
export interface PgTopicCursor {
  readonly xid: string;
  readonly id: number;
}

function comparePgTopicCursors(a: PgTopicCursor, b: PgTopicCursor): number {
  const ax = BigInt(a.xid);
  const bx = BigInt(b.xid);
  if (ax < bx) return -1;
  if (ax > bx) return 1;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

function pgCursorBefore(xid: string, id: number): PgTopicCursor {
  return { xid, id: Math.max(0, id - 1) };
}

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
}): TopicConsumerState<PgTopicCursor> {
  return {
    name: row.name,
    lockId: Number(row.lock_id),
    status: row.status as TopicConsumerStatus,
    cursor: { xid: row.last_xid, id: Number(row.last_id) },
    updatedAt: toDate(row.updated_at),
  };
}

type TopicMethods<TRaw> = Pick<
  StorageBackend<TRaw, PgTopicCursor>,
  | "compareTopicCursors"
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

/**
 * Whether this session holds the topic consumer's session advisory lock.
 * Prevents a reconnected driver session that lost leadership from applying an
 * in-flight retried write after a standby may have taken over.
 */
function holdsConsumerLock(lockColumn: string) {
  return sql<boolean>`exists (select 1 from pg_locks l where l.locktype = 'advisory' and l.granted and l.classid = 2::oid and l.objid = ${sql.ref(lockColumn)}::oid and l.objsubid = 2 and l.pid = pg_backend_pid())`;
}

/** Record delivery to topic consumers, and the operator's view of them. */
export function topicMethods<TRaw>(
  ctx: BackendContext<TRaw>,
): TopicMethods<TRaw> {
  const localWakeSubscribers = new Map<string, Set<() => void>>();
  const heldBackStates = new Map<
    string,
    { delayMs: number; timer: ClockTimerHandle | null }
  >();
  let closed = false;

  const clearHeldBack = (topicName: string, resetDelay: boolean): void => {
    const state = heldBackStates.get(topicName);
    if (!state) return;
    state.timer?.cancel();
    state.timer = null;
    if (resetDelay) state.delayMs = HELD_BACK_FIRST_RETRY_MS;
  };

  /**
   * Committed records past the cursor are hidden while an older transaction
   * remains open; because its commit emits no topic NOTIFY, schedule a local
   * backoff wake for subscribed consumers on this topic.
   */
  const recordHeldBack = (topicName: string, heldBack: boolean): void => {
    if (!heldBack) {
      clearHeldBack(topicName, true);
      return;
    }
    if (closed) return;
    const subs = localWakeSubscribers.get(topicName);
    if (!subs || subs.size === 0) return;
    let state = heldBackStates.get(topicName);
    if (!state) {
      state = { delayMs: HELD_BACK_FIRST_RETRY_MS, timer: null };
      heldBackStates.set(topicName, state);
    }
    if (state.timer !== null) return;
    const waitMs = state.delayMs;
    state.delayMs = Math.min(
      state.delayMs * HELD_BACK_BACKOFF_MULTIPLIER,
      HELD_BACK_MAX_RETRY_MS,
    );
    state.timer = ctx.clock.setTimeout(() => {
      state.timer = null;
      if (closed) return;
      const currentSubs = localWakeSubscribers.get(topicName);
      if (!currentSubs) return;
      for (const wake of [...currentSubs]) wake();
    }, waitMs);
    state.timer.unref();
  };

  ctx.onCloseCallbacks.add(() => {
    closed = true;
    for (const topicName of [...heldBackStates.keys()]) {
      clearHeldBack(topicName, true);
    }
    heldBackStates.clear();
    localWakeSubscribers.clear();
  });

  return {
    ...topicQueryMethods(ctx),

    compareTopicCursors: comparePgTopicCursors,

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
    async tryAcquireTopicConsumerLock(topicName, lockId, onLost) {
      const release = await ctx.transport.acquireAdvisoryLock(
        TOPIC_CONSUMER_LOCK_NAMESPACE,
        lockId,
        onLost,
      );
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
        const checked = await run(
          tx,
          db
            .selectFrom("consumers as c")
            .leftJoin("meta as m", (join) => join.on("m.singleton", "=", true))
            .select((eb) => [
              "c.status",
              eb.cast<string>("c.last_xid", "text").as("last_xid"),
              "c.last_id",
              eb.cast<string | null>("m.purged_xid", "text").as("purged_xid"),
              "m.purged_id",
              eb
                .and([
                  eb("c.status", "=", "active"),
                  eb("c.last_id", ">", 0),
                  eb("m.purged_id", ">", 0),
                  sql<boolean>`("c"."last_xid", "c"."last_id") < ("m"."purged_xid", "m"."purged_id")`,
                ])
                .as("is_behind_purged"),
            ])
            .where("c.name", "=", consumerName)
            .where(holdsConsumerLock("c.lock_id"))
            .forUpdate("c"),
        );
        const row = checked.rows[0];
        if (!row) return null;

        const status = row.status as TopicConsumerStatus;
        const lastXid = row.last_xid;
        const lastId = Number(row.last_id);
        if (!row.is_behind_purged) {
          return {
            expired: false,
            status,
            cursor: { xid: lastXid, id: lastId },
          };
        }

        let targetXid = row.purged_xid ?? "0";
        let targetId = Number(row.purged_id ?? 0);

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
            cursor: { xid: targetXid, id: targetId },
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
        return {
          expired: true,
          status: "offset_expired",
          cursor: { xid: lastXid, id: lastId },
        };
      });
    },

    /**
     * Read up to `limit` records after the cursor that match the filter. Only
     * records of transactions older than every transaction still in progress
     * are visible, so a record committed late can never appear behind the
     * cursor. The ceiling is the last such record, matching or not.
     */
    async fetchNextTopicRecords(input) {
      const after = position(input.afterCursor.xid, input.afterCursor.id);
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
        .with("held", (qb) =>
          qb.selectNoFrom((eb) =>
            eb
              .exists(
                eb
                  .selectFrom(["records", "snap"])
                  .select(eb.lit(1).as("one"))
                  .whereRef("xid", ">=", "snap.xmin")
                  .where((wb) => wb(wb.refTuple("xid", "id"), ">", after)),
              )
              .as("held_back"),
          ),
        )
        .selectFrom("held as h")
        .leftJoin("ceiling as c", (join) => join.onTrue())
        .leftJoin("matched as m", (join) => join.onTrue())
        .select([
          "h.held_back",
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
      const first = res.rows[0];
      if (!first || first.ceiling_xid === null) {
        recordHeldBack(input.topicName, Boolean(first?.held_back));
        return {
          records: [],
          ceilingCursor: null,
          reachedCeiling: true,
        };
      }

      const matched: TopicFetchedRecord<PgTopicCursor>[] = [];
      for (const row of res.rows) {
        if (row.id === null || row.xid === null) continue;
        const id = Number(row.id);
        matched.push({
          id,
          cursor: { xid: row.xid, id },
          beforeCursor: pgCursorBefore(row.xid, id),
          record: decodeJsonbValue(row.record, Boolean(row.record_is_null)),
          metadata: decodeJsonbValue(
            row.metadata,
            Boolean(row.metadata_is_null),
          ),
        });
      }

      const hasMore = matched.length > input.limit;
      recordHeldBack(input.topicName, hasMore ? false : Boolean(first.held_back));
      return {
        records: hasMore ? matched.slice(0, input.limit) : matched,
        ceilingCursor: {
          xid: first.ceiling_xid,
          id: Number(first.ceiling_id),
        },
        reachedCeiling: !hasMore,
      };
    },

    /** Advance an active consumer's cursor; it never moves backwards. */
    async commitTopicConsumerCursor(topicName, consumerName, cursor, succeededAttempt) {
      const { xid, id } = cursor;
      const db = topicDb(ctx, topicName);
      if (succeededAttempt === null) {
        const res = await run(
          ctx.transport,
          db
            .updateTable("consumers")
            .set({ last_xid: xid8(xid), last_id: id, updated_at: now })
            .where("name", "=", consumerName)
            .where("status", "=", "active")
            .where(holdsConsumerLock("lock_id"))
            .where((eb) =>
              eb(position(xid, id), ">=", eb.refTuple("last_xid", "last_id")),
            )
            .returning("name"),
        );
        return res.rowCount > 0;
      }

      const res = await run(
        ctx.transport,
        db
          .with("advanced", (qb) =>
            qb
              .updateTable("consumers")
              .set({ last_xid: xid8(xid), last_id: id, updated_at: now })
              .where("name", "=", consumerName)
              .where("status", "=", "active")
              .where(holdsConsumerLock("lock_id"))
              .where((eb) =>
                eb(position(xid, id), ">=", eb.refTuple("last_xid", "last_id")),
              )
              .returning(["name", "attempt_id", "attempt_number"]),
          )
          .with("ended_attempt", (qb) =>
            qb
              .updateTable("attempts")
              .set(topicAttemptEndingColumns({ status: "succeeded" }))
              .where("id", "in", (eb) =>
                eb
                  .selectFrom("advanced")
                  .select("attempt_id")
                  .where("attempt_id", "is not", null)
                  .where("attempt_number", "=", succeededAttempt),
              )
              .where("status", "=", "running"),
          )
          .selectFrom("advanced")
          .select("name"),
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
      const maxAttempts = input.limits.maxAttempts;
      const totalTimeoutMs =
        input.limits.totalTimeoutSeconds === null
          ? null
          : input.limits.totalTimeoutSeconds * MS_PER_SECOND;

      return ctx.transport.transaction(async (_raw, tx) => {
        const res = await run(
          tx,
          db
            .with("cur", (qb) =>
              qb
                .selectFrom("consumers")
                .select((eb) => [
                  "name",
                  "attempt_id",
                  eb
                    .and([
                      eb("attempt_from_xid", "=", xid8(input.fromCursor.xid)),
                      eb("attempt_from_id", "=", input.fromCursor.id),
                    ])
                    .as("same_position"),
                  "attempt_number",
                  now.as("db_now"),
                  sql<number>`coalesce(extract(epoch from now() - first_attempt_at) * 1000, 0)`.as(
                    "raw_elapsed_ms",
                  ),
                ])
                .where("name", "=", input.consumerName)
                .where(holdsConsumerLock("lock_id"))
                .forUpdate(),
            )
            .with("decision", (qb) =>
              qb.selectFrom("cur").select([
                "name",
                "attempt_id",
                "same_position",
                "db_now",
                sql<number>`case when same_position then attempt_number else 0 end`.as(
                  "attempts_so_far",
                ),
                sql<number>`case when same_position then raw_elapsed_ms else 0 end`.as(
                  "elapsed_ms",
                ),
                sql<boolean>`(
                  same_position and attempt_number >= 1 and (
                    (${maxAttempts}::int is not null and attempt_number >= ${maxAttempts}::int)
                    or (${totalTimeoutMs}::double precision is not null and raw_elapsed_ms >= ${totalTimeoutMs}::double precision)
                  )
                )`.as("exhausted"),
              ]),
            )
            .with("abandoned", (qb) =>
              qb
                .updateTable("attempts")
                .set(
                  topicAttemptEndingColumns({
                    status: "interrupted",
                    interruption: "worker_lost",
                  }),
                )
                .where("id", "in", (eb) =>
                  eb
                    .selectFrom("decision")
                    .select("attempt_id")
                    .where("attempt_id", "is not", null),
                )
                .where("status", "=", "running"),
            )
            .with("inserted", (qb) =>
              qb
                .insertInto("attempts")
                .columns([
                  "consumer_name",
                  "from_xid",
                  "from_id",
                  "to_xid",
                  "to_id",
                  "attempt_number",
                  "status",
                  "started_at",
                ])
                .expression((eb) =>
                  eb
                    .selectFrom("decision")
                    .select([
                      "name as consumer_name",
                      xid8(input.fromCursor.xid).as("from_xid"),
                      eb.val(input.fromCursor.id).as("from_id"),
                      xid8(input.toCursor.xid).as("to_xid"),
                      eb.val(input.toCursor.id).as("to_id"),
                      sql<number>`attempts_so_far + 1`.as("attempt_number"),
                      eb.val("running").as("status"),
                      now.as("started_at"),
                    ])
                    .where("exhausted", "=", false),
                )
                .returning(["id", "attempt_number"]),
            )
            .with("updated", (qb) =>
              qb
                .updateTable("consumers as c")
                .from(["decision as d", "inserted as i"])
                .set((eb) => ({
                  attempt_from_xid: xid8(input.fromCursor.xid),
                  attempt_from_id: input.fromCursor.id,
                  attempt_to_xid: xid8(input.toCursor.xid),
                  attempt_to_id: input.toCursor.id,
                  attempt_number: eb.ref("i.attempt_number"),
                  first_attempt_at: sql<Date>`case when d.same_position then coalesce(c.first_attempt_at, now()) else now() end`,
                  attempt_id: eb.ref("i.id"),
                }))
                .whereRef("c.name", "=", "d.name"),
            )
            .selectFrom("decision as d")
            .leftJoin("inserted as i", (join) => join.onTrue())
            .select([
              "d.exhausted",
              "d.db_now",
              "d.elapsed_ms",
              "i.attempt_number",
            ]),
        );

        const row = res.rows[0];
        if (!row) return null;
        if (row.exhausted) {
          await run(
            tx,
            input.onRetriesExhausted === "skip"
              ? db
                  .updateTable("consumers")
                  .set(resumeAt(input.toCursor.xid, input.toCursor.id))
                  .where("name", "=", input.consumerName)
              : haltConsumer(
                  db,
                  input.consumerName,
                  "halted",
                  RETRY_LIMIT_ERROR,
                  input.toCursor.xid,
                  input.toCursor.id,
                ),
          );
          return { kind: "exhausted", disposition: input.onRetriesExhausted };
        }
        return {
          kind: "started",
          attemptNumber: Number(row.attempt_number),
          startedAt: toDate(row.db_now),
          elapsedMs: Number(row.elapsed_ms),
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
            .where(holdsConsumerLock("lock_id"))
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
        const res = await run(
          tx,
          db
            .with("locked", (qb) =>
              qb
                .selectFrom("consumers")
                .select(consumerStateColumns)
                .where("name", "=", consumerName)
                .where(holdsConsumerLock("lock_id"))
                .forUpdate(),
            )
            .with("taken", (qb) =>
              qb
                .deleteFrom("inbox")
                .where("consumer_name", "in", (eb) =>
                  eb.selectFrom("locked").select("name"),
                )
                .returning(["seq", "kind"]),
            )
            .with("sig_list", (qb) =>
              qb
                .selectFrom("taken")
                .select(
                  sql<
                    readonly ConsumerSignal[] | null
                  >`jsonb_agg(kind ORDER BY seq ASC)`.as("signals"),
                ),
            )
            .selectFrom("locked as l")
            .leftJoin("sig_list as s", (join) => join.onTrue())
            .selectAll("l")
            .select("s.signals"),
        );
        const row = res.rows[0];
        if (!row) return null;
        const signals = row.signals ?? [];
        if (signals.length === 0) {
          return toConsumerState(row);
        }
        if (!(await applyConsumerSignals(ctx, tx, topicName, consumerName, signals))) {
          return null;
        }
        const refreshed = await run(
          tx,
          db
            .selectFrom("consumers")
            .select(consumerStateColumns)
            .where("name", "=", consumerName),
        );
        return refreshed.rows[0] ? toConsumerState(refreshed.rows[0]) : null;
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

    async subscribeTopicNotify(topicName, callback) {
      const localWake = () => callback({ kind: "wake" });
      let subs = localWakeSubscribers.get(topicName);
      if (!subs) {
        subs = new Set();
        localWakeSubscribers.set(topicName, subs);
      }
      subs.add(localWake);
      try {
        const unlisten = await ctx.transport.listen(
          ctx.channels.topic(topicName),
          (payload) => callback(decodeTopicEvent(payload)),
        );
        return async () => {
          subs.delete(localWake);
          if (subs.size === 0) {
            localWakeSubscribers.delete(topicName);
            clearHeldBack(topicName, true);
          }
          await unlisten();
        };
      } catch (err) {
        subs.delete(localWake);
        if (subs.size === 0) {
          localWakeSubscribers.delete(topicName);
          clearHeldBack(topicName, true);
        }
        throw err;
      }
    },
  };
}
