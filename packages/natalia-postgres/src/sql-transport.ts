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

/** Backoff for reconnecting a lost listening connection. */
const LISTEN_RECONNECT_MIN_MS = 100;
const LISTEN_RECONNECT_MAX_MS = 5_000;

/** Default for `PgTransportOptions.livenessTimeoutMs`. */
export const DEFAULT_LIVENESS_TIMEOUT_MS = 30_000;

export interface PgTransportOptions {
  /**
   * How long the lock session may go without a sign of life before the
   * server ends it, releasing its locks. The transport sends a heartbeat
   * every third of it, and declares its locks lost by itself once a sixth of
   * it is left without a reply, before the server can end the session.
   */
  readonly livenessTimeoutMs?: number;
}

/**
 * The session settings that bound every state of the lock session by
 * `timeoutMs`: idle, idle in a transaction, running a query (the server
 * checks the client is still there) and sending unacknowledged data.
 */
function livenessSettings(timeoutMs: number): string {
  const checkMs = Math.max(1000, Math.floor(timeoutMs / 3));
  return [
    `SET idle_session_timeout = ${timeoutMs}`,
    `SET idle_in_transaction_session_timeout = ${timeoutMs}`,
    `SET client_connection_check_interval = ${checkMs}`,
    `SET tcp_user_timeout = ${timeoutMs}`,
  ].join("; ");
}

