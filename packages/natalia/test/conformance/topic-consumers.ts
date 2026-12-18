import assert from "node:assert/strict";
import { z } from "zod";
import { eq } from "../../src/search";
import { eventually, scenarios, type ConformanceTarget } from "./harness";
import {
  EVENTS,
  FAST_RETRY,
  SHORT_LIVED,
  cursorAt,
  pause,
  publish,
  statusIs,
  until,
  withEngine,
} from "./topic-fixtures";

export function topicConsumerScenarios(target: ConformanceTarget): void {
  scenarios(target, "Topic consumers", (scenario) => {
    scenario("retries a record whose handler asks for a retry, then moves on", async (driver) => {
      await withEngine(driver, async (engine) => {
        const calls: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "retrier",
          async (ctx) => {
            calls.push(ctx.record.seq);
            if (calls.length === 1) {
              throw ctx.errors.Unavailable("try again", { action: "retry" });
            }
          },
          { retryPolicy: FAST_RETRY, errors: { Unavailable: true } },
        );
        await publish(engine, "retry", [1, 2]);
        await until(() => calls.length === 3);
        assert.deepEqual(calls, [1, 1, 2]);
        const consumer = engine.topics[EVENTS].consumers.get("retrier");
        assert.equal((await consumer.fetchRow())?.status, "active");
        // The failed attempt, the retry of record 1, and record 2, once its
        // success is recorded just after the handler returns.
        await eventually(async () =>
          (await consumer.attempts.count(({ status }) => eq(status, "succeeded"))) === 2
            ? true
            : undefined,
        );
        const attempts = await consumer.attempts.find({
          fields: { attemptNumber: true, status: true },
          sort: [{ path: "startedAt", direction: "asc" }],
        });
        assert.deepEqual(
          attempts.map((a) => a.row),
          [
            { attemptNumber: 1, status: "failed" },
            { attemptNumber: 2, status: "succeeded" },
            { attemptNumber: 1, status: "succeeded" },
          ],
        );
      });
    });

    scenario("retries an unhandled handler error", async (driver) => {
      await withEngine(driver, async (engine) => {
        const calls: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "flaky",
          async (ctx) => {
            calls.push(ctx.record.seq);
            if (calls.length < 3) throw new Error("boom");
          },
          { retryPolicy: FAST_RETRY },
        );
        await publish(engine, "unhandled", [1, 2]);
        await until(() => calls.length === 4);
        assert.deepEqual(calls, [1, 1, 1, 2]);
      });
    });

    scenario("skips a record whose handler asks to skip it", async (driver) => {
      await withEngine(driver, async (engine) => {
        const processed: number[] = [];
        let calls = 0;
        engine.topics[EVENTS].registerConsumer(
          "skipper",
          async (ctx) => {
            calls += 1;
            if (ctx.record.seq === 2) {
              throw ctx.errors.Malformed("bad record", { seq: 2 }, { action: "skip" });
            }
            processed.push(ctx.record.seq);
          },
          {
            retryPolicy: FAST_RETRY,
            errors: { Malformed: z.object({ seq: z.number() }) },
          },
        );
        await publish(engine, "skip", [1, 2, 3]);
        await until(() => processed.length === 2);
        assert.deepEqual(processed, [1, 3]);
        assert.equal(calls, 3);
        const consumer = engine.topics[EVENTS].consumers.get("skipper");
        assert.equal((await consumer.fetchRow())?.status, "active");
        const attempts = await consumer.attempts.find(
          ({ status }) => eq(status, "failed"),
          { fields: { attemptNumber: true, error: true } },
        );
        assert.deepEqual(
          attempts.map((a) => a.row),
          [
            {
              attemptNumber: 1,
              error: { type: "Malformed", message: "bad record", details: { seq: 2 } },
            },
          ],
        );
        // Every delivery is an attempt: records 1 and 3 succeeded. Success is
        // recorded just after the handler returns.
        await eventually(async () =>
          (await consumer.attempts.count(({ status }) => eq(status, "succeeded"))) === 2
            ? true
            : undefined,
        );
      });
    });

    scenario("halts the consumer when its handler asks to halt", async (driver) => {
      await withEngine(driver, async (engine) => {
        const calls: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "halter",
          async (ctx) => {
            calls.push(ctx.record.seq);
            if (ctx.record.seq === 2) {
              throw ctx.errors.Frozen("ledger frozen", { action: "halt" });
            }
          },
          { retryPolicy: FAST_RETRY, errors: { Frozen: true } },
        );
        await publish(engine, "halt", [1, 2, 3]);
        const consumer = engine.topics[EVENTS].consumers.get("halter");
        await statusIs(consumer, "halted");
        const row = await consumer.fetchRow();
        assert.equal(row?.lastError?.type, "Frozen");
        assert.equal(row?.lastError?.message, "ledger frozen");

        // A halted consumer receives nothing further.
        await pause(100);
        assert.deepEqual(calls, [1, 2]);
      });
    });

    scenario("halts by default once a record has exhausted its attempts", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.topics[EVENTS].registerConsumer(
          "exhausted",
          async () => {
            calls += 1;
            throw new RangeError("always failing");
          },
          { retryPolicy: FAST_RETRY },
        );
        await publish(engine, "exhaust", [1, 2]);
        const consumer = engine.topics[EVENTS].consumers.get("exhausted");
        await statusIs(consumer, "halted");
        assert.equal(calls, 3);
        const row = await consumer.fetchRow();
        assert.equal(row?.lastError?.type, "RangeError");
        assert.equal(row?.lastError?.message, "always failing");
        assert.equal(await consumer.attempts.count(), 3);
      });
    });

    scenario("skips a record that exhausted its attempts under onRetriesExhausted: skip", async (driver) => {
      await withEngine(driver, async (engine) => {
        const calls: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "lenient",
          async (ctx) => {
            calls.push(ctx.record.seq);
            if (ctx.record.seq === 1) throw new Error("always failing");
          },
          {
            retryPolicy: { ...FAST_RETRY, maxAttempts: 2 },
            onRetriesExhausted: "skip",
          },
        );
        await publish(engine, "exhaust-skip", [1, 2]);
        await until(() => calls.length === 3);
        assert.deepEqual(calls, [1, 1, 2]);
        const consumer = engine.topics[EVENTS].consumers.get("lenient");
        assert.equal((await consumer.fetchRow())?.status, "active");
      });
    });

    scenario("stops retrying a record once totalTimeoutSeconds has passed since its first attempt", async (driver) => {
      await withEngine(driver, async (engine) => {
        const calls: { seq: number; at: number }[] = [];
        engine.topics[EVENTS].registerConsumer(
          "time-bounded",
          async (ctx) => {
            calls.push({ seq: ctx.record.seq, at: Date.now() });
            if (ctx.record.seq === 1) throw new Error("always failing");
          },
          {
            retryPolicy: { intervalSeconds: 0.05, backoffRate: 1, totalTimeoutSeconds: 0.3 },
            onRetriesExhausted: "skip",
          },
        );
        await publish(engine, "exhaust-time", [1, 2]);
        await until(() => calls.some((call) => call.seq === 2));
        const failing = calls.filter((call) => call.seq === 1);
        // Retried for the whole window, with no attempt cap, then skipped.
        assert.ok(failing.length >= 3, `attempts: ${failing.length}`);
        // The last attempt that runs starts within one backoff interval of
        // the 300ms limit; allow two for scheduling.
        const span = failing[failing.length - 1]!.at - failing[0]!.at;
        assert.ok(span >= 200, `retried for ${span}ms`);
        assert.equal(calls[calls.length - 1]!.seq, 2);
      });
    });

    scenario("retries a record with no retry policy until it succeeds", async (driver) => {
      await withEngine(driver, async (engine) => {
        const calls: number[] = [];
        engine.topics[EVENTS].registerConsumer("defaults", async (ctx) => {
          calls.push(ctx.record.seq);
          if (calls.length === 1) throw new Error("first try fails");
        });
        await publish(engine, "defaults", [1]);
        await until(() => calls.length === 2, 5000);
        assert.deepEqual(calls, [1, 1]);
      });
    });

    scenario("skips the whole batch when a batch handler asks to skip", async (driver) => {
      await withEngine(driver, async (engine) => {
        await publish(engine, "batch-skip", [1, 2, 3, 4]);
        const batches: number[][] = [];
        engine.topics[EVENTS].registerBatchConsumer(
          "batch-skipper",
          async (ctx) => {
            const seqs = ctx.records.map((r) => r.record.seq);
            batches.push(seqs);
            if (seqs.includes(1)) {
              throw ctx.errors.Poisoned("bad batch", { action: "skip" });
            }
          },
          {
            retryPolicy: FAST_RETRY,
            errors: { Poisoned: true },
            batch: { maxRecords: 2, intervalSeconds: 0.05 },
          },
        );
        await until(() => batches.length === 2);
        await pause(100);
        assert.deepEqual(batches, [
          [1, 2],
          [3, 4],
        ]);
      });
    });

    scenario("resumes a halted consumer past the faulting record when an operator skips", async (driver) => {
      await withEngine(driver, async (engine) => {
        const processed: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "recoverable",
          async (ctx) => {
            if (ctx.record.seq === 2) {
              throw ctx.errors.Frozen("ledger frozen", { action: "halt" });
            }
            processed.push(ctx.record.seq);
          },
          { retryPolicy: FAST_RETRY, errors: { Frozen: true } },
        );
        await publish(engine, "operator-skip", [1, 2, 3, 4]);
        const consumer = engine.topics[EVENTS].consumers.get("recoverable");
        await statusIs(consumer, "halted");

        assert.deepEqual(await consumer.skip(), { status: "skipped" });
        await until(() => processed.length === 3);
        assert.deepEqual(processed, [1, 3, 4]);
        assert.equal((await consumer.fetchRow())?.status, "active");
      });
    });

    scenario("a skip from an operator session reaches the worker holding the consumer once the session commits", async (driver) => {
      await withEngine(driver, async (engine) => {
        const processed: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "session-skip",
          async (ctx) => {
            if (ctx.record.seq === 2) {
              throw ctx.errors.Frozen("ledger frozen", { action: "halt" });
            }
            processed.push(ctx.record.seq);
          },
          { retryPolicy: FAST_RETRY, errors: { Frozen: true } },
        );
        await publish(engine, "session-skip", [1, 2, 3]);
        const consumer = engine.topics[EVENTS].consumers.get("session-skip");
        await statusIs(consumer, "halted");

        const outcome = await engine.session((s) =>
          s.topics[EVENTS].consumers.get("session-skip").skip(),
        );
        assert.deepEqual(outcome, { status: "skipped" });
        await until(() => processed.length === 2);
        assert.deepEqual(processed, [1, 3]);
      });
    });

    scenario("deletes a retired consumer's cursor and attempts, so the name starts over", async (driver) => {
      await withEngine(driver, async (engine) => {
        const first: number[] = [];
        const unregister = engine.topics[EVENTS].registerConsumer(
          "retired",
          async (ctx) => {
            first.push(ctx.record.seq);
            throw ctx.errors.Frozen("ledger frozen", { action: "halt" });
          },
          { retryPolicy: FAST_RETRY, errors: { Frozen: true } },
        );
        await publish(engine, "delete", [1, 2]);
        const consumer = engine.topics[EVENTS].consumers.get("retired");
        await statusIs(consumer, "halted");
        assert.equal(await consumer.attempts.count(), 1);
        unregister();

        assert.deepEqual(await consumer.delete(), { status: "deleted" });
        assert.equal(await consumer.fetchRow(), undefined);
        assert.equal(await consumer.attempts.count(), 0);
        assert.deepEqual(await consumer.delete(), { status: "not_found" });

        const second: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "retired",
          async (ctx) => {
            second.push(ctx.record.seq);
          },
          { retryPolicy: FAST_RETRY },
        );
        await until(() => second.length === 2);
        assert.deepEqual(second, [1, 2]);
        assert.deepEqual(first, [1]);
      });
    });

    scenario("stops a registered consumer when it is deleted and frees its name", async (driver) => {
      await withEngine(driver, async (engine) => {
        const first: number[] = [];
        const ids: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "replaced",
          async (ctx) => {
            first.push(ctx.record.seq);
            ids.push(ctx.id);
          },
          { retryPolicy: FAST_RETRY },
        );
        await publish(engine, "delete-live-1", [1]);
        await until(() => first.length === 1);
        const consumer = engine.topics[EVENTS].consumers.get("replaced");
        await cursorAt(consumer, ids[0]!);

        assert.deepEqual(await consumer.delete(), { status: "deleted" });
        await publish(engine, "delete-live-2", [2]);
        await pause(100);
        assert.deepEqual(first, [1]);
        assert.equal(await consumer.fetchRow(), undefined);

        // The deleted registration must not keep the name's singleton slot.
        const second: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "replaced",
          async (ctx) => {
            second.push(ctx.record.seq);
          },
          { retryPolicy: FAST_RETRY },
        );
        await until(() => second.length === 2, 1000);
        assert.deepEqual(second, [1, 2]);
      });
    });

    scenario("reports not_found for a consumer that never registered", async (driver) => {
      await withEngine(driver, async (engine) => {
        const consumer = engine.topics[EVENTS].consumers.get("nobody");
        assert.equal(consumer.name, "nobody");
        assert.equal(await consumer.fetchRow(), undefined);
        assert.deepEqual(await consumer.skip(), { status: "not_found" });
        assert.deepEqual(await consumer.delete(), { status: "not_found" });
        assert.equal(await consumer.attempts.count(), 0);
        assert.equal(await engine.topics[EVENTS].consumers.count(), 0);
      });
    });

    scenario("fetches, finds and counts consumers by status", async (driver) => {
      await withEngine(driver, async (engine) => {
        const seen: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "healthy",
          async (ctx) => {
            seen.push(ctx.id);
          },
          { retryPolicy: FAST_RETRY },
        );
        engine.topics[EVENTS].registerConsumer(
          "broken",
          async (ctx) => {
            throw ctx.errors.Frozen("ledger frozen", { action: "halt" });
          },
          { retryPolicy: FAST_RETRY, errors: { Frozen: true } },
        );
        await publish(engine, "lookup", [1]);
        const consumers = engine.topics[EVENTS].consumers;
        await statusIs(consumers.get("broken"), "halted");
        await until(() => seen.length === 1);
        await cursorAt(consumers.get("healthy"), seen[0]!);

        const row = await consumers.get("healthy").fetchRow();
        assert.ok(row);
        assert.equal(row.topicName, EVENTS);
        assert.equal(row.name, "healthy");
        assert.equal(row.status, "active");
        assert.equal(row.lastId, seen[0]);
        assert.equal(row.lastError, null);
        assert.ok(row.updatedAt instanceof Date);

        assert.equal(await consumers.count(), 2);
        assert.equal(await consumers.count(({ status }) => eq(status, "halted")), 1);
        assert.equal(
          await consumers.count(({ status }) => eq(status, "offset_expired")),
          0,
        );
        const halted = await consumers.find(({ status }) => eq(status, "halted"), {
          fields: { name: true, status: true },
        });
        assert.deepEqual(
          halted.map((c) => [c.name, c.row]),
          [["broken", { name: "broken", status: "halted" }]],
        );
        const byName = await consumers.find({
          sort: [{ path: "name", direction: "desc" }],
        });
        assert.deepEqual(
          byName.map((c) => c.name),
          ["healthy", "broken"],
        );
      });
    });

    scenario("looks up one attempt by the id its find handle carries", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.topics[EVENTS].registerConsumer(
          "audited",
          async (ctx) => {
            throw new Error(`boom ${ctx.record.seq}`);
          },
          {
            retryPolicy: { ...FAST_RETRY, maxAttempts: 2 },
            onRetriesExhausted: "skip",
          },
        );
        // Two records fail twice each, so attempt numbers repeat across records.
        await publish(engine, "attempts", [1, 2]);
        const consumer = engine.topics[EVENTS].consumers.get("audited");
        // Attempts are recorded as they start; wait for all four to fail.
        await eventually(async () =>
          (await consumer.attempts.count(({ status }) => eq(status, "failed"))) === 4
            ? true
            : undefined,
        );

        const found = await consumer.attempts.find({
          fields: { attemptNumber: true, error: true },
        });
        assert.deepEqual(
          found.map((a) => `${a.row.error?.message}#${a.row.attemptNumber}`).sort(),
          ["boom 1#1", "boom 1#2", "boom 2#1", "boom 2#2"],
        );
        assert.equal(new Set(found.map((a) => a.id)).size, 4);
        for (const attempt of found) {
          const row = await consumer.attempts.get(attempt.id).fetchRow();
          assert.deepEqual(row?.error, attempt.row.error);
          assert.equal(row?.attemptNumber, attempt.row.attemptNumber);
          assert.equal(row?.status, "failed");
          assert.equal(row?.error?.type, "Error");
          assert.ok(row?.startedAt instanceof Date);
          assert.ok(row?.endedAt instanceof Date);
          assert.deepEqual(await attempt.fetchRow(), row);
        }
        assert.equal(
          await consumer.attempts.count(({ attemptNumber }) => eq(attemptNumber, 2)),
          2,
        );
      });
    });

    scenario("fast-forwards a returning consumer past expired records by default", async (driver) => {
      await withEngine(driver, async (engine) => {
        const seqs: number[] = [];
        const ids: number[] = [];
        const options = { retryPolicy: FAST_RETRY } as const;
        const unregister = engine.topics[SHORT_LIVED].registerConsumer(
          "returning",
          async (ctx) => {
            seqs.push(ctx.record.seq);
            ids.push(ctx.id);
          },
          options,
        );
        await publish(engine, "expire-1", [1], "shortLived");
        await until(() => seqs.length === 1);
        const consumer = engine.topics[SHORT_LIVED].consumers.get("returning");
        await cursorAt(consumer, ids[0]!);
        unregister();

        // Records 2 and 3 expire and are swept while the consumer is away.
        await publish(engine, "expire-2", [2, 3], "shortLived");
        await pause(120);
        await driver.runGarbageCollection?.();
        await publish(engine, "expire-3", [4], "shortLived");

        engine.topics[SHORT_LIVED].registerConsumer(
          "returning",
          async (ctx) => {
            seqs.push(ctx.record.seq);
          },
          options,
        );
        await until(() => seqs.includes(4));
        assert.deepEqual(seqs, [1, 4]);
        assert.equal((await consumer.fetchRow())?.status, "active");
      });
    }, { retention: { topics: 0.05 } });

    scenario("parks a returning consumer at offset_expired under onOffsetExpired: halt until an operator skips", async (driver) => {
      await withEngine(driver, async (engine) => {
        const seqs: number[] = [];
        const ids: number[] = [];
        const options = {
          retryPolicy: FAST_RETRY,
          onOffsetExpired: "halt",
        } as const;
        const unregister = engine.topics[SHORT_LIVED].registerConsumer(
          "strict",
          async (ctx) => {
            seqs.push(ctx.record.seq);
            ids.push(ctx.id);
          },
          options,
        );
        await publish(engine, "expire-1", [1], "shortLived");
        await until(() => seqs.length === 1);
        const consumer = engine.topics[SHORT_LIVED].consumers.get("strict");
        await cursorAt(consumer, ids[0]!);
        unregister();

        await publish(engine, "expire-2", [2, 3], "shortLived");
        await pause(120);
        await driver.runGarbageCollection?.();
        await publish(engine, "expire-3", [4], "shortLived");

        engine.topics[SHORT_LIVED].registerConsumer(
          "strict",
          async (ctx) => {
            seqs.push(ctx.record.seq);
          },
          options,
        );
        await statusIs(consumer, "offset_expired");
        assert.deepEqual(seqs, [1]);

        assert.deepEqual(await consumer.skip(), { status: "skipped" });
        await until(() => seqs.includes(4));
        assert.deepEqual(seqs, [1, 4]);
        assert.equal((await consumer.fetchRow())?.status, "active");
      });
    }, { retention: { topics: 0.05 } });

    scenario("keeps a caught-up consumer active when the records it already consumed expire", async (driver) => {
      await withEngine(driver, async (engine) => {
        const seqs: number[] = [];
        const ids: number[] = [];
        engine.topics[SHORT_LIVED].registerConsumer(
          "caught-up",
          async (ctx) => {
            seqs.push(ctx.record.seq);
            ids.push(ctx.id);
          },
          { retryPolicy: FAST_RETRY, onOffsetExpired: "halt" },
        );
        await publish(engine, "idle-1", [1, 2], "shortLived");
        await until(() => seqs.length === 2);
        const consumer = engine.topics[SHORT_LIVED].consumers.get("caught-up");
        await cursorAt(consumer, ids[1]!);

        // Everything the consumer has read is swept; it missed nothing.
        await pause(120);
        await driver.runGarbageCollection?.();
        await pause(100);
        assert.equal((await consumer.fetchRow())?.status, "active");

        await publish(engine, "idle-2", [3], "shortLived");
        await until(() => seqs.length === 3, 1000);
        assert.deepEqual(seqs, [1, 2, 3]);
        assert.equal((await consumer.fetchRow())?.status, "active");
      });
    }, { retention: { topics: 0.05 } });

    scenario("keeps a caught-up consumer active when a record arrives after it idled past the retention", async (driver) => {
      await withEngine(driver, async (engine) => {
        const seqs: number[] = [];
        const ids: number[] = [];
        engine.topics[SHORT_LIVED].registerConsumer(
          "idle",
          async (ctx) => {
            seqs.push(ctx.record.seq);
            ids.push(ctx.id);
          },
          { retryPolicy: FAST_RETRY, onOffsetExpired: "halt" },
        );
        await publish(engine, "quiet-1", [1], "shortLived");
        await until(() => seqs.length === 1);
        const consumer = engine.topics[SHORT_LIVED].consumers.get("idle");
        await cursorAt(consumer, ids[0]!);

        // No sweep runs, so no record is ever removed.
        await pause(120);
        await publish(engine, "quiet-2", [2], "shortLived");
        await until(() => seqs.length === 2, 1000);
        assert.deepEqual(seqs, [1, 2]);
        assert.equal((await consumer.fetchRow())?.status, "active");
      });
    }, { retention: { topics: 0.05 } });

    scenario("starts a new consumer at the oldest surviving record without treating it as expired", async (driver) => {
      await withEngine(driver, async (engine) => {
        await publish(engine, "new-1", [1, 2], "shortLived");
        await pause(120);
        await driver.runGarbageCollection?.();
        await publish(engine, "new-2", [3], "shortLived");

        const seqs: number[] = [];
        engine.topics[SHORT_LIVED].registerConsumer(
          "newcomer",
          async (ctx) => {
            seqs.push(ctx.record.seq);
          },
          { retryPolicy: FAST_RETRY, onOffsetExpired: "halt" },
        );
        await until(() => seqs.length === 1);
        assert.deepEqual(seqs, [3]);
        const consumer = engine.topics[SHORT_LIVED].consumers.get("newcomer");
        assert.equal((await consumer.fetchRow())?.status, "active");
      });
    }, { retention: { topics: 0.05 } });

    scenario("sweeps expired settled consumer attempts while preserving a halted consumer's current attempt", async (driver) => {
      await withEngine(driver, async (engine) => {
        const done: number[] = [];
        engine.topics[SHORT_LIVED].registerConsumer(
          "swept",
          async (ctx) => {
            if (ctx.record.seq === 2) {
              throw new Error("halt on second");
            }
            done.push(ctx.record.seq);
          },
          { retryPolicy: { maxAttempts: 1 } },
        );
        await publish(engine, "att-sweep", [1, 2], "shortLived");
        const consumer = engine.topics[SHORT_LIVED].consumers.get("swept");
        await statusIs(consumer, "halted");
        assert.deepEqual(done, [1]);
        assert.equal(await consumer.attempts.count(), 2);

        await pause(120);
        await driver.runGarbageCollection?.();

        // The old succeeded attempt for seq=1 is swept, while the halted
        // consumer's current failed attempt for seq=2 is retained.
        const remaining = await consumer.attempts.find({
          fields: { status: true },
        });
        assert.deepEqual(
          remaining.map((a) => a.row),
          [{ status: "failed" }],
        );
      });
    }, { retention: { topics: 0.05 } });
  });
}
