import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import {
  SchemaNotProvisionedError,
  WorkflowEngine,
  defineQueue,
  defineRequest,
  defineSchedule,
  defineStep,
  defineTopic,
  defineWorkflow,
} from "natalia";
import { getStorageBackend } from "natalia/driver";
import {
  TableNaming,
  UnstorableValueError,
  createPostgresDriver,
} from "../../src";
import { workerLockNamespace } from "../../src/workers";

const naming = new TableNaming();
const queueTableNames = (name: string) => naming.queueTableNames(name);
const scheduleTableNames = (name: string) => naming.scheduleTableNames(name);
const topicTableNames = (name: string) => naming.topicTableNames(name);
const workflowTableNames = (name: string) => naming.workflowTableNames(name);

const CONNECTION_STRING =
  process.env.NATALIA_TEST_PG_URL ??
  process.env.DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function uniqueSchema(prefix: string): string {
  return `nt_pg_${prefix}_${randomUUID().slice(0, 8)}`;
}

describe("Tier 2: Real PostgreSQL & TimescaleDB multi-connection integration", () => {
  it("1. Multi-pool concurrent SKIP LOCKED claiming (workflows, queues, requests) and cross-connection LISTEN/NOTIFY", async () => {
    const schemaName = uniqueSchema("conc");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const poolA = new Pool({ connectionString: CONNECTION_STRING, max: 10 });
    const poolB = new Pool({ connectionString: CONNECTION_STRING, max: 10 });

    const stepExecCounts = new Map<string, number>();

    const countStep = defineStep({
      name: "pg-count-step",
      args: z.object({ key: z.string() }),
      result: z.object({ ok: z.boolean() }),
      async execute({ args }) {
        stepExecCounts.set(args.key, (stepExecCounts.get(args.key) ?? 0) + 1);
        await new Promise((r) => setTimeout(r, 10));
        return { ok: true };
      },
    });

    const jobsQueue = defineQueue({
      name: "pg-jobs",
      message: z.object({ idx: z.number() }),
      defaultTtl: 60,
      retention: 3600,
      deadLetterRetention: 3600,
    });

    const calcRequest = defineRequest({
      name: "pg-calc",
      payload: z.object({ n: z.number() }),
      response: z.object({ doubled: z.number() }),
      retention: 3600,
    });

    const workerWf = defineWorkflow({
      name: "pg-worker-wf",
      args: z.object({ key: z.string(), n: z.number() }),
      metadata: z.undefined(),
      result: z.object({ doubled: z.number() }),
      identity: {
        schema: z.object({ key: z.string() }),
        deriveIdentity: ({ args }) => ({ key: args.key }),
        deriveIdempotencyKey: (id) => `pgwf:${id.key}`,
      },
      steps: { countStep },
      queues: { jobs: jobsQueue },
      requests: { calc: calcRequest },
      retention: 3600,
      async execute(ctx) {
        await ctx.steps.countStep({ key: ctx.args.key });
        ctx.queues.jobs.enqueue({ idx: ctx.args.n });
        const resp = await ctx.requests.calc({ n: ctx.args.n });
        return { doubled: resp.doubled };
      },
    });

    const signalWf = defineWorkflow({
      name: "pg-signal-wf",
      args: z.object({ key: z.string() }),
      metadata: z.undefined(),
      result: z.object({ msg: z.string() }),
      identity: {
        schema: z.object({ key: z.string() }),
        deriveIdentity: ({ args }) => ({ key: args.key }),
        deriveIdempotencyKey: (id) => `pgsig:${id.key}`,
      },
      channels: { inbox: z.object({ text: z.string() }) },
      async execute(ctx) {
        const msg = await ctx.channels.inbox.receive();
        return { msg: msg.text };
      },
    });

    const driverA = createPostgresDriver({ connection: CONNECTION_STRING, schemaName });
    const driverB = createPostgresDriver({ connection: CONNECTION_STRING, schemaName });

    // Intentionally slow polling (10s) to prove cross-connection LISTEN/NOTIFY drives wakeups!
    const engineA = new WorkflowEngine({
      driver: driverA,
      workflows: { workerWf, signalWf },
      maxConcurrentExecutions: 10,
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });

    const engineB = new WorkflowEngine({
      driver: driverB,
      workflows: { workerWf, signalWf },
      maxConcurrentExecutions: 10,
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });

    await engineA.start();
    await engineB.start();

    const queueHandled = new Map<number, number>();
    const requestHandled = new Map<number, number>();

    const unsubQA = engineA.queues["pg-jobs"].registerHandler(
      async (ctx) => {
        queueHandled.set(
          ctx.message.idx,
          (queueHandled.get(ctx.message.idx) ?? 0) + 1,
        );
      },
      { maxConcurrent: 4, retryPolicy: { maxAttempts: 3, intervalSeconds: 0.1 } },
    );
    const unsubQB = engineB.queues["pg-jobs"].registerHandler(
      async (ctx) => {
        queueHandled.set(
          ctx.message.idx,
          (queueHandled.get(ctx.message.idx) ?? 0) + 1,
        );
      },
      { maxConcurrent: 4, retryPolicy: { maxAttempts: 3, intervalSeconds: 0.1 } },
    );

    const unsubRA = engineA.requests["pg-calc"].registerHandler(
      async (ctx) => {
        requestHandled.set(
          ctx.payload.n,
          (requestHandled.get(ctx.payload.n) ?? 0) + 1,
        );
        return { doubled: ctx.payload.n * 2 };
      },
      { maxConcurrent: 4 },
    );
    const unsubRB = engineB.requests["pg-calc"].registerHandler(
      async (ctx) => {
        requestHandled.set(
          ctx.payload.n,
          (requestHandled.get(ctx.payload.n) ?? 0) + 1,
        );
        return { doubled: ctx.payload.n * 2 };
      },
      { maxConcurrent: 4 },
    );

    try {
      // Launch 16 workflows concurrently across both engines
      const total = 16;
      const results = await Promise.all(
        Array.from({ length: total }, (_, i) =>
          (i % 2 === 0 ? engineA : engineB).workflows.workerWf.execute(
            { key: `item-${i}`, n: i },
            { metadata: undefined },
          ),
        ),
      );

      for (let i = 0; i < total; i++) {
        const res = results[i]!;
        assert.equal(res.ok, true);
        if (res.ok) assert.equal(res.data.doubled, i * 2);
        assert.equal(stepExecCounts.get(`item-${i}`), 1);
        assert.equal(requestHandled.get(i), 1);
      }

      await waitForCondition(() => queueHandled.size === total);
      for (let i = 0; i < total; i++) {
        assert.equal(queueHandled.get(i), 1);
      }

      // Cross-connection LISTEN/NOTIFY channel wakeup (polling is 10s; must settle in < 1.5s!)
      const sigStart = Date.now();
      const { handle } = await engineA.workflows.signalWf.start(
        { key: "notify-test" },
        { metadata: undefined },
      );
      await new Promise((r) => setTimeout(r, 80));
      const sendRes = await engineB.workflows.signalWf
        .get({ key: "notify-test" })
        .channels.inbox.send({ text: "hello-cross-conn" });
      assert.deepEqual(sendRes, { ok: true, status: "sent" });

      const sigResult = await handle.wait();
      assert.equal(sigResult.ok, true);
      if (sigResult.ok) assert.equal(sigResult.data.msg, "hello-cross-conn");
      assert.ok(
        Date.now() - sigStart < 3000,
        "Cross-connection LISTEN/NOTIFY should wake well below 10s poll interval",
      );
    } finally {
      unsubQA();
      unsubQB();
      unsubRA();
      unsubRB();
      await engineA.shutdown();
      await engineB.shutdown();
      await driverA.close();
      await driverB.close();
      await poolA.end();
      await poolB.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("2. Concurrent duplicate-start serialization via pg_advisory_xact_lock & real PoolClient adoptSession rollback/commit", async () => {
    const schemaName = uniqueSchema("idem");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const poolA = new Pool({ connectionString: CONNECTION_STRING, max: 10 });
    const poolB = new Pool({ connectionString: CONNECTION_STRING, max: 10 });

    const simpleWf = defineWorkflow({
      name: "pg-idem-wf",
      args: z.object({ key: z.string() }),
      metadata: z.undefined(),
      result: z.object({ ok: z.boolean() }),
      identity: {
        schema: z.object({ key: z.string() }),
        deriveIdentity: ({ args }) => ({ key: args.key }),
        deriveIdempotencyKey: (id) => `idem:${id.key}`,
      },
      async execute() {
        return { ok: true };
      },
    });

    const driverA = createPostgresDriver({ connection: CONNECTION_STRING, schemaName });
    const driverB = createPostgresDriver({ connection: CONNECTION_STRING, schemaName });
    const engineA = new WorkflowEngine({
      driver: driverA,
      workflows: { simpleWf },
      gcIntervalSeconds: null,
    });
    const engineB = new WorkflowEngine({
      driver: driverB,
      workflows: { simpleWf },
      gcIntervalSeconds: null,
    });

    await engineA.start();
    await engineB.start();

    try {
      // 10 simultaneous starts for the SAME idempotency key across 2 pools
      const starts = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          (idx % 2 === 0 ? engineA : engineB).workflows.simpleWf.start(
            { key: "race-1" },
            { metadata: undefined },
          ),
        ),
      );

      const createdCount = starts.filter((s) => s.created).length;
      assert.equal(createdCount, 1);
      const uniqueIds = new Set(starts.map((s) => s.handle.id));
      assert.equal(uniqueIds.size, 1);

      // adoptSession rollback vs commit on a real pg.PoolClient
      const client = await poolA.connect();
      try {
        await client.query("BEGIN");
        const s = engineA.adoptSession(client);
        await s.workflows.simpleWf.start(
          { key: "rolled-back" },
          { metadata: undefined },
        );
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }

      assert.equal(
        await engineB.workflows.simpleWf
          .get({ key: "rolled-back" })
          .fetchRow(),
        undefined,
      );

      const client2 = await poolA.connect();
      try {
        await client2.query("BEGIN");
        const s = engineA.adoptSession(client2);
        await s.workflows.simpleWf.start(
          { key: "committed-tx" },
          { metadata: undefined },
        );
        await client2.query("COMMIT");
      } finally {
        client2.release();
      }

      const done = await engineB.workflows.simpleWf
        .get({ key: "committed-tx" })
        .wait();
      assert.equal(done.ok, true);
    } finally {
      await engineA.shutdown();
      await engineB.shutdown();
      await driverA.close();
      await driverB.close();
      await poolA.end();
      await poolB.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("3. Multi-connection xid8 topic visibility under open write tx & cross-pool advisory-lock active-standby failover", async () => {
    const schemaName = uniqueSchema("topic");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const poolA = new Pool({ connectionString: CONNECTION_STRING, max: 6 });
    const poolB = new Pool({ connectionString: CONNECTION_STRING, max: 6 });

    const auditTopic = defineTopic({
      name: "pgAudit",
      record: z.object({ label: z.string() }),
      retention: 3600,
    });

    const pubWf = defineWorkflow({
      name: "pg-pub",
      args: z.object({ label: z.string() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ label: z.string() }),
        deriveIdentity: ({ args }) => ({ label: args.label }),
        deriveIdempotencyKey: (id) => `pub:${id.label}`,
      },
      topics: { audit: auditTopic },
      async execute(ctx) {
        ctx.topics.audit.publish({ label: ctx.args.label });
      },
    });

    const driverA = createPostgresDriver({ connection: CONNECTION_STRING, schemaName });
    const driverB = createPostgresDriver({ connection: CONNECTION_STRING, schemaName });
    const engineA = new WorkflowEngine({
      driver: driverA,
      workflows: { pubWf },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    const engineB = new WorkflowEngine({
      driver: driverB,
      workflows: { pubWf },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });

    await engineA.start();
    await engineB.start();

    const seenA: string[] = [];
    const seenB: string[] = [];

    const unsubA = engineA.topics.pgAudit.registerConsumer(
      "ha-consumer",
      async (ctx) => {
        seenA.push(ctx.record.label);
      },
      { retryPolicy: { maxAttempts: 2, intervalSeconds: 0.05 } },
    );

    // Give poolA time to take the session advisory lock first
    await new Promise((r) => setTimeout(r, 150));

    const unsubB = engineB.topics.pgAudit.registerConsumer(
      "ha-consumer",
      async (ctx) => {
        seenB.push(ctx.record.label);
      },
      { retryPolicy: { maxAttempts: 2, intervalSeconds: 0.05 } },
    );

    try {
      // Publish & consume a warmup record first so TimescaleDB hypertables create
      // their initial time chunk before the concurrent open-tx `xid8` visibility test
      // (avoiding TimescaleDB's one-time first-chunk DDL relation lock).
      const warmupRes = await engineA.workflows.pubWf.execute(
        { label: "warmup" },
        { metadata: undefined },
      );
      assert.equal(warmupRes.ok, true);
      await waitForCondition(() => seenA.includes("warmup"));
      assert.deepEqual(seenA, ["warmup"]);
      assert.equal(seenB.length, 0);

      const tTables = topicTableNames("pgAudit");

      // Open an uncommitted write transaction T_old holding back `pg_snapshot_xmin`!
      const olderClient = await adminPool.connect();
      try {
        await olderClient.query("BEGIN");
        await olderClient.query(
          `INSERT INTO "${schemaName}"."${tTables.records}" (record) VALUES ($1::jsonb)`,
          [JSON.stringify({ label: "T_old_slow" })],
        );

        // Commit a newer transaction T_new while T_old is still open!
        const resNew = await engineA.workflows.pubWf.execute(
          { label: "T_new_fast" },
          { metadata: undefined },
        );
        assert.equal(resNew.ok, true);

        // Because T_old holds back `pg_snapshot_xmin`, T_new MUST NOT be delivered prematurely!
        await new Promise((r) => setTimeout(r, 250));
        assert.deepEqual(seenA, ["warmup"]);
        assert.equal(seenB.length, 0);

        // Commit T_old -> watermark advances -> BOTH records deliver in strict (xid, id) order!
        await olderClient.query("COMMIT");
      } finally {
        olderClient.release();
      }

      await waitForCondition(() => seenA.length === 3);
      assert.deepEqual(seenA, ["warmup", "T_old_slow", "T_new_fast"]);
      assert.equal(seenB.length, 0);

      // Failover: unsubscribe leader A -> standby on poolB acquires Postgres advisory lock!
      unsubA();
      await new Promise((r) => setTimeout(r, 250));

      await engineB.workflows.pubWf.execute(
        { label: "after-failover" },
        { metadata: undefined },
      );

      await waitForCondition(() => seenB.includes("after-failover"));
      assert.deepEqual(seenB, ["after-failover"]);
      assert.equal(seenA.includes("after-failover"), false);
    } finally {
      unsubA();
      unsubB();
      await engineA.shutdown();
      await engineB.shutdown();
      await driverA.close();
      await driverB.close();
      await poolA.end();
      await poolB.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("4. TimescaleDB hypertable & retention policy verification (or vanilla PostgreSQL GC sweep fallback)", async () => {
    const schemaName = uniqueSchema("tsdb");
    const pool = new Pool({ connectionString: CONNECTION_STRING, max: 5 });

    const q = defineQueue({
      name: "ts-q",
      message: z.object({ v: z.number() }),
      defaultTtl: 60,
      retention: 86400,
      deadLetterRetention: 86400,
    });
    const topic = defineTopic({
      name: "ts-topic",
      record: z.object({ v: z.number() }),
      retention: 86400,
    });
    const wf = defineWorkflow({
      name: "ts-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.object({ ok: z.boolean() }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: (id) => `ts:${id.id}`,
      },
      queues: { q },
      topics: { topic },
      retention: 86400,
      async execute() {
        return { ok: true };
      },
    });
    const sched = defineSchedule({
      name: "ts-sched",
      workflow: wf,
      params: z.object({ id: z.string() }),
      metadata: z.undefined(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ params }) => ({ id: params.id }),
        deriveIdempotencyKey: (id) => `ts-sched:${id.id}`,
      },
      expression: "0 0 * * *",
      retention: 86400,
      start: ({ params }) => ({
        args: { id: params.id },
        metadata: undefined,
      }),
    });

    const driver = createPostgresDriver({ connection: CONNECTION_STRING, schemaName });
    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      schedules: { sched },
      gcIntervalSeconds: null,
    });

    await engine.start();

    try {
      const tsExt = await pool.query<{ installed: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') AS installed",
      );
      const hasTimescale = Boolean(tsExt.rows[0]?.installed);
      if (process.env.NATALIA_EXPECT_TIMESCALE === "1") {
        assert.equal(
          hasTimescale,
          true,
          "Expected timescaledb extension to be installed when NATALIA_EXPECT_TIMESCALE=1",
        );
      }

      const wfTables = workflowTableNames("ts-wf");
      const qTables = queueTableNames("ts-q");
      const topicTables = topicTableNames("ts-topic");
      const schedTables = scheduleTableNames("ts-sched");

      if (hasTimescale) {
        const hypertables = await pool.query<{ hypertable_name: string }>(
          `SELECT hypertable_name
           FROM timescaledb_information.hypertables
           WHERE hypertable_schema = $1`,
          [schemaName],
        );
        const names = new Set(hypertables.rows.map((r) => r.hypertable_name));
        assert.ok(names.has(wfTables.archive));
        assert.ok(names.has(wfTables.eventsArchive));
        assert.ok(names.has(qTables.archive));
        assert.ok(names.has(topicTables.records));
        assert.ok(names.has(schedTables.archive));

        const jobs = await pool.query<{ hypertable_name: string }>(
          `SELECT hypertable_name
           FROM timescaledb_information.jobs
           WHERE proc_name = 'policy_retention'
             AND hypertable_schema = $1`,
          [schemaName],
        );
        const policyTables = new Set(jobs.rows.map((r) => r.hypertable_name));
        assert.ok(policyTables.has(wfTables.archive));
        assert.ok(policyTables.has(qTables.archive));
        assert.ok(policyTables.has(schedTables.archive));
        assert.equal(policyTables.has(topicTables.records), false);
      } else {
        // Vanilla PG fallback: complete a workflow, backdate finished_at, verify GC sweep deletes it!
        const res = await engine.workflows.wf.execute(
          { id: "gc-1" },
          { metadata: undefined },
        );
        assert.equal(res.ok, true);

        await pool.query(
          `UPDATE "${schemaName}"."${wfTables.archive}"
           SET finished_at = NOW() - INTERVAL '2 days'`,
        );
        const deleted = await engine.runGarbageCollection();
        assert.ok(deleted >= 1);
        assert.equal(
          await engine.workflows.wf.get({ id: "gc-1" }).fetchRow(),
          undefined,
        );
      }
    } finally {
      await engine.shutdown();
      await driver.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await pool.end();
    }
  });

  it("6. Reconnects a dropped connection and catches up on what it missed", async () => {
    const schemaName = uniqueSchema("relisten");
    const appName = `nt-relisten-${randomUUID().slice(0, 8)}`;
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const pool = new Pool({ connectionString: CONNECTION_STRING, application_name: appName });
    const inboxWf = defineWorkflow({
      name: "pg-relisten-inbox",
      args: z.object({ key: z.string() }),
      metadata: z.undefined(),
      result: z.object({ text: z.string() }),
      identity: {
        schema: z.object({ key: z.string() }),
        deriveIdentity: ({ args }) => ({ key: args.key }),
        deriveIdempotencyKey: ({ key }) => `relisten:${key}`,
      },
      channels: { inbox: z.object({ text: z.string() }) },
      async execute(ctx) {
        const msg = await ctx.channels.inbox.receive();
        return { text: msg.text };
      },
    });
    // Nothing polls within the test: only notifications can finish it.
    const driver = createPostgresDriver({
      connection: { connectionString: CONNECTION_STRING, application_name: appName },
      schemaName,
    });
    const engine = new WorkflowEngine({
      driver,
      workflows: { inboxWf },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();
    try {
      const waiting = await engine.workflows.inboxWf.start(
        { key: "before" },
        { metadata: undefined },
      );
      await waitForCondition(async () => {
        const row = await waiting.handle.fetchRow({ fields: { status: true } });
        return row?.status === "running";
      });

      // Drop the engine's connection, the one holding its worker lock, as a
      // network fault would.
      const killed = await adminPool.query<{ pid: number }>(
        `SELECT pg_terminate_backend(a.pid) AS pid
         FROM pg_stat_activity a JOIN pg_locks l ON l.pid = a.pid
         WHERE a.application_name = $1 AND l.locktype = 'advisory'
           AND l.classid = $2::oid AND l.objsubid = 2`,
        [appName, workerLockNamespace(schemaName)],
      );
      assert.equal(killed.rows.length, 1, "found the engine's connection");

      // Announced while the engine may not be listening: the catch-up after
      // reconnecting must still deliver them.
      await waiting.handle.channels.inbox.send({ text: "sent-after-drop" });
      const started = await engine.workflows.inboxWf.start(
        { key: "after" },
        { metadata: undefined },
      );
      await started.handle.channels.inbox.send({ text: "started-after-drop" });

      const signal = AbortSignal.timeout(5000);
      assert.deepEqual(await waiting.handle.wait({ signal }), {
        ok: true,
        status: "completed",
        data: { text: "sent-after-drop" },
      });
      assert.deepEqual(await started.handle.wait({ signal }), {
        ok: true,
        status: "completed",
        data: { text: "started-after-drop" },
      });
    } finally {
      await engine.shutdown();
      await driver.close();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await pool.end();
      await adminPool.end();
    }
  });

  it("5. Reports storage that was never provisioned as SchemaNotProvisionedError", async () => {
    const schemaName = uniqueSchema("unprov");
    const pool = new Pool({ connectionString: CONNECTION_STRING });
    const unprovisioned = defineWorkflow({
      name: "pg-unprovisioned",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => id,
      },
      async execute() {},
    });
    const driver = createPostgresDriver({ connection: CONNECTION_STRING, schemaName });
    try {
      const engine = new WorkflowEngine({
        driver,
        workflows: { unprovisioned },
        gcIntervalSeconds: null,
      });
      await assert.rejects(
        engine.workflows.unprovisioned.start({ id: "a" }, { metadata: undefined }),
        SchemaNotProvisionedError,
      );
    } finally {
      await driver.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await pool.end();
    }
  });

  it("7. Rejects U+0000 in user payloads with UnstorableValueError and sanitizes U+0000 in persisted faults", async () => {
    const schemaName = uniqueSchema("nul");
    const pool = new Pool({ connectionString: CONNECTION_STRING });
    const failingStep = defineStep({
      name: "pg-nul-step",
      args: z.undefined(),
      result: z.string(),
      async execute() {
        throw new Error("step\u0000err");
      },
    });
    const wf = defineWorkflow({
      name: "pg-nul-wf",
      args: z.object({ id: z.string(), text: z.string() }),
      metadata: z.undefined(),
      result: z.string(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `pg-nul:${id}`,
      },
      steps: { failingStep },
      async execute(ctx) {
        const outcome = await ctx.steps.failingStep(undefined, {
          timeout: { maxAttempts: 1 },
        });
        if (outcome.ok) return outcome.result;
        throw new Error("halt\u0000msg");
      },
    });
    const driver = createPostgresDriver({ connection: CONNECTION_STRING, schemaName });
    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();
    try {
      await assert.rejects(
        engine.workflows.wf.start(
          { id: "bad", text: "a\u0000b" },
          { metadata: undefined },
        ),
        UnstorableValueError,
      );

      const { handle } = await engine.workflows.wf.start(
        { id: "halt", text: "clean" },
        { metadata: undefined },
      );
      const deadline = Date.now() + 5000;
      for (;;) {
        const row = await handle.fetchRow({ fields: { status: true } });
        if (row?.status === "halted") break;
        if (Date.now() > deadline) {
          assert.fail(`expected halted, got ${row?.status}`);
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      const halts = await handle.halts.find({
        fields: { errorType: true, errorMessage: true },
      });
      assert.deepEqual(
        halts.map((h) => h.row),
        [{ errorType: "Error", errorMessage: "halt\uFFFDmsg" }],
      );
    } finally {
      await engine.shutdown();
      await driver.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await pool.end();
    }
  });

  it("8. Syncs driver clock with PostgreSQL clock_timestamp() on initialization and fails fast before ready()", async () => {
    const schemaName = uniqueSchema("clock");
    const pool = new Pool({ connectionString: CONNECTION_STRING });
    const driver = createPostgresDriver({ connection: CONNECTION_STRING, schemaName });
    const backend = getStorageBackend(driver);

    assert.throws(() => backend.clock.now(), /not initialized/);

    const engine = new WorkflowEngine({
      driver,
      workflows: {},
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();
    try {
      const dbRes = await pool.query<{ now: Date }>(
        "SELECT clock_timestamp() AS now",
      );
      const dbNowMs = dbRes.rows[0]!.now.getTime();
      const clockNowMs = backend.clock.now();
      assert.ok(
        Math.abs(clockNowMs - dbNowMs) < 2_000,
        `expected synced clock (${clockNowMs}) within 2s of Postgres clock_timestamp() (${dbNowMs})`,
      );
    } finally {
      await engine.shutdown();
      await driver.close();
      await pool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await pool.end();
    }
  });
});
