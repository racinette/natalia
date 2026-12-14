import assert from "node:assert/strict";
import { eq } from "../../src/search";
import { eventually, scenarios, type ConformanceTarget } from "./harness";
import {
  FAST_RETRY,
  JOBS,
  deadLetterCount,
  enqueue,
  onlyDeadLetter,
  pause,
  withEngine,
} from "./queue-fixtures";

export function deadLetterScenarios(target: ConformanceTarget): void {
  scenarios(target, "Queue dead letters", (scenario) => {
    scenario("records every failed attempt of an unhandled error", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.queues[JOBS].registerHandler(
          async () => {
            calls += 1;
            throw new TypeError(`boom ${calls}`);
          },
          { retryPolicy: FAST_RETRY },
        );
        await enqueue(engine, "history", [{ id: "history" }]);
        const deadLetter = await onlyDeadLetter(engine);
        assert.equal(await deadLetter.attempts.count(), 3);
        const attempts = await deadLetter.attempts.find({
          sort: [{ path: "attemptNumber", direction: "asc" }],
          fields: {
            attemptNumber: true,
            status: true,
            error: true,
            deadLetter: true,
          },
        });
        assert.deepEqual(
          attempts.map((a) => a.row),
          [1, 2, 3].map((n) => ({
            attemptNumber: n,
            status: "failed",
            error: {
              code: null,
              type: "TypeError",
              message: `boom ${n}`,
              details: { status: "unspecified" },
            },
            deadLetter: n === 3,
          })),
        );
      });
    });

    scenario("looks up one attempt by the id its find handle carries", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.queues[JOBS].registerHandler(
          async () => {
            calls += 1;
            throw new Error(`boom ${calls}`);
          },
          { retryPolicy: FAST_RETRY },
        );
        await enqueue(engine, "attempt-ids", [{ id: "a" }]);
        const deadLetter = await onlyDeadLetter(engine);
        const found = await deadLetter.attempts.find({
          fields: { attemptNumber: true, error: true },
        });
        assert.equal(found.length, 3);
        for (const attempt of found) {
          const row = await deadLetter.attempts.get(attempt.id).fetchRow();
          assert.equal(row?.attemptNumber, attempt.row.attemptNumber);
          assert.deepEqual(row?.error, attempt.row.error);
          assert.deepEqual(await attempt.fetchRow(), row);
        }
        const failed = await deadLetter.attempts.find(({ attemptNumber }) =>
          eq(attemptNumber, 2),
        );
        assert.equal(failed.length, 1);
        assert.equal((await failed[0]!.fetchRow())?.error?.message, "boom 2");
        assert.equal(await deadLetter.attempts.get(99).fetchRow(), undefined);
      });
    });

    scenario("fetches a dead letter's row by id", async (driver) => {
      await withEngine(driver, async (engine) => {
        const before = Date.now();
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            throw ctx.errors.Rejected("no", { deadLetter: true });
          },
          { retryPolicy: FAST_RETRY },
        );
        await enqueue(engine, "fetch", [{ id: "fetch", priority: 4 }]);
        const found = await onlyDeadLetter(engine);
        const row = await engine.queues[JOBS].deadLetters.get(found.id).fetchRow();
        assert.ok(row);
        assert.equal(row.id, found.id);
        assert.equal(row.queueName, JOBS);
        assert.deepEqual(row.payload, { id: "fetch" });
        assert.equal(row.reason, "handler_reject");
        assert.equal(row.priority, 4);
        assert.equal(row.attemptCount, 1);
        assert.ok(row.createdAt instanceof Date);
        assert.ok(row.deadLetteredAt instanceof Date);
        assert.ok(row.createdAt.getTime() <= row.deadLetteredAt.getTime());
        // Allow for a database clock that is not exactly the local clock.
        assert.ok(Math.abs(row.createdAt.getTime() - before) < 5000);
        assert.deepEqual(found.row, row);
        assert.deepEqual(
          await engine.queues[JOBS].deadLetters
            .get(found.id)
            .fetchRow({ fields: { reason: true } }),
          { reason: "handler_reject" },
        );
      });
    });

    scenario("finds and counts dead letters by reason, payload, sort and limit", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            if (ctx.message.id.startsWith("reject")) {
              throw ctx.errors.Rejected("no", { deadLetter: true });
            }
            throw new Error("always failing");
          },
          { retryPolicy: { ...FAST_RETRY, maxAttempts: 1 } },
        );
        await enqueue(engine, "find", [
          { id: "reject-1", priority: 1 },
          { id: "reject-2", priority: 2 },
          { id: "fail-1", priority: 3 },
        ]);
        await deadLetterCount(engine, 3);
        const deadLetters = engine.queues[JOBS].deadLetters;

        assert.equal(
          await deadLetters.count(({ reason }) => eq(reason, "handler_reject")),
          2,
        );
        assert.equal(
          await deadLetters.count(({ reason }) => eq(reason, "max_attempts")),
          1,
        );
        assert.equal(
          await deadLetters.count(({ reason }) => eq(reason, "ttl_expired")),
          0,
        );

        const exhausted = await deadLetters.find(
          ({ reason }) => eq(reason, "max_attempts"),
          { fields: { payload: true } },
        );
        assert.deepEqual(
          exhausted.map((d) => d.row.payload.id),
          ["fail-1"],
        );

        const byPayload = await deadLetters.find(
          ({ payload }) => eq(payload.id, "reject-2"),
          { fields: { priority: true } },
        );
        assert.deepEqual(
          byPayload.map((d) => d.row.priority),
          [2],
        );

        const topTwo = await deadLetters.find({
          sort: [{ path: "priority", direction: "desc" }],
          limit: 2,
          fields: { payload: true },
        });
        assert.deepEqual(
          topTwo.map((d) => d.row.payload.id),
          ["fail-1", "reject-2"],
        );
      });
    });

    scenario("reports not_found for a dead letter that does not exist", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            throw ctx.errors.Rejected("no", { deadLetter: true });
          },
          { retryPolicy: FAST_RETRY },
        );
        await enqueue(engine, "missing", [{ id: "a" }]);
        const existing = await onlyDeadLetter(engine);
        assert.deepEqual(await existing.purge(), { status: "purged" });

        // A purged id is a well-formed id that no longer names a dead letter.
        const gone = engine.queues[JOBS].deadLetters.get(existing.id);
        assert.equal(await gone.fetchRow(), undefined);
        assert.deepEqual(await gone.retry(), { status: "not_found" });
        assert.deepEqual(await gone.purge(), { status: "not_found" });
        assert.equal(await gone.attempts.count(), 0);
      });
    });

    scenario("redelivers a dead letter when an operator retries it", async (driver) => {
      await withEngine(driver, async (engine) => {
        let failing = true;
        const processed: string[] = [];
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            if (failing) throw new Error("down");
            processed.push(ctx.message.id);
          },
          { retryPolicy: { ...FAST_RETRY, maxAttempts: 2 } },
        );
        await enqueue(engine, "retry", [{ id: "retry-me" }]);
        const deadLetter = await onlyDeadLetter(engine);
        assert.equal(deadLetter.row.reason, "max_attempts");

        failing = false;
        assert.deepEqual(await deadLetter.retry(), { status: "retried" });
        await eventually(() => (processed.length === 1 ? true : undefined));
        assert.deepEqual(processed, ["retry-me"]);
        assert.equal(await engine.queues[JOBS].deadLetters.count(), 0);
        assert.deepEqual(await deadLetter.retry(), { status: "not_found" });
      });
    });

    scenario("gives a retried dead letter a full set of attempts again and keeps its history", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.queues[JOBS].registerHandler(
          async () => {
            calls += 1;
            throw new Error("down");
          },
          { retryPolicy: { ...FAST_RETRY, maxAttempts: 2 } },
        );
        await enqueue(engine, "retry-cycle", [{ id: "a" }]);
        const first = await onlyDeadLetter(engine);
        assert.equal(calls, 2);

        assert.deepEqual(await first.retry(), { status: "retried" });
        await eventually(() => (calls === 4 ? true : undefined));
        const second = await onlyDeadLetter(engine);
        assert.equal(second.row.reason, "max_attempts");
        assert.equal(calls, 4);
        assert.equal(second.id, first.id);
        assert.equal(second.row.attemptCount, 4);
        const attempts = await second.attempts.find({
          sort: [{ path: "attemptNumber", direction: "asc" }],
          fields: { attemptNumber: true },
        });
        assert.deepEqual(
          attempts.map((a) => a.row.attemptNumber),
          [1, 2, 3, 4],
        );
      });
    });

    scenario("restarts the original TTL window when an expired dead letter is retried", async (driver) => {
      await withEngine(driver, async (engine) => {
        await enqueue(engine, "retry-window", [{ id: "late", ttl: 0.3 }]);
        await pause(350);
        const processed: string[] = [];
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            processed.push(ctx.message.id);
          },
          { retryPolicy: FAST_RETRY },
        );
        const deadLetter = await onlyDeadLetter(engine);
        assert.equal(deadLetter.row.reason, "ttl_expired");

        // Without a fresh window the message would expire again at once.
        assert.deepEqual(await deadLetter.retry(), { status: "retried" });
        await eventually(() => (processed.length === 1 ? true : undefined));
        assert.equal(await engine.queues[JOBS].deadLetters.count(), 0);
      });
    });

    scenario("applies the TTL given to retry as the new processing window", async (driver) => {
      await withEngine(driver, async (engine) => {
        let rejecting = true;
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            if (rejecting) throw ctx.errors.Rejected("no", { deadLetter: true });
            throw new Error("still down");
          },
          {
            retryPolicy: { maxAttempts: null, intervalSeconds: 0.03, backoffRate: 1 },
          },
        );
        // The original window is the queue's 60s default.
        await enqueue(engine, "retry-ttl", [{ id: "a" }]);
        const rejected = await onlyDeadLetter(engine);
        assert.equal(rejected.row.reason, "handler_reject");

        rejecting = false;
        assert.deepEqual(await rejected.retry({ ttl: 0.1 }), { status: "retried" });
        const expired = await eventually(async () => {
          const found = await engine.queues[JOBS].deadLetters.find(
            ({ reason }) => eq(reason, "ttl_expired"),
            { fields: { payload: true } },
          );
          return found[0];
        });
        assert.deepEqual(expired.row.payload, { id: "a" });
      });
    });

    scenario("keeps a message's priority when its dead letter is retried", async (driver) => {
      await withEngine(driver, async (engine) => {
        let rejecting = true;
        let releaseBlocker!: () => void;
        const blockerReleased = new Promise<void>((resolve) => {
          releaseBlocker = resolve;
        });
        const order: string[] = [];
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            if (ctx.message.id === "blocker") {
              order.push("blocker");
              await blockerReleased;
              return;
            }
            if (rejecting) throw ctx.errors.Rejected("no", { deadLetter: true });
            order.push(ctx.message.id);
          },
          { retryPolicy: FAST_RETRY, maxConcurrent: 1 },
        );
        await enqueue(engine, "retry-prio", [
          { id: "low", priority: 1 },
          { id: "high", priority: 9 },
        ]);
        await deadLetterCount(engine, 2);
        rejecting = false;

        // Occupy the single handler slot so both retried messages are
        // eligible before either can be claimed.
        await enqueue(engine, "retry-prio-blocker", [{ id: "blocker" }]);
        await eventually(() => (order.length === 1 ? true : undefined));
        const deadLetters = await engine.queues[JOBS].deadLetters.find({
          sort: [{ path: "priority", direction: "asc" }],
        });
        for (const deadLetter of deadLetters) {
          assert.deepEqual(await deadLetter.retry(), { status: "retried" });
        }
        releaseBlocker();

        await eventually(() => (order.length === 3 ? true : undefined));
        assert.deepEqual(order, ["blocker", "high", "low"]);
      });
    });

    scenario("removes a purged dead letter for good", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            calls += 1;
            throw ctx.errors.Rejected("no", { deadLetter: true });
          },
          { retryPolicy: FAST_RETRY },
        );
        await enqueue(engine, "purge", [{ id: "keep" }, { id: "drop" }]);
        await deadLetterCount(engine, 2);
        const found = await engine.queues[JOBS].deadLetters.find(
          ({ payload }) => eq(payload.id, "drop"),
        );
        assert.equal(found.length, 1);

        assert.deepEqual(await found[0]!.purge(), { status: "purged" });
        assert.deepEqual(await found[0]!.purge(), { status: "not_found" });
        assert.equal(await found[0]!.fetchRow(), undefined);
        const remaining = await onlyDeadLetter(engine);
        assert.deepEqual(remaining.row.payload, { id: "keep" });
        assert.equal(calls, 2);
      });
    });

    scenario("reads and purges dead letters inside one operator session", async (driver) => {
      await withEngine(driver, async (engine) => {
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            throw ctx.errors.Rejected("no", { deadLetter: true });
          },
          { retryPolicy: FAST_RETRY },
        );
        await enqueue(engine, "session", [{ id: "a" }, { id: "b" }]);
        await deadLetterCount(engine, 2);

        const purged = await engine.session(async (s) => {
          const found = await s.queues[JOBS].deadLetters.find();
          const outcomes = [];
          for (const deadLetter of found) {
            outcomes.push(await deadLetter.purge());
          }
          assert.equal(await s.queues[JOBS].deadLetters.count(), 0);
          return outcomes;
        });
        assert.deepEqual(purged, [{ status: "purged" }, { status: "purged" }]);
        assert.equal(await engine.queues[JOBS].deadLetters.count(), 0);
      });
    });
  });
}
