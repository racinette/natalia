import { createHash } from "node:crypto";
import { sql, type RawBuilder } from "kysely";
import type { WorkflowErrorEnvelope } from "natalia";
import type { BackendContext } from "./context";
import { faultJsonb, notify, now, run } from "./kysely";
import { nataliaDb, type NataliaDb } from "./schema";
import type { SqlExecutor } from "./sql-transport";

const TOPIC_LOCK_NAMESPACE_MASK = 0x1fffffff;
const TOPIC_LOCK_NAMESPACE_BASE = 0x20000000;

/**
 * Per-schema 2-arg advisory lock namespace (`classid`) for topic consumers.
 * Lies in `[2^29, 2^30)`, disjoint from worker registrations `[2^30, 2^31)`.
 */
export function topicLockNamespace(schemaName: string): number {
  const digest = createHash("sha256")
    .update(`natalia:topics:${schemaName}`)
    .digest();
  return (
    (digest.readUInt32BE(0) & TOPIC_LOCK_NAMESPACE_MASK) |
    TOPIC_LOCK_NAMESPACE_BASE
  );
}

export function xid8(value: string): RawBuilder<string> {
  return sql<string>`${value}::xid8`;
}

/** A place in a topic's record order, which is by `(xid, id)`. */
export function position(
  xid: string,
  id: number,
): RawBuilder<[string, string | number | bigint]> {
  return sql`(${xid}::xid8, ${id}::bigint)`;
}

/**
 * The oldest record of a topic, and whether the position just before it lies
 * after `(xid, id)` — that is, whether a cursor there has a gap ahead of it.
 * The text form of `xid` is selected under another name so that ORDER BY
 * sorts by the column, numerically, and not by its text.
 */
export function oldestRecord(
  db: NataliaDb,
  topicName: string,
  xid: string,
  id: number,
) {
  return db
    .selectFrom("topic_records")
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
    .where("topic_name", "=", topicName)
    .orderBy("xid", "asc")
    .orderBy("id", "asc")
    .limit(1);
}

