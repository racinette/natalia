import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { SYSTEM_CLOCK, VirtualClock } from "../src/internal/clock";
import { compileDeclaredErrors } from "../src/internal/declared-errors";
import {
  createEventMailbox,
  createWakeSignal,
  dueTargetMonotonicMs,
  earliestDate,
  remainingDelayMs,
} from "../src/internal/event-loop";
import { QueueHandlerDeclaredError } from "../src/types/results";

describe("EventMailbox", () => {
  it("buffers pushed events and delivers them in FIFO order on wait()", async () => {
    const mailbox = createEventMailbox<string>();
    mailbox.push("a");
    mailbox.push("b");
    assert.deepEqual(await mailbox.wait({ clock: SYSTEM_CLOCK }), {
      kind: "events",
      events: ["a", "b"],
    });
    assert.deepEqual(mailbox.drainNow(), []);
    mailbox.close();
  });

  it("wakes a pending wait() when an event is pushed or when closed", async () => {
    const mailbox = createEventMailbox<number>();
    const pendingEvent = mailbox.wait({ clock: SYSTEM_CLOCK });
    mailbox.push(42);
    assert.deepEqual(await pendingEvent, { kind: "events", events: [42] });

    const pendingClose = mailbox.wait({ clock: SYSTEM_CLOCK });
    mailbox.close();
    assert.deepEqual(await pendingClose, { kind: "closed" });
    mailbox.push(99);
    assert.deepEqual(await mailbox.wait({ clock: SYSTEM_CLOCK }), {
      kind: "closed",
    });
  });

  it("wakes at exact virtual-clock due timestamps and ignores fallbackMs under VirtualClock", async () => {
    const clock = new VirtualClock(1_000);
    const mailbox = createEventMailbox<string>();
    const waiting = mailbox.wait({
      until: new Date(6_000),
      fallbackMs: 50,
      clock,
    });
    assert.equal(clock.nextTimerAtMs(), 6_000);
    await clock.advanceTo(6_000);
    assert.deepEqual(await waiting, { kind: "due" });
    mailbox.close();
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

    const mailbox = createEventMailbox<string>();
    const waiting = mailbox.wait({
      delayMs: remainingDelayMs(targetMs, clock),
      fallbackMs: 50,
      clock,
    });
    assert.equal(clock.nextTimerAtMs(), 3_500);
    await clock.advanceTo(3_500);
    assert.deepEqual(await waiting, { kind: "due" });
    mailbox.close();
  });

  it("earliestDate returns the earliest non-null Date", () => {
    const a = new Date(2000);
    const b = new Date(1000);
    assert.equal(earliestDate([null, a, b, null]), b);
    assert.equal(earliestDate([null, null]), null);
  });
});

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
