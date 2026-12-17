import { AsyncLocalStorage } from "node:async_hooks";
import { Client, Pool, type ClientBase, type ClientConfig, type PoolConfig } from "pg";
import { MS_PER_SECOND } from "natalia/driver";
import {
  reportingMissingSchema,
  type SqlExecutor,
  type SqlQueryResult,
  type SqlTransport,
} from "./sql-transport";
import type { ClockSample } from "./synced-clock";

/** Default for `PgTransportOptions.livenessTimeoutMs`. */
export const DEFAULT_LIVENESS_TIMEOUT_MS = 30_000;

/** Default for `PgTransportOptions.lockTimeoutMs`. */
export const DEFAULT_LOCK_TIMEOUT_MS = 5_000;

/** Default `statement_timeout` of operator reads. */
export const DEFAULT_OPERATOR_STATEMENT_TIMEOUT_MS = 60_000;

/** Default interval between clock-offset refresh samples under load. */
export const DEFAULT_CLOCK_SYNC_INTERVAL_MS = 30_000;

export interface PgTransport extends SqlTransport<ClientBase> {
  /** Sample the remote PostgreSQL clock directly over the transport connection. */
  sampleClock(): Promise<ClockSample>;
}

export interface PgTransportOptions {
  /** The connection the driver does its own work over. */
  readonly connection: string | ClientConfig;
  /**
   * The pool operator reads and operator sessions use, opened on first use.
   * It connects as `connection` does unless told otherwise; its transactions
   * are read-only by default and its statements time out after 60 s unless
   * `statement_timeout` says otherwise.
   */
  readonly operator?: PoolConfig;
  /**
   * How long the connection may go without a sign of life before the server
   * ends it, releasing its locks. The transport sends a heartbeat every third
   * of it, and ends the connection by itself once a sixth of it is left
   * without a reply, before the server can.
   */
  readonly livenessTimeoutMs?: number;
  /** How long a statement on the connection waits for a lock (`lock_timeout`). */
  readonly lockTimeoutMs?: number;
  /**
   * Callback invoked whenever the transport probes `clock_timestamp()` (on
   * connect/reconnect, idle heartbeats, and periodic busy refreshes).
   */
  readonly onClockSample?: (sample: ClockSample) => void;
  /** How often to refresh the remote clock offset when the connection is busy. */
  readonly clockSyncIntervalMs?: number;
}

/** Minimum allowed `livenessTimeoutMs`. */
const MIN_LIVENESS_TIMEOUT_MS = 3_000;

/** Fractions of `livenessTimeoutMs` for connection checks, heartbeats, and local fencing. */
const LIVENESS_HEARTBEAT_DIVISOR = 3;
const LIVENESS_FENCE_MARGIN_DIVISOR = 6;
const MIN_CONNECTION_CHECK_INTERVAL_MS = MS_PER_SECOND;

/** Backoff for reconnecting a lost connection that has listeners. */
const RECONNECT_MIN_MS = 100;
const RECONNECT_MAX_MS = 5_000;
const RECONNECT_BACKOFF_MULTIPLIER = 2;

/** The most operations committed together. */
const MAX_BATCH = 64;
const CONTENTION_BATCH_SHRINK_DIVISOR = 4;
const SETTLE_BATCH_GROWTH_MULTIPLIER = 2;

/** How often an operation that lost a lock conflict is tried again. */
const MAX_CONTENTION_RETRIES = 5;

/** SQLSTATEs of a lock conflict: `deadlock_detected`, `lock_not_available`. */
const CONTENTION = new Set(["40P01", "55P03"]);

/** How often a batch whose connection was lost is tried again. */
const MAX_CONNECTION_RETRIES = 3;

/** How long to wait for a lost connection's last transaction to end. */
const XACT_STATUS_WAIT_MS = 10_000;
const XACT_STATUS_POLL_MS = 50;

/** Maximum distinct SQL strings promoted to named prepared statements per scope. */
const MAX_PREPARED_STATEMENTS = 256;

/** Maximum distinct SQL strings tracked for two-hit promotion. */
const MAX_SEEN_STATEMENTS = 1024;

/** Single query/DML statements eligible for server-side prepared statements. */
const PREPARABLE_SQL = /^\s*(?:select|with|insert|update|delete)\b/i;

