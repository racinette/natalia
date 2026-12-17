import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import {
  WorkflowEngine,
  defineRequest,
  defineSchedule,
  defineStep,
  defineWorkflow,
} from "natalia";
import { eq } from "natalia/search";
import { createPostgresDriver } from "../../src";

const CONNECTION_STRING =
  process.env.NATALIA_TEST_PG_URL ??
  process.env.DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";

function uniqueSchema(prefix: string): string {
  return `nt_race_${prefix}_${randomUUID().slice(0, 8)}`;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

describe("Multi-engine PostgreSQL concurrency races", () => {
  it("1. Concurrent execute() and duplicate start() racing across live execution and archive finalization", async () => {
    const schemaName = uniqueSchema("idem_fin");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });
    const stepRuns = new Map<string, number>();

    const workStep = defineStep({
      name: "idem-work",
      args: z.object({ id: z.string() }),
      result: z.object({ out: z.string() }),
      async execute({ args }) {
        stepRuns.set(args.id, (stepRuns.get(args.id) ?? 0) + 1);
        await sleep(3);
        return { out: `done:${args.id}` };
      },
    });

    const wf = defineWorkflow({
      name: "race_idem_fin",
      args: idSchema,
      metadata: z.undefined(),
      result: z.object({ out: z.string() }),
      identity: identityOf("idemfin"),
      steps: { workStep },
      async execute(ctx) {
        return ctx.steps.workStep({ id: ctx.args.id });
      },
    });

    const drivers = Array.from({ length: 4 }, () =>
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

      const waves = 40;
      const wavePromises = Array.from({ length: waves }, async (_, w) => {
        const key = `w-${w}`;
        // 4 engines fire execute() / start()+wait() on the SAME key, staggered
        // across 0..6ms so later callers collide with live running AND finalizing.
        const [r0, r1, s2, r3] = await Promise.all([
          engines[0]!.workflows.wf.execute(
            { id: key },
            { metadata: undefined, signal: AbortSignal.timeout(20_000) },
          ),
          (async () => {
            await sleep(w % 4);
            return engines[1]!.workflows.wf.execute(
              { id: key },
              { metadata: undefined, signal: AbortSignal.timeout(20_000) },
            );
          })(),
          (async () => {
            await sleep((w % 5) + 1);
            const started = await engines[2]!.workflows.wf.start(
              { id: key },
              { metadata: undefined },
            );
            const waited = await started.handle.wait({
              signal: AbortSignal.timeout(20_000),
            });
            return { started, waited };
          })(),
          (async () => {
            await sleep((w % 6) + 2);
            return engines[3]!.workflows.wf.execute(
              { id: key },
              { metadata: undefined, signal: AbortSignal.timeout(20_000) },
            );
          })(),
        ]);

        const expected = { ok: true, status: "completed", data: { out: `done:${key}` } };
        assert.deepEqual(r0, expected);
        assert.deepEqual(r1, expected);
        assert.deepEqual(s2.waited, expected);
        assert.deepEqual(r3, expected);
      });

      await Promise.all(wavePromises);

      for (let w = 0; w < waves; w++) {
        assert.equal(stepRuns.get(`w-${w}`), 1, `step for w-${w} must run once`);
      }
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_idem_fin_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_idem_fin_archive"), waves);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_idem_fin_keys"), waves);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_idem_fin_events_live"), 0);
    } finally {
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("2. Concurrent channel sends racing with aggressive passivation (evictAfterSeconds: 0.005) across 3 engines", async () => {
    const schemaName = uniqueSchema("chan_evict");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const wf = defineWorkflow({
      name: "race_chan_evict",
      args: z.object({ id: z.string(), count: z.number() }),
      metadata: z.undefined(),
      result: z.object({ sum: z.number(), received: z.number() }),
      identity: identityOf("chanevict"),
      evictAfterSeconds: 0.005,
      channels: { inbox: z.object({ value: z.number() }) },
      async execute(ctx) {
        let sum = 0;
        for (let i = 0; i < ctx.args.count; i++) {
          const msg = await ctx.channels.inbox.receive();
          sum += msg.value;
        }
        return { sum, received: ctx.args.count };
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

      const numWorkflows = 12;
      const msgsPerWorkflow = 10;
      const expectedSum = (msgsPerWorkflow * (msgsPerWorkflow + 1)) / 2;

      const handles = await Promise.all(
        Array.from({ length: numWorkflows }, async (_, w) => {
          const started = await engines[w % 3]!.workflows.wf.start(
            { id: `c-${w}`, count: msgsPerWorkflow },
            { metadata: undefined },
          );
          return started.handle;
        }),
      );

      // Fire all channel messages concurrently across all 3 engines while
      // workflows are actively evicting, waking, and replaying on every receive.
      const sendTasks: Promise<void>[] = [];
      for (let m = 1; m <= msgsPerWorkflow; m++) {
        for (let w = 0; w < numWorkflows; w++) {
          sendTasks.push(
            (async () => {
              // Spread deliveries across 0..60ms so receives collide directly
              // with the 5ms passivation threshold and DB replay wakeups.
              await sleep(((m - 1) * 7) + (w % 6));
              const sender = engines[(w + m) % 3]!;
              const res = await sender.workflows.wf
                .get({ id: `c-${w}` })
                .channels.inbox.send({ value: m });
              assert.deepEqual(res, { ok: true, status: "sent" });
            })(),
          );
        }
      }
      await Promise.all(sendTasks);

      const results = await Promise.all(
        handles.map((h) => h.wait({ signal: AbortSignal.timeout(25_000) })),
      );
      for (const res of results) {
        assert.deepEqual(res, {
          ok: true,
          status: "completed",
          data: { sum: expectedSum, received: msgsPerWorkflow },
        });
      }

      assert.equal(await queryCount(adminPool, schemaName, "wf_race_chan_evict_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_chan_evict_channels_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_chan_evict_events_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_chan_evict_archive"), numWorkflows);
    } finally {
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("3. Concurrent sigterm and sigkill racing with running multi-step workflows, child workflows, and step compensations", async () => {
    const schemaName = uniqueSchema("sig_saga");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const doneSteps = new Map<string, string[]>();
    const undoneSteps = new Map<string, string[]>();

    const record = (map: Map<string, string[]>, key: string, item: string) => {
      const list = map.get(key) ?? [];
      list.push(item);
      map.set(key, list);
    };

    const makeUndoStep = (name: string, delayMs: number) =>
      defineStep({
        name,
        args: z.object({ wfId: z.string(), tag: z.string() }),
        result: z.object({ tag: z.string() }),
        async execute({ args, signal }) {
          await new Promise<void>((resolve, reject) => {
            if (signal.aborted) {
              reject(new Error("aborted"));
              return;
            }
            const t = setTimeout(resolve, delayMs);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                reject(new Error("aborted"));
              },
              { once: true },
            );
          });
          record(doneSteps, args.wfId, args.tag);
          return { tag: args.tag };
        },
        compensation: {
          result: z.object({ undone: z.string() }),
          async undo({ args }) {
            await sleep(4);
            record(undoneSteps, args.wfId, args.tag);
            return { undone: args.tag };
          },
        },
      });

    const stepA = makeUndoStep("sig-step-a", 12);
    const stepB = makeUndoStep("sig-step-b", 18);
    const childStep = defineStep({
      name: "sig-child-step",
      args: z.object({ v: z.number() }),
      result: z.number(),
      async execute({ args, signal }) {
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
        return args.v * 2;
      },
    });

    const childWf = defineWorkflow({
      name: "race_sig_child",
      args: z.object({ v: z.number() }),
      metadata: z.undefined(),
      result: z.number(),
      steps: { childStep },
      async execute(ctx) {
        return ctx.steps.childStep({ v: ctx.args.v });
      },
    });

    const parentWf = defineWorkflow({
      name: "race_sig_parent",
      args: z.object({ id: z.string(), v: z.number() }),
      metadata: z.undefined(),
      result: z.number(),
      identity: identityOf("sigsaga"),
      steps: { stepA, stepB },
      childWorkflows: { sub: childWf },
      async execute(ctx) {
        await ctx.steps.stepA({ wfId: ctx.args.id, tag: "A" });
        const sub = await ctx.childWorkflows.sub(
          { v: ctx.args.v },
          { metadata: undefined },
        );
        await ctx.steps.stepB({ wfId: ctx.args.id, tag: "B" });
        return sub.ok ? sub.result : -1;
      },
    });

    const drivers = Array.from({ length: 3 }, () =>
      createPostgresDriver({
        connection: CONNECTION_STRING,
        schemaName,
        reconcileIntervalMs: 1000,
      }),
    );
    const engines = drivers.map(
      (driver) =>
        new WorkflowEngine({
          driver,
          workflows: { parentWf },
          gcIntervalSeconds: null,
        }),
    );

    try {
      await Promise.all(engines.map((e) => e.start()));

      const total = 24;
      const runs = await Promise.all(
        Array.from({ length: total }, async (_, i) => {
          const id = `s-${i}`;
          const { handle } = await engines[i % 2]!.workflows.parentWf.start(
            { id, v: i },
            { metadata: undefined },
          );
          const mode = i % 2 === 0 ? "sigterm" : "sigkill";
          const signalPromise = (async () => {
            await sleep((i * 7) % 45);
            const opHandle = engines[2]!.workflows.parentWf.get({ id });
            return mode === "sigterm" ? opHandle.sigterm() : opHandle.sigkill();
          })();
          const [sigRes, outcome] = await Promise.all([
            signalPromise,
            handle.wait({ signal: AbortSignal.timeout(25_000) }),
          ]);
          return { id, mode, sigRes, outcome };
        }),
      );

      for (const { id, mode, sigRes, outcome } of runs) {
        assert.ok(
          sigRes.status === "terminated" || sigRes.status === "already_terminal",
          `unexpected signal response for ${id}: ${JSON.stringify(sigRes)}`,
        );
        if (outcome.ok) {
          assert.equal(outcome.status, "completed");
        } else {
          assert.equal(outcome.status, "terminated");
          if (mode === "sigterm") {
            const undone = undoneSteps.get(id) ?? [];
            // Never compensate twice, and if both A and B unwound, strict LIFO: B before A.
            assert.equal(new Set(undone).size, undone.length, `duplicate undo on ${id}`);
            if (undone.length === 2) {
              assert.deepEqual(undone, ["B", "A"], `wrong LIFO undo order on ${id}`);
            }
          }
        }
      }

      // Zero leaked live state across root, children, compensations, events, channels.
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_sig_parent_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_sig_parent_children_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_sig_parent_comp_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_sig_parent_events_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_sig_parent_channels_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_sig_parent_archive"), total);
    } finally {
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("4. Concurrent request and request-compensation handlers racing with operator resolve, skip, escalate, and sigterm", async () => {
    const schemaName = uniqueSchema("req_comp_race");
    const adminPool = new Pool({ connectionString: CONNECTION_STRING });

    const chargeReq = defineRequest({
      name: "race_charge",
      payload: z.object({ id: z.string(), delayMs: z.number() }),
      response: z.object({ receipt: z.string() }),
      compensation: {
        result: z.object({ refunded: z.boolean() }),
      },
    });

    const wf = defineWorkflow({
      name: "race_req_wf",
      args: z.object({ id: z.string(), failAfter: z.boolean(), delayMs: z.number() }),
      metadata: z.undefined(),
      result: z.object({ receipt: z.string() }),
      identity: identityOf("reqrace"),
      errors: { AbortOrder: true },
      requests: { charge: chargeReq },
      async execute(ctx) {
        const res = await ctx.requests.charge({
          id: ctx.args.id,
          delayMs: ctx.args.delayMs,
        });
        if (ctx.args.failAfter) {
          throw ctx.errors.AbortOrder("rollback requested");
        }
        return res;
      },
    });

    const drivers = Array.from({ length: 4 }, () =>
      createPostgresDriver({
        connection: CONNECTION_STRING,
        schemaName,
        reconcileIntervalMs: 1000,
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

    const unregs: (() => void)[] = [];
    try {
      await Promise.all(engines.map((e) => e.start()));

      // 3 engines compete on both forward requests AND request compensations.
      for (let idx = 0; idx < 3; idx++) {
        unregs.push(
          engines[idx]!.requests.race_charge.registerHandler(
            async ({ payload, signal }) => {
              await new Promise<void>((resolve, reject) => {
                if (signal.aborted) {
                  reject(new Error("aborted"));
                  return;
                }
                const t = setTimeout(resolve, payload.delayMs);
                signal.addEventListener(
                  "abort",
                  () => {
                    clearTimeout(t);
                    reject(new Error("aborted"));
                  },
                  { once: true },
                );
              });
              return { receipt: `h${idx}:${payload.id}` };
            },
            {
              maxConcurrent: 6,
              compensation: {
                maxConcurrent: 6,
                retryPolicy: { maxAttempts: 5, intervalSeconds: 0.05 },
                async handler({ signal }) {
                  await new Promise<void>((resolve, reject) => {
                    if (signal.aborted) {
                      reject(new Error("aborted"));
                      return;
                    }
                    const t = setTimeout(resolve, 15);
                    signal.addEventListener(
                      "abort",
                      () => {
                        clearTimeout(t);
                        reject(new Error("aborted"));
                      },
                      { once: true },
                    );
                  });
                  return { refunded: true };
                },
              },
            },
          ),
        );
      }

      const total = 24;
      const opEngine = engines[3]!;

      const runs = await Promise.all(
        Array.from({ length: total }, async (_, i) => {
          const id = `r-${i}`;
          const failAfter = i % 3 !== 0; // 2/3 trigger request compensation unwind!
          const { handle } = await engines[i % 3]!.workflows.wf.start(
            { id, failAfter, delayMs: 12 + (i % 4) * 5 },
            { metadata: undefined },
          );

          // Operator on engine 3 races against active handlers & compensation handlers:
          const raceOp = (async () => {
            await sleep(8 + (i * 5) % 25);
            const wfHandle = opEngine.workflows.wf.get({ id });
            if (i % 4 === 0) {
              // Race operator resolve against forward handler.
              const reqs = await opEngine.requests.race_charge.find(
                (r) => eq(r.payload.id, id),
                { limit: 1 },
              );
              if (reqs[0]) {
                await reqs[0].resolve({ receipt: `op:${id}` });
              }
            } else if (i % 4 === 1) {
              // Race escalateToManual followed by resolve on forward request.
              const reqs = await opEngine.requests.race_charge.find(
                (r) => eq(r.payload.id, id),
                { limit: 1 },
              );
              if (reqs[0]) {
                await reqs[0].escalateToManual({ message: "op-check" });
                await reqs[0].resolve({ receipt: `op-after-esc:${id}` });
              }
            } else if (i % 4 === 2) {
              // Race workflow sigterm while request or compensation is active.
              await wfHandle.sigterm();
            } else {
              // Race compensation skip/escalate against active compensation handlers.
              const deadline = Date.now() + 5000;
              while (Date.now() < deadline) {
                const comps = await wfHandle.compensations.requests.charge.find({
                  limit: 1,
                });
                const first = comps[0];
                if (first) {
                  await first.escalateToManual({ message: "comp-esc" });
                  await first.skip({ refunded: false });
                  break;
                }
                const row = await wfHandle.fetchRow({ fields: { status: true } });
                if (row && (row.status === "completed" || row.status === "failed" || row.status === "terminated")) {
                  break;
                }
                await sleep(10);
              }
            }
          })();

          const [, outcome] = await Promise.all([
            raceOp,
            handle.wait({ signal: AbortSignal.timeout(25_000) }),
          ]);
          return outcome;
        }),
      );

      for (const outcome of runs) {
        assert.ok(
          outcome.status === "completed" ||
            outcome.status === "failed" ||
            outcome.status === "terminated",
          `unexpected terminal outcome: ${JSON.stringify(outcome)}`,
        );
      }

      // Every live request and live compensation must have drained cleanly.
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_req_wf_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_req_wf_archive"), total);
      assert.equal(await queryCount(adminPool, schemaName, "req_race_charge_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "req_race_charge_comp_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "req_race_charge_attempts_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "req_race_charge_comp_attempts_live"), 0);
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          "req_race_charge_attempts_archive",
          "WHERE status = 'running'",
        ),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          "req_race_charge_comp_attempts_archive",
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

  it("5. Four competing engines ticking 6-field schedules concurrently with pause, resume, and delete races", async () => {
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
          const h = engines[3]!.schedules.race_fast_sched.get({ name: `sc-${i}` });
          await h.pause();
          await sleep(150);
          await h.resume();
        }),
        ...Array.from({ length: 4 }, async (_, i) => {
          const h = engines[2]!.schedules.race_fast_sched.get({ name: `sc-${i + 4}` });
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
      assert.ok(seenTicks.size >= 8, `expected >= 8 schedule ticks, got ${seenTicks.size}`);
      for (const [tickKey, count] of seenTicks.entries()) {
        assert.equal(count, 1, `tick ${tickKey} executed ${count} times`);
      }

      assert.equal(await queryCount(adminPool, schemaName, "sched_race_fast_sched_archive"), 4);
      assert.equal(await queryCount(adminPool, schemaName, "sched_race_fast_sched_live"), 4);
    } finally {
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });

  it("6. External-workflow shared-target fan-in and short deadline expiration races across 3 engines", async () => {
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
        assert.deepEqual(r, { ok: true, status: "completed", data: { sum: 10 } });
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

      assert.equal(await queryCount(adminPool, schemaName, "wf_race_ext_agg_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_ext_agg_archive"), 4);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_ext_agg_channels_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_ext_caller_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_ext_caller_archive"), 16);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_dl_wf_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_dl_wf_events_live"), 0);
      assert.equal(await queryCount(adminPool, schemaName, "wf_race_dl_wf_archive"), 20);
    } finally {
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });
});
