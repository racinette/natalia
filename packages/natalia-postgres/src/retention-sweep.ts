import type { ResolvedRetentionPolicy, RetentionValue } from "natalia/driver";
import {
  NATALIA_TABLES,
  detectTimescaleDb,
  qualifiedTable,
  quotePgIdentifier,
} from "./ddl";
import {
  scheduleKeyTables,
  sweepFreedKeys,
  workflowKeyTables,
} from "./idempotency-keys";
import type { SqlExecutor } from "./sql-transport";

const DEFAULT_RETENTION_BATCH_SIZE = 1_000;

/**
 * Batched retention sweep across static Natalia tables: archive tables on
 * standard PostgreSQL (TimescaleDB drops their chunks instead), freed
 * idempotency keys, topic records everywhere (advancing per-topic purge
 * watermarks), and dead letters when `retention.deadLetters` is configured.
 */
export async function sweepPostgresExpiredRows(
  exec: SqlExecutor,
  schemaName: string,
  retention: ResolvedRetentionPolicy,
  batchSize = DEFAULT_RETENTION_BATCH_SIZE,
): Promise<number> {
  const timescaleDbEnabled = await detectTimescaleDb(exec);
  let totalDeleted = 0;

  const sweepTable = async (
    tableName: string,
    timeCol: string,
    seconds: RetentionValue,
  ): Promise<void> => {
    if (typeof seconds !== "number" || seconds <= 0) {
      return;
    }
    const qTable = qualifiedTable(schemaName, tableName);
    const qTime = quotePgIdentifier(timeCol);
    const res = await exec.query(
      `DELETE FROM ${qTable}
       WHERE ctid IN (
         SELECT ctid FROM ${qTable}
         WHERE ${qTime} < NOW() - make_interval(secs => $1::double precision)
         LIMIT $2::int
       )`,
      [seconds, batchSize],
    );
    totalDeleted += res.rowCount;
  };

  if (!timescaleDbEnabled) {
    for (const tbl of [
      NATALIA_TABLES.workflows_archive,
      NATALIA_TABLES.workflow_events_archive,
      NATALIA_TABLES.workflow_halts_archive,
    ]) {
      await sweepTable(tbl, "finished_at", retention.workflows);
    }
    for (const tbl of [
      NATALIA_TABLES.requests_archive,
      NATALIA_TABLES.request_attempts_archive,
    ]) {
      await sweepTable(tbl, "finished_at", retention.requests);
    }
    for (const tbl of [
      NATALIA_TABLES.queue_messages_archive,
      NATALIA_TABLES.queue_attempts_archive,
    ]) {
      await sweepTable(tbl, "finished_at", retention.queues);
    }
    await sweepTable(
      NATALIA_TABLES.schedules_archive,
      "finished_at",
      retention.schedules,
    );
  }

  // An idempotency key is held while its record is live or archived, and
  // becomes free once retention removes the archived record.
  totalDeleted += await sweepFreedKeys(
    exec,
    workflowKeyTables(schemaName),
    batchSize,
  );
  totalDeleted += await sweepFreedKeys(
    exec,
    scheduleKeyTables(schemaName),
    batchSize,
  );

  // Topic records are always swept here, even on TimescaleDB: the sweep
  // advances each topic's purge watermark that offset-expiry detection relies on.
  if (typeof retention.topics === "number" && retention.topics > 0) {
    const qRecords = qualifiedTable(schemaName, NATALIA_TABLES.topic_records);
    const qMeta = qualifiedTable(schemaName, NATALIA_TABLES.topic_meta);
    const res = await exec.query<{ cnt: number }>(
      `WITH deleted AS (
         DELETE FROM ${qRecords}
         WHERE ctid IN (
           SELECT ctid FROM ${qRecords}
           WHERE created_at < NOW() - make_interval(secs => $1::double precision)
           LIMIT $2::int
         )
         RETURNING topic_name, xid, id
       ),
       max_deleted AS (
         SELECT DISTINCT ON (topic_name) topic_name, xid, id
         FROM deleted
         ORDER BY topic_name, xid DESC, id DESC
       ),
       upd_meta AS (
         INSERT INTO ${qMeta} (topic_name, purged_xid, purged_id)
         SELECT topic_name, xid, id FROM max_deleted
         ON CONFLICT (topic_name) DO UPDATE
         SET purged_xid = EXCLUDED.purged_xid,
             purged_id = EXCLUDED.purged_id
         WHERE (EXCLUDED.purged_xid, EXCLUDED.purged_id) > (${qMeta}.purged_xid, ${qMeta}.purged_id)
       )
       SELECT COUNT(*)::int AS cnt FROM deleted`,
      [retention.topics, batchSize],
    );
    totalDeleted += Number(res.rows[0]?.cnt ?? 0);

    // Sweep settled topic consumer attempts past retention, keeping any row
    // still referenced as a consumer's current attempt (e.g. retrying/halted).
    const qTopicAttempts = qualifiedTable(schemaName, NATALIA_TABLES.topic_attempts);
    const qConsumers = qualifiedTable(schemaName, NATALIA_TABLES.topic_consumers);
    const attRes = await exec.query(
      `DELETE FROM ${qTopicAttempts}
       WHERE ctid IN (
         SELECT a.ctid FROM ${qTopicAttempts} a
         WHERE a.status != 'running'
           AND a.ended_at IS NOT NULL
           AND a.ended_at < NOW() - make_interval(secs => $1::double precision)
           AND NOT EXISTS (
             SELECT 1 FROM ${qConsumers} c
             WHERE c.topic_name = a.topic_name
               AND c.name = a.consumer_name
               AND c.attempt_id = a.id
           )
         LIMIT $2::int
       )`,
      [retention.topics, batchSize],
    );
    totalDeleted += attRes.rowCount;
  }

  // `queue_dead_letters` carries a primary key (`id`) and sweeps via `retention.deadLetters`.
  if (typeof retention.deadLetters === "number" && retention.deadLetters > 0) {
    const qDl = qualifiedTable(schemaName, NATALIA_TABLES.queue_dead_letters);
    const qAtt = qualifiedTable(schemaName, NATALIA_TABLES.queue_attempts_live);
    const res = await exec.query<{ cnt: number }>(
      `WITH deleted AS (
         DELETE FROM ${qDl}
         WHERE ctid IN (
           SELECT ctid FROM ${qDl}
           WHERE dead_lettered_at < NOW() - make_interval(secs => $1::double precision)
           LIMIT $2::int
         )
         RETURNING id
       ),
       del_attempts AS (
         DELETE FROM ${qAtt}
         WHERE message_id IN (SELECT id FROM deleted)
       )
       SELECT COUNT(*)::int AS cnt FROM deleted`,
      [retention.deadLetters, batchSize],
    );
    totalDeleted += Number(res.rows[0]?.cnt ?? 0);
  }

  return totalDeleted;
}
