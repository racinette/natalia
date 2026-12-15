import { SchemaNotProvisionedError } from "natalia/driver";

export interface SqlQueryResult<TRow = Record<string, unknown>> {
  readonly rows: readonly TRow[];
  readonly rowCount: number;
}

export interface SqlExecutor {
  query<TRow = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<SqlQueryResult<TRow>>;
  execMulti(sql: string): Promise<void>;
}

export interface SqlTransport<TRaw> extends SqlExecutor {
  /** Run `fn` in a transaction of the driver's own. */
  transaction<R>(fn: (raw: TRaw, tx: SqlExecutor) => Promise<R>): Promise<R>;
  /**
   * Run `fn`, the caller's code, in a transaction on a connection of its
   * own: an operator session.
   */
  session<R>(fn: (raw: TRaw, tx: SqlExecutor) => Promise<R>): Promise<R>;
  /**
   * Operator reads, which may be slow: kept off the connection the driver's
   * own work runs on.
   */
  readonly reader: SqlExecutor;
  executorFromRaw(raw: TRaw): SqlExecutor;
  listen(
    channel: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>>;
  /**
   * Take the session advisory lock `(namespace, key)` if it is free. Resolves
   * a function that releases it, or `null` if it is held. `onLost` runs once
   * if the session holding the lock ends before it is released.
   */
  acquireAdvisoryLock(
    namespace: number,
    key: number,
    onLost?: () => void,
  ): Promise<(() => Promise<void>) | null>;
  close(): Promise<void>;
}

/** SQLSTATE `undefined_table`. */
const UNDEFINED_TABLE = "42P01";

/**
 * Run a statement, reporting a missing table as storage that was never
 * provisioned rather than as a raw SQL error.
 */
export async function reportingMissingSchema<T>(statement: () => Promise<T>): Promise<T> {
  try {
    return await statement();
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === UNDEFINED_TABLE) {
      throw new SchemaNotProvisionedError((err as Error).message);
    }
    throw err;
  }
}

// =============================================================================
// PGLITE STRUCTURAL TRANSPORT (zero runtime import of `@electric-sql/pglite`)
// =============================================================================

export interface PgliteQueryResultLike<TRow = Record<string, unknown>> {
  readonly rows: TRow[];
  readonly affectedRows?: number;
  readonly rowCount?: number;
}

/**
 * Structural transaction / queryable handle compatible with PGlite's
 * `Transaction` and `PGlite` instances.
 */
export interface PgliteTransactionLike {
  query<TRow = Record<string, unknown>>(
    query: string,
    params?: unknown[],
  ): Promise<PgliteQueryResultLike<TRow>>;
  exec(query: string): Promise<unknown>;
}

/**
 * Structural PGlite database interface compatible with `@electric-sql/pglite`.
 */
export interface PgliteDatabaseLike<
  TTx extends PgliteTransactionLike = PgliteTransactionLike,
> extends PgliteTransactionLike {
  transaction<T>(callback: (tx: TTx) => Promise<T>): Promise<T>;
  listen(
    channel: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>>;
}

function wrapPgliteQueryable(target: PgliteTransactionLike): SqlExecutor {
  return {
    async query<TRow = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<SqlQueryResult<TRow>> {
      const res = await reportingMissingSchema(() =>
        params && params.length > 0
          ? target.query<TRow>(sql, [...params])
          : target.query<TRow>(sql),
      );
      return {
        rows: res.rows,
        rowCount:
          res.rows.length > 0
            ? res.rows.length
            : (res.affectedRows ?? res.rowCount ?? 0),
      };
    },
    async execMulti(sql: string): Promise<void> {
      await target.exec(sql);
    },
  };
}

export function createPgliteTransport<
  TTx extends PgliteTransactionLike = PgliteTransactionLike,
>(db: PgliteDatabaseLike<TTx>): SqlTransport<TTx> {
  const rootExec = wrapPgliteQueryable(db);
  const activeUnlisteners = new Set<() => Promise<void>>();
  const heldLocks = new Set<string>();

  return {
    query: rootExec.query,
    execMulti: rootExec.execMulti,

    executorFromRaw(raw: TTx): SqlExecutor {
      return wrapPgliteQueryable(raw);
    },

    async transaction<R>(
      fn: (raw: TTx, tx: SqlExecutor) => Promise<R>,
    ): Promise<R> {
      return db.transaction(async (tx) => {
        const txExec = wrapPgliteQueryable(tx);
        return fn(tx, txExec);
      });
    },

    // PGlite has one session, shared by the driver and operator sessions.
    reader: rootExec,

    session<R>(fn: (raw: TTx, tx: SqlExecutor) => Promise<R>): Promise<R> {
      return this.transaction(fn);
    },

    async listen(
      channel: string,
      callback: (payload: string) => void,
    ): Promise<() => Promise<void>> {
      const unlisten = await db.listen(channel, callback);
      const wrapped = async () => {
        activeUnlisteners.delete(wrapped);
        await unlisten();
      };
      activeUnlisteners.add(wrapped);
      return wrapped;
    },

    // PGlite's one session lasts as long as the database: no lock is lost.
    async acquireAdvisoryLock(
      namespace: number,
      key: number,
    ): Promise<(() => Promise<void>) | null> {
      const lockKey = `${namespace}:${key}`;
      if (heldLocks.has(lockKey)) {
        return null;
      }
      heldLocks.add(lockKey);
      try {
        const res = await rootExec.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock($1::int, $2::int) AS locked",
          [namespace, key],
        );
        if (!res.rows[0]?.locked) {
          heldLocks.delete(lockKey);
          return null;
        }
      } catch (err) {
        heldLocks.delete(lockKey);
        throw err;
      }

      let released = false;
      return async () => {
        if (released) return;
        released = true;
        heldLocks.delete(lockKey);
        await rootExec
          .query("SELECT pg_advisory_unlock($1::int, $2::int)", [
            namespace,
            key,
          ])
          .catch(() => undefined);
      };
    },

    async close(): Promise<void> {
      for (const unlisten of [...activeUnlisteners]) {
        await unlisten();
      }
      if (heldLocks.size > 0) {
        heldLocks.clear();
        await rootExec
          .query("SELECT pg_advisory_unlock_all()")
          .catch(() => undefined);
      }
    },
  };
}
