import type { RetentionValue } from "natalia";
import type { StorageSchemaCatalog } from "natalia/driver";
import { detectTimescaleDb, qualifiedTable } from "./ddl";
import { sweepFreedKeys } from "./idempotency-keys";
import type { SqlExecutor } from "./sql-transport";
import { quotePgIdentifier, type TableNaming } from "./table-names";

const DEFAULT_RETENTION_BATCH_SIZE = 1_000;

/**
 * Batched retention sweep: archive tables on standard PostgreSQL (TimescaleDB
 * drops their chunks instead), topic records everywhere, and
 * `queue_<q>_dead_letters` when `deadLetterRetention` is configured.
 */
export async function sweepPostgresExpiredRows(
  exec: SqlExecutor,
  schemaName: string,
  naming: TableNaming,
  catalog: StorageSchemaCatalog,
  batchSize = DEFAULT_RETENTION_BATCH_SIZE,
): Promise<number> {
  const timescaleDbEnabled = await detectTimescaleDb(exec);
  let totalDeleted = 0;

  const sweepTable = async (
    tableName: string,
    timeCol: string,
    retention: RetentionValue | undefined,
  ): Promise<void> => {
    if (typeof retention !== "number" || retention <= 0) {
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
      [retention, batchSize],
    );
    totalDeleted += res.rowCount;
  };

  if (!timescaleDbEnabled) {
    for (const wf of catalog.workflowsByName.values()) {
      const t = naming.workflowTableNames(wf.name);
      for (const tbl of [
        t.archive,
        t.eventsArchive,
        t.childrenArchive,
        t.linksArchive,
        t.compArchive,
        t.haltsArchive,
      ]) {
        await sweepTable(tbl, "finished_at", wf.retention);
      }
    }
    for (const req of catalog.requestsByName.values()) {
      const t = naming.requestTableNames(req.name);
      for (const tbl of [
        t.archive,
        t.attemptsArchive,
        t.compArchive,
        t.compAttemptsArchive,
      ]) {
        await sweepTable(tbl, "finished_at", req.retention);
      }
    }
    for (const q of catalog.queuesByName.values()) {
      const t = naming.queueTableNames(q.name);
      for (const tbl of [t.archive, t.attemptsArchive]) {
        await sweepTable(tbl, "finished_at", q.retention);
      }
    }
    for (const sched of catalog.schedulesByName.values()) {
      const t = naming.scheduleTableNames(sched.name);
      await sweepTable(t.archive, "finished_at", sched.retention);
    }
  }

  // An idempotency key is held while its record is live or archived, and
  // becomes free once retention removes the archived record.
  for (const wf of catalog.workflowsByName.values()) {
    const t = naming.workflowTableNames(wf.name);
    totalDeleted += await sweepFreedKeys(exec, { schemaName, ...t }, batchSize);
  }
  for (const sched of catalog.schedulesByName.values()) {
    const t = naming.scheduleTableNames(sched.name);
    totalDeleted += await sweepFreedKeys(exec, { schemaName, ...t }, batchSize);
  }

  // An inbox entry that raced with its workflow settling can outlive the
  // workflow; such rows are never read again.
  for (const wf of catalog.workflowsByName.values()) {
    const t = naming.workflowTableNames(wf.name);
    const qInbox = qualifiedTable(schemaName, t.inbox);
    const qLive = qualifiedTable(schemaName, t.live);
    const res = await exec.query(
      `DELETE FROM ${qInbox}
       WHERE ctid IN (
         SELECT w.ctid FROM ${qInbox} w
         WHERE NOT EXISTS (SELECT 1 FROM ${qLive} l WHERE l.id = w.workflow_id)
         LIMIT $1::int
       )`,
      [batchSize],
    );
    totalDeleted += res.rowCount;
  }

  // Likewise an entry for a request or compensation that settled meanwhile.
  for (const req of catalog.requestsByName.values()) {
    const t = naming.requestTableNames(req.name);
    const qInbox = qualifiedTable(schemaName, t.inbox);
    const qLive = qualifiedTable(schemaName, t.live);
    const qCompLive = qualifiedTable(schemaName, t.compLive);
    const res = await exec.query(
      `DELETE FROM ${qInbox}
       WHERE ctid IN (
         SELECT i.ctid FROM ${qInbox} i
         WHERE NOT EXISTS (
             SELECT 1 FROM ${qLive} l WHERE i.target = 'request' AND l.id = i.target_id
           )
           AND NOT EXISTS (
             SELECT 1 FROM ${qCompLive} c WHERE i.target = 'comp' AND c.id = i.target_id
           )
         LIMIT $1::int
       )`,
      [batchSize],
    );
    totalDeleted += res.rowCount;
  }

  // And an entry for a topic consumer deleted meanwhile.
  for (const topic of catalog.topicsByName.values()) {
    const t = naming.topicTableNames(topic.name);
    const qInbox = qualifiedTable(schemaName, t.inbox);
    const qConsumers = qualifiedTable(schemaName, t.consumers);
    const res = await exec.query(
      `DELETE FROM ${qInbox}
       WHERE ctid IN (
         SELECT i.ctid FROM ${qInbox} i
         WHERE NOT EXISTS (SELECT 1 FROM ${qConsumers} c WHERE c.name = i.consumer_name)
         LIMIT $1::int
       )`,
      [batchSize],
    );
    totalDeleted += res.rowCount;
  }

  // Topic records are always swept here, even on TimescaleDB: the sweep
  // advances the purge watermark that offset-expiry detection relies on.
  for (const topic of catalog.topicsByName.values()) {
    if (typeof topic.retention === "number" && topic.retention > 0) {
      const t = naming.topicTableNames(topic.name);
      const qRecords = qualifiedTable(schemaName, t.records);
      const qMeta = qualifiedTable(schemaName, t.meta);
      const res = await exec.query<{ cnt: number }>(
        `WITH deleted AS (
           DELETE FROM ${qRecords}
           WHERE ctid IN (
             SELECT ctid FROM ${qRecords}
             WHERE created_at < NOW() - make_interval(secs => $1::double precision)
             LIMIT $2::int
           )
           RETURNING xid, id
         ),
         max_deleted AS (
           SELECT xid, id FROM deleted ORDER BY xid DESC, id DESC LIMIT 1
         ),
         upd_meta AS (
           UPDATE ${qMeta} m
           SET purged_xid = md.xid,
               purged_id = md.id
           FROM max_deleted md
           WHERE (md.xid, md.id) > (m.purged_xid, m.purged_id)
         )
         SELECT COUNT(*)::int AS cnt FROM deleted`,
        [topic.retention, batchSize],
      );
      totalDeleted += Number(res.rows[0]?.cnt ?? 0);
    }
  }
  // `dead_letters` carries a primary key (`id`) and always sweeps via `deadLetterRetention`.
  for (const q of catalog.queuesByName.values()) {
    if (
      typeof q.deadLetterRetention === "number" &&
      q.deadLetterRetention > 0
    ) {
      const t = naming.queueTableNames(q.name);
      const qDl = qualifiedTable(schemaName, t.deadLetters);
      const qAtt = qualifiedTable(schemaName, t.attemptsLive);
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
        [q.deadLetterRetention, batchSize],
      );
      totalDeleted += Number(res.rows[0]?.cnt ?? 0);
    }
  }

  return totalDeleted;
}
