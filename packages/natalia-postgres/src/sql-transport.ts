import type { Pool, PoolClient } from "pg";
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
  transaction<R>(fn: (raw: TRaw, tx: SqlExecutor) => Promise<R>): Promise<R>;
  executorFromRaw(raw: TRaw): SqlExecutor;
  listen(
    channel: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void>>;
  acquireAdvisoryLock(
    namespace: number,
    key: number,
  ): Promise<(() => Promise<void>) | null>;
  close(): Promise<void>;
}

// =============================================================================
// NODE-POSTGRES (`pg.Pool` / `pg.PoolClient`) TRANSPORT
// =============================================================================

/** SQLSTATE `undefined_table`. */
const UNDEFINED_TABLE = "42P01";

/**
 * Run a statement, reporting a missing table as storage that was never
 * provisioned rather than as a raw SQL error.
 */
async function reportingMissingSchema<T>(statement: () => Promise<T>): Promise<T> {
  try {
    return await statement();
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === UNDEFINED_TABLE) {
      throw new SchemaNotProvisionedError((err as Error).message);
    }
    throw err;
  }
}

function wrapPgQueryable(client: {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
}): SqlExecutor {
  return {
    async query<TRow = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<SqlQueryResult<TRow>> {
      const res = await reportingMissingSchema(() =>
        params && params.length > 0
          ? client.query(sql, [...params])
          : client.query(sql),
      );
      return {
        rows: res.rows as TRow[],
        rowCount: res.rowCount ?? res.rows.length,
      };
    },
    async execMulti(sql: string): Promise<void> {
      await client.query(sql);
    },
  };
}

export function createPgPoolTransport(pool: Pool): SqlTransport<PoolClient> {
  const rootExec = wrapPgQueryable(pool);
  let listenerClient: PoolClient | null = null;
  let listenerPromise: Promise<PoolClient> | null = null;
  let lockClient: PoolClient | null = null;
  let lockClientPromise: Promise<PoolClient> | null = null;
  const heldLocks = new Set<string>();
  const channelSubscribers = new Map<string, Set<(payload: string) => void>>();

  const ensureLockClient = async (): Promise<PoolClient> => {
    if (lockClient) {
      return lockClient;
    }
    if (!lockClientPromise) {
      lockClientPromise = pool.connect().then((client) => {
        lockClient = client;
        return client;
      });
    }
    return lockClientPromise;
  };

  const ensureListener = async (): Promise<PoolClient> => {
    if (listenerClient) {
      return listenerClient;
    }
    if (!listenerPromise) {
      listenerPromise = pool.connect().then((client) => {
        client.on("notification", (msg) => {
          const subs = channelSubscribers.get(msg.channel);
          if (subs) {
            const payload = msg.payload ?? "";
            for (const cb of subs) {
              cb(payload);
            }
          }
        });
        listenerClient = client;
        return client;
      });
    }
    return listenerPromise;
  };

  return {
    query: rootExec.query,
    execMulti: rootExec.execMulti,

    executorFromRaw(raw: PoolClient): SqlExecutor {
      return wrapPgQueryable(raw);
    },

    async transaction<R>(
      fn: (raw: PoolClient, tx: SqlExecutor) => Promise<R>,
    ): Promise<R> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const txExec = wrapPgQueryable(client);
        const result = await fn(client, txExec);
        await client.query("COMMIT");
        return result;
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Ignore rollback failure so original error propagates.
        }
        throw err;
      } finally {
        client.release();
      }
    },

    async listen(
      channel: string,
      callback: (payload: string) => void,
    ): Promise<() => Promise<void>> {
      const client = await ensureListener();
      let subs = channelSubscribers.get(channel);
      const isFirst = !subs || subs.size === 0;
      if (!subs) {
        subs = new Set();
        channelSubscribers.set(channel, subs);
      }
      subs.add(callback);
      if (isFirst) {
        await client.query(`LISTEN "${channel.replaceAll('"', '""')}"`);
      }
      return async () => {
        const current = channelSubscribers.get(channel);
        if (!current) return;
        current.delete(callback);
        if (current.size === 0) {
          channelSubscribers.delete(channel);
          if (listenerClient) {
            await listenerClient.query(
              `UNLISTEN "${channel.replaceAll('"', '""')}"`,
            );
          }
        }
      };
    },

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
        const client = await ensureLockClient();
        const res = await client.query<{ locked: boolean }>(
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
        if (lockClient) {
          await lockClient
            .query("SELECT pg_advisory_unlock($1::int, $2::int)", [
              namespace,
              key,
            ])
            .catch(() => undefined);
        }
      };
    },

    async close(): Promise<void> {
      if (listenerClient) {
        const client = listenerClient;
        listenerClient = null;
        listenerPromise = null;
        channelSubscribers.clear();
        client.release();
      }
      if (lockClient) {
        const client = lockClient;
        lockClient = null;
        lockClientPromise = null;
        heldLocks.clear();
        await client.query("SELECT pg_advisory_unlock_all()").catch(() => undefined);
        client.release();
      }
    },
  };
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
