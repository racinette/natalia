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
import {
  STORAGE_BACKEND_SYMBOL,
  getStorageBackend,
  type EngineWakeupEvent,
  type TopicEvent,
} from "../src/internal/storage-backend";
import { eq } from "../src/search";

const START_TIME = new Date("2026-02-01T00:00:00.000Z");
const SILENT_LOGGER = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
};

/** Small deterministic PRNG (Mulberry32). */
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function driveUntil(
  clock: VirtualClock,
  done: () => Promise<boolean> | boolean,
  options: { readonly maxSteps?: number; readonly stepSeconds?: number; readonly label?: string } = {},
): Promise<void> {
  const maxSteps = options.maxSteps ?? 400;
  const stepSeconds = options.stepSeconds ?? 0.5;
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
    `${options.label ?? "Condition"} did not converge within ${maxSteps} steps`,
  );
}

/**
 * Pure polling-only driver wrapper over `MemoryStorageDriver`:
 * - Suppresses ALL real-time push delivery from `MemoryStore`.
 * - Buffers real domain events produced by storage writes and only pushes them
 *   when the driver's own periodic polling timer ticks on `clock`.
 */
function createPollingOnlyDriver(
  baseDriver: MemoryStorageDriver,
  clock: VirtualClock,
  pollIntervalMs: number,
): { readonly driver: MemoryStorageDriver; readonly stats: { polls: number } } {
  const backend = getStorageBackend(baseDriver);
  const stats = { polls: 0 };

  interface PendingSub {
    readonly kind: "engine" | "topic" | "abort" | "wake";
    readonly callback: (...args: unknown[]) => void;
    readonly buffered: unknown[];
    active: boolean;
  }

  const subs = new Set<PendingSub>();
  let pollTimer: ReturnType<VirtualClock["setTimeout"]> | null = null;
  let closed = false;

  const schedulePoll = () => {
    if (closed || pollTimer || subs.size === 0) return;
    pollTimer = clock.setTimeout(() => {
      pollTimer = null;
      if (closed) return;
      stats.polls += 1;
      for (const sub of [...subs]) {
        if (!sub.active) continue;
        const queued = sub.buffered.splice(0, sub.buffered.length);
        if (queued.length > 0) {
          for (const ev of queued) {
            if (!sub.active) break;
            if (ev === undefined) sub.callback();
            else sub.callback(ev);
          }
        } else if (sub.kind === "engine") {
          sub.callback({ kind: "wake" } satisfies EngineWakeupEvent);
        } else if (sub.kind === "topic") {
          sub.callback({ kind: "wake" } satisfies TopicEvent);
        } else if (sub.kind === "wake") {
          sub.callback();
        }
      }
      schedulePoll();
    }, pollIntervalMs);
  };

  const wrappedBackend = new Proxy(backend, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      const name = String(property);
      const method = value as (...args: unknown[]) => unknown;

      if (name === "close") {
        return async () => {
          closed = true;
          pollTimer?.cancel();
          pollTimer = null;
          subs.clear();
          return method.apply(target, []);
        };
      }

      if (name.startsWith("subscribe")) {
        return async (...args: unknown[]) => {
          const cbIdx = args.findIndex((a) => typeof a === "function");
          assert.ok(cbIdx >= 0, `Expected callback argument in ${name}`);
          const userCb = args[cbIdx] as (...cbArgs: unknown[]) => void;
          const kind: PendingSub["kind"] =
            name === "subscribeEngineWakeup"
              ? "engine"
              : name === "subscribeTopicNotify"
                ? "topic"
                : name === "subscribeRequestAbort" || name === "subscribeRequestCompAbort"
                  ? "abort"
                  : "wake";
          const entry: PendingSub = {
            kind,
            callback: userCb,
            buffered: [],
            active: true,
          };
          subs.add(entry);
          schedulePoll();

          // Subscribe underneath only to capture domain events into the poll buffer
          // (no synchronous/microtask push to core until pollIntervalMs elapses).
          const forwardArgs = [...args];
          forwardArgs[cbIdx] = (event?: unknown) => {
            if (!entry.active) return;
            entry.buffered.push(event);
          };
          const realUnsub = (await method.apply(target, forwardArgs)) as () => Promise<void>;
          return async () => {
            entry.active = false;
            subs.delete(entry);
            if (subs.size === 0) {
              pollTimer?.cancel();
              pollTimer = null;
            }
            await realUnsub();
          };
        };
      }

      return method.bind(target);
    },
  }) as typeof backend;

  const driver = new Proxy(baseDriver, {
    get(target, property, receiver) {
      if (property === STORAGE_BACKEND_SYMBOL) return wrappedBackend;
      if (property === "close") {
        return async () => {
          closed = true;
          pollTimer?.cancel();
          pollTimer = null;
          subs.clear();
          await target.close();
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });

  return { driver, stats };
}

/**
 * Chaotic event-delivery wrapper over `MemoryStorageDriver`:
 * - Drops a fraction of live notifications, duplicates others, delays/reorders
 *   deliveries on `clock`, and runs periodic reconciliation sweeps to synthesize
 *   any dropped deliveries (mirroring a lossy network transport).
 */
function createChaoticEventDriver(
  baseDriver: MemoryStorageDriver,
  clock: VirtualClock,
  seed: number,
): {
  readonly driver: MemoryStorageDriver;
  readonly stats: { dropped: number; duplicated: number; delayed: number; reconciled: number };
} {
  const backend = getStorageBackend(baseDriver);
  const rand = createRng(seed);
  const stats = { dropped: 0, duplicated: 0, delayed: 0, reconciled: 0 };

  interface TrackedSub {
    readonly callback: (...args: unknown[]) => void;
    readonly droppedEvents: unknown[];
    active: boolean;
  }

  const activeSubs = new Set<TrackedSub>();
  let reconcileTimer: ReturnType<VirtualClock["setTimeout"]> | null = null;
  let closed = false;

  const scheduleReconcile = () => {
    if (closed || reconcileTimer || activeSubs.size === 0) return;
    reconcileTimer = clock.setTimeout(() => {
      reconcileTimer = null;
      if (closed) return;
      for (const sub of [...activeSubs]) {
        if (!sub.active || sub.droppedEvents.length === 0) continue;
        const missed = sub.droppedEvents.splice(0, sub.droppedEvents.length);
        for (const ev of missed) {
          if (!sub.active) break;
          stats.reconciled += 1;
          if (ev === undefined) sub.callback();
          else sub.callback(ev);
        }
      }
      scheduleReconcile();
    }, 100);
  };

  const wrappedBackend = new Proxy(backend, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      const name = String(property);
      const method = value as (...args: unknown[]) => unknown;

      if (name.startsWith("subscribe")) {
        return async (...args: unknown[]) => {
          const cbIdx = args.findIndex((a) => typeof a === "function");
          const userCb = args[cbIdx] as (...cbArgs: unknown[]) => void;
          const entry: TrackedSub = {
            callback: userCb,
            droppedEvents: [],
            active: true,
          };
          activeSubs.add(entry);
          scheduleReconcile();

          const forwardArgs = [...args];
          forwardArgs[cbIdx] = (event?: unknown) => {
            if (!entry.active) return;
            const roll = rand();
            if (roll < 0.35) {
              stats.dropped += 1;
              entry.droppedEvents.push(event);
              return;
            }
            const deliver = () => {
              if (!entry.active) return;
              if (event === undefined) userCb();
              else userCb(event);
            };
            if (roll < 0.7) {
              stats.delayed += 1;
              const delayMs = 10 + Math.floor(rand() * 120);
              clock.setTimeout(deliver, delayMs);
            } else {
              deliver();
            }
            if (rand() < 0.4) {
              stats.duplicated += 1;
              const dupDelayMs = 5 + Math.floor(rand() * 80);
              clock.setTimeout(deliver, dupDelayMs);
            }
          };

          const realUnsub = (await method.apply(target, forwardArgs)) as () => Promise<void>;
          return async () => {
            entry.active = false;
            activeSubs.delete(entry);
            if (activeSubs.size === 0) {
              reconcileTimer?.cancel();
              reconcileTimer = null;
            }
            await realUnsub();
          };
        };
      }

      return method.bind(target);
    },
  }) as typeof backend;

  const driver = new Proxy(baseDriver, {
    get(target, property, receiver) {
      if (property === STORAGE_BACKEND_SYMBOL) return wrappedBackend;
      if (property === "close") {
        return async () => {
          closed = true;
          reconcileTimer?.cancel();
          reconcileTimer = null;
          activeSubs.clear();
          await target.close();
        };
      }
      return Reflect.get(target, property, receiver);
    },
  });

  return { driver, stats };
}

