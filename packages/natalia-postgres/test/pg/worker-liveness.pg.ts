import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, connect, type Server, type Socket } from "node:net";
import { describe, it } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import { WorkflowEngine, defineQueue, defineStep, defineWorkflow } from "natalia";
import { getStorageBackend } from "natalia/driver";
import { NATALIA_TABLES, createPostgresDriver } from "../../src";
import { workerLockNamespace } from "../../src/workers";

const CONNECTION_STRING =
  process.env.NATALIA_TEST_PG_URL ??
  process.env.DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

function uniqueSchema(prefix: string): string {
  return `nt_pg_${prefix}_${randomUUID().slice(0, 8)}`;
}

/**
 * A TCP proxy to the test database whose traffic can be frozen in both
 * directions, as a network partition would: nothing is closed, nothing gets
 * through.
 */
async function startFreezableProxy(): Promise<{
  readonly connectionString: string;
  freeze(): void;
  close(): Promise<void>;
}> {
  const target = new URL(CONNECTION_STRING);
  const sockets = new Set<Socket>();
  let frozen = false;
  const server: Server = createServer((client) => {
    const upstream = connect(Number(target.port || 5432), target.hostname);
    for (const [from, to] of [
      [client, upstream],
      [upstream, client],
    ] as const) {
      sockets.add(from);
      from.on("data", (chunk) => {
        if (!frozen) to.write(chunk);
      });
      from.on("error", () => undefined);
      from.on("close", () => {
        sockets.delete(from);
        if (!frozen) to.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const proxied = new URL(CONNECTION_STRING);
  proxied.hostname = "127.0.0.1";
  proxied.port = String(address.port);
  return {
    connectionString: proxied.toString(),
    freeze() {
      frozen = true;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * A workflow with one step: its first attempt runs until it is aborted, and
 * any later attempt returns at once. Records when each happened.
 */
function holdingWorkflow(name: string) {
  const log = {
    firstStarted: Promise.withResolvers<void>(),
    firstAbortedAt: null as number | null,
    laterStartedAt: [] as number[],
  };
  let attempts = 0;
  const hold = defineStep({
    name: `${name}-hold`,
    args: z.undefined(),
    result: z.number(),
    async execute({ signal }) {
      attempts += 1;
      if (attempts > 1) {
        log.laterStartedAt.push(Date.now());
        return attempts;
      }
      log.firstStarted.resolve();
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      log.firstAbortedAt = Date.now();
      throw new Error("aborted");
    },
  });
  const workflow = defineWorkflow({
    name,
    args: z.object({ id: z.string() }),
    metadata: z.undefined(),
    result: z.number(),
    identity: {
      schema: z.object({ id: z.string() }),
      deriveIdentity: ({ args }) => ({ id: args.id }),
      deriveIdempotencyKey: ({ id }) => `${name}:${id}`,
    },
    steps: { hold },
    async execute(ctx) {
      return ctx.steps.hold(undefined);
    },
  });
  return { workflow, log };
}

describe("Worker liveness on PostgreSQL", () => {
  it("an engine whose lock session is ended stops its step, and the workflow finishes under a new registration", async () => {
    const schemaName = uniqueSchema("lost");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const { workflow, log } = holdingWorkflow("pg-live-lost");
    const driver = createPostgresDriver({
      connection: CONNECTION_STRING,
      schemaName,
      reconcileIntervalMs: 200,
    });
    const engine = new WorkflowEngine({
      driver,
      workflows: { workflow },
      gcIntervalSeconds: null,
    });
    await engine.start();
    try {
      await engine.workflows.workflow.start({ id: "a" }, { metadata: undefined });
      await log.firstStarted.promise;
      const firstWorker = engine.executorId;

      const ended = await adminPool.query<{ ended: boolean }>(
        `SELECT pg_terminate_backend(l.pid) AS ended
         FROM pg_locks l
         JOIN "${schemaName}".natalia_workers w ON l.objid = w.lock_key::oid
         WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 2
           AND l.classid = $1::oid AND w.id = $2::text`,
        [workerLockNamespace(schemaName), firstWorker],
      );
      assert.deepEqual(ended.rows, [{ ended: true }]);

      const result = await engine.workflows.workflow
        .get({ id: "a" })
        .wait({ signal: AbortSignal.timeout(10_000) });
      assert.deepEqual(result, { ok: true, status: "completed", data: 2 });
      assert.ok(log.firstAbortedAt !== null, "the first attempt was aborted");
      assert.ok(log.firstAbortedAt <= log.laterStartedAt[0]!);
      assert.notEqual(engine.executorId, firstWorker);
      // The lost registration is reaped on a later fallback pass.
      const deadline = Date.now() + 5000;
      let registered: string[] = [];
      while (Date.now() < deadline) {
        const workers = await adminPool.query<{ id: string }>(
          `SELECT id FROM "${schemaName}".natalia_workers`,
        );
        registered = workers.rows.map((row) => row.id);
        if (registered.length === 1) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.deepEqual(registered, [engine.executorId]);
    } finally {
      await engine.shutdown();
      await driver.close();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("an engine cut off from the database stops its step before a peer takes the workflow over", async () => {
    const schemaName = uniqueSchema("fence");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const proxy = await startFreezableProxy();
    const { workflow, log } = holdingWorkflow("pg-live-fence");
    const driverA = createPostgresDriver({
      connection: proxy.connectionString,
      schemaName,
      liveness: { timeoutMs: 3000 },
      reconcileIntervalMs: 200,
    });
    const driverB = createPostgresDriver({
      connection: CONNECTION_STRING,
      schemaName,
      reconcileIntervalMs: 200,
    });
    const engineA = new WorkflowEngine({
      driver: driverA,
      workflows: { workflow },
      gcIntervalSeconds: null,
    });
    await engineA.start();
    const engineB = new WorkflowEngine({
      driver: driverB,
      workflows: { workflow },
      gcIntervalSeconds: null,
    });
    try {
      await engineA.workflows.workflow.start({ id: "a" }, { metadata: undefined });
      await log.firstStarted.promise;
      await engineB.start();
      const frozenAt = Date.now();
      proxy.freeze();

      const result = await engineB.workflows.workflow
        .get({ id: "a" })
        .wait({ signal: AbortSignal.timeout(15_000) });
      assert.deepEqual(result, { ok: true, status: "completed", data: 2 });
      assert.ok(log.firstAbortedAt !== null, "the cut-off engine stopped its step");
      assert.ok(
        log.firstAbortedAt < log.laterStartedAt[0]!,
        "the cut-off engine stopped before the peer started the step again",
      );
      // The server ended the session no sooner than the liveness timeout.
      assert.ok(log.laterStartedAt[0]! - frozenAt >= 2000);
    } finally {
      await proxy.close();
      await Promise.allSettled([engineA.shutdown(), engineB.shutdown()]);
      await Promise.allSettled([driverA.close(), driverB.close()]);
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("competing engines draining a queue deliver every message once without stealing live leases", async () => {
    const schemaName = uniqueSchema("q_race");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const queue = defineQueue({
      name: "race_q",
      message: z.object({ i: z.number() }),
      defaultTtl: 60,
    });
    const enqWorkflow = defineWorkflow({
      name: "race_enq",
      args: z.object({ id: z.string(), count: z.number() }),
      metadata: z.undefined(),
      result: z.number(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `race-enq:${id}`,
      },
      queues: { q: queue },
      async execute(ctx) {
        for (let i = 0; i < ctx.args.count; i++) ctx.queues.q.enqueue({ i });
        return ctx.args.count;
      },
    });

    const drivers = Array.from({ length: 4 }, () =>
      createPostgresDriver({ connection: CONNECTION_STRING, schemaName }),
    );
    const engines = drivers.map(
      (driver) =>
        new WorkflowEngine({
          driver,
          workflows: { enq: enqWorkflow },
          gcIntervalSeconds: null,
        }),
    );

    try {
      await Promise.all(engines.map((engine) => engine.start()));
      await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          engines[0]!.workflows.enq.execute(
            { id: String(i), count: 20 },
            { metadata: undefined, signal: AbortSignal.timeout(15_000) },
          ),
        ),
      );

      let handled = 0;
      const unregisters = engines.map((engine) =>
        engine.queues.race_q.registerHandler(
          async () => {
            handled += 1;
          },
          { maxConcurrent: 10 },
        ),
      );
      try {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const res = await adminPool.query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM "${schemaName}"."${NATALIA_TABLES.queue_messages_archive}" WHERE queue_name = 'race_q'`,
          );
          if ((res.rows[0]?.cnt ?? 0) >= 200) break;
          await new Promise((resolve) => setTimeout(resolve, 15));
        }
      } finally {
        for (const unreg of unregisters) unreg();
      }

      const arch = await adminPool.query<{ cnt: number; max_att: number }>(
        `SELECT COUNT(*)::int AS cnt, COALESCE(MAX(attempt_count), 0)::int AS max_att
         FROM "${schemaName}"."${NATALIA_TABLES.queue_messages_archive}"
         WHERE queue_name = 'race_q'`,
      );
      const lostAttempts = await adminPool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt
         FROM "${schemaName}"."${NATALIA_TABLES.queue_attempts_archive}"
         WHERE queue_name = 'race_q' AND interruption = 'worker_lost'`,
      );
      assert.equal(arch.rows[0]?.cnt, 200);
      assert.equal(arch.rows[0]?.max_att, 1);
      assert.equal(handled, 200);
      assert.equal(lostAttempts.rows[0]?.cnt, 0);
    } finally {
      await Promise.allSettled(engines.map((engine) => engine.shutdown()));
      await Promise.allSettled(drivers.map((driver) => driver.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("concurrent expiration does not dead-letter a message just claimed by a newly registered worker", async () => {
    const schemaName = uniqueSchema("epq_exp");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const queue = defineQueue({
      name: "epq_q",
      message: z.object({ n: z.number() }),
      defaultTtl: 60,
    });
    const enqWorkflow = defineWorkflow({
      name: "epq_enq",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.undefined(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `epq:${id}`,
      },
      queues: { q: queue },
      async execute(ctx) {
        ctx.queues.q.enqueue({ n: 1 });
        return undefined;
      },
    });

    const driver = createPostgresDriver({ connection: CONNECTION_STRING, schemaName });
    const engine = new WorkflowEngine({
      driver,
      workflows: { enq: enqWorkflow },
      gcIntervalSeconds: null,
    });
    const backend = getStorageBackend(driver);

    try {
      await engine.start();
      await adminPool.query(
        `INSERT INTO "${schemaName}"."${NATALIA_TABLES.queue_messages_live}"
           (id, queue_name, payload, priority, attempt_count, cycle_attempts, eligible_at, expires_at)
         VALUES ('msg-1', 'epq_q', '{"n":1}'::jsonb, 0, 0, 0, NOW() - INTERVAL '5 seconds', NOW() - INTERVAL '1 second')`,
      );

      // Hold a row lock on msg-1 so expireOverdueQueueMessages blocks on it
      // under a snapshot taken BEFORE worker-new exists, then register
      // worker-new, lease msg-1 to it, and commit to force EvalPlanQual.
      const blocker = await adminPool.connect();
      try {
        await blocker.query("BEGIN");
        await blocker.query(
          `UPDATE "${schemaName}"."${NATALIA_TABLES.queue_messages_live}" SET attempt_count = 1 WHERE id = 'msg-1'`,
        );

        const expirePromise = backend.expireOverdueQueueMessages("epq_q");
        await new Promise((resolve) => setTimeout(resolve, 40));

        await blocker.query(
          `INSERT INTO "${schemaName}"."natalia_workers" (id, lock_key) VALUES ('worker-new', 99999)`,
        );
        await blocker.query(
          `UPDATE "${schemaName}"."${NATALIA_TABLES.queue_messages_live}" SET lease_owner = 'worker-new' WHERE id = 'msg-1'`,
        );
        await blocker.query("COMMIT");

        const expired = await expirePromise;
        assert.equal(expired, 0);
      } finally {
        blocker.release();
      }

      const live = await adminPool.query<{ id: string; lease_owner: string | null }>(
        `SELECT id, lease_owner FROM "${schemaName}"."${NATALIA_TABLES.queue_messages_live}" WHERE id = 'msg-1'`,
      );
      assert.deepEqual(live.rows, [{ id: "msg-1", lease_owner: "worker-new" }]);
    } finally {
      await engine.shutdown();
      await driver.close();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });
});
