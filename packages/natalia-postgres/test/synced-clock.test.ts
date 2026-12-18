import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import {
  WorkflowEngine,
  defineQueue,
  defineRequest,
  defineSchedule,
  defineWorkflow,
} from "natalia";
import { getStorageBackend } from "natalia/driver";
import { createSqlStorageDriver } from "../src/postgres-backend";
import { resolvePostgresRetentionPolicy } from "../src/retention-sweep";
import {
  createPgliteTransport,
  type SqlExecutor,
  type SqlQueryResult,
  type SqlTransport,
} from "../src/sql-transport";
import { createSyncedClock, type ClockSample } from "../src/synced-clock";

const NOW_CALL = /\bnow\(\)/gi;
const DDL_PREFIX = /^\s*(?:create|alter|drop)\b/i;

function shiftNowSql(sqlText: string, offsetSeconds: number): string {
  if (DDL_PREFIX.test(sqlText)) return sqlText;
  return sqlText.replace(
    NOW_CALL,
    `(now() + make_interval(secs => ${offsetSeconds}::double precision))`,
  );
}

/**
 * Wrap a `SqlTransport` so every SQL `now()` is shifted by `offsetSeconds`
 * relative to the local Node clock, simulating a remote PostgreSQL server with
 * clock skew. Also counts queries to detect hot spin-loops.
 */
function withSkewedDbClock<TRaw>(
  base: SqlTransport<TRaw>,
  offsetSeconds: number,
  onQuery?: (sqlText: string) => void,
): SqlTransport<TRaw> {
  const wrapExec = (exec: SqlExecutor): SqlExecutor => ({
    query<TRow = Record<string, unknown>>(
      sqlText: string,
      params?: readonly unknown[],
    ): Promise<SqlQueryResult<TRow>> {
      onQuery?.(sqlText);
      return exec.query<TRow>(shiftNowSql(sqlText, offsetSeconds), params);
    },
    execMulti(sqlText: string): Promise<void> {
      return exec.execMulti(sqlText);
    },
  });

  return {
    query: wrapExec(base).query,
    execMulti: (sqlText) => base.execMulti(sqlText),
    transaction: (fn) => base.transaction((raw, tx) => fn(raw, wrapExec(tx))),
    session: (fn) => base.session((raw, tx) => fn(raw, wrapExec(tx))),
    reader: wrapExec(base.reader),
    executorFromRaw: (raw) => wrapExec(base.executorFromRaw(raw)),
    listen: (channel, cb) => base.listen(channel, cb),
    acquireAdvisoryLock: (ns, key, onLost) =>
      base.acquireAdvisoryLock(ns, key, onLost),
    close: () => base.close(),
  };
}