export function createPgPoolTransport(
  pool: Pool,
  options: PgTransportOptions = {},
): SqlTransport<PoolClient> {
  const livenessTimeoutMs = options.livenessTimeoutMs ?? DEFAULT_LIVENESS_TIMEOUT_MS;
  if (!Number.isInteger(livenessTimeoutMs) || livenessTimeoutMs < 3000) {
    throw new RangeError("livenessTimeoutMs must be an integer of at least 3000");
  }
  const heartbeatMs = Math.floor(livenessTimeoutMs / 3);
  const fenceAfterMs = livenessTimeoutMs - Math.floor(livenessTimeoutMs / 6);
  const rootExec = wrapPgQueryable(pool);
  let listenerClient: PoolClient | null = null;
  let listenerPromise: Promise<PoolClient> | null = null;
  let lockClient: PoolClient | null = null;
  let lockClientPromise: Promise<PoolClient> | null = null;
  let endLockSession: ((err?: Error) => void) | null = null;
  /** Held locks, with what to call if their session is lost. */
  const heldLocks = new Map<string, (() => void) | undefined>();
  const channelSubscribers = new Map<string, Set<(payload: string) => void>>();

  const ensureLockClient = async (): Promise<PoolClient> => {
    if (lockClient) {
      return lockClient;
    }
    if (!lockClientPromise) {
      lockClientPromise = pool.connect().then(
        async (client) => {
          let ended = false;
          let heartbeat: NodeJS.Timeout | undefined = undefined;
          let fence: NodeJS.Timeout | undefined;
          // Ends the session for good, and its locks with it. The client is
          // destroyed rather than returned to the pool, where its session
          // settings would end it while idle.
          const end = (err?: Error) => {
            if (ended) return;
            ended = true;
            clearInterval(heartbeat);
            clearTimeout(fence);
            client.release(err ?? true);
            if (lockClient !== client) return;
            lockClient = null;
            lockClientPromise = null;
            endLockSession = null;
            const lost = [...heldLocks.values()];
            heldLocks.clear();
            for (const onLost of lost) onLost?.();
          };
          // An unhandled "error" would crash the process.
          client.on("error", (err) => end(err));
          client.on("end", () => end());
          // The server ends the session `livenessTimeoutMs` after it last
          // answered, which is after the last reply was sent for: ending it
          // here that long after the send, less a margin, stops this side
          // first.
          const armFence = (sentAt: number) => {
            clearTimeout(fence);
            fence = setTimeout(
              () => end(new Error("Lock session went without a heartbeat reply")),
              Math.max(0, sentAt + fenceAfterMs - Date.now()),
            );
            fence.unref();
          };
          let beating = false;
          const beat = () => {
            if (beating || ended) return;
            beating = true;
            const sentAt = Date.now();
            client.query("SELECT 1").then(
              () => {
                beating = false;
                if (!ended) armFence(sentAt);
              },
              (err: unknown) => {
                beating = false;
                end(err instanceof Error ? err : new Error(String(err)));
              },
            );
          };
          const settingsSentAt = Date.now();
          try {
            await client.query(livenessSettings(livenessTimeoutMs));
          } catch (err) {
            end(err instanceof Error ? err : new Error(String(err)));
          }
          if (ended) {
            lockClientPromise = null;
            throw new Error("The lock session ended while it was being set up");
          }
          lockClient = client;
          endLockSession = end;
          armFence(settingsSentAt);
          heartbeat = setInterval(beat, heartbeatMs);
          heartbeat.unref();
          return client;
        },
        (err: unknown) => {
          lockClientPromise = null;
          throw err;
        },
      );
    }
    return lockClientPromise;
  };

  let closed = false;
  // A listening connection was lost: notifications sent since then are gone.
  let listenerLost = false;
  let reconnectTimer: NodeJS.Timeout | null = null;
  let reconnectDelayMs = LISTEN_RECONNECT_MIN_MS;

  const quoteChannel = (channel: string) => `"${channel.replaceAll('"', '""')}"`;

  /** Tell every subscriber to look again: notifications may have been lost. */
  const resyncSubscribers = () => {
    for (const subs of channelSubscribers.values()) {
      for (const cb of [...subs]) cb("");
    }
  };

  const scheduleReconnect = () => {
    if (reconnectTimer || closed || channelSubscribers.size === 0) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      ensureListener().catch(() => {
        reconnectDelayMs = Math.min(reconnectDelayMs * 2, LISTEN_RECONNECT_MAX_MS);
        scheduleReconnect();
      });
    }, reconnectDelayMs);
    reconnectTimer.unref();
  };

  const onListenerLost = (client: PoolClient, err?: Error) => {
    if (listenerClient !== client) return;
    listenerClient = null;
    listenerPromise = null;
    listenerLost = true;
    // Discard the broken connection rather than return it to the pool.
    client.release(err ?? true);
    scheduleReconnect();
  };

  const ensureListener = async (): Promise<PoolClient> => {
    if (listenerClient) {
      return listenerClient;
    }
    if (!listenerPromise) {
      listenerPromise = (async () => {
        const client = await pool.connect();
        client.on("notification", (msg) => {
          const subs = channelSubscribers.get(msg.channel);
          if (subs) {
            const payload = msg.payload ?? "";
            for (const cb of [...subs]) {
              cb(payload);
            }
          }
        });
        // An unhandled "error" would crash the process; a dropped listening
        // connection is reconnected instead.
        client.on("error", (err) => onListenerLost(client, err));
        client.on("end", () => onListenerLost(client));
        try {
          for (const channel of channelSubscribers.keys()) {
            await client.query(`LISTEN ${quoteChannel(channel)}`);
          }
        } catch (err) {
          client.release(err instanceof Error ? err : true);
          throw err;
        }
        listenerClient = client;
        reconnectDelayMs = LISTEN_RECONNECT_MIN_MS;
        if (listenerLost) {
          listenerLost = false;
          resyncSubscribers();
        }
        return client;
      })().catch((err: unknown) => {
        listenerPromise = null;
        throw err;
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
        await client.query(`LISTEN ${quoteChannel(channel)}`);
      }
      return async () => {
        const current = channelSubscribers.get(channel);
        if (!current) return;
        current.delete(callback);
        if (current.size === 0) {
          channelSubscribers.delete(channel);
          if (listenerClient) {
            await listenerClient
              .query(`UNLISTEN ${quoteChannel(channel)}`)
              .catch(() => undefined);
          }
        }
      };
    },

    async acquireAdvisoryLock(
      namespace: number,
      key: number,
      onLost?: () => void,
    ): Promise<(() => Promise<void>) | null> {
      const lockKey = `${namespace}:${key}`;
      if (heldLocks.has(lockKey)) {
        return null;
      }
      heldLocks.set(lockKey, onLost);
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
      closed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (listenerClient) {
        const client = listenerClient;
        listenerClient = null;
        listenerPromise = null;
        channelSubscribers.clear();
        client.release();
      }
      if (lockClient) {
        const client = lockClient;
        const end = endLockSession;
        lockClient = null;
        lockClientPromise = null;
        endLockSession = null;
        heldLocks.clear();
        await client.query("SELECT pg_advisory_unlock_all()").catch(() => undefined);
        end?.();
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
