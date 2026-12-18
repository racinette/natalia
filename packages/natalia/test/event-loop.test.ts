import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "../src";
import { VirtualClock } from "../src/internal/clock";
import { compileDeclaredErrors } from "../src/internal/declared-errors";
import { EngineShutdownError } from "../src/internal/errors";
import {
  createWakeSignal,
  dueTargetMonotonicMs,
  earliestDate,
  earliestNumber,
  nextTransientErrorDelayMs,
  remainingDelayMs,
  TRANSIENT_ERROR_MAX_DELAY_MS,
  TRANSIENT_ERROR_MIN_DELAY_MS,
} from "../src/internal/event-loop";
import {
  STORAGE_BACKEND_SYMBOL,
  getStorageBackend,
  type EngineWakeupEvent,
} from "../src/internal/storage-backend";
import { createMemoryDriver } from "../src/testing";
import { QueueHandlerDeclaredError } from "../src/types/results";

describe("WakeSignal", () => {
  it("resolves immediately if notified after checkpoint and blocks only when version is unchanged", async () => {
    const clock = new VirtualClock(1_000);
    const wake = createWakeSignal();

    const beforeCheck = wake.version;
    wake.notify(); // arrived while an async check was in flight
    assert.equal(
      await wake.waitSince(beforeCheck, { delayMs: 5_000, clock }),
      "notified",
    );

    // Next pass captures the updated version and sleeps until notified or due.
    const nextCheck = wake.version;
    const pending = wake.waitSince(nextCheck, { delayMs: 5_000, clock });
    assert.equal(clock.nextTimerAtMs(), 6_000);
    wake.notify();
    assert.equal(await pending, "notified");
    assert.equal(clock.pendingTimerCount(), 0);
  });

  it("wakes at exact virtual-clock due timestamps", async () => {
    const clock = new VirtualClock(1_000);
    const wake = createWakeSignal();
    const waiting = wake.waitSince(wake.version, {
      until: new Date(6_000),
      clock,
    });
    assert.equal(clock.nextTimerAtMs(), 6_000);
    await clock.advanceTo(6_000);
    assert.equal(await waiting, "due");
    wake.close();
  });

  it("computes skew-free relative due delays from NextDueResult snapshots", async () => {
    const clock = new VirtualClock(1_000);
    // Remote storage clock is 60s ahead of local clock, with a due time 2.5s after remote now.
    const targetMs = dueTargetMonotonicMs(
      [
        { dueAt: null, now: new Date(61_000) },
        { dueAt: new Date(63_500), now: new Date(61_000) },
      ],
      clock.monotonicNow(),
    );
    assert.equal(targetMs, 3_500);
    assert.equal(remainingDelayMs(targetMs, clock), 2_500);

    // Earlier due time comes first, later comes second: must pick the earliest.
    const earlierTarget = dueTargetMonotonicMs(
      [
        { dueAt: new Date(62_000), now: new Date(61_000) },
        { dueAt: new Date(69_000), now: new Date(61_000) },
      ],
      clock.monotonicNow(),
    );
    assert.equal(earlierTarget, 2_000);
    assert.equal(remainingDelayMs(null, clock), null);

    // Real (non-virtual) clock clamps non-positive remaining delay to 1ms and rounds up.
    const fakeRealClock = {
      isVirtual: false,
      now: () => 1_000,
      date: () => new Date(1_000),
      monotonicNow: () => 5_000,
      ready: async () => undefined,
      setTimeout: () => ({ cancel() {}, unref() {} }),
    };
    assert.equal(remainingDelayMs(5_000, fakeRealClock), 1);
    assert.equal(remainingDelayMs(4_500, fakeRealClock), 1);
    assert.equal(remainingDelayMs(5_000.2, fakeRealClock), 1);
    assert.equal(remainingDelayMs(5_120.4, fakeRealClock), 121);
    assert.equal(remainingDelayMs(900, clock), 0);

    const wake = createWakeSignal();
    const waiting = wake.waitSince(wake.version, {
      delayMs: remainingDelayMs(targetMs, clock),
      clock,
    });
    assert.equal(clock.nextTimerAtMs(), 3_500);
    await clock.advanceTo(3_500);
    assert.equal(await waiting, "due");
    wake.close();
  });

  it("earliestDate, earliestNumber, and nextTransientErrorDelayMs handle boundaries and backoff", () => {
    const a = new Date(2000);
    const b = new Date(1000);
    assert.equal(earliestDate([null, a, b, null]), b);
    assert.equal(earliestDate([b, a]), b);
    assert.equal(earliestDate([null, null]), null);

    assert.equal(earliestNumber([null, 500, 100, 300, null]), 100);
    assert.equal(earliestNumber([100, 500]), 100);
    assert.equal(earliestNumber([null, null]), null);

    assert.equal(nextTransientErrorDelayMs(0), TRANSIENT_ERROR_MIN_DELAY_MS);
    assert.equal(nextTransientErrorDelayMs(-5), TRANSIENT_ERROR_MIN_DELAY_MS);
    assert.equal(
      nextTransientErrorDelayMs(TRANSIENT_ERROR_MIN_DELAY_MS),
      TRANSIENT_ERROR_MIN_DELAY_MS * 2,
    );
    assert.equal(
      nextTransientErrorDelayMs(TRANSIENT_ERROR_MAX_DELAY_MS),
      TRANSIENT_ERROR_MAX_DELAY_MS,
    );
  });

  it("clamps far-future delays to MAX_TIMER_DELAY_MS and respects unref option", async () => {
    let lastDelay = -1;
    let unrefCalls = 0;
    const spyClock = {
      isVirtual: false,
      now: () => 0,
      date: () => new Date(0),
      monotonicNow: () => 0,
      ready: async () => undefined,
      setTimeout(_cb: () => void, delayMs: number) {
        lastDelay = delayMs;
        return {
          cancel() {},
          unref() {
            unrefCalls += 1;
          },
        };
      },
    };
    const wake = createWakeSignal();
    const p1 = wake.waitSince(wake.version, {
      delayMs: 10_000_000_000,
      clock: spyClock,
    });
    assert.equal(lastDelay, 2 ** 31 - 1);
    assert.equal(unrefCalls, 1);
    wake.notify();
    assert.equal(await p1, "notified");

    const p2 = wake.waitSince(wake.version, {
      delayMs: 1_000,
      clock: spyClock,
      unref: false,
    });
    assert.equal(unrefCalls, 1);
    wake.close();
    assert.equal(await p2, "closed");
  });

  it("wakes on AbortSignal, timer due, and close", async () => {
    const clock = new VirtualClock(1_000);
    const wake = createWakeSignal();

    const ac = new AbortController();
    const abortedWait = wake.waitSince(wake.version, {
      delayMs: 5_000,
      clock,
      signal: ac.signal,
    });
    ac.abort();
    assert.equal(await abortedWait, "aborted");
    assert.equal(
      await wake.waitSince(wake.version, { clock, signal: ac.signal }),
      "aborted",
    );

    const dueWait = wake.waitSince(wake.version, { delayMs: 2_000, clock });
    await clock.advanceTo(3_000);
    assert.equal(await dueWait, "due");

    const closeWait = wake.waitSince(wake.version, { clock });
    wake.close();
    assert.equal(await closeWait, "closed");
    assert.equal(await wake.waitSince(0, { clock }), "closed");
  });

  it("schedules automatic engine GC on the backend clock (VirtualClock)", async () => {
    const clock = new VirtualClock(10_000);
    const driver = createMemoryDriver({ clock, retention: { workflows: 30 } });
    const wf = defineWorkflow({
      name: "gc-virtual-clock",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.object({ ok: z.boolean() }),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => id,
      },
      async execute() {
        return { ok: true };
      },
    });
    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      gcIntervalSeconds: 60,
    });
    await engine.start();
    try {
      const res = await engine.workflows.wf.execute(
        { id: "k1" },
        { metadata: undefined },
      );
      assert.equal(res.ok, true);
      assert.ok(await engine.workflows.wf.get({ id: "k1" }).fetchRow());

      // Advance past retention (30s) and GC interval (60s): procedural GC sweeps the archived row.
      await clock.advance(60);
      for (let i = 0; i < 20; i++) {
        if (!(await engine.workflows.wf.get({ id: "k1" }).fetchRow())) break;
        await new Promise((r) => setImmediate(r));
      }
      assert.equal(
        await engine.workflows.wf.get({ id: "k1" }).fetchRow(),
        undefined,
      );
    } finally {
      await engine.shutdown();
      await driver.close();
    }
  });
});

