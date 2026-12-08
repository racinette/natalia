import type { Pool, PoolClient } from "pg";
import type { BackendStorageDriver } from "../internal/storage-backend";
import { createPgPoolTransport } from "./postgres/sql-transport";
import { createSqlStorageDriver } from "./postgres/postgres-backend";

export interface PostgresDriverConfig {
  /** Node-postgres (`pg`) connection pool. */
  readonly pool: Pool;
  /** Target PostgreSQL schema for Natalia tables (default: `"workflows"`). */
  readonly schemaName?: string;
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
  return createSqlStorageDriver(transport, config.schemaName ?? "workflows");
}
