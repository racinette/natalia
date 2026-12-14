import assert from "node:assert/strict";
import { WorkflowEngine } from "../../src";
import {
  FAST_POLLING,
  eventually,
  scenarios,
  type ConformanceTarget,
} from "./harness";
import { deadLetterScenarios } from "./queue-dead-letters";
import {
  FAST_RETRY,
  JOBS,
  SLOW_JOBS,
  defineEnqueueWorkflow,
  enqueue,
  onlyDeadLetter,
  pause,
  strictWorkflow,
  withEngine,
} from "./queue-fixtures";

export function queueScenarios(target: ConformanceTarget): void {
  scenarios(target, "Queues", (scenario) => {
    scenario("delivers a message enqueued by a workflow to a handler", async (driver) => {
      await withEngine(driver, async (engine) => {
        const received: { id: string }[] = [];
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            received.push(ctx.message);
          },
          { retryPolicy: FAST_RETRY },
        );
        await enqueue(engine, "one", [{ id: "a" }]);
        await eventually(() => (received.length === 1 ? true : undefined));
        assert.deepEqual(received, [{ id: "a" }]);
        assert.equal(await engine.queues[JOBS].deadLetters.count(), 0);
      });
    });

    scenario("retries a message with no retry policy until it succeeds", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.queues[JOBS].registerHandler(async () => {
          calls += 1;
          if (calls === 1) throw new Error("first try fails");
        });
        await enqueue(engine, "defaults", [{ id: "a" }]);
        await eventually(() => (calls === 2 ? true : undefined));
        assert.equal(await engine.queues[JOBS].deadLetters.count(), 0);
      });
    });

    scenario("delivers messages enqueued before any handler was registered", async (driver) => {
      await withEngine(driver, async (engine) => {
        await enqueue(engine, "early", [{ id: "a" }, { id: "b" }]);
        const received: string[] = [];
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            received.push(ctx.message.id);
          },
          { retryPolicy: FAST_RETRY },
        );
        await eventually(() => (received.length === 2 ? true : undefined));
        assert.deepEqual([...received].sort(), ["a", "b"]);
      });
    });

    scenario("delivers higher-priority messages first", async (driver) => {
      await withEngine(driver, async (engine) => {
        await enqueue(engine, "prio", [
          { id: "low", priority: 1 },
          { id: "high", priority: 100 },
          { id: "default" },
          { id: "mid", priority: 50 },
          { id: "negative", priority: -5 },
        ]);
        const order: string[] = [];
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            order.push(ctx.message.id);
          },
          { retryPolicy: FAST_RETRY, maxConcurrent: 1 },
        );
        await eventually(() => (order.length === 5 ? true : undefined));
        assert.deepEqual(order, ["high", "mid", "low", "default", "negative"]);
      });
    });

    scenario("delivers equal-priority messages oldest first", async (driver) => {
      await withEngine(driver, async (engine) => {
        for (const id of ["first", "second", "third"]) {
          await enqueue(engine, id, [{ id }]);
          await pause(5);
        }
        const order: string[] = [];
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            order.push(ctx.message.id);
          },
          { retryPolicy: FAST_RETRY, maxConcurrent: 1 },
        );
        await eventually(() => (order.length === 3 ? true : undefined));
        assert.deepEqual(order, ["first", "second", "third"]);
      });
    });

    scenario("holds a delayed message back until its delay has elapsed", async (driver) => {
      await withEngine(driver, async (engine) => {
        const deliveredAt = new Map<string, number>();
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            deliveredAt.set(ctx.message.id, Date.now());
          },
          { retryPolicy: FAST_RETRY, maxConcurrent: 1 },
        );
        const startedAt = Date.now();
        await enqueue(engine, "delay", [
          { id: "delayed", priority: 100, delay: 0.25 },
          { id: "immediate" },
        ]);
        await eventually(() => (deliveredAt.size === 2 ? true : undefined));
        const delayed = deliveredAt.get("delayed")!;
        assert.ok(deliveredAt.get("immediate")! < delayed);
        // The delay counts from the commit, which is after `startedAt`.
        assert.ok(
          delayed - startedAt >= 240,
          `delivered after ${delayed - startedAt}ms`,
        );
      });
    });

    scenario("holds a message back until an absolute delay timestamp", async (driver) => {
      await withEngine(driver, async (engine) => {
        const deliveredAt: number[] = [];
        engine.queues[JOBS].registerHandler(
          async () => {
            deliveredAt.push(Date.now());
          },
          { retryPolicy: FAST_RETRY },
        );
        const eligibleAt = Date.now() + 250;
        await enqueue(engine, "delay-date", [
          { id: "dated", delayUntil: new Date(eligibleAt).toISOString() },
        ]);
        await eventually(() => (deliveredAt.length === 1 ? true : undefined));
        assert.ok(
          deliveredAt[0]! >= eligibleAt - 10,
          `delivered ${eligibleAt - deliveredAt[0]!}ms early`,
        );
      });
    });

    scenario("applies the queue's default delay when enqueue gives none", async (driver) => {
      await withEngine(driver, async (engine) => {
        const deliveredAt: number[] = [];
        engine.queues[SLOW_JOBS].registerHandler(
          async () => {
            deliveredAt.push(Date.now());
          },
          { retryPolicy: FAST_RETRY },
        );
        const startedAt = Date.now();
        const result = await engine.workflows.enqueueSlow.execute(
          { id: "a" },
          { metadata: undefined },
        );
        assert.equal(result.ok, true);
        await eventually(() => (deliveredAt.length === 1 ? true : undefined));
        assert.ok(
          deliveredAt[0]! - startedAt >= 190,
          `delivered after ${deliveredAt[0]! - startedAt}ms`,
        );
      });
    });

    scenario("hands a claimed message back when its engine shuts down", async (driver) => {
      // The first engine claims the message and stops while its handler runs.
      let started = false;
      await withEngine(driver, async (engine) => {
        engine.queues[JOBS].registerHandler(
          (ctx) =>
            new Promise<void>((_, reject) => {
              started = true;
              ctx.signal.addEventListener("abort", () => reject(new Error("aborted")));
            }),
          { retryPolicy: { ...FAST_RETRY, maxAttempts: 2 } },
        );
        await enqueue(engine, "handover", [{ id: "a" }]);
        await eventually(() => (started ? true : undefined));
      });

      // The abandoned attempt is closed as failed without dead-lettering the
      // message, so the next engine takes it at once rather than after the
      // lease.
      await withEngine(driver, async (engine) => {
        engine.queues[JOBS].registerHandler(
          async () => {
            throw new Error("next engine");
          },
          { retryPolicy: { ...FAST_RETRY, maxAttempts: 2 } },
        );
        const deadLetter = await onlyDeadLetter(engine);
        assert.equal(deadLetter.row.attemptCount, 2);
        const attempts = await deadLetter.attempts.find({
          fields: { attemptNumber: true, status: true, interruption: true, error: true },
          sort: [{ path: "attemptNumber", direction: "asc" }],
        });
        assert.deepEqual(
          attempts.map(({ row }) => ({
            attemptNumber: row.attemptNumber,
            status: row.status,
            interruption: row.interruption,
            message: row.error?.message ?? null,
          })),
          [
            {
              attemptNumber: 1,
              status: "interrupted",
              interruption: "worker_shutdown",
              message: null,
            },
            {
              attemptNumber: 2,
              status: "failed",
              interruption: null,
              message: "next engine",
            },
          ],
        );
      });
    });

    scenario("dead-letters a message whose TTL elapsed before a handler took it", async (driver) => {
      await withEngine(driver, async (engine) => {
        await enqueue(engine, "ttl", [{ id: "stale", ttl: 0.05 }]);
        await pause(120);
        let calls = 0;
        engine.queues[JOBS].registerHandler(
          async () => {
            calls += 1;
          },
          { retryPolicy: FAST_RETRY },
        );
        const deadLetter = await onlyDeadLetter(engine);
        assert.equal(deadLetter.row.reason, "ttl_expired");
        assert.deepEqual(deadLetter.row.payload, { id: "stale" });
        assert.equal(deadLetter.row.attemptCount, 0);
        assert.equal(await deadLetter.attempts.count(), 0);
        assert.equal(calls, 0);
      });
    });

    scenario("measures a numeric TTL from eligibility, not from enqueue", async (driver) => {
      await withEngine(driver, async (engine) => {
        const received: string[] = [];
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            received.push(ctx.message.id);
          },
          { retryPolicy: FAST_RETRY },
        );
        // Eligible after 200ms with a 150ms window: expires 350ms after commit.
        await enqueue(engine, "ttl-window", [
          { id: "windowed", delay: 0.2, ttl: 0.15 },
        ]);
        await eventually(() => (received.length === 1 ? true : undefined));
        assert.equal(await engine.queues[JOBS].deadLetters.count(), 0);
      });
    });

    scenario("dead-letters a message whose TTL elapses while it is being retried", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.queues[JOBS].registerHandler(
          async () => {
            calls += 1;
            throw new Error("still down");
          },
          {
            retryPolicy: { maxAttempts: null, intervalSeconds: 0.03, backoffRate: 1 },
          },
        );
        // Long enough to be claimed and retried under load; short enough
        // that the retries outlast it.
        await enqueue(engine, "ttl-retry", [{ id: "doomed", ttl: 0.6 }]);
        const deadLetter = await onlyDeadLetter(engine);
        assert.equal(deadLetter.row.reason, "ttl_expired");
        assert.ok(calls >= 2, `handler ran ${calls} time(s)`);
      });
    });

    scenario("retries a failing handler until it succeeds", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        let succeeded = false;
        engine.queues[JOBS].registerHandler(
          async () => {
            calls += 1;
            if (calls < 3) throw new Error("not yet");
            succeeded = true;
          },
          { retryPolicy: { ...FAST_RETRY, maxAttempts: 5 } },
        );
        await enqueue(engine, "flaky", [{ id: "flaky" }]);
        await eventually(() => (succeeded ? true : undefined));
        assert.equal(calls, 3);
        assert.equal(await engine.queues[JOBS].deadLetters.count(), 0);
      });
    });

    scenario("waits the retry interval between attempts", async (driver) => {
      await withEngine(driver, async (engine) => {
        const attemptsAt: number[] = [];
        engine.queues[JOBS].registerHandler(
          async () => {
            attemptsAt.push(Date.now());
            if (attemptsAt.length < 2) throw new Error("not yet");
          },
          {
            retryPolicy: { maxAttempts: 2, intervalSeconds: 0.2, backoffRate: 1 },
          },
        );
        await enqueue(engine, "interval", [{ id: "a" }]);
        await eventually(() => (attemptsAt.length === 2 ? true : undefined));
        const gap = attemptsAt[1]! - attemptsAt[0]!;
        assert.ok(gap >= 190, `retried after ${gap}ms`);
      });
    });

    scenario("dead-letters with max_attempts once the retry policy is exhausted", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.queues[JOBS].registerHandler(
          async () => {
            calls += 1;
            throw new Error("always failing");
          },
          { retryPolicy: FAST_RETRY },
        );
        await enqueue(engine, "exhaust", [{ id: "exhaust", priority: 7 }]);
        const deadLetter = await onlyDeadLetter(engine);
        assert.equal(deadLetter.row.reason, "max_attempts");
        assert.equal(deadLetter.row.attemptCount, 3);
        assert.equal(deadLetter.row.priority, 7);
        assert.equal(calls, 3);
      });
    });

    scenario("dead-letters immediately when the handler rejects with deadLetter: true", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            calls += 1;
            throw ctx.errors.Rejected("unsupported", { deadLetter: true });
          },
          { retryPolicy: FAST_RETRY },
        );
        await enqueue(engine, "reject", [{ id: "reject" }]);
        const deadLetter = await onlyDeadLetter(engine);
        assert.equal(deadLetter.row.reason, "handler_reject");
        assert.equal(deadLetter.row.attemptCount, 1);
        assert.equal(calls, 1);
        const attempts = await deadLetter.attempts.find({
          fields: { attemptNumber: true, status: true, error: true, deadLetter: true },
        });
        assert.deepEqual(
          attempts.map((a) => a.row),
          [
            {
              attemptNumber: 1,
              status: "failed",
              error: { code: "Rejected", type: null, message: "unsupported", details: undefined },
              deadLetter: true,
            },
          ],
        );
      });
    });

    scenario("retries a declared error thrown with deadLetter: false", async (driver) => {
      await withEngine(driver, async (engine) => {
        let calls = 0;
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            calls += 1;
            throw ctx.errors.Throttled(
              "slow down",
              { retryAfter: calls },
              { deadLetter: false },
            );
          },
          { retryPolicy: { ...FAST_RETRY, maxAttempts: 2 } },
        );
        await enqueue(engine, "throttle", [{ id: "throttle" }]);
        const deadLetter = await onlyDeadLetter(engine);
        assert.equal(deadLetter.row.reason, "max_attempts");
        assert.equal(calls, 2);
        const attempts = await deadLetter.attempts.find({
          sort: [{ path: "attemptNumber", direction: "asc" }],
          fields: { attemptNumber: true, error: true },
        });
        assert.deepEqual(
          attempts.map((a) => a.row),
          [1, 2].map((n) => ({
            attemptNumber: n,
            error: {
              code: "Throttled",
              type: null,
              message: "slow down",
              details: { ok: true, status: "serialized", result: { retryAfter: n } },
            },
          })),
        );
      });
    });

    scenario("aborts an attempt that exceeds the per-attempt timeout and counts it as failed", async (driver) => {
      await withEngine(driver, async (engine) => {
        let aborted = 0;
        engine.queues[JOBS].registerHandler(
          (ctx) =>
            new Promise<void>((_resolve, reject) => {
              ctx.signal.addEventListener("abort", () => {
                aborted += 1;
                reject(new Error("aborted"));
              });
            }),
          {
            retryPolicy: { ...FAST_RETRY, maxAttempts: 2, timeoutSeconds: 0.05 },
          },
        );
        await enqueue(engine, "timeout", [{ id: "hang" }]);
        const deadLetter = await onlyDeadLetter(engine);
        assert.equal(deadLetter.row.reason, "max_attempts");
        assert.equal(deadLetter.row.attemptCount, 2);
        assert.equal(aborted, 2);
      });
    });

    scenario("dead-letters a stored payload that fails the message schema without calling the handler", async (driver) => {
      // The message is stored under the lenient definition, then handled by an
      // engine whose definition of the same queue requires another field.
      await withEngine(driver, async (engine) => {
        await enqueue(engine, "invalid", [{ id: "legacy" }]);
      });
      const strictEngine = new WorkflowEngine({
        driver,
        workflows: { strict: strictWorkflow },
        gcIntervalSeconds: null,
        polling: FAST_POLLING,
      });
      await strictEngine.start();
      try {
        let calls = 0;
        strictEngine.queues[JOBS].registerHandler(
          async () => {
            calls += 1;
          },
          { retryPolicy: FAST_RETRY },
        );
        const deadLetters = strictEngine.queues[JOBS].deadLetters;
        await eventually(async () =>
          (await deadLetters.count()) === 1 ? true : undefined,
        );
        const found = await deadLetters.find({ fields: { reason: true } });
        assert.deepEqual(
          found.map((d) => d.row.reason),
          ["invalid_payload"],
        );
        assert.equal(calls, 0);
      } finally {
        await strictEngine.shutdown();
      }
    });

    scenario("does not enqueue again when the workflow is replayed after passivation", async (driver) => {
      let bodyRuns = 0;
      const replayed = defineEnqueueWorkflow(() => {
        bodyRuns += 1;
      });
      await withEngine(
        driver,
        async (engine) => {
          const received: string[] = [];
          engine.queues[JOBS].registerHandler(
            async (ctx) => {
              received.push(ctx.message.id);
            },
            { retryPolicy: FAST_RETRY },
          );
          const result = await engine.workflows.enqueue.execute(
            { key: "replay", items: [{ id: "a" }, { id: "b" }], sleepSeconds: 0.3 },
            { metadata: undefined },
          );
          assert.equal(result.ok, true);
          // The body ran again from the top, so the enqueues were replayed.
          assert.ok(bodyRuns >= 2, `body ran ${bodyRuns} time(s)`);
          await eventually(() => (received.length >= 2 ? true : undefined));
          // Leave room for a duplicate to arrive before checking.
          await pause(100);
          assert.deepEqual([...received].sort(), ["a", "b"]);
        },
        replayed,
      );
    });

    scenario("delivers each message to exactly one of two competing handlers", async (driver) => {
      await withEngine(driver, async (engine) => {
        const first: string[] = [];
        const second: string[] = [];
        for (const sink of [first, second]) {
          engine.queues[JOBS].registerHandler(
            async (ctx) => {
              sink.push(ctx.message.id);
              // Hold the message long enough for the other handler to poll.
              await pause(15);
            },
            { retryPolicy: FAST_RETRY, maxConcurrent: 2 },
          );
        }
        const ids = Array.from({ length: 12 }, (_, i) => `m${i}`);
        await enqueue(
          engine,
          "compete",
          ids.map((id) => ({ id })),
        );
        await eventually(() =>
          first.length + second.length >= ids.length ? true : undefined,
        );
        await pause(100);
        assert.deepEqual([...first, ...second].sort(), [...ids].sort());
      });
    });

    scenario("runs at most maxConcurrent handler invocations at once", async (driver) => {
      await withEngine(driver, async (engine) => {
        let running = 0;
        let peak = 0;
        let done = 0;
        engine.queues[JOBS].registerHandler(
          async () => {
            running += 1;
            peak = Math.max(peak, running);
            await pause(40);
            running -= 1;
            done += 1;
          },
          { retryPolicy: FAST_RETRY, maxConcurrent: 2 },
        );
        await enqueue(
          engine,
          "concurrency",
          ["a", "b", "c", "d", "e", "f"].map((id) => ({ id })),
        );
        await eventually(() => (done === 6 ? true : undefined));
        assert.equal(peak, 2);
      });
    });

    scenario("stops delivering to a handler once it is unregistered", async (driver) => {
      await withEngine(driver, async (engine) => {
        const first: string[] = [];
        const unregister = engine.queues[JOBS].registerHandler(
          async (ctx) => {
            first.push(ctx.message.id);
          },
          { retryPolicy: FAST_RETRY },
        );
        await enqueue(engine, "unregister-1", [{ id: "a" }]);
        await eventually(() => (first.length === 1 ? true : undefined));
        unregister();

        await enqueue(engine, "unregister-2", [{ id: "b" }]);
        await pause(150);
        assert.deepEqual(first, ["a"]);

        const second: string[] = [];
        engine.queues[JOBS].registerHandler(
          async (ctx) => {
            second.push(ctx.message.id);
          },
          { retryPolicy: FAST_RETRY },
        );
        await eventually(() => (second.length === 1 ? true : undefined));
        assert.deepEqual(second, ["b"]);
      });
    });
  });
  deadLetterScenarios(target);
}
