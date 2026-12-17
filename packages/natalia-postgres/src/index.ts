import type { ClientBase, ClientConfig, PoolConfig } from "pg";
import type { BackendStorageDriver, RuntimeClock } from "natalia/driver";
import { createPgTransport } from "./pg-transport";
import { createSqlStorageDriver } from "./postgres-backend";
import { createSyncedClock, type SyncedClock } from "./synced-clock";
import type { TableNameOverrides } from "./table-names";
import type { PgTopicCursor } from "./topics";

export { CommitOutcomeUnknownError } from "./pg-transport";
export { UnstorableValueError } from "./pg-storable";
export type { PgTopicCursor } from "./topics";
export {
  InvalidTableNameError,
  TableNaming,
  type TableNameOverrides,
} from "./table-names";

const DEFAULT_RECONCILE_INTERVAL_MS = 10_000;

export interface PostgresDriverConfig {
  /**
   * The database, as a connection string or `pg` client settings. The driver
   * keeps one connection to it for its own work (see `liveness`), and opens
   * its operator pool with the same settings.
   */
  readonly connection: string | ClientConfig;
  /**
   * The pool for operator reads (`find`, `count`, `fetchRow`, ...) and
   * operator sessions (`client.session`), opened on first use. It takes the
   * `connection` settings unless these say otherwise; its transactions are
   * read-only unless a session writes, and its statements time out after
   * 60 s unless `statement_timeout` is given.
   */
  readonly operator?: PoolConfig;
  /** Target PostgreSQL schema for Natalia tables (default: `"workflows"`). */
  readonly schemaName?: string;
  /** Table names for definitions whose own name cannot be used as one. */
  readonly tableNames?: TableNameOverrides;
  /**
   * How a worker's liveness is enforced. `timeoutMs` (default 30 s, at least
   * 3 s) bounds how long the driver's connection may go without a sign of
   * life before the server ends it, which frees its engines' work for other
   * engines. The driver sends a heartbeat when the connection has been quiet
   * for a third of it, and an engine that gets no reply stops its runs a
   * sixth of it before the server can end the session.
   */
  readonly liveness?: { readonly timeoutMs?: number };
  /** How long the driver's statements wait for a row lock (default 5 s). */
  readonly lockTimeoutMs?: number;
  /**
   * How often the driver reconciles with PostgreSQL in the background:
   * reaps crashed peer worker registrations and emits a resync event to active
   * subscribers (catching missed notifications, peer crashes, or out-of-band
   * writes to Natalia's tables).
   *
   * Set to `null` to disable background reconciliation (also disabled
   * automatically under a virtual clock).
   *
   * @default 10000
   */
  readonly reconcileIntervalMs?: number | null;
  /**
   * For tests: a `VirtualClock` (from `natalia/testing`) to run storage on
   * instead of the database clock, so moving the clock moves every stored and
   * compared time (sleeps, retries, deadlines, schedule ticks,
   * retention). Default: the database clock.
   */
  readonly clock?: RuntimeClock;
}

export type PostgresStorageDriver = BackendStorageDriver<ClientBase, PgTopicCursor>;

/**
 * Create a PostgreSQL storage driver.
 *
 * `client.adoptSession(pgClient)` accepts any `pg` client (a `Client` or a
 * `PoolClient`) with an open transaction.
 */
export function createPostgresDriver(
  config: PostgresDriverConfig,
): PostgresStorageDriver {
  const reconcileIntervalMs =
    config.reconcileIntervalMs === undefined
      ? DEFAULT_RECONCILE_INTERVAL_MS
      : config.reconcileIntervalMs;

  if (config.clock !== undefined) {
    const transport = createPgTransport({
      connection: config.connection,
      operator: config.operator,
      livenessTimeoutMs: config.liveness?.timeoutMs,
      lockTimeoutMs: config.lockTimeoutMs,
    });
    return createSqlStorageDriver(
      transport,
      config.schemaName ?? "workflows",
      config.tableNames,
      config.clock,
      reconcileIntervalMs,
    );
  }

  let syncedClock: SyncedClock | null = null;
  const transport = createPgTransport({
    connection: config.connection,
    operator: config.operator,
    livenessTimeoutMs: config.liveness?.timeoutMs,
    lockTimeoutMs: config.lockTimeoutMs,
    onClockSample: (sample) => syncedClock?.recordSample(sample),
  });
  const clock = createSyncedClock({
    fetchSample: () => transport.sampleClock(),
  });
  syncedClock = clock;
  return createSqlStorageDriver(
    transport,
    config.schemaName ?? "workflows",
    config.tableNames,
    clock,
    reconcileIntervalMs,
  );
}