describe("SyncedClock unit behavior", () => {
  it("throws on now()/date() until ready() or recordSample(), while monotonicNow() always works", async () => {
    let mono = 1_000;
    const clock = createSyncedClock({
      monotonicNow: () => mono,
      initialSamples: 1,
      fetchSample: async () => ({
        sentAtMonotonicMs: 1_000,
        receivedAtMonotonicMs: 1_004,
        remoteTimeMs: 1_700_000_000_002,
      }),
    });

    assert.equal(clock.synced, false);
    assert.equal(clock.monotonicNow(), 1_000);
    assert.throws(() => clock.now(), /not initialized/);
    assert.throws(() => clock.date(), /not initialized/);

    await clock.ready();
    assert.equal(clock.synced, true);
    // Midpoint = 1_002, offset = 1_700_000_000_002 - 1_002 = 1_699_999_999_000
    assert.equal(clock.now(), 1_700_000_000_000);
    mono = 1_250;
    assert.equal(clock.now(), 1_700_000_000_250);
    assert.equal(clock.date().getTime(), 1_700_000_000_250);
  });

  it("deduplicates concurrent ready() calls, picks the lowest-RTT calibration sample, and retries after failure", async () => {
    const mono = 500;
    let attempts = 0;
    const samples: ClockSample[] = [
      // Slow first sample (40ms RTT, skewed midpoint)
      { sentAtMonotonicMs: 500, receivedAtMonotonicMs: 540, remoteTimeMs: 100_050 },
      // Clean fast second sample (2ms RTT, true remote time at mono=551 is 100_001)
      { sentAtMonotonicMs: 550, receivedAtMonotonicMs: 552, remoteTimeMs: 100_001 },
    ];

    let shouldFail = true;
    const clock = createSyncedClock({
      monotonicNow: () => mono,
      initialSamples: 2,
      fetchSample: async () => {
        attempts += 1;
        if (shouldFail) throw new Error("db unreachable");
        const next = samples.shift();
        assert.ok(next, "expected sample");
        return next;
      },
    });

    await assert.rejects(() => clock.ready(), /db unreachable/);
    assert.equal(clock.synced, false);
    assert.equal(attempts, 1);

    shouldFail = false;
    await Promise.all([clock.ready(), clock.ready(), clock.ready()]);
    assert.equal(clock.synced, true);
    assert.equal(attempts, 3); // 1 failed + 2 calibration samples (deduplicated)
    // Offset from 2nd sample: 100_001 - 551 = 99_450 -> at mono=500, now=99_950
    assert.equal(clock.now(), 99_950);

    // Subsequent ready() is a no-op.
    await clock.ready();
    assert.equal(attempts, 3);
  });

  it("rejects isolated high-RTT outliers and snaps cleanly on confirmed clock steps", () => {
    let mono = 1_000;
    const clock = createSyncedClock({
      monotonicNow: () => mono,
      fetchSample: async () => {
        throw new Error("unused");
      },
    });

    // Baseline: remote is 10_000ms at mono=1_000 (offset = 9_000, RTT = 2ms)
    clock.recordSample({
      sentAtMonotonicMs: 999,
      receivedAtMonotonicMs: 1_001,
      remoteTimeMs: 10_000,
    });
    assert.equal(clock.now(), 10_000);

    // High-RTT GC spike (200ms RTT, apparent +500ms jump) -> ignored
    clock.recordSample({
      sentAtMonotonicMs: 2_000,
      receivedAtMonotonicMs: 2_200,
      remoteTimeMs: 11_600,
    });
    mono = 2_200;
    assert.equal(clock.now(), 11_200);

    // Small low-RTT drift (+10ms) -> smoothly blended (50% -> +5ms)
    clock.recordSample({
      sentAtMonotonicMs: 3_000,
      receivedAtMonotonicMs: 3_002,
      remoteTimeMs: 12_011,
    });
    mono = 3_002;
    assert.equal(clock.now(), 12_007);

    // Clean low-RTT large step (DB NTP jumped +60s) -> snaps immediately
    clock.recordSample({
      sentAtMonotonicMs: 4_000,
      receivedAtMonotonicMs: 4_002,
      remoteTimeMs: 73_001,
    });
    mono = 4_002;
    assert.equal(clock.now(), 73_002);
  });
});

