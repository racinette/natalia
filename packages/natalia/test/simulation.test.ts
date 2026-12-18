import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  WorkflowEngine,
  createWorkflowClient,
  defineQueue,
  defineRequest,
  defineSchedule,
  defineStep,
  defineTopic,
  defineWorkflow,
} from "../src";
import {
  createMemoryDriver,
  type MemoryStorageDriver,
} from "../src/drivers/memory";
import { VirtualClock } from "../src/internal/clock";
import { getStorageBackend } from "../src/internal/storage-backend";
import { eq, in_ } from "../src/search";
import { crashable } from "./conformance/crash";

const START_TIME = new Date("2026-03-01T00:00:00.000Z");
const SILENT_LOGGER = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

/** Deterministic Mulberry32 PRNG. */
function createPrng(seed: number) {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (min: number, maxInclusive: number): number =>
    min + Math.floor(next() * (maxInclusive - min + 1));
  const pick = <T>(arr: readonly T[]): T => arr[int(0, arr.length - 1)]!;
  return { next, int, pick };
}

async function driveUntil(
  clock: VirtualClock,
  done: () => Promise<boolean> | boolean,
  options: { readonly maxSteps?: number; readonly stepSeconds?: number; readonly label?: string } = {},
): Promise<void> {
  const maxSteps = options.maxSteps ?? 500;
  const stepSeconds = options.stepSeconds ?? 1;
  for (let i = 0; i < maxSteps; i++) {
    await clock.flushMicrotasks(20);
    if (await done()) return;
    const advanced = await clock.advanceToNextTimer();
    if (!advanced) {
      await clock.advance(stepSeconds);
    }
  }
  await clock.flushMicrotasks(20);
  assert.ok(
    await done(),
    `${options.label ?? "Simulation"} failed to converge within ${maxSteps} steps`,
  );
}

interface SeedSummary {
  readonly seed: number;
  readonly startedOrders: number;
  readonly completedOrders: number;
  readonly failedOrders: number;
  readonly terminatedOrders: number;
  readonly crashes: number;
  readonly rollbacks: number;
  readonly topicPublished: number;
}

