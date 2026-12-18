import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import {
  WorkflowEngine,
  defineQueue,
  defineRequest,
  defineStep,
  defineTopic,
  defineWorkflow,
} from "natalia";
import { NATALIA_TABLES, createPostgresDriver } from "../../src";
import { workerLockNamespace } from "../../src/workers";

const CONNECTION_STRING =
  process.env.NATALIA_TEST_PG_URL ??
  process.env.DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

function uniqueSchema(prefix: string): string {
  return `nt_chaos_${prefix}_${randomUUID().slice(0, 8)}`;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 20_000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

async function queryCount(
  pool: Pool,
  schemaName: string,
  tableName: string,
  where = "",
): Promise<number> {
  const res = await pool.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM "${schemaName}"."${tableName}" ${where}`,
  );
  return res.rows[0]?.cnt ?? 0;
}

describe("Multi-engine PostgreSQL chaos & fault-injection recovery", () => {
  it("1. Recovers mixed workflows, child workflows, requests, and queues cleanly under repeated pg_terminate_backend kills", async () => {
    const schemaName = uniqueSchema("mixed");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const chaosQueue = defineQueue({
      name: "chaos_q",
      message: z.object({ id: z.string(), n: z.number() }),
      defaultTtl: 60,
    });

    const chaosReq = defineRequest({
      name: "chaos_req",
      payload: z.object({ n: z.number() }),
      response: z.object({ tripled: z.number() }),
    });

    const step1 = defineStep({
      name: "chaos-step-1",
      args: z.object({ n: z.number() }),
      result: z.number(),
      async execute({ args, signal }) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          const t = setTimeout(resolve, 18);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        return args.n + 1;
      },
    });

    const childStep = defineStep({
      name: "chaos-child-step",
      args: z.object({ n: z.number() }),
      result: z.number(),
      async execute({ args, signal }) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          const t = setTimeout(resolve, 12);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        return args.n * 2;
      },
    });

    const childWf = defineWorkflow({
      name: "chaos_child",
      args: z.object({ n: z.number() }),
      metadata: z.undefined(),
      result: z.number(),
      steps: { childStep },
      async execute(ctx) {
        return ctx.steps.childStep({ n: ctx.args.n });
      },
    });

    const mixWf = defineWorkflow({
      name: "chaos_mix",
      args: z.object({ id: z.string(), n: z.number() }),
      metadata: z.undefined(),
      result: z.number(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `cmix:${id}`,
      },
      steps: { step1 },
      childWorkflows: { child: childWf },
      requests: { calc: chaosReq },
      queues: { out: chaosQueue },
      async execute(ctx) {
        const a = await ctx.steps.step1({ n: ctx.args.n });
        const childRes = await ctx.childWorkflows.child(
          { n: a },
          { metadata: undefined },
        );
        if (!childRes.ok) throw new Error("child failed unexpectedly");
        const reqRes = await ctx.requests.calc({ n: childRes.result });
        ctx.queues.out.enqueue({ id: ctx.args.id, n: reqRes.tripled });
        return reqRes.tripled;
      },
    });

    const drivers = Array.from({ length: 3 }, () =>
      createPostgresDriver({
        connection: CONNECTION_STRING,
        schemaName,
        reconcileIntervalMs: 120,
      }),
    );
    const engines = drivers.map(
      (driver) =>
        new WorkflowEngine({
          driver,
          workflows: { mixWf },
          maxConcurrentExecutions: 6,
          gcIntervalSeconds: null,
        }),
    );
    const unregs: (() => void)[] = [];

    try {
      await Promise.all(engines.map((e) => e.start()));

      const queueSeen = new Set<string>();
      for (const engine of engines) {
        unregs.push(
          engine.requests.chaos_req.registerHandler(
            async ({ payload, signal }) => {
              await new Promise<void>((resolve, reject) => {
                if (signal.aborted) {
                  reject(new Error("aborted"));
                  return;
                }
                const t = setTimeout(resolve, 14);
                signal.addEventListener(
                  "abort",
                  () => {
                    clearTimeout(t);
                    reject(new Error("aborted"));
                  },
                  { once: true },
                );
              });
              return { tripled: payload.n * 3 };
            },
            { maxConcurrent: 6 },
          ),
        );
        unregs.push(
          engine.queues.chaos_q.registerHandler(
            async ({ message }) => {
              await sleep(6);
              queueSeen.add(message.id);
            },
            { maxConcurrent: 6 },
          ),
        );
      }

      const total = 24;
      const started = await Promise.all(
        Array.from({ length: total }, (_, i) =>
          engines[i % 3]!.workflows.mixWf.start(
            { id: `m-${i}`, n: i },
            { metadata: undefined },
          ),
        ),
      );

      // Repeatedly kill live worker Postgres backends while workflows, child
      // workflows, requests, and queues are all actively in flight.
      const namespace = workerLockNamespace(schemaName);
      let killCount = 0;
      const chaosTask = (async () => {
        for (let k = 0; k < 3; k++) {
          await sleep(160);
          const pids = await adminPool.query<{ pid: number }>(
            `SELECT DISTINCT l.pid
             FROM pg_locks l
             JOIN "${schemaName}"."natalia_workers" w ON l.objid = w.lock_key::oid
             WHERE l.locktype = 'advisory' AND l.granted
               AND l.classid = $1::oid AND l.objsubid = 2
             ORDER BY l.pid`,
            [namespace],
          );
          const target = pids.rows[k % Math.max(1, pids.rows.length)];
          if (target) {
            const ended = await adminPool.query<{ ended: boolean }>(
              "SELECT pg_terminate_backend($1) AS ended",
              [target.pid],
            );
            if (ended.rows[0]?.ended) killCount += 1;
          }
        }
      })();

      const [outcomes] = await Promise.all([
        Promise.all(
          started.map((s) =>
            s.handle.wait({ signal: AbortSignal.timeout(30_000) }),
          ),
        ),
        chaosTask,
      ]);

      assert.ok(killCount >= 2, `expected at least 2 backend kills, got ${killCount}`);

      for (let i = 0; i < total; i++) {
        assert.deepEqual(outcomes[i], {
          ok: true,
          status: "completed",
          data: (i + 1) * 2 * 3,
        });
      }

      await waitForCondition(
        async () =>
          (await queryCount(
            adminPool,
            schemaName,
            NATALIA_TABLES.queue_messages_archive,
            "WHERE queue_name = 'chaos_q'",
          )) === total,
        15_000,
      );
      assert.equal(queueSeen.size, total);

      assert.equal(
        await queryCount(adminPool, schemaName, NATALIA_TABLES.workflows_live),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflows_archive,
          "WHERE kind = 'workflow' AND definition_name = 'chaos_mix'",
        ),
        total,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflow_events_live,
        ),
        0,
      );
      assert.equal(
        await queryCount(adminPool, schemaName, NATALIA_TABLES.requests_live),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.requests_archive,
          "WHERE kind = 'request' AND definition_name = 'chaos_req'",
        ),
        total,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.request_attempts_live,
        ),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.request_attempts_archive,
          "WHERE status = 'running'",
        ),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.queue_messages_live,
        ),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.queue_attempts_live,
        ),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.queue_attempts_archive,
          "WHERE status = 'running'",
        ),
        0,
      );
    } finally {
      for (const u of unregs) u();
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("2. Active-standby single and batch topic consumers converge with zero gaps under repeated leader kills", async () => {
    const schemaName = uniqueSchema("topic_fail");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const streamTopic = defineTopic({
      name: "chaos_stream",
      record: z.object({ seq: z.number() }),
    });

    const pubWf = defineWorkflow({
      name: "chaos_pub",
      args: z.object({ id: z.string(), start: z.number(), count: z.number() }),
      metadata: z.undefined(),
      result: z.number(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `cpub:${id}`,
      },
      topics: { stream: streamTopic },
      async execute(ctx) {
        for (let i = 0; i < ctx.args.count; i++) {
          ctx.topics.stream.publish({ seq: ctx.args.start + i });
        }
        return ctx.args.count;
      },
    });

    const drivers = Array.from({ length: 3 }, () =>
      createPostgresDriver({
        connection: CONNECTION_STRING,
        schemaName,
        reconcileIntervalMs: 120,
      }),
    );
    const engines = drivers.map(
      (driver) =>
        new WorkflowEngine({
          driver,
          workflows: { pubWf },
          gcIntervalSeconds: null,
        }),
    );
    const unregs: (() => void)[] = [];

    try {
      await Promise.all(engines.map((e) => e.start()));

      const singleSeen = new Set<number>();
      const batchSeen = new Set<number>();

      for (const engine of engines) {
        unregs.push(
          engine.topics.chaos_stream.registerConsumer(
            "single-cg",
            async ({ record }) => {
              await sleep(6);
              singleSeen.add(record.seq);
            },
            { retryPolicy: { maxAttempts: 5, intervalSeconds: 0.05 } },
          ),
        );
        unregs.push(
          engine.topics.chaos_stream.registerBatchConsumer(
            "batch-cg",
            async ({ records }) => {
              await sleep(10);
              for (const r of records) batchSeen.add(r.record.seq);
            },
            {
              batch: { maxRecords: 5, intervalSeconds: 0.05 },
              retryPolicy: { maxAttempts: 5, intervalSeconds: 0.05 },
            },
          ),
        );
      }

      // Publish 45 records in 9 waves across all 3 engines while killing
      // active topic consumer leader backends mid-stream.
      const totalRecords = 45;
      let leaderKills = 0;

      const publishTask = (async () => {
        for (let w = 0; w < 9; w++) {
          const res = await engines[w % 3]!.workflows.pubWf.execute(
            { id: `pub-${w}`, start: w * 5 + 1, count: 5 },
            { metadata: undefined, signal: AbortSignal.timeout(20_000) },
          );
          assert.equal(res.ok, true);
          await sleep(45);
        }
      })();

      const killTask = (async () => {
        for (let k = 0; k < 2; k++) {
          await sleep(170);
          const leaders = await adminPool.query<{ pid: number }>(
            `SELECT DISTINCT l.pid
             FROM pg_locks l
             JOIN "${schemaName}"."${NATALIA_TABLES.topic_consumers}" c
               ON l.objid = c.lock_id::oid
             WHERE l.locktype = 'advisory' AND l.granted
               AND l.classid = 2::oid AND l.objsubid = 2
               AND c.topic_name = 'chaos_stream'
             ORDER BY l.pid`,
          );
          const victim = leaders.rows[0];
          if (victim) {
            const ended = await adminPool.query<{ ended: boolean }>(
              "SELECT pg_terminate_backend($1) AS ended",
              [victim.pid],
            );
            if (ended.rows[0]?.ended) leaderKills += 1;
          }
        }
      })();

      await Promise.all([publishTask, killTask]);

      await waitForCondition(
        () => singleSeen.size === totalRecords && batchSeen.size === totalRecords,
        20_000,
      );
      assert.ok(leaderKills >= 1, `expected >= 1 leader kill, got ${leaderKills}`);

      for (let seq = 1; seq <= totalRecords; seq++) {
        assert.ok(singleSeen.has(seq), `single-cg missed record ${seq}`);
        assert.ok(batchSeen.has(seq), `batch-cg missed record ${seq}`);
      }

      await waitForCondition(
        async () =>
          (await queryCount(
            adminPool,
            schemaName,
            NATALIA_TABLES.topic_attempts,
            "WHERE topic_name = 'chaos_stream' AND status = 'running'",
          )) === 0,
        10_000,
      );
    } finally {
      for (const u of unregs) u();
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("3. Halted topic consumer skip() converges cleanly when leader backend is killed concurrently", async () => {
    const schemaName = uniqueSchema("topic_skip");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const skipTopic = defineTopic({
      name: "chaos_skip_topic",
      record: z.object({ label: z.string(), poison: z.boolean() }),
    });

    const pubWf = defineWorkflow({
      name: "chaos_skip_pub",
      args: z.object({ id: z.string(), label: z.string(), poison: z.boolean() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `cskip:${id}`,
      },
      topics: { t: skipTopic },
      async execute(ctx) {
        ctx.topics.t.publish({ label: ctx.args.label, poison: ctx.args.poison });
      },
    });

    const driverA = createPostgresDriver({
      connection: CONNECTION_STRING,
      schemaName,
      reconcileIntervalMs: 120,
    });
    const driverB = createPostgresDriver({
      connection: CONNECTION_STRING,
      schemaName,
      reconcileIntervalMs: 120,
    });
    const engineA = new WorkflowEngine({
      driver: driverA,
      workflows: { pubWf },
      gcIntervalSeconds: null,
    });
    const engineB = new WorkflowEngine({
      driver: driverB,
      workflows: { pubWf },
      gcIntervalSeconds: null,
    });

    const seen: string[] = [];
    let unsubA: (() => void) | undefined;
    let unsubB: (() => void) | undefined;

    try {
      await Promise.all([engineA.start(), engineB.start()]);

      const handler = async ({
        record,
      }: {
        record: { label: string; poison: boolean };
      }) => {
        if (record.poison) throw new Error("poison record");
        seen.push(record.label);
      };

      unsubA = engineA.topics.chaos_skip_topic.registerConsumer("skip-cg", handler, {
        retryPolicy: { maxAttempts: 1, intervalSeconds: 0.05 },
      });
      await sleep(80);
      unsubB = engineB.topics.chaos_skip_topic.registerConsumer("skip-cg", handler, {
        retryPolicy: { maxAttempts: 1, intervalSeconds: 0.05 },
      });

      await engineA.workflows.pubWf.execute(
        { id: "1", label: "ok-1", poison: false },
        { metadata: undefined },
      );
      await engineA.workflows.pubWf.execute(
        { id: "2", label: "bad", poison: true },
        { metadata: undefined },
      );
      await engineA.workflows.pubWf.execute(
        { id: "3", label: "ok-2", poison: false },
        { metadata: undefined },
      );

      await waitForCondition(async () => {
        const row = await engineB.topics.chaos_skip_topic.consumers
          .get("skip-cg")
          .fetchRow({ fields: { status: true } });
        return row?.status === "halted";
      }, 10_000);

      // Kill the leader's backend at the exact same moment engineB calls skip().
      const leader = await adminPool.query<{ pid: number }>(
        `SELECT l.pid
         FROM pg_locks l
         JOIN "${schemaName}"."${NATALIA_TABLES.topic_consumers}" c
           ON l.objid = c.lock_id::oid
         WHERE l.locktype = 'advisory' AND l.granted
           AND l.classid = 2::oid AND l.objsubid = 2
           AND c.topic_name = 'chaos_skip_topic'
           AND c.name = 'skip-cg'`,
      );
      assert.equal(leader.rows.length, 1);

      const [skipRes] = await Promise.all([
        engineB.topics.chaos_skip_topic.consumers.get("skip-cg").skip(),
        adminPool.query("SELECT pg_terminate_backend($1)", [leader.rows[0]!.pid]),
      ]);
      assert.equal(skipRes.status, "skipped");

      await waitForCondition(() => seen.includes("ok-2"), 10_000);
      assert.ok(seen.includes("ok-1"));
      assert.ok(seen.includes("ok-2"));
      assert.equal(seen.includes("bad"), false);
    } finally {
      unsubA?.();
      unsubB?.();
      await Promise.allSettled([engineA.shutdown(), engineB.shutdown()]);
      await Promise.allSettled([driverA.close(), driverB.close()]);
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("4. Topic consumer drops leadership and aborts in-flight handler when its connection is terminated (no split-brain after reconnect)", async () => {
    const schemaName = uniqueSchema("topic_fence");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const fenceTopic = defineTopic({
      name: "chaos_fence_topic",
      record: z.object({ seq: z.number() }),
    });

    const pubWf = defineWorkflow({
      name: "chaos_fence_pub",
      args: z.object({ id: z.string(), seq: z.number() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `cfence:${id}`,
      },
      topics: { t: fenceTopic },
      async execute(ctx) {
        ctx.topics.t.publish({ seq: ctx.args.seq });
      },
    });

    const driverA = createPostgresDriver({
      connection: CONNECTION_STRING,
      schemaName,
      reconcileIntervalMs: 120,
    });
    const driverB = createPostgresDriver({
      connection: CONNECTION_STRING,
      schemaName,
      reconcileIntervalMs: 30,
    });
    const engineA = new WorkflowEngine({
      driver: driverA,
      workflows: { pubWf },
      gcIntervalSeconds: null,
    });
    const engineB = new WorkflowEngine({
      driver: driverB,
      workflows: { pubWf },
      gcIntervalSeconds: null,
    });

    let unsubA: (() => void) | undefined;
    let unsubB: (() => void) | undefined;

    try {
      await Promise.all([engineA.start(), engineB.start()]);

      const firstStarted = Promise.withResolvers<void>();
      let heldOnce = false;
      let firstAborted = false;
      let inFlight = 0;
      let maxInFlight = 0;
      const deliveredBy = new Map<number, string[]>();

      const makeHandler =
        (who: "A" | "B") =>
        async ({ record, signal }: { record: { seq: number }; signal: AbortSignal }) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            if (!heldOnce && who === "A" && record.seq === 1) {
              heldOnce = true;
              firstStarted.resolve();
              await new Promise<void>((resolve) => {
                if (signal.aborted) resolve();
                signal.addEventListener("abort", () => resolve(), { once: true });
              });
              firstAborted = signal.aborted;
              throw new Error("leader lost");
            }
            await sleep(15);
            const list = deliveredBy.get(record.seq) ?? [];
            list.push(who);
            deliveredBy.set(record.seq, list);
          } finally {
            inFlight -= 1;
          }
        };

      unsubA = engineA.topics.chaos_fence_topic.registerConsumer(
        "fence-cg",
        makeHandler("A"),
        { retryPolicy: { maxAttempts: 5, intervalSeconds: 0.05 } },
      );
      await sleep(80);
      unsubB = engineB.topics.chaos_fence_topic.registerConsumer(
        "fence-cg",
        makeHandler("B"),
        { retryPolicy: { maxAttempts: 5, intervalSeconds: 0.05 } },
      );

      await engineA.workflows.pubWf.execute(
        { id: "1", seq: 1 },
        { metadata: undefined },
      );
      await firstStarted.promise;

      // Kill leader A's Postgres backend while it is inside record 1's handler.
      const leader = await adminPool.query<{ pid: number }>(
        `SELECT l.pid
         FROM pg_locks l
         JOIN "${schemaName}"."${NATALIA_TABLES.topic_consumers}" c
           ON l.objid = c.lock_id::oid
         WHERE l.locktype = 'advisory' AND l.granted
           AND l.classid = 2::oid AND l.objsubid = 2
           AND c.topic_name = 'chaos_fence_topic'
           AND c.name = 'fence-cg'`,
      );
      assert.equal(leader.rows.length, 1);
      await adminPool.query("SELECT pg_terminate_backend($1)", [leader.rows[0]!.pid]);

      // Publish 10 more records through A (forcing A to reconnect too!) while B
      // takes over leadership. A must stay standby and never dual-consume with B.
      await waitForCondition(() => firstAborted, 5_000);
      await waitForCondition(() => deliveredBy.has(1), 5_000);

      for (let seq = 2; seq <= 11; seq++) {
        await engineA.workflows.pubWf.execute(
          { id: String(seq), seq },
          { metadata: undefined },
        );
      }

      await waitForCondition(() => deliveredBy.size === 11, 10_000);
      assert.equal(firstAborted, true, "leader A's in-flight handler was aborted on connection loss");
      assert.equal(maxInFlight, 1, "two engines never ran the consumer concurrently");
      const newLeader = deliveredBy.get(1)?.[0];
      assert.ok(newLeader === "A" || newLeader === "B");
      for (let seq = 1; seq <= 11; seq++) {
        assert.deepEqual(
          deliveredBy.get(seq),
          [newLeader],
          `record ${seq} should be delivered once by single leader ${newLeader}, got ${JSON.stringify(deliveredBy.get(seq))}`,
        );
      }
    } finally {
      unsubA?.();
      unsubB?.();
      await Promise.allSettled([engineA.shutdown(), engineB.shutdown()]);
      await Promise.allSettled([driverA.close(), driverB.close()]);
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });
});