const XID_QUERY = {
  name: "nt_xid",
  text: "SELECT pg_current_xact_id_if_assigned()::text AS xid",
} as const;

interface QueryConfig {
  readonly name?: string;
  readonly text: string;
  readonly values?: unknown[];
}

interface Queryable {
  query(
    text: string | QueryConfig,
    values?: unknown[],
  ): Promise<{ rows: unknown[]; rowCount: number | null }>;
}

/**
 * Bounded two-hit prepared-statement registry. A SQL string is assigned a
 * stable server-side name on its second execution (up to
 * `MAX_PREPARED_STATEMENTS`), so one-off queries (ad-hoc filters, DDL,
 * virtual-clock literals) never consume session statement slots while hot
 * queries skip parse and generic-plan overhead.
 */
class PreparedStatementCache {
  private readonly prepared = new Map<string, string>();
  private readonly seen = new Set<string>();
  private nextId = 0;

  constructor(private readonly prefix: string) {}

  nameFor(sql: string): string | undefined {
    const existing = this.prepared.get(sql);
    if (existing !== undefined) return existing;
    if (this.prepared.size >= MAX_PREPARED_STATEMENTS) return undefined;
    if (sql.includes(";") || !PREPARABLE_SQL.test(sql)) return undefined;
    if (!this.seen.has(sql)) {
      if (this.seen.size >= MAX_SEEN_STATEMENTS) this.seen.clear();
      this.seen.add(sql);
      return undefined;
    }
    this.seen.delete(sql);
    const name = `${this.prefix}_${++this.nextId}`;
    this.prepared.set(sql, name);
    return name;
  }
}

/**
 * Whether `err` means the connection was lost: a connection exception, the
 * server ending the session (shutdown, termination, a session timeout), or
 * the socket closing.
 */
function isConnectionLoss(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "string") {
    return code.startsWith("08") || ["57P01", "57P02", "57P03", "57P05", "25P03"].includes(code);
  }
  const message = err instanceof Error ? err.message : "";
  return /Connection terminated|connection is closed|not queryable|ECONNRESET|EPIPE|went without a reply/i.test(message);
}

/** Not known to be committed or not: the connection was lost during COMMIT. */
interface InDoubt {
  readonly xid: string;
  readonly settle: () => void;
  readonly retry: () => void;
  /** Fail every operation of the batch: whether it committed is unknown. */
  readonly fail: (err: Error) => void;
}

/** A batch whose commit can be neither confirmed nor ruled out. */
export class CommitOutcomeUnknownError extends Error {
  constructor(detail: string) {
    super(`Whether the transaction committed is unknown: ${detail}`);
    this.name = "CommitOutcomeUnknownError";
  }
}

/**
 * The session settings of the connection: every state of the session is
 * bounded by `timeoutMs` (idle, idle in a transaction, running a query, which
 * the server checks the client is still there for, and sending
 * unacknowledged data), and lock waits by `lockTimeoutMs`.
 */
function sessionSettings(timeoutMs: number, lockTimeoutMs: number): string {
  const checkMs = Math.max(
    MIN_CONNECTION_CHECK_INTERVAL_MS,
    Math.floor(timeoutMs / LIVENESS_HEARTBEAT_DIVISOR),
  );
  return [
    `SET idle_session_timeout = ${timeoutMs}`,
    `SET idle_in_transaction_session_timeout = ${timeoutMs}`,
    `SET client_connection_check_interval = ${checkMs}`,
    `SET tcp_user_timeout = ${timeoutMs}`,
    `SET lock_timeout = ${lockTimeoutMs}`,
  ].join("; ");
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

function pgExecutor(
  client: Queryable,
  prepared?: PreparedStatementCache,
): SqlExecutor {
  return {
    async query<TRow = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ): Promise<SqlQueryResult<TRow>> {
      const name = prepared?.nameFor(sql);
      const values = params && params.length > 0 ? [...params] : undefined;
      const res = await reportingMissingSchema(() =>
        name
          ? client.query({ name, text: sql, values })
          : values
            ? client.query(sql, values)
            : client.query(sql),
      );
      return { rows: res.rows as TRow[], rowCount: res.rowCount ?? res.rows.length };
    },
    async execMulti(sql: string): Promise<void> {
      await client.query(sql);
    },
  };
}

