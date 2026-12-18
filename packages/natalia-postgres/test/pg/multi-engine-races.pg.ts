import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { Pool } from "pg";
import { z } from "zod";
import {
  WorkflowEngine,
  defineRequest,
  defineStep,
  defineWorkflow,
} from "natalia";
import { eq } from "natalia/search";
import { NATALIA_TABLES, createPostgresDriver } from "../../src";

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
      assert.equal(
        await queryCount(adminPool, schemaName, NATALIA_TABLES.workflows_live),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflows_archive,
          "WHERE kind = 'workflow' AND definition_name = 'race_idem_fin'",
        ),
        waves,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflow_keys,
          "WHERE definition_name = 'race_idem_fin'",
        ),
        waves,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflow_events_live,
        ),
        0,
      );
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
          "WHERE kind = 'workflow' AND definition_name = 'race_chan_evict'",
        ),
        numWorkflows,
      );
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
      assert.equal(
        await queryCount(adminPool, schemaName, NATALIA_TABLES.workflows_live),
        0,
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
          NATALIA_TABLES.workflow_channels_live,
        ),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflows_archive,
          "WHERE kind = 'workflow' AND definition_name = 'race_sig_parent'",
        ),
        total,
      );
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
      assert.equal(
        await queryCount(adminPool, schemaName, NATALIA_TABLES.workflows_live),
        0,
      );
      assert.equal(
        await queryCount(
          adminPool,
          schemaName,
          NATALIA_TABLES.workflows_archive,
          "WHERE kind = 'workflow' AND definition_name = 'race_req_wf'",
        ),
        total,
      );
      assert.equal(
        await queryCount(adminPool, schemaName, NATALIA_TABLES.requests_live),
        0,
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
    } finally {
      for (const u of unregs) u();
      await Promise.allSettled(engines.map((e) => e.shutdown()));
      await Promise.allSettled(drivers.map((d) => d.close()));
      await adminPool.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
      await adminPool.end();
    }
  });
});
