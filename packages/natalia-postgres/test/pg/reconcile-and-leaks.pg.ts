import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import {
  WorkflowEngine,
  defineQueue,
  defineRequest,
  defineSchedule,
  defineStep,
  defineTopic,
  defineWorkflow,
} from "natalia";
import { createPostgresDriver } from "../../src";
import { ChannelNames } from "../../src/context";
import { createPgTransport } from "../../src/pg-transport";
import { createSqlStorageDriver } from "../../src/postgres-backend";
import { createSyncedClock, type SyncedClock } from "../../src/synced-clock";
import { TableNaming } from "../../src/table-names";

const CONNECTION_STRING =
  process.env.NATALIA_TEST_PG_URL ??
  process.env.DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

function uniqueSchema(prefix: string): string {
  return `nt_recleak_${prefix}_${randomUUID().slice(0, 8)}`;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
  intervalMs = 30,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("PostgreSQL silent-NOTIFY reconciliation & listener/connection leak checks", () => {
  it("1. reconcileIntervalMs synthesizes missed workflow inbox, request abort, and topic inbox events from real PG tables without disconnect", async () => {
    const schemaName = uniqueSchema("reconcile");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const naming = new TableNaming();

    let stepCompRan = false;
    let reqHandlerStarted = false;
    let reqHandlerAborted = false;
    const topicProcessed: number[] = [];

    const holdStep = defineStep({
      name: "rec-hold-step",
      args: z.undefined(),
      result: z.string(),
      async execute() {
        return "held";
      },
      compensation: {
        result: z.void(),
        async undo() {
          stepCompRan = true;
        },
      },
    });

    const slowReq = defineRequest({
      name: "rec-slow-req",
      payload: z.object({ tag: z.string() }),
      response: z.object({ ok: z.boolean() }),
    });

    const eventsTopic = defineTopic({
      name: "rec-events",
      record: z.object({ seq: z.number() }),
      metadata: z.undefined(),
      retention: 3600,
    });

    const termWf = defineWorkflow({
      name: "rec-term-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.string(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `rec-term:${id}`,
      },
      events: { ready: true },
      steps: { holdStep },
      async execute(ctx) {
        await ctx.steps.holdStep(undefined);
        ctx.events.ready.set();
        await ctx.sleep(600);
        return "never";
      },
    });

    const reqWf = defineWorkflow({
      name: "rec-req-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.boolean(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `rec-req:${id}`,
      },
      requests: { slowReq },
      async execute(ctx) {
        const res = await ctx.requests.slowReq({ tag: ctx.args.id });
        return res.ok;
      },
    });

    const pubWf = defineWorkflow({
      name: "rec-pub-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `rec-pub:${id}`,
      },
      topics: { eventsTopic },
      async execute(ctx) {
        ctx.topics.eventsTopic.publish({ seq: 1 }, { metadata: undefined });
        ctx.topics.eventsTopic.publish({ seq: 2 }, { metadata: undefined });
      },
    });

    const driver = createPostgresDriver({
      connection: { connectionString: CONNECTION_STRING },
      schemaName,
      reconcileIntervalMs: 120,
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { termWf, reqWf, pubWf },
      topics: { eventsTopic },
      gcIntervalSeconds: null,
    });

    engine.requests["rec-slow-req"].registerHandler(async ({ signal }) => {
      reqHandlerStarted = true;
      await new Promise<void>((_, reject) => {
        if (signal.aborted) {
          reqHandlerAborted = true;
          reject(new Error("aborted"));
          return;
        }
        signal.addEventListener(
          "abort",
          () => {
            reqHandlerAborted = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
      return { ok: true };
    });

    engine.topics["rec-events"].registerConsumer(
      "c1",
      async ({ record }) => {
        if (record.seq === 1) {
          throw new Error("poison record 1");
        }
        topicProcessed.push(record.seq);
      },
      { retryPolicy: { intervalSeconds: 0.05, backoffRate: 1, maxAttempts: 1 } },
    );

    try {
      await engine.start();

      // (a) Workflow inbox: write `sigterm` straight to wf_*_inbox with ZERO pg_notify.
      const { handle: termH } = await engine.workflows.termWf.start(
        { id: "wf-silent-term" },
        { metadata: undefined },
      );
      await termH.events.ready.wait();
      const termRow = await termH.fetchRow({ fields: { id: true } });
      assert.ok(termRow?.id);
      const wfInboxTable = naming.workflowTableNames("rec-term-wf").inbox;
      await adminPool.query(
        `INSERT INTO "${schemaName}"."${wfInboxTable}" (workflow_id, kind) VALUES ($1, 'sigterm')`,
        [termRow.id],
      );

      await waitFor(async () => {
        const r = await termH.fetchRow({ fields: { status: true } });
        return r?.status === "terminated";
      });
      assert.equal(stepCompRan, true, "Expected silent sigterm to unwind holdStep");

      // (b) Request abort inbox: write `cancel` straight to req_*_inbox with ZERO pg_notify.
      await engine.workflows.reqWf.start({ id: "req-silent-abort" }, { metadata: undefined });
      await waitFor(() => reqHandlerStarted);
      const [reqHandle] = await engine.requests["rec-slow-req"].find();
      assert.ok(reqHandle);
      const reqInboxTable = naming.requestTableNames("rec-slow-req").inbox;
      await adminPool.query(
        `INSERT INTO "${schemaName}"."${reqInboxTable}" (target, target_id, kind, payload)
         VALUES ('request', $1, 'cancel', '{"kind":"cancel","reason":"workflow_ended"}'::jsonb)`,
        [reqHandle.id],
      );

      await waitFor(() => reqHandlerAborted);
      await waitFor(async () => {
        const r = await reqHandle.fetchRow({ fields: { status: true } });
        return r?.status === "cancelled";
      });

      // (c) Topic consumer inbox: let c1 halt on seq=1, then write `skip` and `delete` with ZERO pg_notify.
      await engine.workflows.pubWf.execute({ id: "pub-1" }, { metadata: undefined });
      await waitFor(async () => {
        const row = await engine.topics["rec-events"].consumers
          .get("c1")
          .fetchRow({ fields: { status: true } });
        return row?.status === "halted";
      });

      const topicInboxTable = naming.topicTableNames("rec-events").inbox;
      await adminPool.query(
        `INSERT INTO "${schemaName}"."${topicInboxTable}" (consumer_name, kind) VALUES ('c1', 'skip')`,
      );
      await waitFor(() => topicProcessed.includes(2));
      assert.deepEqual(topicProcessed, [2]);

      await adminPool.query(
        `INSERT INTO "${schemaName}"."${topicInboxTable}" (consumer_name, kind) VALUES ('c1', 'delete')`,
      );
      await waitFor(async () => {
        const row = await engine.topics["rec-events"].consumers
          .get("c1")
          .fetchRow({ fields: { status: true } });
        return row === undefined;
      });
    } finally {
      await engine.shutdown().catch(() => undefined);
      await driver.close().catch(() => undefined);
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
      await adminPool.end();
    }
  });

  it("2. multiplexes target LISTEN channels on PostgreSQL and drains all listeners and connections cleanly at quiescence", async () => {
    const schemaName = uniqueSchema("leaks");
    const appName = `nt_leak_check_${randomUUID().slice(0, 8)}`;
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    let syncedClock: SyncedClock | null = null;
    const transport = createPgTransport({
      connection: {
        connectionString: CONNECTION_STRING,
        application_name: appName,
      },
      operator: {
        connectionString: CONNECTION_STRING,
        application_name: appName,
      },
      onClockSample: (sample) => syncedClock?.recordSample(sample),
    });
    const clock = createSyncedClock({
      fetchSample: () => transport.sampleClock(),
    });
    syncedClock = clock;
    const driver = createSqlStorageDriver(
      transport,
      schemaName,
      undefined,
      clock,
      10_000,
    );

    const listeningChannels = async (): Promise<string[]> => {
      const res = await transport.query<{ ch: string }>(
        "SELECT pg_listening_channels() AS ch",
      );
      return res.rows.map((r) => r.ch).sort();
    };

    const reqDef = defineRequest({
      name: "leak-req",
      payload: z.object({ n: z.number() }),
      response: z.object({ n: z.number() }),
    });
    const qDef = defineQueue({
      name: "leak-q",
      message: z.object({ n: z.number() }),
      defaultTtl: 60,
    });
    const tDef = defineTopic({
      name: "leak-t",
      record: z.object({ n: z.number() }),
      metadata: z.undefined(),
      retention: 3600,
    });
    const tickWf = defineWorkflow({
      name: "leak-tick",
      args: z.object({ at: z.string() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ at: z.string() }),
        deriveIdentity: ({ args }) => ({ at: args.at }),
        deriveIdempotencyKey: ({ at }) => `leak-tick:${at}`,
      },
      async execute() {},
    });
    const schedDef = defineSchedule({
      name: "leak-sched",
      workflow: tickWf,
      params: z.object({ name: z.string() }),
      metadata: z.undefined(),
      identity: {
        schema: z.object({ name: z.string() }),
        deriveIdentity: ({ params }) => ({ name: params.name }),
        deriveIdempotencyKey: ({ name }) => `leak-sched:${name}`,
      },
      expression: "0 0 1 1 *",
      timezone: "UTC",
      start: ({ tick }) => ({
        args: { at: tick.scheduledAt.toISOString() },
        metadata: undefined,
      }),
    });
    const wfDef = defineWorkflow({
      name: "leak-wf",
      args: z.object({ n: z.number() }),
      metadata: z.undefined(),
      result: z.number(),
      identity: {
        schema: z.object({ n: z.number() }),
        deriveIdentity: ({ args }) => ({ n: args.n }),
        deriveIdempotencyKey: ({ n }) => `leak-wf:${n}`,
      },
      channels: { gate: z.object({ go: z.boolean() }) },
      events: { ready: true },
      requests: { reqDef },
      queues: { qDef },
      topics: { tDef },
      schedules: { schedDef },
      async execute(ctx) {
        ctx.events.ready.set();
        await ctx.channels.gate.receive();
        const r = await ctx.requests.reqDef({ n: ctx.args.n });
        ctx.queues.qDef.enqueue({ n: ctx.args.n });
        ctx.topics.tDef.publish({ n: ctx.args.n }, { metadata: undefined });
        return r.n * 2;
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { wfDef, tickWf },
      schedules: { schedDef },
      topics: { tDef },
      gcIntervalSeconds: null,
    });

    let queueDone = 0;
    let topicDone = 0;
    engine.requests["leak-req"].registerHandler(async ({ payload }) => ({
      n: payload.n,
    }));
    engine.queues["leak-q"].registerHandler(async () => {
      queueDone += 1;
    });
    engine.topics["leak-t"].registerConsumer("c1", async () => {
      topicDone += 1;
    });

    try {
      await engine.start();

      // Start 10 concurrent workflows and attach 10 settlement waiters + 10 event waiters simultaneously.
      const N = 10;
      const handles = [];
      const waits = [];
      const eventWaits = [];
      for (let i = 1; i <= N; i++) {
        const { handle } = await engine.workflows.wfDef.start(
          { n: i },
          { metadata: undefined },
        );
        handles.push(handle);
        waits.push(handle.wait());
        eventWaits.push(handle.events.ready.wait());
      }

      // Wait until all 10 workflows hit their channel gate and all 10 `wait()` calls are listening.
      const naming = new TableNaming();
      const expectedChannels = new ChannelNames(schemaName, naming);
      const settlementCh = expectedChannels.workflowSettlement("leak-wf");
      const watchCh = expectedChannels.workflowWatch("leak-wf");
      const wfChannelCh = expectedChannels.workflowChannelMessage("leak-wf");

      await Promise.all(eventWaits);
      const channelsWhileWatching = await listeningChannels();
      // Despite 10 concurrent `handle.wait()` and 10 channel receives, PostgreSQL has at most 1 LISTEN per channel!
      assert.equal(
        channelsWhileWatching.filter((c) => c === settlementCh).length,
        1,
        `Expected 1 multiplexed settlement LISTEN (${settlementCh}), got: ${JSON.stringify(channelsWhileWatching)}`,
      );
      assert.equal(
        channelsWhileWatching.filter((c) => c === wfChannelCh).length,
        1,
        `Expected 1 multiplexed workflow channel LISTEN (${wfChannelCh}), got: ${JSON.stringify(channelsWhileWatching)}`,
      );

      // Release all 10 workflows and wait for full completion.
      await Promise.all(handles.map((h) => h.channels.gate.send({ go: true })));
      const results = await Promise.all(waits);
      for (let i = 0; i < N; i++) {
        const res = results[i]!;
        assert.ok(res.ok);
        assert.equal(res.data, (i + 1) * 2);
      }
      await waitFor(() => queueDone === N && topicDone === N);

      // Once all watchers & workflows finish, settlement/watch/channel LISTENs must all be UNLISTENed!
      await waitFor(async () => {
        const ch = await listeningChannels();
        return (
          !ch.includes(settlementCh) &&
          !ch.includes(watchCh) &&
          !ch.includes(wfChannelCh)
        );
      });

      // After engine.shutdown(), ALL workflow/request/queue/topic/schedule LISTENs must drain cleanly!
      await engine.shutdown();
      await waitFor(async () => {
        const ch = await listeningChannels();
        // Only the driver's own worker-reap channel (`channels.workers`) may remain until `driver.close()`.
        return ch.every((c) => c === expectedChannels.workers);
      });

      // After driver.close(), zero PostgreSQL connections with our application_name remain open.
      await driver.close();
      await waitFor(async () => {
        const res = await adminPool.query<{ cnt: number }>(
          "SELECT COUNT(*)::int AS cnt FROM pg_stat_activity WHERE application_name = $1",
          [appName],
        );
        return (res.rows[0]?.cnt ?? 0) === 0;
      });
    } finally {
      await engine.shutdown().catch(() => undefined);
      await driver.close().catch(() => undefined);
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
      await adminPool.end();
    }
  });
});