async function runSimulationSeed(seed: number, actionsCount: number): Promise<SeedSummary> {
  const rng = createPrng(seed);
  const clock = new VirtualClock(START_TIME);
  const baseDriver = createMemoryDriver({
    clock,
    retention: { workflows: 600, schedules: 60, topics: 3600 },
  });

  // Ground-truth side-effect tracking for invariant verification.
  const reserveUndone = new Map<string, number>();
  const childUndone = new Map<string, number>();
  const reqCompUndone = new Map<string, number>();
  const unwindOrder = new Map<string, string[]>();
  const auditQueueDone = new Set<string>();
  const singleTopicRecords: number[] = [];
  const batchTopicRecords: number[] = [];
  const topicPublishedIds = new Set<number>();
  const rolledBackOnlyOrders = new Set<string>();
  const sigkilledOrders = new Set<string>();
  const sigtermedOrders = new Set<string>();
  const committedStartedOrders = new Set<string>();
  const createdSchedules = new Set<string>();

  const recordUnwind = (orderId: string, label: string) => {
    const arr = unwindOrder.get(orderId) ?? [];
    if (arr[arr.length - 1] !== label) arr.push(label);
    unwindOrder.set(orderId, arr);
  };

  const reserveStep = defineStep({
    name: "sim-reserve",
    args: z.object({ orderId: z.string() }),
    result: z.object({ reservation: z.string() }),
    async execute({ args }) {
      return { reservation: `res:${args.orderId}` };
    },
    compensation: {
      result: z.void(),
      async undo({ args }) {
        reserveUndone.set(args.orderId, (reserveUndone.get(args.orderId) ?? 0) + 1);
        recordUnwind(args.orderId, "reserve");
      },
    },
  });

  const chargeStep = defineStep({
    name: "sim-charge",
    args: z.object({ orderId: z.string() }),
    result: z.object({ receipt: z.string() }),
    async execute({ args }) {
      return { receipt: `rcpt:${args.orderId}` };
    },
    compensation: {
      result: z.void(),
      async undo({ args }) {
        childUndone.set(args.orderId, (childUndone.get(args.orderId) ?? 0) + 1);
        recordUnwind(args.orderId, "charge");
      },
    },
  });

  const shipReq = defineRequest({
    name: "sim-ship",
    payload: z.object({ orderId: z.string(), flaky: z.boolean() }),
    response: z.object({ tracking: z.string() }),
    compensation: {
      result: z.object({ voided: z.boolean() }),
    },
  });

  const auditQueue = defineQueue({
    name: "sim-audit",
    message: z.object({ orderId: z.string() }),
    defaultTtl: 300,
  });

  const orderTopic = defineTopic({
    name: "sim-orders",
    record: z.object({ seq: z.number(), orderId: z.string() }),
    metadata: z.undefined(),
  });

  const tickWf = defineWorkflow({
    name: "sim-tick",
    args: z.object({ name: z.string(), at: z.string() }),
    metadata: z.undefined(),
    result: z.void(),
    identity: {
      schema: z.object({ name: z.string(), at: z.string() }),
      deriveIdentity: ({ args }) => ({ name: args.name, at: args.at }),
      deriveIdempotencyKey: ({ name, at }) => `sim-tick:${name}:${at}`,
    },
    async execute() {},
  });

  const digestSched = defineSchedule({
    name: "sim-digest",
    workflow: tickWf,
    params: z.object({ name: z.string() }),
    metadata: z.undefined(),
    identity: {
      schema: z.object({ name: z.string() }),
      deriveIdentity: ({ params }) => ({ name: params.name }),
      deriveIdempotencyKey: ({ name }) => `sim-sched:${name}`,
    },
    expression: "* * * * *",
    timezone: "UTC",
    start: ({ tick, params }) => ({
      args: { name: params.name, at: tick.scheduledAt.toISOString() },
      metadata: undefined,
    }),
  });

  const paymentChild = defineWorkflow({
    name: "sim-payment-child",
    args: z.object({ orderId: z.string() }),
    metadata: z.undefined(),
    result: z.object({ receipt: z.string() }),
    steps: { chargeStep },
    async execute(ctx) {
      return ctx.steps.chargeStep({ orderId: ctx.args.orderId });
    },
  });

  const orderWf = defineWorkflow({
    name: "sim-order",
    args: z.object({
      orderId: z.string(),
      seq: z.number(),
      flakyShip: z.boolean(),
      useSleep: z.boolean(),
    }),
    metadata: z.undefined(),
    result: z.object({ tracking: z.string(), receipt: z.string() }),
    identity: {
      schema: z.object({ orderId: z.string() }),
      deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
      deriveIdempotencyKey: ({ orderId }) => `sim-order:${orderId}`,
    },
    errors: {
      rejected: z.object({ reason: z.string() }),
    },
    channels: {
      decision: z.object({ action: z.enum(["complete", "fail"]) }),
    },
    steps: { reserveStep },
    childWorkflows: { paymentChild },
    requests: { shipReq },
    queues: { auditQueue },
    topics: { orderTopic },
    schedules: { digestSched },
    evictAfterSeconds: 0.3,
    async execute(ctx) {
      await ctx.steps.reserveStep({ orderId: ctx.args.orderId });
      const child = await ctx.childWorkflows.paymentChild(
        { orderId: ctx.args.orderId },
        { metadata: undefined },
      );
      assert.equal(child.ok, true);

      const ship = await ctx.requests.shipReq({
        orderId: ctx.args.orderId,
        flaky: ctx.args.flakyShip,
      });

      if (ctx.args.useSleep) {
        await ctx.sleep(0.6);
      }

      const decision = await ctx.channels.decision.receive();
      if (decision.action === "fail") {
        throw ctx.errors.rejected("declined by simulation", {
          reason: "simulated_reject",
        });
      }

      ctx.queues.auditQueue.enqueue({ orderId: ctx.args.orderId });
      ctx.topics.orderTopic.publish(
        { seq: ctx.args.seq, orderId: ctx.args.orderId },
        { metadata: undefined },
      );
      topicPublishedIds.add(ctx.args.seq);

      return { tracking: ship.tracking, receipt: child.result.receipt };
    },
  });

  const client = createWorkflowClient({ orderWf, tickWf }, baseDriver, {
    schedules: { digestSched },
    topics: { orderTopic },
  });

  const flakyFailedOnce = new Set<string>();

  interface ManagedEngine {
    readonly crashCtrl: ReturnType<typeof crashable>;
    readonly engine: WorkflowEngine<
      { readonly orderWf: typeof orderWf; readonly tickWf: typeof tickWf },
      MemoryStorageDriver,
      { readonly digestSched: typeof digestSched },
      { readonly orderTopic: typeof orderTopic }
    >;
    crashed: boolean;
  }

  const spawnEngine = async (): Promise<ManagedEngine> => {
    const crashCtrl = crashable(baseDriver);
    const engine = new WorkflowEngine({
      driver: crashCtrl.driver as MemoryStorageDriver,
      workflows: { orderWf, tickWf },
      schedules: { digestSched },
      topics: { orderTopic },
      maxConcurrentExecutions: 4,
      logger: SILENT_LOGGER,
      gcIntervalSeconds: null,
    });
    engine.requests["sim-ship"].registerHandler(
      async ({ payload }) => {
        if (payload.flaky && !flakyFailedOnce.has(payload.orderId)) {
          flakyFailedOnce.add(payload.orderId);
          throw new Error("transient shipping provider error");
        }
        return { tracking: `trk:${payload.orderId}` };
      },
      {
        retryPolicy: { intervalSeconds: 0.1, backoffRate: 1, maxAttempts: 5 },
        compensation: {
          retryPolicy: { intervalSeconds: 0.1, backoffRate: 1, maxAttempts: 5 },
          async handler({ payload }) {
            reqCompUndone.set(
              payload.orderId,
              (reqCompUndone.get(payload.orderId) ?? 0) + 1,
            );
            recordUnwind(payload.orderId, "shipReq");
            return { voided: true };
          },
        },
      },
    );
    engine.queues["sim-audit"].registerHandler(
      async ({ message }) => {
        auditQueueDone.add(message.orderId);
      },
      { retryPolicy: { intervalSeconds: 0.1, backoffRate: 1, maxAttempts: 5 } },
    );
    engine.topics["sim-orders"].registerConsumer(
      "single-c",
      async ({ record }) => {
        singleTopicRecords.push(record.seq);
      },
      { retryPolicy: { intervalSeconds: 0.1, backoffRate: 1 } },
    );
    engine.topics["sim-orders"].registerBatchConsumer(
      "batch-c",
      async ({ records }) => {
        for (const r of records) {
          batchTopicRecords.push(r.record.seq);
        }
      },
      {
        retryPolicy: { intervalSeconds: 0.1, backoffRate: 1 },
        batch: { maxRecords: 3, intervalSeconds: 0.5 },
      },
    );
    await engine.start();
    return { crashCtrl, engine, crashed: false };
  };

  const engines: ManagedEngine[] = [
    await spawnEngine(),
    await spawnEngine(),
    await spawnEngine(),
  ];

  let nextOrderSeq = 1;
  let crashes = 0;
  let rollbacks = 0;
  const orderIds: string[] = [];

  for (let step = 0; step < actionsCount; step++) {
    const roll = rng.next();

    if (roll < 0.22 || orderIds.length === 0) {
      // Start a fresh order or intentionally duplicate-start an existing one.
      if (orderIds.length > 0 && rng.next() < 0.25) {
        const dupId = rng.pick(orderIds);
        const res = await client.workflows.orderWf.start(
          { orderId: dupId, seq: 999999, flakyShip: false, useSleep: false },
          { metadata: undefined },
        );
        assert.equal(res.created, false);
      } else {
        const seq = nextOrderSeq++;
        const orderId = `s${seed}-o${seq}`;
        const res = await client.workflows.orderWf.start(
          {
            orderId,
            seq,
            flakyShip: rng.next() < 0.4,
            useSleep: rng.next() < 0.5,
          },
          { metadata: undefined },
        );
        assert.equal(res.created, true);
        orderIds.push(orderId);
        committedStartedOrders.add(orderId);
      }
    } else if (roll < 0.42) {
      // Send a channel decision to a random order.
      const orderId = rng.pick(orderIds);
      const action = rng.next() < 0.65 ? "complete" : "fail";
      await client.workflows.orderWf
        .get({ orderId })
        .channels.decision.send({ action });
    } else if (roll < 0.52) {
      // Send sigterm or sigkill to a random order.
      const orderId = rng.pick(orderIds);
      const handle = client.workflows.orderWf.get({ orderId });
      if (rng.next() < 0.65) {
        const out = await handle.sigterm();
        if (out.status === "terminated") {
          sigtermedOrders.add(orderId);
        }
      } else {
        const out = await handle.sigkill();
        if (out.status === "terminated") {
          sigkilledOrders.add(orderId);
        }
      }
    } else if (roll < 0.64) {
      // Test adoptSession atomic commit vs rollback (workflow start or request resolve).
      const shouldCommit = rng.next() < 0.5;
      if (shouldCommit) {
        const pendingReqs = await client.requests["sim-ship"].find((r) =>
          in_(r.status, ["pending", "manual"]),
        );
        if (pendingReqs.length > 0) {
          const req = rng.pick(pendingReqs);
          const row = await req.fetchRow({ fields: { payload: true } });
          if (row?.payload) {
            await baseDriver.transaction(async (tx) => {
              const s = client.adoptSession(tx);
              await s.requests["sim-ship"]
                .get(req.id)
                .resolve({ tracking: `manual:${row.payload!.orderId}` });
            });
          }
        }
      } else {
        const ghostId = `s${seed}-ghost-${step}`;
        rolledBackOnlyOrders.add(ghostId);
        await baseDriver
          .transaction(async (tx) => {
            const s = client.adoptSession(tx);
            await s.workflows.orderWf.start(
              { orderId: ghostId, seq: 888000 + step, flakyShip: false, useSleep: false },
              { metadata: undefined },
            );
            throw new Error("intentional simulation rollback");
          })
          .catch(() => undefined);
        rollbacks += 1;
      }
    } else if (roll < 0.74) {
      // Schedule lifecycle mutation.
      const schedName = `sc-${rng.int(1, 2)}`;
      if (!createdSchedules.has(schedName)) {
        await client.schedules["sim-digest"].create(
          { name: schedName },
          { metadata: undefined },
        );
        createdSchedules.add(schedName);
      } else {
        const h = client.schedules["sim-digest"].get({ name: schedName });
        const op = rng.int(0, 2);
        if (op === 0) await h.pause();
        else if (op === 1) await h.resume();
        else await h.delete();
      }
    } else if (roll < 0.84) {
      // Crash a random engine, advance time briefly, reap lost workers, and spawn replacement.
      const idx = rng.int(0, engines.length - 1);
      const victim = engines[idx]!;
      victim.crashed = true;
      await victim.crashCtrl.crash();
      await victim.engine.shutdown().catch(() => undefined);
      crashes += 1;
      await clock.advance(0.2);
      await getStorageBackend(baseDriver).reapLostWorkers();
      engines[idx] = await spawnEngine();
    } else if (roll < 0.90) {
      // Run garbage collection mid-flight.
      await engines[0]!.engine.runGarbageCollection();
    } else {
      // Advance virtual clock by a random step.
      await clock.advance(0.1 + rng.next() * 2.5);
    }

    await clock.flushMicrotasks(15);
  }

  // Drain phase: feed decisions to any still-running orders and resolve any manual requests.
  await getStorageBackend(baseDriver).reapLostWorkers();
  for (const orderId of orderIds) {
    await client.workflows.orderWf
      .get({ orderId })
      .channels.decision.send({ action: "complete" })
      .catch(() => undefined);
  }

  // Delete remaining schedules so ticks don't keep running forever during drain.
  for (const schedName of createdSchedules) {
    await client.schedules["sim-digest"].get({ name: schedName }).delete();
  }

  await driveUntil(
    clock,
    async () => {
      const stillLive = await client.workflows.orderWf.count((w) =>
        in_(w.status, ["pending", "running", "halted"]),
      );
      if (stillLive > 0) return false;
      const liveReqs = await client.requests["sim-ship"].count((r) =>
        in_(r.status, ["pending", "claimed", "manual"]),
      );
      if (liveReqs > 0) return false;
      const liveComps = await client.compensations.requests["sim-ship"].count((c) =>
        in_(c.status, ["pending", "running", "manual"]),
      );
      if (liveComps > 0) return false;
      const singleUnique = new Set(singleTopicRecords);
      const batchUnique = new Set(batchTopicRecords);
      for (const seq of topicPublishedIds) {
        if (!singleUnique.has(seq) || !batchUnique.has(seq)) return false;
      }
      return true;
    },
    { maxSteps: 800, stepSeconds: 1, label: `Simulation seed ${seed} drain` },
  );

  // ===========================================================================
  // GLOBAL INVARIANT ASSERTIONS AT QUIESCENCE
  // ===========================================================================

  // 1. Rolled-back session writes NEVER leaked into durable storage.
  for (const ghostId of rolledBackOnlyOrders) {
    const ghostRow = await client.workflows.orderWf.get({ orderId: ghostId }).fetchRow();
    assert.equal(ghostRow, undefined, `Seed ${seed}: rolled-back order ${ghostId} persisted`);
  }

  // 2. Every committed started order reached a valid terminal state with consistent side effects.
  let completedOrders = 0;
  let failedOrders = 0;
  let terminatedOrders = 0;

  for (const orderId of committedStartedOrders) {
    const row = await client.workflows.orderWf.get({ orderId }).fetchRow();
    assert.ok(row, `Seed ${seed}: order ${orderId} vanished`);

    if (row.status === "completed") {
      completedOrders += 1;
      // Completed workflows MUST NOT have run any compensations.
      assert.equal(
        reserveUndone.get(orderId) ?? 0,
        0,
        `Seed ${seed}: completed order ${orderId} ran reserveStep undo`,
      );
      assert.equal(
        childUndone.get(orderId) ?? 0,
        0,
        `Seed ${seed}: completed order ${orderId} ran chargeStep undo`,
      );
      assert.equal(
        reqCompUndone.get(orderId) ?? 0,
        0,
        `Seed ${seed}: completed order ${orderId} ran shipReq compensation`,
      );
      assert.ok(
        auditQueueDone.has(orderId),
        `Seed ${seed}: completed order ${orderId} missing auditQueue delivery`,
      );
    } else if (row.status === "failed") {
      failedOrders += 1;
      // Failed workflows (explicit error after shipReq) MUST unwind in strict LIFO order.
      assert.deepEqual(
        unwindOrder.get(orderId),
        ["shipReq", "charge", "reserve"],
        `Seed ${seed}: failed order ${orderId} broke LIFO unwind order`,
      );
    } else if (row.status === "terminated") {
      terminatedOrders += 1;
      // If terminated purely by sigterm (never sigkilled) and any compensation ran, LIFO order must be a valid suffix/subsequence of ["shipReq", "charge", "reserve"].
      const order = unwindOrder.get(orderId) ?? [];
      if (order.length > 0) {
        const expectedRanks: Record<string, number> = {
          shipReq: 0,
          charge: 1,
          reserve: 2,
        };
        for (let i = 1; i < order.length; i++) {
          assert.ok(
            expectedRanks[order[i - 1]!]! < expectedRanks[order[i]!]!,
            `Seed ${seed}: terminated order ${orderId} unwound out of LIFO order: ${JSON.stringify(order)}`,
          );
        }
      }
      if (sigtermedOrders.has(orderId) && !sigkilledOrders.has(orderId)) {
        // Every recorded forward step that completed before sigterm must have unwound cleanly (no halted comps).
        const stepComps = await client.workflows.orderWf
          .get({ orderId })
          .compensations.steps.reserveStep.find();
        for (const c of stepComps) {
          const crow = await c.fetchRow({ fields: { status: true } });
          assert.equal(crow?.status, "completed");
        }
      }
    } else {
      assert.fail(`Seed ${seed}: order ${orderId} stuck in non-terminal status ${row.status}`);
    }
  }

  // 3. Zero queue dead letters.
  const deadLetters = await client.queues["sim-audit"].deadLetters.count();
  assert.equal(deadLetters, 0, `Seed ${seed}: unexpected queue dead letters`);

  // 4. Every published topic record was consumed by both single and batch consumers with zero gaps.
  const expectedSeqs = [...topicPublishedIds].sort((a, b) => a - b);
  assert.deepEqual(
    [...new Set(singleTopicRecords)].sort((a, b) => a - b),
    expectedSeqs,
    `Seed ${seed}: single topic consumer missed records`,
  );
  assert.deepEqual(
    [...new Set(batchTopicRecords)].sort((a, b) => a - b),
    expectedSeqs,
    `Seed ${seed}: batch topic consumer missed records`,
  );

  // 5. All live workflow/request counts are zero.
  assert.equal(
    await client.workflows.orderWf.count((w) => eq(w.status, "running")),
    0,
  );

  for (const managed of engines) {
    await managed.engine.shutdown().catch(() => undefined);
  }
  await baseDriver.close();

  return {
    seed,
    startedOrders: committedStartedOrders.size,
    completedOrders,
    failedOrders,
    terminatedOrders,
    crashes,
    rollbacks,
    topicPublished: topicPublishedIds.size,
  };
}

