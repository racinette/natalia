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

// =============================================================================
// POSTGRES RETENTION & GC CONFIGURATION
// =============================================================================

/** Retention duration in seconds for PostgreSQL tables, or `null` to retain indefinitely. */
export type PostgresRetentionValue = number | null;

/**
 * Per-category PostgreSQL retention durations (in seconds, or `null` to retain
 * indefinitely). Any omitted category defaults to `null`, except `topicAttempts`,
 * which inherits `topics` when omitted.
 */
export interface PostgresRetentionPolicy {
  /** Archive retention in seconds for terminal workflows, events, and halts (`null` = forever). */
  readonly workflows?: PostgresRetentionValue;
  /** Archive retention in seconds for terminal requests, compensations, and attempts (`null` = forever). */
  readonly requests?: PostgresRetentionValue;
  /** Archive retention in seconds for processed queue messages and attempts (`null` = forever). */
  readonly queues?: PostgresRetentionValue;
  /** Retention in seconds for dead-lettered queue messages (`null` = forever). */
  readonly deadLetters?: PostgresRetentionValue;
  /** Retention in seconds for topic records from publish (`null` = forever). */
  readonly topics?: PostgresRetentionValue;
  /**
   * Retention in seconds for settled topic consumer attempts (`undefined`
   * inherits `topics`; `null` keeps consumer attempts until the consumer is deleted).
   */
  readonly topicAttempts?: PostgresRetentionValue;
  /** Archive retention in seconds for deleted schedules (`null` = forever). */
  readonly schedules?: PostgresRetentionValue;
}

/**
 * PostgreSQL driver retention configuration:
 * - A scalar duration sets `workflows`, `requests`, `queues`, `topics`,
 *   `topicAttempts`, and `schedules` while keeping `deadLetters` indefinitely.
 * - An object sets each category independently.
 */
export type PostgresRetentionConfig =
  | PostgresRetentionValue
  | PostgresRetentionPolicy;

/** Normalized PostgreSQL retention policy with every category resolved to `number | null`. */
export interface ResolvedPostgresRetentionPolicy {
  readonly workflows: PostgresRetentionValue;
  readonly requests: PostgresRetentionValue;
  readonly queues: PostgresRetentionValue;
  readonly deadLetters: PostgresRetentionValue;
  readonly topics: PostgresRetentionValue;
  readonly topicAttempts: PostgresRetentionValue;
  readonly schedules: PostgresRetentionValue;
}

/** Background retention sweep configuration for PostgreSQL / PGlite drivers. */
export interface PostgresGcConfig {
  /**
   * Interval in seconds between automatic retention sweeps, or `null` to
   * disable background sweeping (e.g. when running `driver.runGarbageCollection()`
   * from an external cron job or relying purely on TimescaleDB chunk policies).
   *
   * Defaults to `3600` (1 hour) on `createPostgresDriver` when any retention
   * policy is configured and not using a virtual clock, and `null` otherwise.
   */
  readonly intervalSeconds?: number | null;
  /** Maximum expired rows deleted per table per sweep pass (default: `1000`). */
  readonly batchSize?: number;
  /** Optional callback invoked if a background sweep fails. */
  readonly onError?: (error: unknown) => void;
}

function validatePostgresRetentionValue(value: unknown, label: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${label} must be a non-negative number (seconds) or null`);
  }
}

export function resolvePostgresRetentionPolicy(
  config: PostgresRetentionConfig | undefined,
): ResolvedPostgresRetentionPolicy {
  if (config === undefined || config === null) {
    return {
      workflows: null,
      requests: null,
      queues: null,
      deadLetters: null,
      topics: null,
      topicAttempts: null,
      schedules: null,
    };
  }
  if (typeof config === "number") {
    validatePostgresRetentionValue(config, "Retention");
    return {
      workflows: config,
      requests: config,
      queues: config,
      deadLetters: null,
      topics: config,
      topicAttempts: config,
      schedules: config,
    };
  }
  validatePostgresRetentionValue(config.workflows, "Workflow retention");
  validatePostgresRetentionValue(config.requests, "Request retention");
  validatePostgresRetentionValue(config.queues, "Queue retention");
  validatePostgresRetentionValue(config.deadLetters, "Dead-letter retention");
  validatePostgresRetentionValue(config.topics, "Topic retention");
  validatePostgresRetentionValue(config.topicAttempts, "Topic attempt retention");
  validatePostgresRetentionValue(config.schedules, "Schedule retention");
  const topics = config.topics ?? null;
  const topicAttempts =
    config.topicAttempts === undefined ? topics : config.topicAttempts;
  return {
    workflows: config.workflows ?? null,
    requests: config.requests ?? null,
    queues: config.queues ?? null,
    deadLetters: config.deadLetters ?? null,
    topics,
    topicAttempts,
    schedules: config.schedules ?? null,
  };
}

/** Whether at least one retention category has a positive finite duration. */
export function hasConfiguredPostgresRetention(
  policy: ResolvedPostgresRetentionPolicy,
): boolean {
  return (
    (typeof policy.workflows === "number" && policy.workflows > 0) ||
    (typeof policy.requests === "number" && policy.requests > 0) ||
    (typeof policy.queues === "number" && policy.queues > 0) ||
    (typeof policy.deadLetters === "number" && policy.deadLetters > 0) ||
    (typeof policy.topics === "number" && policy.topics > 0) ||
    (typeof policy.topicAttempts === "number" && policy.topicAttempts > 0) ||
    (typeof policy.schedules === "number" && policy.schedules > 0)
  );
}

/**
 * Batched retention sweep across static Natalia tables: archive tables on
 * standard PostgreSQL (TimescaleDB drops their chunks instead), freed
 * idempotency keys, topic records everywhere (advancing per-topic purge
 * watermarks), settled topic attempts, and dead letters when configured.
 */
export async function sweepPostgresExpiredRows(
  exec: SqlExecutor,
  schemaName: string,
  retention: ResolvedPostgresRetentionPolicy,
  batchSize = DEFAULT_RETENTION_BATCH_SIZE,
): Promise<number> {
  const timescaleDbEnabled = await detectTimescaleDb(exec);
  let totalDeleted = 0;

  const sweepTable = async (
    tableName: string,
    timeCol: string,
    seconds: PostgresRetentionValue,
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
  }

  // Sweep settled topic consumer attempts past `retention.topicAttempts`,
  // keeping any row still referenced as a consumer's current attempt.
  if (
    typeof retention.topicAttempts === "number" &&
    retention.topicAttempts > 0
  ) {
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
      [retention.topicAttempts, batchSize],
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
