import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "natalia";
import { NATALIA_TABLES, createPostgresDriver } from "../../src";
import { workerLockNamespace } from "../../src/workers";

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

async function killActiveWorkerBackend(
  adminPool: Pool,
  schemaName: string,
  pickIndex: number,
): Promise<boolean> {
  const namespace = workerLockNamespace(schemaName);
  const pids = await adminPool.query<{ pid: number }>(
    `SELECT DISTINCT l.pid
     FROM pg_locks l
     JOIN "${schemaName}"."natalia_workers" w ON l.objid = w.lock_key::oid
     WHERE l.locktype = 'advisory' AND l.granted
       AND l.classid = $1::oid AND l.objsubid = 2
     ORDER BY l.pid`,
    [namespace],
  );
  const target = pids.rows[pickIndex % Math.max(1, pids.rows.length)];
  if (!target) return false;
  const ended = await adminPool.query<{ ended: boolean }>(
    "SELECT pg_terminate_backend($1) AS ended",
    [target.pid],
  );
  return Boolean(ended.rows[0]?.ended);
}

describe("Multi-engine PostgreSQL nested-scope and ctx.ticks chaos recovery", () => {
  it("1. Nested scope/select/all/first + attached child sagas under aggressive passivation and backend kills", async () => {
    const schemaName = uniqueSchema("nested_chaos");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const undoneByRun = new Map<string, string[]>();
    const recordUndo = (runId: string, label: string) => {
      const list = undoneByRun.get(runId) ?? [];
      list.push(label);
      undoneByRun.set(runId, list);
    };

    const makeUndoStep = <TName extends string>(name: TName, delayMs: number) =>
      defineStep({
        name,
        args: z.object({ runId: z.string(), label: z.string() }),
        result: z.object({ label: z.string() }),
        async execute({ args, signal }) {
          await sleepAbortable(delayMs, signal);
          return { label: args.label };
        },
        compensation: {
          result: z.object({ undone: z.string() }),
          async undo({ args }) {
            recordUndo(args.runId, args.label);
            return { undone: args.label };
          },
        },
      });

    const prepStep = makeUndoStep("edge_nested_prep", 15);
    const fanStep = makeUndoStep("edge_nested_fan", 15);
    const childStep = makeUndoStep("edge_nested_child_step", 15);

    const fastRaceStep = defineStep({
      name: "edge_nested_fast",
      args: z.object({ tag: z.string() }),
      result: z.object({ tag: z.string() }),
      async execute({ args }) {
        await sleep(15);
        return { tag: args.tag };
      },
    });
    const slowRaceStep = defineStep({
      name: "edge_nested_slow",
      args: z.object({ tag: z.string() }),
      result: z.object({ tag: z.string() }),
      async execute({ args, signal }) {
        await sleepAbortable(60_000, signal);
        return { tag: args.tag };
      },
    });

    const fastChild = defineWorkflow({
      name: "edge_nested_child_fast",
      args: z.object({ runId: z.string(), label: z.string() }),
      metadata: z.undefined(),
      result: z.object({ label: z.string() }),
      evictAfterSeconds: 0.01,
      steps: { childStep },
      async execute(ctx) {
        await ctx.sleep(0.03);
        return ctx.steps.childStep({ runId: ctx.args.runId, label: ctx.args.label });
      },
    });

    const loserChild = defineWorkflow({
      name: "edge_nested_child_loser",
      args: z.object({ runId: z.string(), label: z.string() }),
      metadata: z.undefined(),
      result: z.object({ label: z.string() }),
      evictAfterSeconds: 0.01,
      steps: { childStep },
      async execute(ctx) {
        await ctx.steps.childStep({ runId: ctx.args.runId, label: ctx.args.label });
        await ctx.sleep(60);
        return { label: ctx.args.label };
      },
    });

    const parentWf = defineWorkflow({
      name: "edge_nested_parent",
      args: z.object({ id: z.string(), failAfter: z.boolean() }),
      metadata: z.undefined(),
      result: z.object({
        fanA: z.string(),
        fanB: z.string(),
        innerWinner: z.string(),
        scopeWinner: z.string(),
      }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `edge_nested:${id}`,
      },
      evictAfterSeconds: 0.01,
      errors: { UnwindAll: true },
      steps: { prepStep, fanStep, fastRaceStep, slowRaceStep },
      childWorkflows: { fastChild, loserChild },
      async execute(ctx) {
        const runId = ctx.args.id;
        await ctx.steps.prepStep({ runId, label: "prep" });

        const fan = await ctx.all("fanout", {
          stepA: ctx.steps.fanStep({ runId, label: "fanStep" }),
          childA: ctx.childWorkflows.fastChild(
            { runId, label: "fanChild" },
            { metadata: undefined },
          ),
        });
        if (!fan.ok) throw new Error("fanout failed");

        const scoped = await ctx.scope(
          "outer",
          {
            winner: ctx.childWorkflows.fastChild(
              { runId, label: "scopeWinner" },
              { metadata: undefined },
            ),
            loser: ctx.childWorkflows.loserChild(
              { runId, label: "scopeLoser" },
              { metadata: undefined },
            ),
          },
          async (sctx, handles) => {
            const raced = await sctx.first("inner-race", {
              fast: sctx.steps.fastRaceStep({ tag: "fast-win" }),
              slow: sctx.steps.slowRaceStep({ tag: "slow-lose" }),
            });
            if (!raced.ok) throw new Error("inner first failed");

            let scopeWinner = "";
            for await (const ev of sctx.select({ winner: handles.winner })) {
              if (!ev.result.ok) throw new Error("winner child failed");
              scopeWinner = ev.result.result.label;
            }
            return {
              innerWinner: `${raced.result.key}:${raced.result.value.tag}`,
              scopeWinner,
            };
          },
        );

        await ctx.sleep(0.03);
        if (ctx.args.failAfter) {
          throw ctx.errors.UnwindAll("intentional rollback after nested scope");
        }
        return {
          fanA: fan.result.stepA.label,
          fanB: fan.result.childA.label,
          innerWinner: scoped.innerWinner,
          scopeWinner: scoped.scopeWinner,
        };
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
          workflows: { parentWf },
          maxConcurrentExecutions: 6,
          gcIntervalSeconds: null,
        }),
    );

    try {
      await Promise.all(engines.map((e) => e.start()));

      const total = 18;
      const started = await Promise.all(
        Array.from({ length: total }, (_, i) =>
          engines[i % 3]!.workflows.parentWf.start(
            { id: `n-${i}`, failAfter: i % 2 === 1 },
            { metadata: undefined },
          ),
        ),
      );

      let kills = 0;
      const chaos = (async () => {
        for (let k = 0; k < 3; k++) {
          await sleep(140);
          if (await killActiveWorkerBackend(adminPool, schemaName, k)) kills += 1;
        }
      })();

      const outcomes = await Promise.all(
        started.map(({ handle }) => handle.wait({ signal: AbortSignal.timeout(45_000) })),
      );
      await chaos;
      assert.ok(kills >= 1, `expected at least 1 killed backend, got ${kills}`);

      for (let i = 0; i < total; i++) {
        const id = `n-${i}`;
        const failAfter = i % 2 === 1;
        const out = outcomes[i]!;
        const undone = undoneByRun.get(id) ?? [];

        if (!failAfter) {
          assert.deepEqual(out, {
            ok: true,
            status: "completed",
            data: {
              fanA: "fanStep",
              fanB: "fanChild",
              innerWinner: "fast:fast-win",
              scopeWinner: "scopeWinner",
            },
          });
          for (const lbl of undone) {
            assert.equal(lbl, "scopeLoser", `unexpected undo ${lbl} on completed ${id}`);
          }
        } else {
          assert.equal(out.status, "failed", `expected failed for ${id}`);
          const set = new Set(undone);
          for (const req of ["prep", "fanStep", "fanChild", "scopeWinner"]) {
            assert.ok(set.has(req), `missing undo ${req} on ${id}`);
          }
        }
      }

      await waitForCondition(async () => {
        return (
          (await queryCount(adminPool, schemaName, NATALIA_TABLES.workflows_live)) ===
          0
        );
      });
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
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflows_archive,
          "WHERE kind = 'workflow' AND definition_name = 'edge_nested_parent'",
        ),
        total,
      );
      // Every parent spawned 3 attached children (fanChild, scopeWinner, scopeLoser).
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflows_archive,
          "WHERE kind = 'child'",
        ),
        total * 3,
      );
    } finally {
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("2. ctx.ticks in-body 6-field cron workflows under aggressive passivation and backend failover", async () => {
    const schemaName = uniqueSchema("ticks_chaos");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const undoneTicks = new Map<string, number[]>();
    const tickStep = defineStep({
      name: "edge_tick_step",
      args: z.object({ id: z.string(), index: z.number() }),
      result: z.object({ index: z.number() }),
      async execute({ args }) {
        await sleep(10);
        return { index: args.index };
      },
      compensation: {
        result: z.object({ index: z.number() }),
        async undo({ args }) {
          const list = undoneTicks.get(args.id) ?? [];
          list.push(args.index);
          undoneTicks.set(args.id, list);
          return { index: args.index };
        },
      },
    });

    const tickerWf = defineWorkflow({
      name: "edge_ticker_wf",
      args: z.object({ id: z.string(), targetTicks: z.number() }),
      metadata: z.undefined(),
      result: z.object({
        indices: z.array(z.number()),
        scheduledIso: z.array(z.string()),
      }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `edge_tick:${id}`,
      },
      evictAfterSeconds: 0.01,
      steps: { tickStep },
      async execute(ctx) {
        const indices: number[] = [];
        const scheduledIso: string[] = [];
        for await (const tick of ctx.ticks("* * * * * *")) {
          const res = await ctx.steps.tickStep({
            id: ctx.args.id,
            index: tick.index,
          });
          indices.push(res.index);
          scheduledIso.push(tick.scheduledAt.toISOString());
          if (indices.length >= ctx.args.targetTicks) break;
        }
        return { indices, scheduledIso };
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
          workflows: { tickerWf },
          maxConcurrentExecutions: 8,
          gcIntervalSeconds: null,
        }),
    );

    try {
      await Promise.all(engines.map((e) => e.start()));

      const completing = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          engines[i % 3]!.workflows.tickerWf.start(
            { id: `tick-ok-${i}`, targetTicks: 3 },
            { metadata: undefined },
          ),
        ),
      );
      const terminating = await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          engines[i % 3]!.workflows.tickerWf.start(
            { id: `tick-term-${i}`, targetTicks: 20 },
            { metadata: undefined },
          ),
        ),
      );

      let kills = 0;
      const disruptor = (async () => {
        await sleep(600);
        if (await killActiveWorkerBackend(adminPool, schemaName, 0)) kills += 1;
        await sleep(750);
        await Promise.all(terminating.map(({ handle }) => handle.sigterm()));
        await sleep(750);
        if (await killActiveWorkerBackend(adminPool, schemaName, 1)) kills += 1;
      })();

      const [okOutcomes, termOutcomes] = await Promise.all([
        Promise.all(
          completing.map(({ handle }) =>
            handle.wait({ signal: AbortSignal.timeout(30_000) }),
          ),
        ),
        Promise.all(
          terminating.map(({ handle }) =>
            handle.wait({ signal: AbortSignal.timeout(30_000) }),
          ),
        ),
      ]);
      await disruptor;
      assert.ok(kills >= 1, `expected at least 1 killed backend, got ${kills}`);

      for (let i = 0; i < completing.length; i++) {
        const res = okOutcomes[i]!;
        assert.equal(res.ok, true, `tick-ok-${i} should complete`);
        if (res.ok) {
          assert.deepEqual(res.data.indices, [0, 1, 2]);
          const times = res.data.scheduledIso.map((s) => Date.parse(s));
          assert.ok(times[0]! < times[1]! && times[1]! < times[2]!);
        }
        assert.equal(undoneTicks.get(`tick-ok-${i}`), undefined);
      }

      for (let i = 0; i < terminating.length; i++) {
        assert.equal(termOutcomes[i]!.status, "terminated", `tick-term-${i} should terminate`);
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
          NATALIA_TABLES.workflows_archive,
          "WHERE kind = 'workflow' AND definition_name = 'edge_ticker_wf'",
        ),
        10,
      );
    } finally {
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });
});
