import type { RuntimeClock } from "natalia/driver";
import {
  createSqlStorageDriver,
  type SqlStorageDriver,
} from "./postgres-backend";
import {
  resolvePostgresRetentionPolicy,
  type PostgresGcConfig,
  type PostgresRetentionConfig,
} from "./retention-sweep";
import {
  createPgliteTransport,
  type PgliteDatabaseLike,
  type PgliteTransactionLike,
} from "./sql-transport";

export { UnstorableValueError } from "./pg-storable";
export { NATALIA_TABLES, type NataliaTableKey } from "./ddl";
export type { PgTopicCursor } from "./topics";
export type {
  PostgresGcConfig,
  PostgresRetentionConfig,
  PostgresRetentionPolicy,
  PostgresRetentionValue,
} from "./retention-sweep";

export type {
  PgliteDatabaseLike,
  PgliteQueryResultLike,
  PgliteTransactionLike,
} from "./sql-transport";

export interface PgliteDriverConfig<
  TTx extends PgliteTransactionLike = PgliteTransactionLike,
> {
  /** In-process `PGlite` database instance. */
  readonly db: PgliteDatabaseLike<TTx>;
  /** Target PostgreSQL schema for Natalia tables (default: `"workflows"`). */
  readonly schemaName?: string;
  /**
   * PostgreSQL retention policy for archive tables, topic records/attempts,
   * and dead-lettered queue messages. Defaults to keeping everything indefinitely.
   */
  readonly retention?: PostgresRetentionConfig;
  /**
   * Optional background retention sweep settings. PGlite runs in-process, so
   * background sweeping is disabled by default (`intervalSeconds: null`); call
   * `driver.runGarbageCollection()` explicitly or set `intervalSeconds`.
   */
  readonly gc?: PostgresGcConfig;
  /**
   * Optional background reconciliation interval in milliseconds. PGlite runs
   * in-process with lossless notifications, so background reconciliation is
   * disabled by default (`null`).
   */
  readonly reconcileIntervalMs?: number | null;
  /**
   * For tests: a `VirtualClock` (from `natalia/testing`) to run storage on
   * instead of the database clock, so moving the clock moves every stored and
   * compared time (sleeps, retries, leases, deadlines, schedule ticks,
   * retention). Default: the database clock.
   */
  readonly clock?: RuntimeClock;
}

export type PgliteStorageDriver<
  TTx extends PgliteTransactionLike = PgliteTransactionLike,
> = SqlStorageDriver<TTx>;

/**
 * Create a PostgreSQL storage driver backed by an in-process `PGlite` instance.
 *
 * `client.adoptSession(tx)` accepts the `Transaction` handle from `db.transaction(async (tx) => ...)`.
 */
export function createPgliteDriver<
  TTx extends PgliteTransactionLike = PgliteTransactionLike,
>(config: PgliteDriverConfig<TTx>): PgliteStorageDriver<TTx> {
  const retention = resolvePostgresRetentionPolicy(config.retention);
  const transport = createPgliteTransport(config.db);
  return createSqlStorageDriver(
    transport,
    config.schemaName ?? "workflows",
    retention,
    config.clock,
    config.reconcileIntervalMs ?? null,
    { ...config.gc, intervalSeconds: config.gc?.intervalSeconds ?? null },
  );
}
