import type { Pool, PoolClient } from "pg";
import type { BackendStorageDriver } from "natalia/driver";
import { createPgPoolTransport } from "./sql-transport";
import { createSqlStorageDriver } from "./postgres-backend";
import type { TableNameOverrides } from "./table-names";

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
  const transport = createPgPoolTransport(config.pool);
  return createSqlStorageDriver(
    transport,
    config.schemaName ?? "workflows",
    config.tableNames,
  );
}
