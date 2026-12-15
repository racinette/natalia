import type { RuntimeClock } from "natalia/driver";
import type { SqlExecutor, SqlQueryResult, SqlTransport } from "./sql-transport";

/** Every database time the driver reads or writes goes through `now()`. */
const NOW_CALL = /\bnow\(\)/gi;

/** Database clocks that `now()` substitution would not reach. */
const OTHER_CLOCKS =
  /\b(current_timestamp|clock_timestamp|statement_timestamp|transaction_timestamp|localtimestamp|current_date|current_time)\b/i;

/** Stored times past this are "never", not wakes. */
const FAR_FUTURE = "9000-01-01T00:00:00.000Z";

const WAKE_PAYLOAD = "clock";

/**
 * The columns that hold a time at which stored work becomes due: a workflow
 * wake, start or deadline, a retry or delayed delivery, a message TTL or a
 * schedule tick. Other timestamps record the past.
 */
const DUE_AT_COLUMNS = [
  "wake_at",
  "scheduled_at",
  "deadline_at",
  "eligible_at",
  "expires_at",
  "next_tick_at",
];

/** Tables of finished work, which nothing waits on. */
const FINISHED_TABLE = /(archive|dead_letters)$/;

/** Statements that can store a due time. */
const WRITES = /\b(insert|update|delete)\b/i;

function timeLiteral(at: Date): string {
  return `'${at.toISOString()}'::timestamptz`;
}

function atInstant(sqlText: string, at: Date): string {
  if (OTHER_CLOCKS.test(sqlText)) {
    throw new Error(
      `A statement reads a database clock other than now(), which a virtual clock cannot govern: ${sqlText}`,
    );
  }
  return sqlText.replace(NOW_CALL, timeLiteral(at));
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;

/**
 * Run `transport` on `clock`'s time, for tests that move time by hand.
 *
 * - `now()` in every statement is replaced by the clock's time, fixed for the
 *   length of a transaction as PostgreSQL's own `now()` is.
 * - The engine and its workers do not poll under a virtual clock: they are
 *   woken by notifications. So once a statement or transaction completes, the
 *   earliest future time stored in any `timestamptz` column of `schemaName`
 *   (a wake, retry, deadline, TTL or schedule tick) gets a clock
 *   timer, which notifies the work channels being listened on when it fires.
 *   The timer is set before the statement's result is returned, so moving the
 *   clock right after a write reaches the times that write stored.
 */
export function onVirtualTime<TRaw>(
  transport: SqlTransport<TRaw>,
  clock: RuntimeClock,
  schemaName: string,
  isWorkChannel: (channel: string) => boolean,
): SqlTransport<TRaw> {
  const instantByRaw = new WeakMap<object, Date>();
  const listened = new Map<string, number>();
  const timerAt = new Set<number>();
  let closed = false;
  let scanSql: string | null = null;

  const executorAt = (exec: SqlExecutor, instant: () => Date): SqlExecutor => ({
    query<TRow = Record<string, unknown>>(
      sqlText: string,
      params?: readonly unknown[],
    ): Promise<SqlQueryResult<TRow>> {
      return exec.query<TRow>(atInstant(sqlText, instant()), params);
    },
    async execMulti(sqlText: string) {
      scanSql = null;
      await exec.execMulti(sqlText);
    },
  });

  const buildScan = async (): Promise<string | null> => {
    const columns = await transport.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = $1 AND data_type = 'timestamp with time zone'
          AND column_name = ANY($2::text[])
        ORDER BY table_name, column_name`,
      [schemaName, DUE_AT_COLUMNS],
    );
    const due = columns.rows.filter(({ table_name }) => !FINISHED_TABLE.test(table_name));
    if (due.length === 0) return null;
    const parts = due.map(({ table_name, column_name }) => {
      const column = quoteIdent(column_name);
      return `SELECT min(${column}) AS at FROM ${quoteIdent(schemaName)}.${quoteIdent(table_name)} WHERE ${column} > $1 AND ${column} < $2`;
    });
    return `SELECT min(at) AS at FROM (${parts.join(" UNION ALL ")}) AS stored`;
  };

  const wake = async () => {
    if (closed) return;
    const channels = [...listened.keys()].filter(isWorkChannel);
    for (const channel of channels) {
      await transport
        .query("SELECT pg_notify($1, $2)", [channel, WAKE_PAYLOAD])
        .catch(() => undefined);
    }
    await scheduleNextWake();
  };

  /** Set a clock timer at the earliest stored future time, if there is one. */
  const scheduleNextWake = async (): Promise<void> => {
    if (closed) return;
    try {
      scanSql ??= await buildScan();
      if (!scanSql) return;
      const result = await transport.query<{ at: Date | string | null }>(scanSql, [
        clock.date().toISOString(),
        FAR_FUTURE,
      ]);
      const at = result.rows[0]?.at;
      if (at === null || at === undefined) return;
      const atMs = new Date(at).getTime();
      if (timerAt.has(atMs)) return;
      timerAt.add(atMs);
      clock.setTimeout(() => {
        timerAt.delete(atMs);
        void wake();
      }, atMs - clock.now());
    } catch {
      // Storage that is not provisioned yet, or closing: nothing to wake.
      scanSql = null;
    }
  };

  const afterward = async <R>(work: Promise<R>, wrote = true): Promise<R> => {
    const result = await work;
    if (wrote) await scheduleNextWake();
    return result;
  };

  /** `fn`, run at one instant of the clock for the whole transaction. */
  const atOneInstant =
    <R>(fn: (raw: TRaw, tx: SqlExecutor) => Promise<R>) =>
    (raw: TRaw, tx: SqlExecutor): Promise<R> => {
      const instant = clock.date();
      if (typeof raw === "object" && raw !== null) instantByRaw.set(raw, instant);
      return fn(raw, executorAt(tx, () => instant));
    };

  return {
    query<TRow = Record<string, unknown>>(
      sqlText: string,
      params?: readonly unknown[],
    ): Promise<SqlQueryResult<TRow>> {
      return afterward(
        transport.query<TRow>(atInstant(sqlText, clock.date()), params),
        WRITES.test(sqlText),
      );
    },
    async execMulti(sqlText: string) {
      scanSql = null;
      await transport.execMulti(sqlText);
    },
    transaction<R>(fn: (raw: TRaw, tx: SqlExecutor) => Promise<R>): Promise<R> {
      return afterward(transport.transaction(atOneInstant(fn)));
    },
    session<R>(fn: (raw: TRaw, tx: SqlExecutor) => Promise<R>): Promise<R> {
      return afterward(transport.session(atOneInstant(fn)));
    },
    reader: executorAt(transport.reader, () => clock.date()),
    executorFromRaw(raw: TRaw): SqlExecutor {
      const exec = transport.executorFromRaw(raw);
      return executorAt(exec, () =>
        typeof raw === "object" && raw !== null
          ? (instantByRaw.get(raw) ?? clock.date())
          : clock.date(),
      );
    },
    async listen(channel, callback) {
      const unlisten = await transport.listen(channel, callback);
      listened.set(channel, (listened.get(channel) ?? 0) + 1);
      return async () => {
        const count = (listened.get(channel) ?? 1) - 1;
        if (count === 0) listened.delete(channel);
        else listened.set(channel, count);
        await unlisten();
      };
    },
    acquireAdvisoryLock(namespace, key, onLost) {
      return transport.acquireAdvisoryLock(namespace, key, onLost);
    },
    async close() {
      closed = true;
      await transport.close();
    },
  };
}