/** Column changes that move a consumer's cursor to `(xid, id)` and clear its halt. */
export function resumeAt(xid: string, id: number) {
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
export function haltConsumer(
  db: NataliaDb,
  topicName: string,
  consumerName: string,
  status: "halted" | "offset_expired",
  error: WorkflowErrorEnvelope,
  toXid: string,
  toId: number,
) {
  return db
    .updateTable("topic_consumers")
    .set({
      status,
      last_error: faultJsonb(error),
      halted_to_xid: xid8(toXid),
      halted_to_id: toId,
      updated_at: now,
    })
    .where("topic_name", "=", topicName)
    .where("name", "=", consumerName);
}

// -----------------------------------------------------------------------------
// Consumer inbox
//
// The worker holding a consumer's advisory lock is the only one that changes
// it. An outsider's skip or delete of a held consumer waits in the inbox until
// the holder applies it, between batches; one nobody holds is applied by the
// outsider, after anything a lost holder left behind.
// -----------------------------------------------------------------------------

/** What an outsider left for the worker holding a consumer. */
export type ConsumerSignal = "skip" | "delete";

/** Lock consumer `consumerName`'s row, waiting for any transaction that has it. */
export async function lockConsumer(
  exec: SqlExecutor,
  db: NataliaDb,
  topicName: string,
  consumerName: string,
) {
  const res = await run(
    exec,
    db
      .selectFrom("topic_consumers")
      .select("lock_id")
      .where("topic_name", "=", topicName)
      .where("name", "=", consumerName)
      .forUpdate(),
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
export async function consumerHeld(
  exec: SqlExecutor,
  namespace: number,
  lockId: number,
): Promise<boolean> {
  const res = await exec.query<{ held: boolean }>(
    `SELECT CASE
       WHEN EXISTS (
         SELECT 1 FROM pg_locks
         WHERE locktype = 'advisory' AND granted
           AND classid = $1::int4::oid AND objid = $2::int4::oid AND objsubid = 2
       ) THEN TRUE
       ELSE NOT pg_try_advisory_xact_lock($1::int4, $2::int4)
     END AS held`,
    [namespace, lockId],
  );
  return res.rows[0]?.held === true;
}

/**
 * Leave `signal` for the worker holding `consumerName`, unless one of its
 * kind already waits, and tell it.
 */
export async function queueConsumerSignal<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  topicName: string,
  consumerName: string,
  signal: ConsumerSignal,
): Promise<void> {
  const db = nataliaDb(ctx);
  await run(
    exec,
    db
      .insertInto("topic_inbox")
      .columns(["topic_name", "consumer_name", "kind"])
      .expression(
        db
          .selectNoFrom((eb) => [
            eb.val(topicName).as("topic_name"),
            eb.val(consumerName).as("consumer_name"),
            eb.val(signal).as("kind"),
          ])
          .where(({ not, exists, selectFrom }) =>
            not(
              exists(
                selectFrom("topic_inbox")
                  .select("seq")
                  .where("topic_name", "=", topicName)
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
export async function takeConsumerSignals(
  exec: SqlExecutor,
  db: NataliaDb,
  topicName: string,
  consumerName: string,
): Promise<ConsumerSignal[]> {
  const taken = await run(
    exec,
    db
      .deleteFrom("topic_inbox")
      .where("topic_name", "=", topicName)
      .where("consumer_name", "=", consumerName)
      .returning(["seq", "kind"]),
  );
  return [...taken.rows]
    .sort((a, b) => Number(a.seq) - Number(b.seq))
    .map((row) => row.kind as ConsumerSignal);
}

/**
 * Apply `signals` to consumer `consumerName`, locked by the caller, in order.
 * Returns whether the consumer still exists.
 */
export async function applyConsumerSignals<TRaw>(
  ctx: BackendContext<TRaw>,
  exec: SqlExecutor,
  topicName: string,
  consumerName: string,
  signals: readonly ConsumerSignal[],
): Promise<boolean> {
  const db = nataliaDb(ctx);
  for (const signal of signals) {
    if (signal === "delete") {
      // `topic_attempts` and `topic_inbox` cascade via FK on `(topic_name, name)`.
      const deleted = await run(
        exec,
        db
          .deleteFrom("topic_consumers")
          .where("topic_name", "=", topicName)
          .where("name", "=", consumerName)
          .returning("name"),
      );
      if (deleted.rowCount === 0) return false;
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
  const db = nataliaDb(ctx);
  const consumers = await run(
    exec,
    db
      .selectFrom("topic_consumers")
      .select((eb) => [
        "status",
        eb.cast<string>("last_xid", "text").as("last_xid"),
        "last_id",
        eb.cast<string | null>("halted_to_xid", "text").as("halted_to_xid"),
        "halted_to_id",
      ])
      .where("topic_name", "=", topicName)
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
        .selectFrom("topic_meta")
        .select((eb) => [
          eb.cast<string>("purged_xid", "text").as("purged_xid"),
          "purged_id",
        ])
        .where("topic_name", "=", topicName),
    );
    if (meta.rows[0]) {
      nextXid = meta.rows[0].purged_xid;
      nextId = Number(meta.rows[0].purged_id);
    }
    const oldest = await run(exec, oldestRecord(db, topicName, nextXid, nextId));
    if (oldest.rows[0]?.starts_after) {
      nextXid = oldest.rows[0].xid_text;
      nextId = Math.max(0, Number(oldest.rows[0].id) - 1);
    }
  } else {
    const next = await run(
      exec,
      db
        .selectFrom("topic_records")
        .select((eb) => [
          eb.cast<string>("xid", "text").as("xid_text"),
          "id",
        ])
        .where("topic_name", "=", topicName)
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
      .updateTable("topic_consumers")
      .set({ status: "active", ...resumeAt(nextXid, nextId) })
      .where("topic_name", "=", topicName)
      .where("name", "=", consumerName),
  );
  await notify(exec, ctx.channels.topic(topicName), `skipped:${consumerName}`);

  return true;
}
