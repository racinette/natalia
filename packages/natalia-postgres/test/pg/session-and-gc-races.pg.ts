import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import {
  WorkflowEngine,
  defineQueue,
  defineRequest,
  defineTopic,
  defineWorkflow,
} from "natalia";
import { eq } from "natalia/search";
import { NATALIA_TABLES, createPostgresDriver } from "../../src";

const CONNECTION_STRING =
  process.env.NATALIA_TEST_PG_URL ??
  process.env.DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

function uniqueSchema(prefix: string): string {
  return `nt_edge_${prefix}_${randomUUID().slice(0, 8)}`;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(t);
      reject(new Error("aborted"));
    };
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

class SessionAbortError extends Error {
  constructor() {
    super("intentional session rollback");
  }
}

async function runAdoptedTx(
  pool: Pool,
  outcome: "COMMIT" | "ROLLBACK",
  fn: (client: PoolClient) => Promise<void>,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await fn(client);
    await client.query(outcome);
  } finally {
    client.release();
  }
}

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

describe("Multi-engine PostgreSQL session and garbage-collection races", () => {
  it("1. session() and adoptSession() COMMIT/ROLLBACK races against live engines", async () => {
    const schemaName = uniqueSchema("sess_race");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const adoptPool = new Pool({ connectionString: CONNECTION_STRING, max: 6 });

    const gateReq = defineRequest({
      name: "edge_sess_gate",
      payload: z.object({ id: z.string() }),
      response: z.object({ val: z.string() }),
      compensation: {
        result: z.object({ undone: z.boolean() }),
        errors: { Stuck: true },
      },
    });

    const wf = defineWorkflow({
      name: "edge_sess_wf",
      args: z.object({
        id: z.string(),
        mode: z.enum(["chan", "req", "comp"]),
      }),
      metadata: z.undefined(),
      result: z.object({ out: z.string() }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `edge_sess:${id}`,
      },
      evictAfterSeconds: 0.01,
      channels: { inbox: z.object({ tag: z.string() }) },
      requests: { gate: gateReq },
      errors: { TriggerComp: true },
      async execute(ctx) {
        if (ctx.args.mode === "chan") {
          const msg = await ctx.channels.inbox.receive();
          return { out: msg.tag };
        }
        const res = await ctx.requests.gate({ id: ctx.args.id });
        if (ctx.args.mode === "comp") {
          throw ctx.errors.TriggerComp("unwind request compensation");
        }
        return { out: res.val };
      },
    });

    const drivers = Array.from({ length: 3 }, () =>
      createPostgresDriver({
        connection: CONNECTION_STRING,
        schemaName,
        reconcileIntervalMs: null,
      }),
    );
    const engines = drivers.map(
      (driver) =>
        new WorkflowEngine({
          driver,
          workflows: { wf },
        }),
    );

    const unregs: (() => void)[] = [];
    try {
      await Promise.all(engines.map((e) => e.start()));

      for (let idx = 0; idx < 2; idx++) {
        unregs.push(
          engines[idx]!.requests.edge_sess_gate.registerHandler(
            async ({ payload, signal }) => {
              if (payload.id.startsWith("comp-")) {
                return { val: `auto:${payload.id}` };
              }
              await sleepAbortable(60_000, signal);
              return { val: "unreachable" };
            },
            {
              maxConcurrent: 6,
              compensation: {
                maxConcurrent: 6,
                retryPolicy: { maxAttempts: 2, intervalSeconds: 0.05 },
                async handler(ctx) {
                  throw ctx.errors.Stuck("needs manual skip", { manual: true });
                },
              },
            },
          ),
        );
      }

      const [engA, engB, engC] = engines as [
        (typeof engines)[0],
        (typeof engines)[0],
        (typeof engines)[0],
      ];

      // (a) Rolled-back starts via engine.session() and adoptSession() leave zero rows.
      await assert.rejects(
        engA.session(async (s) => {
          for (let i = 0; i < 4; i++) {
            await s.workflows.wf.start(
              { id: `rb-sess-${i}`, mode: "chan" },
              { metadata: undefined },
            );
          }
          throw new SessionAbortError();
        }),
        SessionAbortError,
      );
      await runAdoptedTx(adoptPool, "ROLLBACK", async (client) => {
        const s = engB.adoptSession(client);
        for (let i = 0; i < 4; i++) {
          await s.workflows.wf.start(
            { id: `rb-adopt-${i}`, mode: "chan" },
            { metadata: undefined },
          );
        }
      });
      assert.equal(await engC.workflows.wf.count(), 0);

      // (b) Committed starts, followed by rolled-back vs committed channel sends & sigterms.
      const chanIds = Array.from({ length: 8 }, (_, i) => `chan-${i}`);
      await engA.session(async (s) => {
        for (let i = 0; i < 4; i++) {
          await s.workflows.wf.start(
            { id: chanIds[i]!, mode: "chan" },
            { metadata: undefined },
          );
        }
      });
      await runAdoptedTx(adoptPool, "COMMIT", async (client) => {
        const s = engB.adoptSession(client);
        for (let i = 4; i < 8; i++) {
          await s.workflows.wf.start(
            { id: chanIds[i]!, mode: "chan" },
            { metadata: undefined },
          );
        }
      });

      await sleep(80);
      await Promise.all(
        chanIds.map(async (id, idx) => {
          if (idx % 2 === 0) {
            await assert.rejects(
              engC.session(async (s) => {
                const h = s.workflows.wf.get({ id });
                await h.channels.inbox.send({ tag: `phantom-${id}` });
                await h.sigterm();
                throw new SessionAbortError();
              }),
              SessionAbortError,
            );
          } else {
            await runAdoptedTx(adoptPool, "ROLLBACK", async (client) => {
              const h = engB.adoptSession(client).workflows.wf.get({ id });
              await h.channels.inbox.send({ tag: `phantom-${id}` });
              await h.sigterm();
            });
          }
        }),
      );

      await sleep(100);
      for (const id of chanIds) {
        const row = await engA.workflows.wf.get({ id }).fetchRow({ fields: { status: true } });
        assert.equal(row?.status, "running", `${id} must remain running after rollback`);
      }

      await Promise.all(
        chanIds.map(async (id, idx) => {
          if (idx < 6) {
            if (idx % 2 === 0) {
              await engA.session(async (s) => {
                await s.workflows.wf.get({ id }).channels.inbox.send({ tag: `real-${id}` });
              });
            } else {
              await runAdoptedTx(adoptPool, "COMMIT", async (client) => {
                await engC.adoptSession(client).workflows.wf
                  .get({ id })
                  .channels.inbox.send({ tag: `real-${id}` });
              });
            }
          } else {
            await engB.session(async (s) => {
              await s.workflows.wf.get({ id }).sigterm();
            });
          }
        }),
      );

      for (let i = 0; i < 6; i++) {
        const id = chanIds[i]!;
        const out = await engC.workflows.wf.get({ id }).wait({
          signal: AbortSignal.timeout(15_000),
        });
        assert.deepEqual(out, { ok: true, status: "completed", data: { out: `real-${id}` } });
      }
      for (let i = 6; i < 8; i++) {
        const out = await engA.workflows.wf.get({ id: chanIds[i]! }).wait({
          signal: AbortSignal.timeout(15_000),
        });
        assert.equal(out.status, "terminated");
      }

      // (c) Request resolve() rollback vs commit inside session() and adoptSession().
      const reqIds = ["req-0", "req-1", "req-2", "req-3"];
      await Promise.all(
        reqIds.map((id, i) =>
          engines[i % 3]!.workflows.wf.start({ id, mode: "req" }, { metadata: undefined }),
        ),
      );
      await waitForCondition(
        async () =>
          (await engA.requests.edge_sess_gate.count((r) => eq(r.status, "claimed"))) >=
          reqIds.length,
      );

      await Promise.all(
        reqIds.map(async (id, idx) => {
          const found = await engC.requests.edge_sess_gate.find(
            (r) => eq(r.payload.id, id),
            { limit: 1 },
          );
          await found[0]!.escalateToManual({ message: "hold-for-tx" });

          if (idx % 2 === 0) {
            await assert.rejects(
              engA.session(async (s) => {
                const sReqs = await s.requests.edge_sess_gate.find(
                  (r) => eq(r.payload.id, id),
                  { limit: 1 },
                );
                assert.deepEqual(await sReqs[0]!.resolve({ val: `ghost-${id}` }), {
                  status: "resolved",
                });
                throw new SessionAbortError();
              }),
              SessionAbortError,
            );
          } else {
            await runAdoptedTx(adoptPool, "ROLLBACK", async (client) => {
              const sReqs = await engB.adoptSession(client).requests.edge_sess_gate.find(
                (r) => eq(r.payload.id, id),
                { limit: 1 },
              );
              assert.deepEqual(await sReqs[0]!.resolve({ val: `ghost-${id}` }), {
                status: "resolved",
              });
            });
          }
        }),
      );

      await sleep(80);
      for (const id of reqIds) {
        const row = await engA.workflows.wf.get({ id }).fetchRow({ fields: { status: true } });
        assert.equal(row?.status, "running", `${id} must still wait after rolled-back resolve`);
      }

      await Promise.all(
        reqIds.map(async (id, idx) => {
          if (idx % 2 === 0) {
            await engB.session(async (s) => {
              const sReqs = await s.requests.edge_sess_gate.find(
                (r) => eq(r.payload.id, id),
                { limit: 1 },
              );
              assert.deepEqual(await sReqs[0]!.resolve({ val: `ok-${id}` }), {
                status: "resolved",
              });
            });
          } else {
            await runAdoptedTx(adoptPool, "COMMIT", async (client) => {
              const sReqs = await engC.adoptSession(client).requests.edge_sess_gate.find(
                (r) => eq(r.payload.id, id),
                { limit: 1 },
              );
              assert.deepEqual(await sReqs[0]!.resolve({ val: `ok-${id}` }), {
                status: "resolved",
              });
            });
          }
        }),
      );

      for (const id of reqIds) {
        const res = await engA.workflows.wf.get({ id }).wait({
          signal: AbortSignal.timeout(15_000),
        });
        assert.deepEqual(res, { ok: true, status: "completed", data: { out: `ok-${id}` } });
      }

      // (d) Request-compensation skip() rollback vs commit inside adoptSession / session.
      const compIds = ["comp-0", "comp-1", "comp-2", "comp-3"];
      await Promise.all(
        compIds.map((id, i) =>
          engines[i % 3]!.workflows.wf.start({ id, mode: "comp" }, { metadata: undefined }),
        ),
      );
      await waitForCondition(async () => {
        for (const id of compIds) {
          const reqs = await engC.requests.edge_sess_gate.find(
            (r) => eq(r.payload.id, id),
            { limit: 1 },
          );
          const compRow = await reqs[0]?.compensation.fetchRow({ fields: { status: true } });
          if (compRow?.status !== "manual") return false;
        }
        return true;
      });

      await sleep(80);
      await Promise.all(
        compIds.map(async (id, idx) => {
          if (idx % 2 === 0) {
            await runAdoptedTx(adoptPool, "ROLLBACK", async (client) => {
              const sReqs = await engA.adoptSession(client).requests.edge_sess_gate.find(
                (r) => eq(r.payload.id, id),
                { limit: 1 },
              );
              assert.deepEqual(await sReqs[0]!.compensation.skip({ undone: false }), {
                status: "skipped",
              });
            });
          } else {
            await assert.rejects(
              engB.session(async (s) => {
                const sReqs = await s.requests.edge_sess_gate.find(
                  (r) => eq(r.payload.id, id),
                  { limit: 1 },
                );
                assert.deepEqual(await sReqs[0]!.compensation.skip({ undone: false }), {
                  status: "skipped",
                });
                throw new SessionAbortError();
              }),
              SessionAbortError,
            );
          }
        }),
      );

      await sleep(80);
      for (const id of compIds) {
        const reqs = await engC.requests.edge_sess_gate.find(
          (r) => eq(r.payload.id, id),
          { limit: 1 },
        );
        const compRow = await reqs[0]!.compensation.fetchRow({ fields: { status: true } });
        assert.equal(compRow?.status, "manual", `${id} comp must stay manual after rollback`);
      }

      await Promise.all(
        compIds.map(async (id) => {
          await engC.session(async (s) => {
            const sReqs = await s.requests.edge_sess_gate.find(
              (r) => eq(r.payload.id, id),
              { limit: 1 },
            );
            assert.deepEqual(await sReqs[0]!.compensation.skip({ undone: true }), {
              status: "skipped",
            });
          });
        }),
      );

      for (const id of compIds) {
        const out = await engB.workflows.wf.get({ id }).wait({
          signal: AbortSignal.timeout(15_000),
        });
        assert.equal(out.status, "failed");
      }

      assert.equal(
        await queryCount(adminPool, schemaName, NATALIA_TABLES.workflows_live),
        0,
      );
      assert.equal(
        await queryCount(adminPool, schemaName, NATALIA_TABLES.workflow_events_live),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflow_channels_live,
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
          NATALIA_TABLES.workflows_archive,
          "WHERE kind = 'workflow' AND definition_name = 'edge_sess_wf'",
        ),
        16,
      );
    } finally {
      for (const u of unregs) u();
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adoptPool.end();
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("2. Concurrent runGarbageCollection() racing with stale key takeover, dead letters, and topic onOffsetExpired", async () => {
    const schemaName = uniqueSchema("gc_race");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const gcTopic = defineTopic({
      name: "edge_gc_topic",
      record: z.object({ seq: z.number() }),
    });

    const gcQueue = defineQueue({
      name: "edge_gc_queue",
      message: z.object({ tag: z.string(), fail: z.boolean() }),
      defaultTtl: 60,
    });

    const gcWf = defineWorkflow({
      name: "edge_gc_wf",
      args: z.object({
        id: z.string(),
        runTag: z.string(),
        publishSeqs: z.array(z.number()).optional(),
        enqueue: z.object({ tag: z.string(), fail: z.boolean() }).optional(),
      }),
      metadata: z.undefined(),
      result: z.object({ runTag: z.string() }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `edge_gc:${id}`,
      },
      topics: { events: gcTopic },
      queues: { work: gcQueue },
      async execute(ctx) {
        if (ctx.args.publishSeqs) {
          for (const seq of ctx.args.publishSeqs) {
            ctx.topics.events.publish({ seq });
          }
        }
        if (ctx.args.enqueue) {
          ctx.queues.work.enqueue(ctx.args.enqueue);
        }
        return { runTag: ctx.args.runTag };
      },
    });

    const gcRetention = {
      workflows: 60,
      requests: 60,
      deadLetters: 60,
      topics: 60,
      schedules: 60,
    };
    const driverA = createPostgresDriver({
      connection: CONNECTION_STRING,
      schemaName,
      retention: gcRetention,
      gc: { intervalSeconds: null },
      reconcileIntervalMs: 100,
    });
    const driverB = createPostgresDriver({
      connection: CONNECTION_STRING,
      schemaName,
      retention: gcRetention,
      gc: { intervalSeconds: null },
      reconcileIntervalMs: 100,
    });
    const engA = new WorkflowEngine({
      driver: driverA,
      workflows: { gcWf },
    });
    const engB = new WorkflowEngine({
      driver: driverB,
      workflows: { gcWf },
    });

    const unregs: (() => void)[] = [];
    try {
      await Promise.all([engA.start(), engB.start()]);

      let queueOkCount = 0;
      const queueHandler = async ({ message }: { message: { tag: string; fail: boolean } }) => {
        if (message.fail) throw new Error(`poison:${message.tag}`);
        queueOkCount += 1;
      };
      for (const eng of [engA, engB]) {
        unregs.push(
          eng.queues.edge_gc_queue.registerHandler(queueHandler, {
            maxConcurrent: 4,
            retryPolicy: { maxAttempts: 1, intervalSeconds: 0.05 },
          }),
        );
      }

      const seenActive: number[] = [];
      const seenSkip: number[] = [];
      const seenHalt: number[] = [];
      let skipFirstId = 0;
      let haltFirstId = 0;

      unregs.push(
        engA.topics.edge_gc_topic.registerConsumer(
          "c-active",
          async ({ record }) => {
            seenActive.push(record.seq);
          },
          { retryPolicy: { maxAttempts: 3, intervalSeconds: 0.05 }, onOffsetExpired: "halt" },
        ),
      );
      const unregSkip = engA.topics.edge_gc_topic.registerConsumer(
        "c-skip",
        async ({ id, record }) => {
          seenSkip.push(record.seq);
          if (record.seq === 1) skipFirstId = id;
        },
        { retryPolicy: { maxAttempts: 3, intervalSeconds: 0.05 }, onOffsetExpired: "skip" },
      );
      const unregHalt = engB.topics.edge_gc_topic.registerConsumer(
        "c-halt",
        async ({ id, record }) => {
          seenHalt.push(record.seq);
          if (record.seq === 1) haltFirstId = id;
        },
        { retryPolicy: { maxAttempts: 3, intervalSeconds: 0.05 }, onOffsetExpired: "halt" },
      );

      await engA.workflows.gcWf.execute(
        { id: "pub-1", runTag: "v1", publishSeqs: [1] },
        { metadata: undefined },
      );
      await waitForCondition(
        () =>
          seenActive.includes(1) &&
          seenSkip.includes(1) &&
          seenHalt.includes(1) &&
          skipFirstId > 0 &&
          haltFirstId > 0,
      );
      await waitForCondition(async () => {
        const rSkip = await engA.topics.edge_gc_topic.consumers.get("c-skip").fetchRow();
        const rHalt = await engB.topics.edge_gc_topic.consumers.get("c-halt").fetchRow();
        return rSkip?.lastId === skipFirstId && rHalt?.lastId === haltFirstId;
      });
      unregSkip();
      unregHalt();

      await engB.workflows.gcWf.execute(
        { id: "pub-234", runTag: "v1", publishSeqs: [2, 3, 4] },
        { metadata: undefined },
      );
      await waitForCondition(() => seenActive.length >= 4);

      const oldIds = Array.from({ length: 8 }, (_, i) => `old-${i}`);
      const firstRunIds = new Map<string, string>();
      await Promise.all(
        oldIds.map(async (id, i) => {
          const started = await (i % 2 === 0 ? engA : engB).workflows.gcWf.start(
            {
              id,
              runTag: "v1",
              enqueue: i < 4 ? { tag: `dl-${i}`, fail: true } : { tag: `ok-${i}`, fail: false },
            },
            { metadata: undefined },
          );
          firstRunIds.set(id, started.handle.id);
          const out = await started.handle.wait({ signal: AbortSignal.timeout(15_000) });
          assert.deepEqual(out, { ok: true, status: "completed", data: { runTag: "v1" } });
        }),
      );

      await waitForCondition(
        async () =>
          queueOkCount === 4 &&
          (await queryCount(
            adminPool,
            schemaName,
            NATALIA_TABLES.queue_messages,
            "WHERE queue_name = 'edge_gc_queue' AND dead_lettered_at IS NOT NULL",
          )) === 4,
      );

      // Backdate old-0..3 archive rows for GC; delete old-4..7 directly from archive
      // (keeping keys) to simulate a TimescaleDB chunk drop.
      await adminPool.query(
        `UPDATE "${schemaName}"."${NATALIA_TABLES.workflows_archive}"
         SET finished_at = NOW() - INTERVAL '120 seconds'
         WHERE id = ANY($1::text[])`,
        [oldIds.slice(0, 4).map((id) => firstRunIds.get(id)!)],
      );
      await adminPool.query(
        `DELETE FROM "${schemaName}"."${NATALIA_TABLES.workflows_archive}"
         WHERE id = ANY($1::text[])`,
        [oldIds.slice(4, 8).map((id) => firstRunIds.get(id)!)],
      );
      await adminPool.query(
        `UPDATE "${schemaName}"."${NATALIA_TABLES.queue_messages}"
         SET dead_lettered_at = NOW() - INTERVAL '120 seconds'
         WHERE queue_name = 'edge_gc_queue' AND dead_lettered_at IS NOT NULL`,
      );
      await adminPool.query(
        `UPDATE "${schemaName}"."${NATALIA_TABLES.topic_records}"
         SET created_at = NOW() - INTERVAL '120 seconds'
         WHERE topic_name = 'edge_gc_topic' AND (record->>'seq')::int IN (2, 3)`,
      );

      // Race concurrent GC on both drivers against stale-key takeover restarts and fresh runs.
      const gcLoop = Promise.all(
        [driverA, driverB].map(async (drv) => {
          for (let k = 0; k < 3; k++) {
            await drv.runGarbageCollection();
            await sleep(10);
          }
        }),
      );
      const chunkDropRestarts = Promise.all(
        oldIds.slice(4, 8).map(async (id, i) => {
          const started = await (i % 2 === 0 ? engA : engB).workflows.gcWf.start(
            { id, runTag: "v2-takeover" },
            { metadata: undefined },
          );
          const out = await started.handle.wait({ signal: AbortSignal.timeout(15_000) });
          return { id, created: started.created, newId: started.handle.id, out };
        }),
      );
      const freshRuns = Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          (i % 2 === 0 ? engA : engB).workflows.gcWf.execute(
            { id: `fresh-${i}`, runTag: "fresh", publishSeqs: i === 0 ? [5, 6] : undefined },
            { metadata: undefined, signal: AbortSignal.timeout(15_000) },
          ),
        ),
      );

      const [, restartedChunkDropped, freshOutcomes] = await Promise.all([
        gcLoop,
        chunkDropRestarts,
        freshRuns,
      ]);

      for (const item of restartedChunkDropped) {
        assert.equal(item.created, true, `${item.id} must create a fresh run after chunk drop`);
        assert.notEqual(item.newId, firstRunIds.get(item.id));
        assert.deepEqual(item.out, {
          ok: true,
          status: "completed",
          data: { runTag: "v2-takeover" },
        });
      }
      for (const res of freshOutcomes) {
        assert.deepEqual(res, { ok: true, status: "completed", data: { runTag: "fresh" } });
      }

      const tsExt = await adminPool.query<{ installed: boolean }>(
        "SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') AS installed",
      );
      const hasTimescale = Boolean(tsExt.rows[0]?.installed);

      // On vanilla Postgres, GC sweeps old-0..3 archive rows and frees their keys;
      // on TimescaleDB, archive retention is delegated to background chunk drops.
      if (!hasTimescale) {
        for (const id of oldIds.slice(0, 4)) {
          const started = await engA.workflows.gcWf.start(
            { id, runTag: "v2-after-gc" },
            { metadata: undefined },
          );
          assert.equal(started.created, true, `${id} key must have been freed by GC`);
          assert.notEqual(started.handle.id, firstRunIds.get(id));
          assert.deepEqual(
            await started.handle.wait({ signal: AbortSignal.timeout(15_000) }),
            { ok: true, status: "completed", data: { runTag: "v2-after-gc" } },
          );
        }
      }

      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.queue_messages,
          "WHERE queue_name = 'edge_gc_queue' AND dead_lettered_at IS NOT NULL",
        ),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.queue_attempts,
          "WHERE queue_name = 'edge_gc_queue'",
        ),
        0,
      );

      const metaRes = await adminPool.query<{ purged_id: string }>(
        `SELECT purged_id::text AS purged_id
         FROM "${schemaName}"."${NATALIA_TABLES.topic_meta}"
         WHERE topic_name = 'edge_gc_topic'`,
      );
      assert.ok(BigInt(metaRes.rows[0]?.purged_id ?? "0") > 0n);
      await waitForCondition(() => seenActive.includes(6));
      assert.deepEqual([...new Set(seenActive)].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6]);
      assert.equal(
        (await engA.topics.edge_gc_topic.consumers.get("c-active").fetchRow())?.status,
        "active",
      );

      unregs.push(
        engA.topics.edge_gc_topic.registerConsumer(
          "c-skip",
          async ({ record }) => {
            seenSkip.push(record.seq);
          },
          { retryPolicy: { maxAttempts: 3, intervalSeconds: 0.05 }, onOffsetExpired: "skip" },
        ),
      );
      await waitForCondition(() => seenSkip.includes(6));
      assert.deepEqual(seenSkip, [1, 4, 5, 6]);
      assert.equal(
        (await engA.topics.edge_gc_topic.consumers.get("c-skip").fetchRow())?.status,
        "active",
      );

      unregs.push(
        engB.topics.edge_gc_topic.registerConsumer(
          "c-halt",
          async ({ record }) => {
            seenHalt.push(record.seq);
          },
          { retryPolicy: { maxAttempts: 3, intervalSeconds: 0.05 }, onOffsetExpired: "halt" },
        ),
      );
      const haltHandle = engB.topics.edge_gc_topic.consumers.get("c-halt");
      await waitForCondition(async () => (await haltHandle.fetchRow())?.status === "offset_expired");
      assert.deepEqual(seenHalt, [1]);

      assert.deepEqual(await haltHandle.skip(), { status: "skipped" });
      await waitForCondition(() => seenHalt.includes(6));
      assert.deepEqual(seenHalt, [1, 4, 5, 6]);
      assert.equal((await haltHandle.fetchRow())?.status, "active");
    } finally {
      for (const u of unregs) u();
      await Promise.allSettled([engA.shutdown(), engB.shutdown()]);
      await Promise.allSettled([driverA.close(), driverB.close()]);
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });
});