/**
 * Fault-injecting wrapper that throws transient errors the first `failuresPerMethod`
 * times each targeted backend method is invoked.
 */
function createTransientFaultDriver(
  baseDriver: MemoryStorageDriver,
  failCountsByMethod: Record<string, number>,
): {
  readonly driver: MemoryStorageDriver;
  readonly injectedByMethod: Record<string, number>;
} {
  const backend = getStorageBackend(baseDriver);
  const remaining = new Map<string, number>(Object.entries(failCountsByMethod));
  const injectedByMethod: Record<string, number> = {};

  const wrappedBackend = new Proxy(backend, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      const name = String(property);
      const method = value as (...args: unknown[]) => unknown;
      if (!remaining.has(name)) return method.bind(target);

      return async (...args: unknown[]) => {
        const left = remaining.get(name) ?? 0;
        if (left > 0) {
          remaining.set(name, left - 1);
          injectedByMethod[name] = (injectedByMethod[name] ?? 0) + 1;
          throw new Error(`Injected transient storage error in ${name}`);
        }
        return method.apply(target, args);
      };
    },
  }) as typeof backend;

  const driver = new Proxy(baseDriver, {
    get(target, property, receiver) {
      if (property === STORAGE_BACKEND_SYMBOL) return wrappedBackend;
      return Reflect.get(target, property, receiver);
    },
  });

  return { driver, injectedByMethod };
}

