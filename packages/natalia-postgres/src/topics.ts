import { sql, type ExpressionBuilder } from "kysely";
import type {
  AttemptInterruption,
  TopicConsumerStatus,
  WorkflowErrorEnvelope,
} from "natalia";
import {
  MS_PER_SECOND,
  RETRY_LIMIT_ERROR,
  type AttemptEnding,
  type ClockTimerHandle,
  type StorageBackend,
  type TopicConsumerState,
  type TopicFetchedRecord,
} from "natalia/driver";
import { decodeJsonbValue, toDate } from "./codec";
import type { BackendContext } from "./context";
import type { PostgresEventHub } from "./event-hub";
import { faultJsonb, notify, now, run } from "./kysely";
import { sanitizePgTextOrNull } from "./pg-storable";
import { compilePredicate, type TableColumnMap } from "./predicate-compiler";
import { nataliaDb, type NataliaDatabase, type NataliaDb } from "./schema";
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
  topicLockNamespace,
  xid8,
  type ConsumerSignal,
} from "./topic-inbox";
import { topicQueryMethods } from "./topic-queries";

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
  db: NataliaDb,
  topicName: string,
  consumerName: string,
  ending: TopicAttemptEnding,
  attemptNumber?: number,
) {
  let latest = db
    .selectFrom("topic_consumers")
    .select("attempt_id")
    .where("topic_name", "=", topicName)
    .where("name", "=", consumerName);
  if (attemptNumber !== undefined) {
    latest = latest.where("attempt_number", "=", attemptNumber);
  }
  return db
    .updateTable("topic_attempts")
    .set(topicAttemptEndingColumns(ending))
    .where("id", "=", (eb) =>
      eb.selectFrom(latest.as("l")).select("l.attempt_id"),
    )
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

function consumerStateColumns(
  eb: ExpressionBuilder<NataliaDatabase, "topic_consumers">,
) {
  return [
    "name",
    "status",
    eb.cast<string>("last_xid", "text").as("last_xid"),
    "last_id",
    "updated_at",
  ] as const;
}

function toConsumerState(row: {
  name: string;
  status: string;
  last_xid: string;
  last_id: string | number | bigint;
  updated_at: Date;
}): TopicConsumerState<PgTopicCursor> {
  return {
    name: row.name,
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
function holdsConsumerLock(namespace: number, lockColumn: string) {
  return sql<boolean>`exists (select 1 from pg_locks l where l.locktype = 'advisory' and l.granted and l.classid = ${namespace}::int4::oid and l.objid = ${sql.ref(lockColumn)}::oid and l.objsubid = 2 and l.pid = pg_backend_pid())`;
}

/** Record delivery to topic consumers, and the operator's view of them. */
export function topicMethods<TRaw>(
  ctx: BackendContext<TRaw>,
  events: PostgresEventHub,
): TopicMethods<TRaw> {
  const lockNamespace = topicLockNamespace(ctx.schemaName);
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
    if (closed || !events.hasTopicSubscribers(topicName)) return;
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
      events.notifyTopicLocalWake(topicName);
    }, waitMs);
    state.timer.unref();
  };

  ctx.onCloseCallbacks.add(() => {
    closed = true;
    for (const topicName of [...heldBackStates.keys()]) {
      clearHeldBack(topicName, true);
    }
    heldBackStates.clear();
  });

  return {
    ...topicQueryMethods(ctx),

    compareTopicCursors: comparePgTopicCursors,

    /** Register a consumer if it is new, and return its current state. */
    async ensureTopicConsumer(topicName, consumerName) {
      const res = await run(
        ctx.transport,
        nataliaDb(ctx)
          .insertInto("topic_consumers")
          .values({
            topic_name: topicName,
            name: consumerName,
            updated_at: now,
          })
          // A no-op update, so that RETURNING yields the existing row too.
          .onConflict((oc) =>
            oc
              .columns(["topic_name", "name"])
              .doUpdateSet((eb) => ({ name: eb.ref("excluded.name") })),
          )
          .returning(consumerStateColumns),
      );
      return toConsumerState(res.rows[0]!);
    },

    /** Per-schema session advisory lock that keeps a consumer single-instance. */
    async tryAcquireTopicConsumerLock(topicName, consumerName, onLost) {
      const row = await run(
        ctx.transport,
        nataliaDb(ctx)
          .selectFrom("topic_consumers")
          .select("lock_id")
          .where("topic_name", "=", topicName)
          .where("name", "=", consumerName)
          .limit(1),
      );
      const lockId = row.rows[0]?.lock_id;
      if (lockId === undefined) return { status: "deleted" };
      const release = await ctx.transport.acquireAdvisoryLock(
        lockNamespace,
        Number(lockId),
        onLost,
      );
      if (!release) return { status: "held" };
      return {
        status: "acquired",
        release: async () => {
          await release();
          // A standby instance of the consumer can take over now. A holder
          // that dies releases the lock with its connection, unannounced:
          // standbys find that on their fallback wake.
          await notify(
            ctx.transport,
            ctx.channels.topic(topicName),
            "released",
          ).catch(() => undefined);
        },
      };
    },

    async fetchTopicConsumerState(topicName, consumerName) {
      const res = await run(
        ctx.transport,
        nataliaDb(ctx)
          .selectFrom("topic_consumers")
          .select(consumerStateColumns)
          .where("topic_name", "=", topicName)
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
    async checkAndHandleTopicOffsetExpiry(topicName, consumerName, policy) {
      const db = nataliaDb(ctx);
      return ctx.transport.transaction(async (_raw, tx) => {
        const checked = await run(
          tx,
          db
            .selectFrom("topic_consumers as c")
            .leftJoin("topic_meta as m", (join) =>
              join.onRef("m.topic_name", "=", "c.topic_name"),
            )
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
            .where("c.topic_name", "=", topicName)
            .where("c.name", "=", consumerName)
            .where(holdsConsumerLock(lockNamespace, "c.lock_id"))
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
        const oldest = await run(
          tx,
          oldestRecord(db, topicName, targetXid, targetId),
        );
        if (oldest.rows[0]?.starts_after) {
          targetXid = oldest.rows[0].xid_text;
          targetId = Math.max(0, Number(oldest.rows[0].id) - 1);
        }

        if (policy === "skip") {
          await run(
            tx,
            db
              .updateTable("topic_consumers")
              .set(resumeAt(targetXid, targetId))
              .where("topic_name", "=", topicName)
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
            topicName,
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

      const query = nataliaDb(ctx)
        .with("snap", (qb) =>
          qb.selectNoFrom(
            sql<string>`pg_snapshot_xmin(pg_current_snapshot())`.as("xmin"),
          ),
        )
        .with("ceiling", (qb) =>
          qb
            .selectFrom(["topic_records", "snap"])
            .select((eb) => [
              eb.cast<string>("xid", "text").as("max_xid"),
              "id as max_id",
            ])
            .where("topic_name", "=", input.topicName)
            .whereRef("xid", "<", "snap.xmin")
            .where((eb) => eb(eb.refTuple("xid", "id"), ">", after))
            .orderBy("xid", "desc")
            .orderBy("id", "desc")
            .limit(1),
        )
        .with("matched", (qb) =>
          qb
            .selectFrom(["topic_records as r", "snap"])
            .select((eb) => [
              eb.cast<string>("r.xid", "text").as("xid"),
              "r.id",
              "r.record",
              eb("r.record", "is", null).as("record_is_null"),
              "r.metadata",
              eb("r.metadata", "is", null).as("metadata_is_null"),
            ])
            .where("r.topic_name", "=", input.topicName)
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
                  .selectFrom(["topic_records", "snap"])
                  .select(eb.lit(1).as("one"))
                  .where("topic_name", "=", input.topicName)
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
      recordHeldBack(
        input.topicName,
        hasMore ? false : Boolean(first.held_back),
      );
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
    async commitTopicConsumerCursor(
      topicName,
      consumerName,
      cursor,
      succeededAttempt,
    ) {
      const { xid, id } = cursor;
      const db = nataliaDb(ctx);
      if (succeededAttempt === null) {
        const res = await run(
          ctx.transport,
          db
            .updateTable("topic_consumers")
            .set({ last_xid: xid8(xid), last_id: id, updated_at: now })
            .where("topic_name", "=", topicName)
            .where("name", "=", consumerName)
            .where("status", "=", "active")
            .where(holdsConsumerLock(lockNamespace, "lock_id"))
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
              .updateTable("topic_consumers")
              .set({ last_xid: xid8(xid), last_id: id, updated_at: now })
              .where("topic_name", "=", topicName)
              .where("name", "=", consumerName)
              .where("status", "=", "active")
              .where(holdsConsumerLock(lockNamespace, "lock_id"))
              .where((eb) =>
                eb(position(xid, id), ">=", eb.refTuple("last_xid", "last_id")),
              )
              .returning(["name", "attempt_id", "attempt_number"]),
          )
          .with("ended_attempt", (qb) =>
            qb
              .updateTable("topic_attempts")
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
      const db = nataliaDb(ctx);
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
                .selectFrom("topic_consumers")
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
                .where("topic_name", "=", input.topicName)
                .where("name", "=", input.consumerName)
                .where(holdsConsumerLock(lockNamespace, "lock_id"))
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
                .updateTable("topic_attempts")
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
                .insertInto("topic_attempts")
                .columns([
                  "topic_name",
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
                      eb.cast<string>(eb.val(input.topicName), "text").as("topic_name"),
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
                .updateTable("topic_consumers as c")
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
                .where("c.topic_name", "=", input.topicName)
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
                  .updateTable("topic_consumers")
                  .set(resumeAt(input.toCursor.xid, input.toCursor.id))
                  .where("topic_name", "=", input.topicName)
                  .where("name", "=", input.consumerName)
              : haltConsumer(
                  db,
                  input.topicName,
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
      const db = nataliaDb(ctx);
      return ctx.transport.transaction(async (_raw, tx) => {
        const found = await run(
          tx,
          db
            .selectFrom("topic_consumers")
            .select((eb) => [
              "attempt_number",
              eb.cast<string | null>("attempt_to_xid", "text").as("to_xid"),
              "attempt_to_id",
            ])
            .where("topic_name", "=", input.topicName)
            .where("name", "=", input.consumerName)
            .where(holdsConsumerLock(lockNamespace, "lock_id"))
            .forUpdate(),
        );
        const consumer = found.rows[0];
        if (!consumer) return false;

        await run(
          tx,
          endLatestAttempt(
            db,
            input.topicName,
            input.consumerName,
            input.ending,
            input.attemptNumber,
          ),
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
              .updateTable("topic_consumers")
              .set(resumeAt(batchEnd.xid, batchEnd.id))
              .where("topic_name", "=", input.topicName)
              .where("name", "=", input.consumerName),
          );
        } else if (batchEnd && input.disposition === "halt") {
          await run(
            tx,
            haltConsumer(
              db,
              input.topicName,
              input.consumerName,
              "halted",
              input.ending.status === "failed"
                ? {
                    type: input.ending.errorType,
                    message: input.ending.message,
                    details: input.ending
                      .details as WorkflowErrorEnvelope["details"],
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
        const db = nataliaDb(ctx);
        const consumer = await lockConsumer(exec, db, topicName, consumerName);
        if (!consumer) return { status: "not_found" };
        if (await consumerHeld(exec, lockNamespace, consumer.lock_id)) {
          await queueConsumerSignal(ctx, exec, topicName, consumerName, "skip");
          return { status: "signalled" };
        }
        const exists = await applyConsumerSignals(
          ctx,
          exec,
          topicName,
          consumerName,
          [
            ...(await takeConsumerSignals(exec, db, topicName, consumerName)),
            "skip",
          ],
        );
        return exists ? { status: "skipped" } : { status: "not_found" };
      });
    },

    async deleteTopicConsumer(raw, topicName, consumerName) {
      return ctx.atomic(raw, async (exec) => {
        const db = nataliaDb(ctx);
        const consumer = await lockConsumer(exec, db, topicName, consumerName);
        if (!consumer) return { status: "not_found" };
        if (await consumerHeld(exec, lockNamespace, consumer.lock_id)) {
          await queueConsumerSignal(
            ctx,
            exec,
            topicName,
            consumerName,
            "delete",
          );
          return { status: "signalled" };
        }
        await applyConsumerSignals(ctx, exec, topicName, consumerName, [
          ...(await takeConsumerSignals(exec, db, topicName, consumerName)),
          "delete",
        ]);
        return { status: "deleted" };
      });
    },

    async applyTopicConsumerInbox(topicName, consumerName) {
      const db = nataliaDb(ctx);
      return ctx.transport.transaction(async (_raw, tx) => {
        const res = await run(
          tx,
          db
            .with("locked", (qb) =>
              qb
                .selectFrom("topic_consumers")
                .select(consumerStateColumns)
                .where("topic_name", "=", topicName)
                .where("name", "=", consumerName)
                .where(holdsConsumerLock(lockNamespace, "lock_id"))
                .forUpdate(),
            )
            .with("taken", (qb) =>
              qb
                .deleteFrom("topic_inbox")
                .where("topic_name", "=", topicName)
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
        if (
          !(await applyConsumerSignals(
            ctx,
            tx,
            topicName,
            consumerName,
            signals,
          ))
        ) {
          return null;
        }
        const refreshed = await run(
          tx,
          db
            .selectFrom("topic_consumers")
            .select(consumerStateColumns)
            .where("topic_name", "=", topicName)
            .where("name", "=", consumerName),
        );
        return refreshed.rows[0] ? toConsumerState(refreshed.rows[0]) : null;
      });
    },

    async settleTopicConsumerInbox(topicName, consumerName) {
      const db = nataliaDb(ctx);
      return ctx.transport.transaction(async (_raw, tx) => {
        const consumer = await lockConsumer(tx, db, topicName, consumerName);
        const waiting = await run(
          tx,
          db
            .selectFrom("topic_inbox")
            .select("seq")
            .where("topic_name", "=", topicName)
            .where("consumer_name", "=", consumerName)
            .limit(1),
        );
        if (waiting.rows.length === 0) return true;
        if (consumer && (await consumerHeld(tx, lockNamespace, consumer.lock_id))) {
          return false;
        }
        await applyConsumerSignals(
          ctx,
          tx,
          topicName,
          consumerName,
          await takeConsumerSignals(tx, db, topicName, consumerName),
        );
        return true;
      });
    },

    async subscribeTopicNotify(topicName, consumerName, callback) {
      const unlisten = await events.subscribeTopicNotify(
        topicName,
        consumerName,
        callback,
      );
      return async () => {
        await unlisten();
        if (!events.hasTopicSubscribers(topicName)) {
          clearHeldBack(topicName, true);
        }
      };
    },
  };
}