describe("compileDeclaredErrors", () => {
  it("builds factories and classifies declared vs undeclared errors without prototype leaks", () => {
    const registry = compileDeclaredErrors("demo", {
      Marker: true,
      WithDetails: z.object({ count: z.number() }),
    });

    assert.equal(registry.has("Marker"), true);
    assert.equal(registry.has("WithDetails"), true);
    assert.equal(registry.has("toString"), false);
    assert.equal(registry.has("__proto__"), false);

    const factories = registry.buildFactories(
      (code, message, details, opts) =>
        new QueueHandlerDeclaredError(
          code,
          message,
          details,
          Boolean((opts as { deadLetter?: boolean } | undefined)?.deadLetter),
        ),
    );

    const markerErr = factories.Marker!("oops", { deadLetter: true });
    const detailErr = factories.WithDetails!("bad", { count: 3 });

    const c1 = registry.classifyAttemptFailure(
      markerErr,
      (e): e is QueueHandlerDeclaredError =>
        e instanceof QueueHandlerDeclaredError,
    );
    assert.equal(c1.declared, markerErr);
    assert.equal(c1.code, "Marker");
    assert.equal(c1.errorType, null);
    assert.equal(c1.details, undefined);

    const c2 = registry.classifyAttemptFailure(
      detailErr,
      (e): e is QueueHandlerDeclaredError =>
        e instanceof QueueHandlerDeclaredError,
    );
    assert.equal(c2.declared, detailErr);
    assert.equal(c2.code, "WithDetails");
    assert.deepEqual(c2.details, {
      ok: true,
      status: "serialized",
      result: { count: 3 },
    });

    // A forged QueueHandlerDeclaredError with a prototype property name is treated as undeclared.
    const forged = new QueueHandlerDeclaredError("toString", "nope", undefined, false);
    const c3 = registry.classifyAttemptFailure(
      forged,
      (e): e is QueueHandlerDeclaredError =>
        e instanceof QueueHandlerDeclaredError,
    );
    assert.equal(c3.declared, null);
    assert.equal(c3.code, null);
    assert.deepEqual(c3.details, { status: "unspecified" });
  });
});