describe("Seeded randomized state-machine simulation", () => {
  it("preserves all durability, LIFO saga, atomicity, and topic invariants across 10 randomized multi-engine seeds", async () => {
    const SEEDS = [101, 202, 303, 404, 505, 606, 707, 808, 909, 1010];
    let totalOrders = 0;
    let totalCrashes = 0;
    let totalRollbacks = 0;

    for (const seed of SEEDS) {
      const summary = await runSimulationSeed(seed, 80);
      totalOrders += summary.startedOrders;
      totalCrashes += summary.crashes;
      totalRollbacks += summary.rollbacks;
      assert.equal(
        summary.completedOrders + summary.failedOrders + summary.terminatedOrders,
        summary.startedOrders,
      );
    }

    assert.ok(totalOrders >= 100, `Expected >= 100 simulated orders, ran ${totalOrders}`);
    assert.ok(totalCrashes >= 40, `Expected >= 40 simulated crashes, ran ${totalCrashes}`);
    assert.ok(totalRollbacks >= 20, `Expected >= 20 rolled-back sessions, ran ${totalRollbacks}`);
  });

  it("reproduces identically from the same seed and converges under poison topic halts, manual escalations, and engine crashes", async () => {
    const runA = await runSimulationSeed(7777, 60);
    const runB = await runSimulationSeed(7777, 60);
    assert.deepEqual(runA, runB, "Simulation must be 100% deterministic for a given seed");

    // Second stress scenario: poison topic records (halt -> skip) + manual request escalation/resolve across 3 crashing engines.
    const rng = createPrng(4242);
    const clock = new VirtualClock(START_TIME);
    const baseDriver = createMemoryDriver({
    clock,
    retention: { workflows: 600, schedules: 60, topics: 3600 },
  });

    const seenNonPoison: number[] = [];
    const poisonTopic = defineTopic({
      name: "sim-poison-topic",
      record: z.object({ seq: z.number(), poison: z.boolean() }),
      metadata: z.undefined(),
    });
    const manualReq = defineRequest({
      name: "sim-manual-req",
      payload: z.object({ id: z.string() }),
      response: z.object({ resolvedBy: z.string() }),
      compensation: { result: z.object({ skippedOrDone: z.boolean() }) },
    });
    const manualWf = defineWorkflow({
      name: "sim-manual-wf",
      args: z.object({ id: z.string(), failAfterReq: z.boolean() }),
      metadata: z.undefined(),
      result: z.string(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `sim-man:${id}`,
      },
      errors: { abortOrder: z.undefined() },
      requests: { manualReq },
      topics: { poisonTopic },
      async execute(ctx) {
        const res = await ctx.requests.manualReq({ id: ctx.args.id });
        if (ctx.args.failAfterReq) {
          throw ctx.errors.abortOrder("trigger comp", undefined);
        }
        return res.resolvedBy;
      },
    });
    const pubWf = defineWorkflow({
      name: "sim-pub-wf",
      args: z.object({ id: z.string(), count: z.number() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `sim-pub:${id}`,
      },
      topics: { poisonTopic },
      async execute(ctx) {
        for (let seq = 1; seq <= ctx.args.count; seq++) {
          ctx.topics.poisonTopic.publish(
            { seq, poison: seq % 4 === 0 },
            { metadata: undefined },
          );
        }
      },
    });

    const client = createWorkflowClient({ manualWf, pubWf }, baseDriver, {
      topics: { poisonTopic },
    });

    const spawn = async () => {
      const crashCtrl = crashable(baseDriver);
      const engine = new WorkflowEngine({
        driver: crashCtrl.driver as MemoryStorageDriver,
        workflows: { manualWf, pubWf },
        topics: { poisonTopic },
        logger: SILENT_LOGGER,
        gcIntervalSeconds: null,
      });
      engine.requests["sim-manual-req"].registerHandler(
        async ({ payload }) => {
          if (payload.id.endsWith("-esc")) {
            throw new Error("force retry exhaustion to manual");
          }
          return { resolvedBy: "handler" };
        },
        {
          retryPolicy: { intervalSeconds: 0.05, backoffRate: 1, maxAttempts: 1 },
          compensation: {
            retryPolicy: { intervalSeconds: 0.05, backoffRate: 1, maxAttempts: 1 },
            async handler({ payload }) {
              if (payload.id.endsWith("-esc")) {
                throw new Error("force comp manual");
              }
              return { skippedOrDone: true };
            },
          },
        },
      );
      engine.topics["sim-poison-topic"].registerConsumer(
        "c-poison",
        async ({ record }) => {
          if (record.poison) {
            throw new Error(`poison record ${record.seq}`);
          }
          seenNonPoison.push(record.seq);
        },
        {
          retryPolicy: { intervalSeconds: 0.05, backoffRate: 1, maxAttempts: 1 },
        },
      );
      await engine.start();
      return { crashCtrl, engine };
    };

    const pool = [await spawn(), await spawn()];
    await client.workflows.pubWf.start({ id: "pub-1", count: 12 }, { metadata: undefined });

    const wfIds: string[] = [];
    for (let i = 1; i <= 8; i++) {
      const id = i % 2 === 0 ? `m${i}-esc` : `m${i}`;
      wfIds.push(id);
      await client.workflows.manualWf.start(
        { id, failAfterReq: i % 3 === 0 },
        { metadata: undefined },
      );
    }

    // Drive randomized crashes while operator skips halted topic consumer and resolves/skips manual items.
    for (let round = 0; round < 25; round++) {
      await clock.advance(0.2);

      // Operator skips halted topic consumer if halted.
      const consumerRow = await client.topics["sim-poison-topic"].consumers
        .get("c-poison")
        .fetchRow({ fields: { status: true } });
      if (consumerRow?.status === "halted") {
        const skipPromise = client.topics["sim-poison-topic"].consumers
          .get("c-poison")
          .skip();
        let skipped = false;
        void skipPromise.then(() => {
          skipped = true;
        });
        await driveUntil(clock, () => skipped, { maxSteps: 100, stepSeconds: 0.1 });
        await skipPromise;
      }

      // Operator resolves any manual requests and skips any manual request compensations.
      const manualReqs = await client.requests["sim-manual-req"].find((r) =>
        eq(r.status, "manual"),
      );
      for (const req of manualReqs) {
        await req.resolve({ resolvedBy: "operator" });
      }
      const manualComps = await client.compensations.requests["sim-manual-req"].find(
        (c) => eq(c.status, "manual"),
      );
      for (const comp of manualComps) {
        await comp.skip({ skippedOrDone: true });
      }

      // Periodically crash one engine and replace it.
      if (rng.next() < 0.3) {
        const idx = rng.int(0, pool.length - 1);
        const victim = pool[idx]!;
        await victim.crashCtrl.crash();
        await victim.engine.shutdown().catch(() => undefined);
        await clock.advance(0.1);
        await getStorageBackend(baseDriver).reapLostWorkers();
        pool[idx] = await spawn();
      }
    }

    await driveUntil(
      clock,
      async () => {
        // Resolve/skip any stragglers that entered manual during the final crash.
        const cRow = await client.topics["sim-poison-topic"].consumers
          .get("c-poison")
          .fetchRow({ fields: { status: true } });
        if (cRow?.status === "halted") {
          void client.topics["sim-poison-topic"].consumers.get("c-poison").skip();
        }
        const mReqs = await client.requests["sim-manual-req"].find((r) =>
          eq(r.status, "manual"),
        );
        for (const r of mReqs) await r.resolve({ resolvedBy: "operator" });
        const mComps = await client.compensations.requests["sim-manual-req"].find((c) =>
          eq(c.status, "manual"),
        );
        for (const c of mComps) await c.skip({ skippedOrDone: true });

        const liveWfs = await client.workflows.manualWf.count((w) =>
          in_(w.status, ["pending", "running", "halted"]),
        );
        const uniqueGood = new Set(seenNonPoison);
        return liveWfs === 0 && uniqueGood.size === 9;
      },
      { maxSteps: 500, stepSeconds: 0.2, label: "Poison topic + manual escalation convergence" },
    );

    assert.deepEqual(
      [...new Set(seenNonPoison)].sort((a, b) => a - b),
      [1, 2, 3, 5, 6, 7, 9, 10, 11],
    );
    for (const id of wfIds) {
      const row = await client.workflows.manualWf.get({ id }).fetchRow();
      assert.ok(row?.status === "completed" || row?.status === "failed");
    }

    for (const m of pool) await m.engine.shutdown().catch(() => undefined);
    await baseDriver.close();
  });
});