describe("Adversarial StorageBackend wrapper tests", () => {
  it("1. Pure polling-only driver (zero push events) runs workflows, watches, channels, requests, queues, topics, schedules, and sigterm", async () => {
    const clock = new VirtualClock(START_TIME);
    const baseDriver = createMemoryDriver({ clock });
    const { driver, stats } = createPollingOnlyDriver(baseDriver, clock, 200);

    const queueHandled: string[] = [];
    const topicRecords: number[] = [];
    const ticks: string[] = [];
    let undoRan = false;

    const workStep = defineStep({
      name: "adv1-step",
      args: z.object({ v: z.number() }),
      result: z.number(),
      async execute({ args }) {
        return args.v + 1;
      },
      compensation: {
        result: z.void(),
        async undo() {
          undoRan = true;
        },
      },
    });

    const gateReq = defineRequest({
      name: "adv1-gate",
      payload: z.object({ tag: z.string() }),
      response: z.object({ ok: z.boolean() }),
    });

    const jobsQ = defineQueue({
      name: "adv1-jobs",
      message: z.object({ id: z.string() }),
      defaultTtl: 60,
    });

    const evTopic = defineTopic({
      name: "adv1-topic",
      record: z.object({ seq: z.number() }),
      metadata: z.undefined(),
      retention: 3600,
    });

    const tickWf = defineWorkflow({
      name: "adv1-tick",
      args: z.object({ slot: z.string() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ slot: z.string() }),
        deriveIdentity: ({ args }) => ({ slot: args.slot }),
        deriveIdempotencyKey: ({ slot }) => `adv1-tick:${slot}`,
      },
      async execute(ctx) {
        ticks.push(ctx.args.slot);
      },
    });

    const minSched = defineSchedule({
      name: "adv1-sched",
      workflow: tickWf,
      params: z.object({ name: z.string() }),
      metadata: z.undefined(),
      identity: {
        schema: z.object({ name: z.string() }),
        deriveIdentity: ({ params }) => ({ name: params.name }),
        deriveIdempotencyKey: ({ name }) => `adv1-sched:${name}`,
      },
      expression: "* * * * *",
      timezone: "UTC",
      start: ({ tick }) => ({
        args: { slot: tick.scheduledAt.toISOString() },
        metadata: undefined,
      }),
    });

    const mainWf = defineWorkflow({
      name: "adv1-main",
      args: z.object({ id: z.string(), waitForTerm: z.boolean().optional() }),
      metadata: z.undefined(),
      result: z.object({ n: z.number(), msg: z.string() }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `adv1-main:${id}`,
      },
      channels: { ch: z.object({ text: z.string() }) },
      events: { ready: true },
      steps: { workStep },
      requests: { gateReq },
      queues: { jobsQ },
      topics: { evTopic },
      schedules: { minSched },
      async execute(ctx) {
        const n = await ctx.steps.workStep({ v: 41 });
        ctx.events.ready.set();
        if (ctx.args.waitForTerm) {
          await ctx.sleep(600);
          return { n, msg: "never" };
        }
        const gate = await ctx.requests.gateReq({ tag: ctx.args.id });
        assert.equal(gate.ok, true);
        const msg = await ctx.channels.ch.receive();
        ctx.queues.jobsQ.enqueue({ id: ctx.args.id });
        ctx.topics.evTopic.publish({ seq: 1 }, { metadata: undefined });
        ctx.schedules.minSched.create({ name: "s1" }, { metadata: undefined });
        return { n, msg: msg.text };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { mainWf, tickWf },
      schedules: { minSched },
      topics: { evTopic },
      logger: SILENT_LOGGER,
      gcIntervalSeconds: null,
    });
    engine.requests["adv1-gate"].registerHandler(async () => ({ ok: true }));
    engine.queues["adv1-jobs"].registerHandler(async ({ message }) => {
      queueHandled.push(message.id);
    });
    engine.topics["adv1-topic"].registerConsumer("c1", async ({ record }) => {
      topicRecords.push(record.seq);
    });
    await engine.start();

    const client = createWorkflowClient({ mainWf, tickWf }, driver, {
      schedules: { minSched },
      topics: { evTopic },
    });

    // Execute workflow end-to-end while concurrently watching its event & sending channel message.
    const execPromise = client.workflows.mainWf.execute(
      { id: "run-poll" },
      { metadata: undefined },
    );
    const handle = client.workflows.mainWf.get({ id: "run-poll" });
    const eventWait = handle.events.ready.wait();

    await driveUntil(clock, async () => {
      const row = await handle.fetchRow({ fields: { status: true } });
      return row !== undefined;
    });
    await handle.channels.ch.send({ text: "polled-msg" });

    let execDone = false;
    void execPromise.then(() => {
      execDone = true;
    });

    await driveUntil(
      clock,
      () =>
        execDone &&
        queueHandled.includes("run-poll") &&
        topicRecords.includes(1) &&
        ticks.length >= 1,
      { maxSteps: 600, stepSeconds: 5, label: "Polling-only workload" },
    );

    const execResult = await execPromise;
    assert.equal(execResult.ok, true);
    assert.deepEqual(execResult.data, { n: 42, msg: "polled-msg" });
    assert.deepEqual(await eventWait, { ok: true, status: "set" });

    // Verify sigterm inbox delivery + compensation unwind works under polling-only driver.
    const { handle: termHandle } = await client.workflows.mainWf.start(
      { id: "run-term", waitForTerm: true },
      { metadata: undefined },
    );
    await driveUntil(clock, async () => {
      const ev = await termHandle.events.ready.isSet();
      return ev.ok;
    });
    await termHandle.sigterm();
    await driveUntil(clock, async () => {
      const row = await termHandle.fetchRow({ fields: { status: true } });
      return row?.status === "terminated";
    });
    assert.equal(undoRan, true);
    assert.ok(stats.polls > 0, "Expected polling ticks to drive progress");

    await engine.shutdown();
    await driver.close();
  });

  it("2. Chaotic event delivery (drops, duplicates, delays, reordering) still converges every workflow, request, queue, and topic cleanly", async () => {
    const clock = new VirtualClock(START_TIME);
    const baseDriver = createMemoryDriver({ clock });
    const { driver, stats } = createChaoticEventDriver(baseDriver, clock, 1337);

    const queueSeen = new Map<string, number>();
    const topicSeen: number[] = [];

    const qDef = defineQueue({
      name: "adv2-q",
      message: z.object({ id: z.string() }),
      defaultTtl: 120,
    });
    const tDef = defineTopic({
      name: "adv2-t",
      record: z.object({ n: z.number() }),
      metadata: z.undefined(),
      retention: 3600,
    });
    const rDef = defineRequest({
      name: "adv2-r",
      payload: z.object({ n: z.number() }),
      response: z.object({ doubled: z.number() }),
    });
    const sDef = defineStep({
      name: "adv2-s",
      args: z.object({ n: z.number() }),
      result: z.number(),
      async execute({ args }) {
        return args.n + 100;
      },
    });
    const wfDef = defineWorkflow({
      name: "adv2-wf",
      args: z.object({ n: z.number() }),
      metadata: z.undefined(),
      result: z.number(),
      identity: {
        schema: z.object({ n: z.number() }),
        deriveIdentity: ({ args }) => ({ n: args.n }),
        deriveIdempotencyKey: ({ n }) => `adv2:${n}`,
      },
      channels: { go: z.object({ bonus: z.number() }) },
      steps: { sDef },
      requests: { rDef },
      queues: { qDef },
      topics: { tDef },
      evictAfterSeconds: 0.2,
      async execute(ctx) {
        const s = await ctx.steps.sDef({ n: ctx.args.n });
        const r = await ctx.requests.rDef({ n: s });
        const ch = await ctx.channels.go.receive();
        ctx.queues.qDef.enqueue({ id: `m-${ctx.args.n}` });
        ctx.topics.tDef.publish({ n: ctx.args.n }, { metadata: undefined });
        return r.doubled + ch.bonus;
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { wfDef },
      topics: { tDef },
      logger: SILENT_LOGGER,
      gcIntervalSeconds: null,
    });
    engine.requests["adv2-r"].registerHandler(async ({ payload }) => ({
      doubled: payload.n * 2,
    }));
    engine.queues["adv2-q"].registerHandler(async ({ message }) => {
      queueSeen.set(message.id, (queueSeen.get(message.id) ?? 0) + 1);
    });
    engine.topics["adv2-t"].registerConsumer("c1", async ({ record }) => {
      topicSeen.push(record.n);
    });
    await engine.start();

    const COUNT = 8;
    const handles = [];
    for (let i = 1; i <= COUNT; i++) {
      const { handle } = await engine.workflows.wfDef.start(
        { n: i },
        { metadata: undefined },
      );
      handles.push({ n: i, handle });
    }
    for (const { n, handle } of handles) {
      await handle.channels.go.send({ bonus: n });
    }

    await driveUntil(
      clock,
      async () => {
        if (queueSeen.size < COUNT || topicSeen.length < COUNT) return false;
        const done = await engine.workflows.wfDef.count((w) =>
          eq(w.status, "completed"),
        );
        return done === COUNT;
      },
      { maxSteps: 800, stepSeconds: 0.2, label: "Chaotic event delivery convergence" },
    );

    for (const { n, handle } of handles) {
      const row = await handle.fetchRow();
      assert.equal(row?.status, "completed");
      assert.equal(row?.result, (n + 100) * 2 + n);
      assert.equal(queueSeen.get(`m-${n}`), 1);
    }
    assert.deepEqual(
      [...topicSeen].sort((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 7, 8],
    );
    // Also send a late workflow after initial work settles so its dropped event must be reconciled.
    const { handle: lateHandle } = await engine.workflows.wfDef.start(
      { n: 9 },
      { metadata: undefined },
    );
    await clock.advance(0.15);
    await lateHandle.channels.go.send({ bonus: 9 });
    await driveUntil(
      clock,
      async () => {
        const row = await lateHandle.fetchRow({ fields: { status: true } });
        return (
          row?.status === "completed" &&
          queueSeen.get("m-9") === 1 &&
          topicSeen.includes(9) &&
          stats.reconciled > 0
        );
      },
      { maxSteps: 400, stepSeconds: 0.1, label: "Late workflow reconciliation" },
    );
    assert.ok(stats.dropped > 0, "Expected chaotic driver to drop events");
    assert.ok(stats.duplicated > 0, "Expected chaotic driver to duplicate events");
    assert.ok(stats.delayed > 0, "Expected chaotic driver to delay events");
    assert.ok(stats.reconciled > 0, "Expected chaotic driver to reconcile dropped events");

    await engine.shutdown();
    await driver.close();
  });

  it("3. Transient storage errors on every worker hot path recover cleanly via backoff without wedging or losing work", async () => {
    const clock = new VirtualClock(START_TIME);
    const baseDriver = createMemoryDriver({ clock });
    const faultPlan: Record<string, number> = {
      claimEligibleWorkflows: 2,
      nextDueAt: 2,
      applyWorkflowInbox: 2,
      claimEligibleRequests: 2,
      applyRequestInbox: 2,
      claimEligibleQueueMessages: 2,
      fetchNextTopicRecords: 2,
      commitTopicConsumerCursor: 2,
      claimDueSchedules: 2,
    };
    const { driver, injectedByMethod } = createTransientFaultDriver(
      baseDriver,
      faultPlan,
    );

    const queueDone: string[] = [];
    const topicDone: number[] = [];
    const tickDone: string[] = [];

    const qDef = defineQueue({
      name: "adv3-q",
      message: z.object({ id: z.string() }),
      defaultTtl: 120,
    });
    const tDef = defineTopic({
      name: "adv3-t",
      record: z.object({ seq: z.number() }),
      metadata: z.undefined(),
      retention: 3600,
    });
    const rDef = defineRequest({
      name: "adv3-r",
      payload: z.object({ id: z.string() }),
      response: z.object({ ok: z.boolean() }),
    });
    const tickWf = defineWorkflow({
      name: "adv3-tick",
      args: z.object({ slot: z.string() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ slot: z.string() }),
        deriveIdentity: ({ args }) => ({ slot: args.slot }),
        deriveIdempotencyKey: ({ slot }) => `adv3-tick:${slot}`,
      },
      async execute(ctx) {
        tickDone.push(ctx.args.slot);
      },
    });
    const schedDef = defineSchedule({
      name: "adv3-sched",
      workflow: tickWf,
      params: z.object({ name: z.string() }),
      metadata: z.undefined(),
      identity: {
        schema: z.object({ name: z.string() }),
        deriveIdentity: ({ params }) => ({ name: params.name }),
        deriveIdempotencyKey: ({ name }) => `adv3-sched:${name}`,
      },
      expression: "* * * * *",
      timezone: "UTC",
      start: ({ tick }) => ({
        args: { slot: tick.scheduledAt.toISOString() },
        metadata: undefined,
      }),
    });
    const mainWf = defineWorkflow({
      name: "adv3-main",
      args: z.object({ id: z.string(), mode: z.enum(["normal", "term", "req_cancel"]) }),
      metadata: z.undefined(),
      result: z.string(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `adv3-main:${id}`,
      },
      requests: { rDef },
      queues: { qDef },
      topics: { tDef },
      schedules: { schedDef },
      async execute(ctx) {
        if (ctx.args.mode === "term") {
          await ctx.sleep(600);
          return "never";
        }
        if (ctx.args.mode === "req_cancel") {
          const res = await ctx.requests.rDef(
            { id: ctx.args.id },
            { timeout: 5 },
          );
          return res.ok ? "resolved" : "timed_out";
        }
        const r = await ctx.requests.rDef({ id: ctx.args.id });
        assert.equal(r.ok, true);
        ctx.queues.qDef.enqueue({ id: ctx.args.id });
        ctx.topics.tDef.publish({ seq: 1 }, { metadata: undefined });
        ctx.schedules.schedDef.create({ name: "s1" }, { metadata: undefined });
        return "done";
      },
    });

    let blockReqRelease!: () => void;
    const blockReqStarted = new Promise<void>((resolve) => {
      blockReqRelease = resolve;
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { mainWf, tickWf },
      schedules: { schedDef },
      topics: { tDef },
      logger: SILENT_LOGGER,
      gcIntervalSeconds: null,
    });
    engine.requests["adv3-r"].registerHandler(async ({ payload, signal }) => {
      if (payload.id === "req-escalate") {
        blockReqRelease();
        await new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      }
      return { ok: true };
    });
    engine.queues["adv3-q"].registerHandler(async ({ message }) => {
      queueDone.push(message.id);
    });
    engine.topics["adv3-t"].registerConsumer("c1", async ({ record }) => {
      topicDone.push(record.seq);
    });
    await engine.start();

    const { handle: normalH } = await engine.workflows.mainWf.start(
      { id: "normal-1", mode: "normal" },
      { metadata: undefined },
    );
    const { handle: termH } = await engine.workflows.mainWf.start(
      { id: "term-1", mode: "term" },
      { metadata: undefined },
    );
    const { handle: escH } = await engine.workflows.mainWf.start(
      { id: "req-escalate", mode: "req_cancel" },
      { metadata: undefined },
    );

    // Wait until `term-1` is actively running, then signal it to trigger `applyWorkflowInbox`.
    await driveUntil(clock, async () => {
      const row = await termH.fetchRow({ fields: { status: true } });
      return row?.status === "running";
    });
    const termPromise = termH.sigterm();

    // Wait until `req-escalate` handler is actively running, then escalate to trigger `applyRequestInbox`.
    let reqStarted = false;
    void blockReqStarted.then(() => {
      reqStarted = true;
    });
    await driveUntil(clock, () => reqStarted, {
      maxSteps: 300,
      stepSeconds: 0.5,
      label: "Waiting for req-escalate handler",
    });
    const [escReqHandle] = await engine.requests["adv3-r"].find((r) =>
      eq(r.payload.id, "req-escalate"),
    );
    assert.ok(escReqHandle);
    let escalated = false;
    const escPromise = escReqHandle
      .escalateToManual({ message: "needs operator" })
      .then(() => {
        escalated = true;
      });
    await driveUntil(clock, () => escalated, {
      maxSteps: 300,
      stepSeconds: 0.5,
      label: "Recovering req-escalate inbox apply",
    });
    await escPromise;
    await escReqHandle.resolve({ ok: true });

    let termDone = false;
    void termPromise.then(() => {
      termDone = true;
    });

    await driveUntil(
      clock,
      async () => {
        const normalRow = await normalH.fetchRow({ fields: { status: true } });
        const termRow = await termH.fetchRow({ fields: { status: true } });
        const escRow = await escH.fetchRow({ fields: { status: true } });
        return (
          termDone &&
          normalRow?.status === "completed" &&
          termRow?.status === "terminated" &&
          escRow?.status === "completed" &&
          queueDone.includes("normal-1") &&
          topicDone.includes(1) &&
          tickDone.length >= 1
        );
      },
      { maxSteps: 600, stepSeconds: 5, label: "All workers recovering from transient faults" },
    );

    // Verify every targeted hot-path method actually experienced transient failures and recovered.
    for (const methodName of [
      "claimEligibleWorkflows",
      "nextDueAt",
      "applyWorkflowInbox",
      "claimEligibleRequests",
      "applyRequestInbox",
      "claimEligibleQueueMessages",
      "fetchNextTopicRecords",
      "commitTopicConsumerCursor",
      "claimDueSchedules",
    ]) {
      assert.ok(
        (injectedByMethod[methodName] ?? 0) >= 1,
        `Expected transient fault to be injected in ${methodName}`,
      );
    }

    await engine.shutdown();
    await driver.close();
  });

  it("4. Large storage-clock skew in nextDueAt() still wakes sleeps at the exact relative delay without spinning", async () => {
    for (const skewMs of [60_000, -60_000]) {
      const clock = new VirtualClock(START_TIME);
      const baseDriver = createMemoryDriver({ clock });
      const baseBackend = getStorageBackend(baseDriver);
      let nextDueCalls = 0;

      const skewedBackend = new Proxy(baseBackend, {
        get(target, property, receiver) {
          const value: unknown = Reflect.get(target, property, receiver);
          if (property !== "nextDueAt" || typeof value !== "function") {
            return typeof value === "function" ? value.bind(target) : value;
          }
          const orig = value as typeof baseBackend.nextDueAt;
          return async (dueTarget: Parameters<typeof baseBackend.nextDueAt>[0]) => {
            nextDueCalls += 1;
            const res = await orig.call(target, dueTarget);
            return {
              dueAt: res.dueAt ? new Date(res.dueAt.getTime() + skewMs) : null,
              now: new Date(res.now.getTime() + skewMs),
            };
          };
        },
      }) as typeof baseBackend;

      const driver = new Proxy(baseDriver, {
        get(target, property, receiver) {
          if (property === STORAGE_BACKEND_SYMBOL) return skewedBackend;
          return Reflect.get(target, property, receiver);
        },
      });

      const sleeper = defineWorkflow({
        name: "adv4-sleeper",
        args: z.object({ id: z.string() }),
        metadata: z.undefined(),
        result: z.string(),
        identity: {
          schema: z.object({ id: z.string() }),
          deriveIdentity: ({ args }) => ({ id: args.id }),
          deriveIdempotencyKey: ({ id }) => `adv4:${id}`,
        },
        evictAfterSeconds: 1,
        async execute(ctx) {
          await ctx.sleep(30);
          return "awake";
        },
      });

      const engine = new WorkflowEngine({
        driver,
        workflows: { sleeper },
        logger: SILENT_LOGGER,
        gcIntervalSeconds: null,
      });
      await engine.start();

      const { handle } = await engine.workflows.sleeper.start(
        { id: `s-${skewMs}` },
        { metadata: undefined },
      );

      // Advance 25s: workflow should still be parked, and engine should NOT spin-poll.
      await clock.advance(25);
      const before = await handle.fetchRow({ fields: { status: true } });
      assert.equal(before?.status, "running");
      const callsWhileSleeping = nextDueCalls;
      assert.ok(
        callsWhileSleeping <= 10,
        `Engine spin-polled (${callsWhileSleeping} nextDueAt calls) under ${skewMs}ms clock skew`,
      );

      // Advance past 30s: workflow wakes right on schedule.
      await clock.advance(6);
      const after = await handle.fetchRow();
      assert.equal(after?.status, "completed");
      assert.equal(after?.result, "awake");

      await engine.shutdown();
      await driver.close();
    }
  });
});
