import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import {
  WorkflowEngine,
  defineSchedule,
  defineStep,
  defineWorkflow,
} from "natalia";
import { NATALIA_TABLES, createPostgresDriver } from "../../src";

const CONNECTION_STRING =
  process.env.NATALIA_TEST_PG_URL ??
  process.env.DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

function uniqueSchema(prefix: string): string {
  return `nt_race_${prefix}_${randomUUID().slice(0, 8)}`;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

const idSchema = z.object({ id: z.string() });

function identityOf(prefix: string) {
  return {
    schema: idSchema,
    deriveIdentity: ({ args }: { args: { id: string } }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }: { id: string }) => `${prefix}:${id}`,
  };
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

describe("Multi-engine PostgreSQL schedule, external-workflow, and archive-FK races", () => {
  it("1. Four competing engines ticking 6-field schedules concurrently with pause, resume, and delete races", async () => {
    const schemaName = uniqueSchema("sched_race");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const seenTicks = new Map<string, number>();
    const tickWf = defineWorkflow({
      name: "race_tick_wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.string(),
      identity: identityOf("tickwf"),
      async execute(ctx) {
        seenTicks.set(ctx.args.id, (seenTicks.get(ctx.args.id) ?? 0) + 1);
        return ctx.args.id;
      },
    });

    const fastSched = defineSchedule({
      name: "race_fast_sched",
      workflow: tickWf,
      params: z.object({ name: z.string() }),
      metadata: z.undefined(),
      identity: {
        schema: z.object({ name: z.string() }),
        deriveIdentity: ({ params }) => ({ name: params.name }),
        deriveIdempotencyKey: ({ name }) => `rsched:${name}`,
      },
      expression: "* * * * * *",
      start: ({ params, tick }) => ({
        args: { id: `${params.name}:${tick.index}` },
        metadata: undefined,
      }),
    });

    const drivers = Array.from({ length: 4 }, () =>
      createPostgresDriver({
        connection: CONNECTION_STRING,
        schemaName,
        reconcileIntervalMs: 500,
      }),
    );
    const engines = drivers.map(
      (driver) =>
        new WorkflowEngine({
          driver,
          workflows: { tickWf },
          schedules: { fastSched },
          gcIntervalSeconds: null,
        }),
    );

    try {
      await Promise.all(engines.map((e) => e.start()));

      const totalScheds = 8;
      await Promise.all(
        Array.from({ length: totalScheds }, (_, i) =>
          engines[i % 4]!.schedules.race_fast_sched.create(
            { name: `sc-${i}` },
            { metadata: undefined },
          ),
        ),
      );

      // Wait ~1.4s so schedules tick across competing engines, then concurrently
      // pause/resume half and delete the other half while ticks keep firing!
      await sleep(1400);
      await Promise.all([
        ...Array.from({ length: 4 }, async (_, i) => {
          const h = engines[3]!.schedules.race_fast_sched.get({
            name: `sc-${i}`,
          });
          await h.pause();
          await sleep(150);
          await h.resume();
        }),
        ...Array.from({ length: 4 }, async (_, i) => {
          const h = engines[2]!.schedules.race_fast_sched.get({
            name: `sc-${i + 4}`,
          });
          const res = await h.delete();
          assert.equal(res.status, "deleted");
        }),
      ]);

      // Let surviving schedules fire at least one more tick.
      await sleep(1500);

      // Pause surviving schedules so we can inspect steady state cleanly.
      await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          engines[0]!.schedules.race_fast_sched.get({ name: `sc-${i}` }).pause(),
        ),
      );

      // Every fired tick workflow must have run at most once.
      assert.ok(
        seenTicks.size >= 8,
        `expected >= 8 schedule ticks, got ${seenTicks.size}`,
      );
      for (const [tickKey, count] of seenTicks.entries()) {
        assert.equal(count, 1, `tick ${tickKey} executed ${count} times`);
      }

      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.schedules_archive,
          "WHERE definition_name = 'race_fast_sched'",
        ),
        4,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.schedules_live,
          "WHERE definition_name = 'race_fast_sched'",
        ),
        4,
      );
    } finally {
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("2. External-workflow shared-target fan-in and short deadline expiration races across 3 engines", async () => {
    const schemaName = uniqueSchema("ext_dl");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const aggregatorWf = defineWorkflow({
      name: "race_ext_agg",
      args: z.object({ id: z.string(), expected: z.number() }),
      metadata: z.undefined(),
      result: z.object({ sum: z.number() }),
      identity: identityOf("extagg"),
      evictAfterSeconds: 0.01,
      channels: { items: z.object({ v: z.number() }) },
      async execute(ctx) {
        let sum = 0;
        for (let i = 0; i < ctx.args.expected; i++) {
          const msg = await ctx.channels.items.receive();
          sum += msg.v;
        }
        return { sum };
      },
    });

    const callerWf = defineWorkflow({
      name: "race_ext_caller",
      args: z.object({ id: z.string(), targetId: z.string(), v: z.number() }),
      metadata: z.undefined(),
      result: z.number(),
      identity: identityOf("extcaller"),
      externalWorkflows: { agg: aggregatorWf },
      async execute(ctx) {
        const target = ctx.externalWorkflows.agg.start(
          { id: ctx.args.targetId, expected: 4 },
          { metadata: undefined },
        );
        target.channels.items.send({ v: ctx.args.v });
        return ctx.args.v;
      },
    });

    const timedStep = defineStep({
      name: "race-dl-step",
      args: z.object({ delayMs: z.number() }),
      result: z.boolean(),
      async execute({ args, signal }) {
        await new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(new Error("aborted"));
            return;
          }
          const t = setTimeout(resolve, args.delayMs);
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new Error("aborted"));
            },
            { once: true },
          );
        });
        return true;
      },
    });

    const deadlineWf = defineWorkflow({
      name: "race_dl_wf",
      args: z.object({ id: z.string(), delayMs: z.number() }),
      metadata: z.undefined(),
      result: z.boolean(),
      identity: identityOf("dlwf"),
      steps: { timedStep },
      async execute(ctx) {
        return ctx.steps.timedStep({ delayMs: ctx.args.delayMs });
      },
    });

    const drivers = Array.from({ length: 3 }, () =>
      createPostgresDriver({
        connection: CONNECTION_STRING,
        schemaName,
        reconcileIntervalMs: 80,
      }),
    );
    const engines = drivers.map(
      (driver) =>
        new WorkflowEngine({
          driver,
          workflows: { aggregatorWf, callerWf, deadlineWf },
          maxConcurrentExecutions: 8,
          gcIntervalSeconds: null,
        }),
    );

    try {
      await Promise.all(engines.map((e) => e.start()));

      // Part A: 16 callers fan-in to 4 shared external aggregator workflows (4 each).
      const callerResults = await Promise.all(
        Array.from({ length: 16 }, (_, i) => {
          const targetIdx = i % 4;
          const v = Math.floor(i / 4) + 1; // 1, 2, 3, 4 -> sum = 10 per target
          return engines[i % 3]!.workflows.callerWf.execute(
            { id: `call-${i}`, targetId: `agg-${targetIdx}`, v },
            { metadata: undefined, signal: AbortSignal.timeout(20_000) },
          );
        }),
      );
      for (const r of callerResults) assert.equal(r.ok, true);

      const aggResults = await Promise.all(
        Array.from({ length: 4 }, (_, t) =>
          engines[t % 3]!.workflows.aggregatorWf
            .get({ id: `agg-${t}` })
            .wait({ signal: AbortSignal.timeout(20_000) }),
        ),
      );
      for (const r of aggResults) {
        assert.deepEqual(r, {
          ok: true,
          status: "completed",
          data: { sum: 10 },
        });
      }

      // Part B: 20 workflows with tight 80ms deadlines racing completion vs expiration.
      const dlResults = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          engines[i % 3]!.workflows.deadlineWf.execute(
            { id: `dl-${i}`, delayMs: 15 + (i % 5) * 40 },
            {
              metadata: undefined,
              deadline: 0.08,
              signal: AbortSignal.timeout(20_000),
            },
          ),
        ),
      );
      for (const r of dlResults) {
        if (r.ok) {
          assert.equal(r.status, "completed");
          assert.equal(r.data, true);
        } else {
          assert.equal(r.status, "terminated");
          assert.equal(r.reason, "deadline_exceeded");
        }
      }

      assert.equal(
        await queryCount(adminPool, schemaName, NATALIA_TABLES.workflows_live),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflows_archive,
          "WHERE kind = 'workflow' AND definition_name = 'race_ext_agg'",
        ),
        4,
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
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflows_archive,
          "WHERE kind = 'workflow' AND definition_name = 'race_ext_caller'",
        ),
        16,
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
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflows_archive,
          "WHERE kind = 'workflow' AND definition_name = 'race_dl_wf'",
        ),
        20,
      );
    } finally {
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("3. Concurrent channel sends racing with workflow finalization never trigger 23503 FK violations", async () => {
    const schemaName = uniqueSchema("fk_send_fin");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const quickStep = defineStep({
      name: "fk-quick-step",
      args: z.object({ ms: z.number() }),
      result: z.boolean(),
      async execute({ args }) {
        await sleep(args.ms);
        return true;
      },
    });

    const wf = defineWorkflow({
      name: "race_fk_send_fin",
      args: z.object({ id: z.string(), ms: z.number() }),
      metadata: z.undefined(),
      result: z.boolean(),
      identity: identityOf("fksendfin"),
      channels: { ping: z.object({ seq: z.number() }) },
      steps: { quickStep },
      async execute(ctx) {
        return ctx.steps.quickStep({ ms: ctx.args.ms });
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
          gcIntervalSeconds: null,
        }),
    );

    try {
      await Promise.all(engines.map((e) => e.start()));

      const total = 30;
      await Promise.all(
        Array.from({ length: total }, async (_, i) => {
          const id = `fk-${i}`;
          const { handle } = await engines[0]!.workflows.wf.start(
            { id, ms: (i % 5) * 4 },
            { metadata: undefined },
          );
          // Hammer concurrent channel sends from 2 other connections right across completion/archival!
          const sends = Promise.all(
            Array.from({ length: 6 }, async (_, s) => {
              await sleep(s * 3);
              const res = await engines[(s % 2) + 1]!.workflows.wf
                .get({ id })
                .channels.ping.send({ seq: s });
              assert.deepEqual(res, { ok: true, status: "sent" });
            }),
          );
          const [outcome] = await Promise.all([
            handle.wait({ signal: AbortSignal.timeout(20_000) }),
            sends,
          ]);
          assert.deepEqual(outcome, {
            ok: true,
            status: "completed",
            data: true,
          });
        }),
      );

      assert.equal(
        await queryCount(adminPool, schemaName, NATALIA_TABLES.workflows_live),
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
        await queryCount(adminPool, schemaName, NATALIA_TABLES.workflow_inbox),
        0,
      );
    } finally {
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });
});