/** A unit of work on the connection. */
interface Operation {
  /** Run inside the batch's transaction. */
  readonly transactional: boolean;
  /** Failed in a batch with others: run in a transaction of its own. */
  alone: boolean;
  run(client: ClientBase, exec: SqlExecutor): Promise<unknown>;
  resolve(value: unknown): void;
  reject(err: unknown): void;
  retries: number;
  connectionRetries: number;
}

/** Set while an operation runs: the connection is busy with it. */
const runningOperation = new AsyncLocalStorage<true>();

/**
 * A SQL transport for `pg` that does all of the driver's own work over one
 * connection of its own: its reads and writes, its session
 * advisory locks and its LISTENs. Work waiting for the connection is
 * committed together, in one transaction; each result is released once the
 * transaction commits. An operation that fails rolls the batch back: the
 * others run again without it, and it runs again alone, failing for good only
 * if it fails there too. The connection
 * carries a heartbeat, and the server ends it if it goes quiet for the
 * liveness timeout; a lost connection loses its locks, which is how the
 * driver's workers learn they are lost.
 *
 * Operator reads (`reader`) and operator sessions (`session`) use a pool of
 * their own, opened on first use: a slow read cannot hold up the driver's
 * work, and a session runs the caller's code.
 */
export function createPgTransport(options: PgTransportOptions): PgTransport {
  const connectionConfig: ClientConfig =
    typeof options.connection === "string"
      ? { connectionString: options.connection }
      : options.connection;
  let operatorPool: Pool | null = null;
  let operatorPrepared = new PreparedStatementCache("nt_r");
  const operator = (): Pool => {
    if (closed) throw new Error("The transport is closed");
    if (!operatorPool) {
      operatorPrepared = new PreparedStatementCache("nt_r");
      const { options: serverOptions, ...rest } = options.operator ?? {};
      operatorPool = new Pool({
        ...connectionConfig,
        statement_timeout: DEFAULT_OPERATOR_STATEMENT_TIMEOUT_MS,
        ...rest,
        options: [connectionConfig.options, serverOptions, "-c default_transaction_read_only=on"]
          .filter(Boolean)
          .join(" "),
      });
      // An idle client the server drops is discarded; unhandled, the pool's
      // "error" would crash the process.
      operatorPool.on("error", () => undefined);
    }
    return operatorPool;
  };
  const livenessTimeoutMs = options.livenessTimeoutMs ?? DEFAULT_LIVENESS_TIMEOUT_MS;
  if (!Number.isInteger(livenessTimeoutMs) || livenessTimeoutMs < MIN_LIVENESS_TIMEOUT_MS) {
    throw new RangeError(
      `livenessTimeoutMs must be an integer of at least ${MIN_LIVENESS_TIMEOUT_MS}`,
    );
  }
  const lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const heartbeatMs = Math.floor(livenessTimeoutMs / LIVENESS_HEARTBEAT_DIVISOR);
  const fenceAfterMs =
    livenessTimeoutMs - Math.floor(livenessTimeoutMs / LIVENESS_FENCE_MARGIN_DIVISOR);
  const clockSyncIntervalMs =
    options.clockSyncIntervalMs ?? DEFAULT_CLOCK_SYNC_INTERVAL_MS;
  let lastClockSampleAt = Number.NEGATIVE_INFINITY;

  const sampleClockOnClient = async (target: ClientBase): Promise<ClockSample> => {
    const sentAtMonotonicMs = performance.now();
    const res = await target.query<{ now: Date | string }>(
      "SELECT clock_timestamp() AS now",
    );
    const receivedAtMonotonicMs = performance.now();
    const row = res.rows[0];
    if (!row) {
      throw new Error("PostgreSQL clock_timestamp() returned no rows");
    }
    const remoteTimeMs =
      row.now instanceof Date ? row.now.getTime() : new Date(row.now).getTime();
    const sample: ClockSample = {
      sentAtMonotonicMs,
      receivedAtMonotonicMs,
      remoteTimeMs,
    };
    lastClockSampleAt = receivedAtMonotonicMs;
    options.onClockSample?.(sample);
    return sample;
  };

  /** Held locks, with what to call if the connection is lost. */
  const heldLocks = new Map<string, (() => void) | undefined>();
  const channelSubscribers = new Map<string, Set<(payload: string) => void>>();
  /** In-flight or completed `LISTEN` for each subscribed channel. */
  const channelListenPromises = new Map<string, Promise<void>>();
  const queue: Operation[] = [];
  const inDoubt: InDoubt[] = [];
  let batchLimit = MAX_BATCH;
  let draining = false;
  let closed = false;
  const closeAbort = new AbortController();

  let connection: {
    client: ClientBase;
    prepared: PreparedStatementCache;
    end(err?: Error): Promise<void>;
  } | null = null;
  let connecting: Promise<{
    client: ClientBase;
    prepared: PreparedStatementCache;
  }> | null = null;
  /** The connection was lost with listeners on it: notifications may be gone. */
  let lostWhileListening = false;
  let reconnectLoop: Promise<void> | null = null;

  const quoteChannel = (channel: string) => `"${channel.replaceAll('"', '""')}"`;

  const ensureReconnecting = (): void => {
    if (
      reconnectLoop ||
      closeAbort.signal.aborted ||
      channelSubscribers.size === 0
    ) {
      return;
    }
    reconnectLoop = (async () => {
      let delayMs = RECONNECT_MIN_MS;
      while (
        !closeAbort.signal.aborted &&
        !connection &&
        channelSubscribers.size > 0
      ) {
        if (!(await sleepAbortable(delayMs, closeAbort.signal))) return;
        if (
          closeAbort.signal.aborted ||
          connection ||
          channelSubscribers.size === 0
        ) {
          return;
        }
        try {
          await connect();
          return;
        } catch {
          delayMs = Math.min(
            delayMs * RECONNECT_BACKOFF_MULTIPLIER,
            RECONNECT_MAX_MS,
          );
        }
      }
    })().finally(() => {
      reconnectLoop = null;
    });
  };

  const connect = (): Promise<{
    client: ClientBase;
    prepared: PreparedStatementCache;
  }> => {
    if (connection) {
      return Promise.resolve({
        client: connection.client,
        prepared: connection.prepared,
      });
    }
    connecting ??= (async () => {
      const client = new Client(connectionConfig);
      const prepared = new PreparedStatementCache("nt_d");
      // An unhandled "error" would crash the process.
      client.on("error", () => undefined);
      await client.connect().catch(async (err: unknown) => {
        await client.end().catch(() => undefined);
        throw err;
      });
      let ended = false;
      let endPromise: Promise<void> | null = null;
      const connAbort = new AbortController();
      let fence: NodeJS.Timeout | undefined = undefined;
      let lastActivityAt = performance.now();

      // Ends the connection for good, and its locks with it.
      const end = (_err?: Error): Promise<void> => {
        if (ended) return endPromise ?? Promise.resolve();
        ended = true;
        connAbort.abort();
        clearTimeout(fence);
        endPromise = client.end().catch(() => undefined);
        if (connection?.client !== client) return endPromise;
        connection = null;
        const lost = [...heldLocks.values()];
        heldLocks.clear();
        for (const onLost of lost) onLost?.();
        if (channelSubscribers.size > 0 && !closed) {
          lostWhileListening = true;
          ensureReconnecting();
        }
        return endPromise;
      };
      // An unhandled "error" would crash the process.
      client.on("error", (err) => end(err));
      client.on("end", () => end());
      client.on("notification", (msg) => {
        const subs = channelSubscribers.get(msg.channel);
        if (!subs) return;
        for (const callback of [...subs]) callback(msg.payload ?? "");
      });

      // The server ends the session `livenessTimeoutMs` after it last
      // answered, which is after the statement it answered was sent: ending
      // it here that long after the send, less a margin, stops this side
      // first.
      const answered = (sentAt: number) => {
        if (ended) return;
        clearTimeout(fence);
        fence = setTimeout(
          () => end(new Error("The connection went without a reply for too long")),
          Math.max(0, sentAt + fenceAfterMs - performance.now()),
        );
        fence.unref();
      };
      const originalQuery = client.query.bind(client) as (
        text: string | QueryConfig,
        values?: unknown[],
      ) => Promise<{ rows: unknown[]; rowCount: number | null }>;
      const timedQuery = async (
        text: string | QueryConfig,
        values?: unknown[],
      ) => {
        const sentAt = performance.now();
        lastActivityAt = sentAt;
        const res = await originalQuery(text, values);
        answered(sentAt);
        return res;
      };
      (client as { query: unknown }).query = timedQuery;

      try {
        await client.query(sessionSettings(livenessTimeoutMs, lockTimeoutMs));
        if (options.onClockSample) {
          await sampleClockOnClient(client);
          await sampleClockOnClient(client);
        }
        for (const channel of channelSubscribers.keys()) {
          await client.query(`LISTEN ${quoteChannel(channel)}`);
        }
      } catch (err) {
        end(toError(err));
        throw err;
      }
      if (ended || closed) {
        await end();
        throw new Error("The connection ended while it was being set up");
      }

      connection = { client, prepared, end };
      // Quiet connections send a liveness heartbeat; when clock sync is
      // enabled, the loop also probes `clock_timestamp()` periodically under
      // sustained load. Sleeps directly to the next due instant instead of polling.
      void (async () => {
        while (!connAbort.signal.aborted && !closeAbort.signal.aborted) {
          const nowMono = performance.now();
          const idleDueAt = lastActivityAt + heartbeatMs;
          const syncDueAt = options.onClockSample
            ? lastClockSampleAt + clockSyncIntervalMs
            : Number.POSITIVE_INFINITY;
          const waitMs = Math.min(idleDueAt, syncDueAt) - nowMono;
          if (waitMs > 0) {
            if (!(await sleepAbortable(waitMs, connAbort.signal))) return;
            continue;
          }
          const probeAt = performance.now();
          lastActivityAt = probeAt;
          if (options.onClockSample) {
            lastClockSampleAt = probeAt;
            await enqueue(false, (c) => sampleClockOnClient(c)).catch(
              () => undefined,
            );
          } else {
            await enqueue(false, (c) => c.query("SELECT 1")).catch(
              () => undefined,
            );
          }
        }
      })();
      if (lostWhileListening) {
        lostWhileListening = false;
        for (const subs of channelSubscribers.values()) {
          for (const callback of [...subs]) callback("");
        }
      }
      return { client, prepared };
    })().finally(() => {
      connecting = null;
    });
    return connecting;
  };

  /** Treat `client` as lost, if it is still the connection. */
  const loseConnection = (client: ClientBase, err: unknown) => {
    if (connection?.client === client) connection.end(toError(err));
  };

  /**
   * Take `failed` out of `batch`, which was rolled back: the others go back to
   * the front of the queue, and `failed` after them, to run alone. One that
   * lost a lock conflict runs again as before; one that failed alone fails.
   */
  const withdraw = (batch: Operation[], failed: Operation, err: unknown) => {
    const others = batch.filter((op) => op !== failed);
    const code = (err as { code?: unknown } | null)?.code;
    if (typeof code === "string" && CONTENTION.has(code) && failed.retries < MAX_CONTENTION_RETRIES) {
      failed.retries += 1;
      if (batch.length > 1) {
        // Shrink group-commit batches under lock contention to break multi-key
        // deadlock cycles across competing connections.
        batchLimit = Math.max(
          1,
          Math.floor(batch.length / CONTENTION_BATCH_SHRINK_DIVISOR),
        );
      }
    } else if (others.length > 0) {
      failed.alone = true;
    } else {
      failed.reject(err);
      return;
    }
    queue.unshift(...others, failed);
  };

  /** Release each operation's result, once its batch has committed. */
  const settle = (batch: Operation[], values: unknown[]) => {
    if (batchLimit < MAX_BATCH) {
      batchLimit = Math.min(
        MAX_BATCH,
        batchLimit * SETTLE_BATCH_GROWTH_MULTIPLIER,
      );
    }
    batch.forEach((op, i) => op.resolve(values[i]));
  };

  /**
   * Run `batch` on `client`: transactional operations together in one
   * transaction, anything else alone.
   */
  const runBatch = async (
    client: ClientBase,
    prepared: PreparedStatementCache,
    batch: Operation[],
  ): Promise<void> => {
    const exec = pgExecutor(client, prepared);
    if (!batch[0]!.transactional) {
      const op = batch[0]!;
      try {
        op.resolve(await runningOperation.run(true, () => op.run(client, exec)));
      } catch (err) {
        if (isConnectionLoss(err) && op.connectionRetries < MAX_CONNECTION_RETRIES) {
          loseConnection(client, err);
          op.connectionRetries += 1;
          queue.unshift(op);
        } else {
          op.reject(err);
        }
      }
      return;
    }
    const values: unknown[] = [];
    let xid: string | null = null;
    let commitSent = false;
    try {
      await client.query("BEGIN");
      for (const op of batch) {
        try {
          values.push(await runningOperation.run(true, () => op.run(client, exec)));
        } catch (err) {
          if (isConnectionLoss(err)) throw err;
          await client.query("ROLLBACK");
          withdraw(batch, op, err);
          return;
        }
      }
      // A batch that wrote has a transaction id: if the connection is lost
      // while committing, the id tells whether the commit happened.
      const res = await client.query<{ xid: string | null }>(XID_QUERY);
      xid = res.rows[0]?.xid ?? null;
      commitSent = true;
      await client.query("COMMIT");
    } catch (err) {
      if (!isConnectionLoss(err)) {
        await client.query("ROLLBACK").catch(() => undefined);
        for (const op of batch) op.reject(err);
        return;
      }
      loseConnection(client, err);
      const again = () => {
        const exhausted = batch.filter((op) => op.connectionRetries >= MAX_CONNECTION_RETRIES);
        for (const op of exhausted) op.reject(err);
        const retried = batch.filter((op) => op.connectionRetries < MAX_CONNECTION_RETRIES);
        for (const op of retried) {
          op.connectionRetries += 1;
          op.retries = 0;
        }
        queue.unshift(...retried);
      };
      if (commitSent && xid !== null) {
        inDoubt.push({
          xid,
          settle: () => settle(batch, values),
          retry: again,
          fail: (failure) => {
            for (const op of batch) op.reject(failure);
          },
        });
      } else {
        // Nothing of the batch was committed.
        again();
      }
      return;
    }
    settle(batch, values);
  };

  /**
   * Settle the batches whose connection was lost while they committed: each
   * one's results stand if its transaction committed, and it runs again if it
   * aborted. Waits while the transaction is still in progress on the server;
   * a batch whose outcome cannot be told fails rather than run twice.
   */
  const resolveInDoubt = async (client: ClientBase): Promise<void> => {
    const deadline = performance.now() + XACT_STATUS_WAIT_MS;
    while (inDoubt.length > 0) {
      const batch = inDoubt[0]!;
      const res = await client.query<{ status: string | null }>(
        "SELECT pg_xact_status($1::xid8) AS status",
        [batch.xid],
      );
      const status = res.rows[0]?.status;
      if (status === "in progress" && performance.now() < deadline) {
        if (!(await sleepAbortable(XACT_STATUS_POLL_MS, closeAbort.signal))) {
          break;
        }
        continue;
      }
      inDoubt.shift();
      if (status === "committed") batch.settle();
      else if (status === "aborted") batch.retry();
      else batch.fail(new CommitOutcomeUnknownError(`transaction ${batch.xid} is ${status ?? "too old to tell"}`));
    }
  };

  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      let losses = 0;
      while (queue.length > 0 || inDoubt.length > 0) {
        let client: ClientBase | null = null;
        let prepared: PreparedStatementCache;
        try {
          const active = await connect();
          client = active.client;
          prepared = active.prepared;
          await resolveInDoubt(client);
        } catch (err) {
          if (client !== null && isConnectionLoss(err)) {
            loseConnection(client, err);
            if (++losses <= MAX_CONNECTION_RETRIES) continue;
          }
          // Without a connection, nothing waiting can run.
          for (const batch of inDoubt.splice(0)) {
            batch.fail(new CommitOutcomeUnknownError(`no connection to ask on (${toError(err).message})`));
          }
          for (const op of queue.splice(0)) op.reject(err);
          return;
        }
        losses = 0;
        if (queue.length === 0) break;
        // A bare operation runs alone; transactional ones run together.
        const head = queue[0]!;
        const batch =
          head.transactional && !head.alone
            ? takeWhile(queue, (op) => op.transactional && !op.alone, batchLimit)
            : queue.splice(0, 1);
        await runBatch(client, prepared, batch);
      }
    } finally {
      draining = false;
    }
  };

  const enqueue = <R>(
    transactional: boolean,
    run: (client: ClientBase, exec: SqlExecutor) => Promise<R>,
  ): Promise<R> => {
    if (runningOperation.getStore()) {
      return Promise.reject(
        new Error("A database call was made from inside another one on the same connection"),
      );
    }
    if (closed) return Promise.reject(new Error("The transport is closed"));
    return new Promise<R>((resolve, reject) => {
      queue.push({
        transactional,
        run,
        resolve: resolve as (value: unknown) => void,
        reject,
        alone: false,
        retries: 0,
        connectionRetries: 0,
      });
      void drain();
    });
  };

  return {
    sampleClock(): Promise<ClockSample> {
      return enqueue(false, (client) => sampleClockOnClient(client));
    },

    query<TRow = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      return enqueue(true, (_client, exec) => exec.query<TRow>(sql, params));
    },

    execMulti(sql: string) {
      return enqueue(true, (_client, exec) => exec.execMulti(sql));
    },

    transaction<R>(fn: (raw: ClientBase, tx: SqlExecutor) => Promise<R>): Promise<R> {
      return enqueue(true, (client, exec) => fn(client, exec));
    },

    async session<R>(fn: (raw: ClientBase, tx: SqlExecutor) => Promise<R>): Promise<R> {
      const client = await operator().connect();
      try {
        await client.query("BEGIN READ WRITE");
        const result = await fn(client, pgExecutor(client));
        await client.query("COMMIT");
        return result;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    reader: {
      async query<TRow = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
        return pgExecutor(operator(), operatorPrepared).query<TRow>(sql, params);
      },
      async execMulti(sql: string) {
        await operator().query(sql);
      },
    },

    executorFromRaw(raw: ClientBase): SqlExecutor {
      return pgExecutor(raw);
    },

    async listen(channel, callback) {
      let subs = channelSubscribers.get(channel);
      let ready = channelListenPromises.get(channel);
      if (!subs) {
        subs = new Set();
        channelSubscribers.set(channel, subs);
        ready = enqueue(false, (client) =>
          client.query(`LISTEN ${quoteChannel(channel)}`),
        ).then(() => undefined);
        channelListenPromises.set(channel, ready);
      }
      subs.add(callback);
      try {
        await ready;
      } catch (err) {
        subs.delete(callback);
        if (subs.size === 0 && channelSubscribers.get(channel) === subs) {
          channelSubscribers.delete(channel);
          if (channelListenPromises.get(channel) === ready) {
            channelListenPromises.delete(channel);
          }
        }
        throw err;
      }
      return async () => {
        const current = channelSubscribers.get(channel);
        if (!current?.delete(callback) || current.size > 0) return;
        channelSubscribers.delete(channel);
        channelListenPromises.delete(channel);
        if (connection) {
          await enqueue(false, (client) =>
            client.query(`UNLISTEN ${quoteChannel(channel)}`),
          ).catch(() => undefined);
        }
      };
    },

    async acquireAdvisoryLock(namespace, key, onLost) {
      const lockKey = `${namespace}:${key}`;
      if (heldLocks.has(lockKey)) return null;
      heldLocks.set(lockKey, onLost);
      let locked: boolean;
      try {
        locked = await enqueue(false, async (client) => {
          const res = await client.query<{ locked: boolean }>(
            "SELECT pg_try_advisory_lock($1::int, $2::int) AS locked",
            [namespace, key],
          );
          return res.rows[0]?.locked === true;
        });
      } catch (err) {
        heldLocks.delete(lockKey);
        throw err;
      }
      if (!locked) {
        heldLocks.delete(lockKey);
        return null;
      }
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        if (!heldLocks.delete(lockKey) || !connection) return;
        await enqueue(false, (client) =>
          client.query("SELECT pg_advisory_unlock($1::int, $2::int)", [namespace, key]),
        ).catch(() => undefined);
      };
    },

    async close(): Promise<void> {
      closeAbort.abort();
      channelSubscribers.clear();
      channelListenPromises.clear();
      if (connection) {
        await enqueue(false, (client) => client.query("SELECT pg_advisory_unlock_all()")).catch(
          () => undefined,
        );
      }
      closed = true;
      heldLocks.clear();
      if (connecting) await connecting.catch(() => undefined);
      await connection?.end();
      const pool = operatorPool;
      operatorPool = null;
      await pool?.end();
    },
  };
}

/** Sleep `ms` unless `signal` aborts first; returns whether the timer elapsed. */
function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, Math.max(0, ms));
    timer.unref();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Remove and return the leading elements of `items` that satisfy `test`, at most `max`. */
function takeWhile<T>(items: T[], test: (item: T) => boolean, max: number): T[] {
  let n = 0;
  while (n < items.length && n < max && test(items[n]!)) n++;
  return items.splice(0, n);
}
