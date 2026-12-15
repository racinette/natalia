import type { Pool, PoolClient } from "pg";
import type { BackendStorageDriver, RuntimeClock } from "natalia/driver";
import { createPgPoolTransport } from "./pg-transport";
import { createSqlStorageDriver } from "./postgres-backend";
import type { TableNameOverrides } from "./table-names";

export { CommitOutcomeUnknownError } from "./pg-transport";
export {
  InvalidTableNameError,
  TableNaming,
  type TableNameOverrides,
} from "./table-names";

export interface PostgresDriverConfig {
  /** Node-postgres (`pg`) connection pool. */
  readonly pool: Pool;
  /** Target PostgreSQL schema for Natalia tables (default: `"workflows"`). */
  readonly schemaName?: string;
  /** Table names for definitions whose own name cannot be used as one. */
  readonly tableNames?: TableNameOverrides;
  /**
   * How a worker's liveness is enforced. `timeoutMs` (default 30 s, at least
   * 3 s) bounds how long a worker's database session may go without a sign
   * of life before the server ends it, which frees its work for other
   * engines. The driver sends a heartbeat every third of it, and a worker
   * that gets no reply stops its runs a sixth of it before the server can
   * end its session.
   */
  readonly liveness?: { readonly timeoutMs?: number };
  /**
   * For tests: a `VirtualClock` (from `natalia/testing`) to run storage on
   * instead of the database clock, so moving the clock moves every stored and
   * compared time (sleeps, retries, deadlines, schedule ticks,
   * retention). Default: the database clock.
   */
  readonly clock?: RuntimeClock;
}

export type PostgresStorageDriver = BackendStorageDriver<PoolClient>;

/**
 * Create a PostgreSQL storage driver backed by a `pg.Pool`.
 *
 * `client.adoptSession(poolClient)` accepts an open `pg.PoolClient` transaction.
 */
export function createPostgresDriver(
  config: PostgresDriverConfig,
): PostgresStorageDriver {
  const transport = createPgPoolTransport(config.pool, {
    livenessTimeoutMs: config.liveness?.timeoutMs,
  });
  return createSqlStorageDriver(
    transport,
    config.schemaName ?? "workflows",
    config.tableNames,
    config.clock,
  );
}
