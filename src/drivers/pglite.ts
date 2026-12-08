import type { BackendStorageDriver } from "../internal/storage-backend";
import {
  createPgliteTransport,
  type PgliteDatabaseLike,
  type PgliteTransactionLike,
} from "./postgres/sql-transport";
import { createSqlStorageDriver } from "./postgres/postgres-backend";

export type {
  PgliteDatabaseLike,
  PgliteQueryResultLike,
  PgliteTransactionLike,
} from "./postgres/sql-transport";

export interface PgliteDriverConfig<
  TTx extends PgliteTransactionLike = PgliteTransactionLike,
> {
  /** In-process `PGlite` database instance. */
  readonly db: PgliteDatabaseLike<TTx>;
  /** Target PostgreSQL schema for Natalia tables (default: `"workflows"`). */
  readonly schemaName?: string;
}

export type PgliteStorageDriver<
  TTx extends PgliteTransactionLike = PgliteTransactionLike,
> = BackendStorageDriver<TTx>;

/**
 * Create a PostgreSQL storage driver backed by an in-process `PGlite` instance.
 *
 * `client.adoptSession(tx)` accepts the `Transaction` handle from `db.transaction(async (tx) => ...)`.
 */
export function createPgliteDriver<
  TTx extends PgliteTransactionLike = PgliteTransactionLike,
>(config: PgliteDriverConfig<TTx>): PgliteStorageDriver<TTx> {
  const transport = createPgliteTransport(config.db);
  return createSqlStorageDriver(transport, config.schemaName ?? "workflows");
}
