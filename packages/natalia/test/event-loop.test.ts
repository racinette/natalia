import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { WorkflowEngine, defineWorkflow } from "../src";
import { VirtualClock } from "../src/internal/clock";
import { compileDeclaredErrors } from "../src/internal/declared-errors";
import {
  createWakeSignal,
  dueTargetMonotonicMs,
  earliestDate,
  remainingDelayMs,
} from "../src/internal/event-loop";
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

  it("wakes at exact virtual-clock due timestamps and ignores fallbackMs under VirtualClock", async () => {
    const clock = new VirtualClock(1_000);
    const wake = createWakeSignal();
    const waiting = wake.waitSince(wake.version, {
      until: new Date(6_000),
      fallbackMs: 50,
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

    const wake = createWakeSignal();
    const waiting = wake.waitSince(wake.version, {
      delayMs: remainingDelayMs(targetMs, clock),
      fallbackMs: 50,
      clock,
    });
    assert.equal(clock.nextTimerAtMs(), 3_500);
    await clock.advanceTo(3_500);
    assert.equal(await waiting, "due");
    wake.close();
  });

  it("earliestDate returns the earliest non-null Date", () => {
    const a = new Date(2000);
    const b = new Date(1000);
    assert.equal(earliestDate([null, a, b, null]), b);
    assert.equal(earliestDate([null, null]), null);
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
    const driver = createMemoryDriver({ clock });
    const wf = defineWorkflow({
      name: "gc-virtual-clock",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.object({ ok: z.boolean() }),
      retention: 30,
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