describe("End-to-end execution under ±60s database clock skew", () => {
  for (const offsetSeconds of [60, -60]) {
    it(`handles sleep, deadlines, queue TTL/retries, request retries, and schedule creation under ${offsetSeconds > 0 ? "+60s" : "-60s"} DB skew without spinning`, async () => {
      const db = new PGlite();
      const baseTransport = createPgliteTransport(db);
      let queryCount = 0;
      const skewedTransport = withSkewedDbClock(
        baseTransport,
        offsetSeconds,
        () => {
          queryCount += 1;
        },
      );

      const syncedClock = createSyncedClock({
        fetchSample: async () => {
          const sentAtMonotonicMs = performance.now();
          const res = await baseTransport.query<{ now: Date | string }>(
            "SELECT (clock_timestamp() + make_interval(secs => $1::double precision)) AS now",
            [offsetSeconds],
          );
          const receivedAtMonotonicMs = performance.now();
          return {
            sentAtMonotonicMs,
            receivedAtMonotonicMs,
            remoteTimeMs: new Date(res.rows[0]!.now).getTime(),
          };
        },
      });

      const driver = createSqlStorageDriver(
        skewedTransport,
        "workflows",
        resolvePostgresRetentionPolicy(undefined),
        syncedClock,
      );

      // Clock must fail fast before engine initialization.
      const backend = getStorageBackend(driver);
      assert.throws(() => backend.clock.now(), /not initialized/);

      const jobsQueue = defineQueue({
        name: "skewJobs",
        message: z.object({ id: z.string() }),
        defaultTtl: 3,
      });

      const pingReq = defineRequest({
        name: "skewPing",
        payload: z.object({ v: z.number() }),
        response: z.object({ echoed: z.number() }),
      });

      const sleepWf = defineWorkflow({
        name: "skew-sleep",
        args: z.object({ id: z.string() }),
        metadata: z.undefined(),
        result: z.object({ echoed: z.number(), sleptMs: z.number() }),
        identity: {
          schema: z.object({ id: z.string() }),
          deriveIdentity: ({ args }) => ({ id: args.id }),
          deriveIdempotencyKey: ({ id }) => `skew-sleep:${id}`,
        },
        requests: { ping: pingReq },
        queues: { jobs: jobsQueue },
        async execute(ctx) {
          const t0 = ctx.timestamp;
          await ctx.sleep(0.15);
          const t1 = ctx.timestamp;
          ctx.queues.jobs.enqueue({ id: ctx.args.id });
          const res = await ctx.requests.ping({ v: 7 });
          return { echoed: res.echoed, sleptMs: t1 - t0 };
        },
      });

      const tickSchedule = defineSchedule({
        name: "skewTick",
        workflow: sleepWf,
        params: z.object({ id: z.string() }),
        metadata: z.undefined(),
        identity: {
          schema: z.object({ id: z.string() }),
          deriveIdentity: ({ params }) => ({ id: params.id }),
          deriveIdempotencyKey: ({ id }) => `sched:${id}`,
        },
        expression: "* * * * *",
        start: ({ params }) => ({ args: { id: params.id }, metadata: undefined }),
      });

      const engine = new WorkflowEngine({
        driver,
        workflows: { sleepWf },
        schedules: { tickSchedule },
      });

      await engine.start();

      try {
        // Synced clock should match skewed DB clock (~offsetSeconds from local Date.now()).
        const observedSkewMs = backend.clock.now() - Date.now();
        assert.ok(
          Math.abs(observedSkewMs - offsetSeconds * 1000) < 2_000,
          `expected synced clock skew ~${offsetSeconds * 1000}ms, got ${observedSkewMs}ms`,
        );

        // 1. Register queue handler that fails attempt 1 and succeeds on attempt 2.
        let queueAttempts = 0;
        let queueDoneResolve!: () => void;
        const queueDone = new Promise<void>((resolve) => {
          queueDoneResolve = resolve;
        });
        const unsubQueue = engine.queues.skewJobs.registerHandler(
          async () => {
            queueAttempts += 1;
            if (queueAttempts === 1) throw new Error("transient queue failure");
            queueDoneResolve();
          },
          { retryPolicy: { maxAttempts: 3, intervalSeconds: 0.1 } },
        );

        // 2. Register request handler with totalTimeoutSeconds=3 that fails once, retries after 0.1s, then succeeds.
        let reqAttempts = 0;
        const unsubReq = engine.requests.skewPing.registerHandler(
          async ({ payload }) => {
            reqAttempts += 1;
            if (reqAttempts === 1) throw new Error("transient request failure");
            return { echoed: payload.v * 2 };
          },
          {
            retryPolicy: {
              maxAttempts: 3,
              intervalSeconds: 0.1,
              totalTimeoutSeconds: 3,
            },
          },
        );

        try {
          // 3. Workflow sleep + deadline + retried request must finish fast and without hot-spinning.
          const startWall = performance.now();
          const queriesBefore = queryCount;
          const wfOutcome = await engine.workflows.sleepWf.execute(
            { id: `wf-${offsetSeconds}` },
            { metadata: undefined, deadline: 5 },
          );
          const wfElapsedMs = performance.now() - startWall;
          const wfQueries = queryCount - queriesBefore;

          assert.equal(wfOutcome.ok, true);
          if (wfOutcome.ok) {
            assert.equal(wfOutcome.data.echoed, 14);
            assert.ok(
              wfOutcome.data.sleptMs >= 140,
              `expected durable sleep >= 140ms, got ${wfOutcome.data.sleptMs}ms`,
            );
          }
          assert.equal(reqAttempts, 2);
          assert.ok(
            wfElapsedMs < 4_000,
            `workflow took ${wfElapsedMs}ms under ${offsetSeconds}s skew (expected < 4000ms)`,
          );
          assert.ok(
            wfQueries < 120,
            `unexpectedly high query count (${wfQueries}) — possible spin loop under ${offsetSeconds}s skew`,
          );

          // 4. Queue message (enqueued by workflow with 3s TTL) must retry after ~100ms instead of expiring or delaying 60s.
          await queueDone;
          assert.equal(queueAttempts, 2);
          assert.equal(await engine.queues.skewJobs.deadLetters.count(), 0);

          // 5. schedules.create must anchor nextTickAt to the skewed DB clock, not local Date.now().
          const { handle: schedHandle } = await engine.schedules.skewTick.create(
            { id: `s-${offsetSeconds}` },
            { metadata: undefined },
          );
          const schedRow = await schedHandle.fetchRow({
            fields: { createdAt: true, nextTickAt: true },
          });
          assert.ok(schedRow?.createdAt && schedRow.nextTickAt);
          const tickAheadMs =
            schedRow.nextTickAt.getTime() - schedRow.createdAt.getTime();
          assert.ok(
            tickAheadMs > 0 && tickAheadMs <= 60_000,
            `expected nextTickAt within (0, 60s] of DB createdAt, got ${tickAheadMs}ms`,
          );
        } finally {
          unsubQueue();
          unsubReq();
        }
      } finally {
        await engine.shutdown();
        await driver.close();
        await db.close();
      }
    });
  }
});