describe("WorkflowEngine lifecycle, concurrency cap & inbox ordering", () => {
  it("enforces maxConcurrentExecutions, idempotent start/shutdown, shutdown({ signal }), and idle quietness", async () => {
    const clock = new VirtualClock(10_000);
    const baseDriver = createMemoryDriver({ clock });
    const baseBackend = getStorageBackend(baseDriver);
    let claimCalls = 0;

    const spyBackend = new Proxy(baseBackend, {
      get(target, prop, receiver) {
        const val: unknown = Reflect.get(target, prop, receiver);
        if (prop === "claimEligibleWorkflows" && typeof val === "function") {
          return async (...args: unknown[]) => {
            claimCalls += 1;
            return (val as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          };
        }
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as typeof baseBackend;
    const driver = new Proxy(baseDriver, {
      get(target, prop, receiver) {
        if (prop === STORAGE_BACKEND_SYMBOL) return spyBackend;
        return Reflect.get(target, prop, receiver);
      },
    });

    let activeNow = 0;
    let maxObservedActive = 0;
    const gates: (() => void)[] = [];

    const gateStep = defineStep({
      name: "eng-cap-step",
      args: z.object({ id: z.string() }),
      result: z.string(),
      async execute({ args, signal }) {
        activeNow += 1;
        maxObservedActive = Math.max(maxObservedActive, activeNow);
        try {
          await new Promise<void>((resolve, reject) => {
            const onAbort = () => reject(new Error("aborted"));
            if (signal.aborted) {
              onAbort();
              return;
            }
            signal.addEventListener("abort", onAbort, { once: true });
            gates.push(() => {
              signal.removeEventListener("abort", onAbort);
              resolve();
            });
          });
          return args.id;
        } finally {
          activeNow -= 1;
        }
      },
    });

    const wf = defineWorkflow({
      name: "eng-cap-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.string(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `cap:${id}`,
      },
      steps: { gateStep },
      async execute(ctx) {
        return ctx.steps.gateStep({ id: ctx.args.id });
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      maxConcurrentExecutions: 2,
      gcIntervalSeconds: null,
    });
    await engine.start();
    // Second start() is a no-op.
    await engine.start();

    // Idle engine should not spin-poll when advancing virtual time after its startup pass.
    await clock.flushMicrotasks(20);
    const claimsBeforeIdle = claimCalls;
    await clock.advance(60);
    assert.equal(claimCalls, claimsBeforeIdle);

    // Start 4 concurrent workflows with maxConcurrentExecutions = 2.
    const handles = [];
    for (let i = 1; i <= 4; i++) {
      const { handle } = await engine.workflows.wf.start(
        { id: `w${i}` },
        { metadata: undefined },
      );
      handles.push(handle);
    }
    await clock.flushMicrotasks(30);
    assert.equal(maxObservedActive, 2);
    assert.equal(gates.length, 2);

    // Release in waves and confirm concurrency never exceeds 2.
    while (gates.length > 0) {
      gates.shift()!();
      await clock.flushMicrotasks(30);
      assert.ok(maxObservedActive <= 2);
    }
    for (const h of handles) {
      const row = await h.fetchRow();
      assert.equal(row?.status, "completed");
    }

    // shutdown() is idempotent and start() afterwards throws EngineShutdownError.
    await engine.shutdown();
    await engine.shutdown();
    await assert.rejects(() => engine.start(), EngineShutdownError);
    await driver.close();
  });

  it("shutdown({ signal }) returns early when aborted and handles pre-run inbox events", async () => {
    const clock = new VirtualClock(10_000);
    const baseDriver = createMemoryDriver({ clock });
    const baseBackend = getStorageBackend(baseDriver);
    const wakeupCbs: ((ev: EngineWakeupEvent) => void)[] = [];
    const applyInboxIds: string[] = [];

    const hookBackend = new Proxy(baseBackend, {
      get(target, prop, receiver) {
        const val: unknown = Reflect.get(target, prop, receiver);
        if (prop === "subscribeEngineWakeup" && typeof val === "function") {
          return async (cb: (ev: EngineWakeupEvent) => void) => {
            wakeupCbs.push(cb);
            return (val as typeof baseBackend.subscribeEngineWakeup).call(target, cb);
          };
        }
        if (prop === "applyWorkflowInbox" && typeof val === "function") {
          return async (defName: string, wfId: string, epoch: number) => {
            applyInboxIds.push(wfId);
            return (val as typeof baseBackend.applyWorkflowInbox).call(
              target,
              defName,
              wfId,
              epoch,
            );
          };
        }
        return typeof val === "function" ? val.bind(target) : val;
      },
    }) as typeof baseBackend;

    const driver = new Proxy(baseDriver, {
      get(target, prop, receiver) {
        if (prop === STORAGE_BACKEND_SYMBOL) return hookBackend;
        return Reflect.get(target, prop, receiver);
      },
    });

    let releaseUnabortable!: () => void;
    const unabortable = defineStep({
      name: "eng-stuck-step",
      args: z.undefined(),
      result: z.void(),
      async execute() {
        await new Promise<void>((resolve) => {
          releaseUnabortable = resolve;
        });
      },
    });
    const wf = defineWorkflow({
      name: "eng-inbox-wf",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.void(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `inbox:${id}`,
      },
      steps: { unabortable },
      async execute(ctx) {
        await ctx.steps.unabortable(undefined);
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      gcIntervalSeconds: null,
    });
    await engine.start();
    const emitWakeup = wakeupCbs[0];
    assert.ok(emitWakeup);

    // Emit an inbox event for a workflow BEFORE it is claimed (`inboxBeforeRun`), plus a stale one.
    emitWakeup({ kind: "inbox", workflowId: "stale-never-claimed" });
    await clock.advance(35); // past INBOX_BEFORE_RUN_TTL_MS (30s)

    const { handle } = await engine.workflows.wf.start(
      { id: "pre-inbox" },
      { metadata: undefined },
    );
    const row = await handle.fetchRow({ fields: { id: true } });
    assert.ok(row?.id);
    emitWakeup({ kind: "inbox", workflowId: row.id });
    await clock.flushMicrotasks(30);
    assert.ok(applyInboxIds.includes(row.id));

    // shutdown({ signal }) returns promptly when signal aborts even if a step ignores abort.
    const ac = new AbortController();
    const shutdownPromise = engine.shutdown({ signal: ac.signal });
    ac.abort();
    await shutdownPromise;
    releaseUnabortable();
    await clock.flushMicrotasks(20);
    await driver.close();
  });
});
