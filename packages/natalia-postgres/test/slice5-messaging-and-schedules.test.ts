import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import {
  WorkflowEngine,
  defineQueue,
  defineSchedule,
  defineStep,
  defineTopic,
  defineWorkflow,
} from "natalia";
import { createPgliteDriver } from "../src/pglite";
import { and, eq } from "natalia/search";
import {
  getNextCronTick,
  parseCronExpression,
} from "natalia/driver";
import { TableNaming } from "../src";

const naming = new TableNaming();
const queueTableNames = (name: string) => naming.queueTableNames(name);
const scheduleTableNames = (name: string) => naming.scheduleTableNames(name);
const topicTableNames = (name: string) => naming.topicTableNames(name);

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5000,
  intervalMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("Slice 5: Queues, Topics, Schedules, and ctx.ticks", () => {
  it("1. Cron engine: 5-field syntax, DOM/DOW semantics, leap years, and IANA DST transitions", () => {
    // Strict next-tick (never equal to afterDate)
    const t1 = getNextCronTick(
      "*/5 * * * *",
      "UTC",
      new Date("2026-06-01T10:05:00.000Z"),
    );
    assert.equal(t1.toISOString(), "2026-06-01T10:10:00.000Z");

    // Mid-minute rounds up to next matching whole minute
    const t2 = getNextCronTick(
      "*/5 * * * *",
      "UTC",
      new Date("2026-06-01T10:04:59.999Z"),
    );
    assert.equal(t2.toISOString(), "2026-06-01T10:05:00.000Z");

    // Named months and weekdays (0 and 7 both Sunday)
    const t3 = getNextCronTick(
      "0 9 * JAN MON-FRI",
      "UTC",
      new Date("2026-01-02T09:00:00.000Z"), // Fri Jan 2 09:00 -> next weekday is Mon Jan 5
    );
    assert.equal(t3.toISOString(), "2026-01-05T09:00:00.000Z");

    const tSun = getNextCronTick(
      "30 12 * * 7",
      "UTC",
      new Date("2026-01-02T00:00:00.000Z"), // Fri -> Sun Jan 4
    );
    assert.equal(tSun.toISOString(), "2026-01-04T12:30:00.000Z");

    // Vixie DOM/DOW OR semantics when BOTH restricted: 15th OR Mondays
    const tOr = getNextCronTick(
      "0 8 15 * 1",
      "UTC",
      new Date("2026-06-14T12:00:00.000Z"), // Sun Jun 14 -> Mon Jun 15 matches both
    );
    assert.equal(tOr.toISOString(), "2026-06-15T08:00:00.000Z");

    const tOrNext = getNextCronTick(
      "0 8 15 * 1",
      "UTC",
      new Date("2026-06-15T08:00:00.000Z"), // Next Monday is Jun 22
    );
    assert.equal(tOrNext.toISOString(), "2026-06-22T08:00:00.000Z");

    // Leap year Feb 29 resolves cleanly across 2026 -> 2028
    const tLeap = getNextCronTick(
      "0 0 29 2 *",
      "UTC",
      new Date("2026-03-01T00:00:00.000Z"),
    );
    assert.equal(tLeap.toISOString(), "2028-02-29T00:00:00.000Z");

    // Impossible date Feb 30 throws cleanly
    assert.throws(() =>
      getNextCronTick("0 0 30 2 *", "UTC", new Date("2026-01-01T00:00:00.000Z")),
    );

    // Invalid expression / timezone throws cleanly
    assert.throws(() => parseCronExpression("* * *"));
    assert.throws(() =>
      getNextCronTick("* * * * *", "Not/A_Real_Zone", new Date()),
    );

    // IANA timezone: America/New_York spring-forward gap (2026-03-08 02:00 -> 03:00)
    // 02:30 does not exist on 2026-03-08, so the tick fires once at the end of the gap, 03:00 EDT (07:00Z).
    const tSpring = getNextCronTick(
      "30 2 * * *",
      "America/New_York",
      new Date("2026-03-08T06:30:00.000Z"),
    );
    assert.equal(tSpring.toISOString(), "2026-03-08T07:00:00.000Z");

    // IANA half-hour offset timezone: Asia/Kolkata (+05:30)
    // 2026-06-01 09:00 IST === 2026-06-01T03:30:00.000Z
    const tIst = getNextCronTick(
      "0 9 * * *",
      "Asia/Kolkata",
      new Date("2026-06-01T03:00:00.000Z"),
    );
    assert.equal(tIst.toISOString(), "2026-06-01T03:30:00.000Z");
  });

  it("2. Queues: priority, delay, TTL expiry, declared errors, dead-letter retry/purge, invalid_payload & replay dedup", async () => {
    const db = new PGlite();
    const driver = createPgliteDriver({ db, schemaName: "s5_queues" });

    const notifications = defineQueue({
      name: "notifications",
      message: z.object({
        id: z.string(),
        template: z.enum(["welcome", "receipt", "flaky", "exhaust", "expire"]),
      }),
      errors: {
        UnsupportedTemplate: true,
        ProviderRejected: z.object({ code: z.string() }),
      },
      defaultTtl: 60,
      retention: 3600,
      deadLetterRetention: 3600,
    });

    const enqueueWf = defineWorkflow({
      name: "enqueue-wf",
      args: z.object({
        key: z.string(),
        items: z.array(
          z.object({
            id: z.string(),
            template: z.enum([
              "welcome",
              "receipt",
              "flaky",
              "exhaust",
              "expire",
            ]),
            priority: z.number().optional(),
            delay: z.number().optional(),
            ttl: z.number().nullable().optional(),
          }),
        ),
        passivateAfter: z.boolean().optional(),
      }),
      metadata: z.undefined(),
      result: z.object({ enqueued: z.number() }),
      identity: {
        schema: z.object({ key: z.string() }),
        deriveIdentity: ({ args }) => ({ key: args.key }),
        deriveIdempotencyKey: (id) => `enq:${id.key}`,
      },
      evictAfterSeconds: 0.02,
      queues: { notifications },
      async execute(ctx) {
        for (const item of ctx.args.items) {
          ctx.queues.notifications.enqueue(
            { id: item.id, template: item.template },
            {
              priority: item.priority,
              delay: item.delay,
              ttl: item.ttl,
            },
          );
        }
        if (ctx.args.passivateAfter) {
          await ctx.sleep(0.06);
        }
        return { enqueued: ctx.args.items.length };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { enqueueWf },
      gcIntervalSeconds: null,
      // It writes to storage directly, unannounced, as an outside process
      // might: only the fallback wake finds those writes.
      polling: { fallbackIntervalMs: 100 },
    });

    await engine.start();

    try {
      // A. Enqueue 3 priority-ordered messages BEFORE starting handler + verify replay dedup via passivation
      const prioRes = await engine.workflows.enqueueWf.execute(
        {
          key: "batch-prio",
          passivateAfter: true,
          items: [
            { id: "low", template: "welcome", priority: 1 },
            { id: "high", template: "welcome", priority: 100 },
            { id: "mid", template: "welcome", priority: 50 },
          ],
        },
        { metadata: undefined },
      );
      assert.equal(prioRes.ok, true);

      // Enqueue short-TTL message that will expire before handler starts
      await engine.workflows.enqueueWf.execute(
        {
          key: "batch-ttl",
          items: [{ id: "ttl-1", template: "expire", priority: 0, ttl: 0.06 }],
        },
        { metadata: undefined },
      );

      // Wait for ttl-1 to expire before enqueueing the delayed item and registering handler
      await new Promise((r) => setTimeout(r, 100));

      // Enqueue delayed message (0.25s from now) + flaky + handler_reject + max_attempts
      const delayEnqueuedAt = Date.now();
      const mixedRes = await engine.workflows.enqueueWf.execute(
        {
          key: "batch-mixed",
          items: [
            { id: "delayed", template: "welcome", priority: 200, delay: 0.25 },
            { id: "flaky-1", template: "flaky", priority: 0 },
            { id: "reject-1", template: "receipt", priority: 0 },
            { id: "exhaust-1", template: "exhaust", priority: 0 },
          ],
        },
        { metadata: undefined },
      );
      assert.equal(mixedRes.ok, true);

      const processedOrder: string[] = [];
      const delayedClaimedAt: number[] = [];
      let flakyCount = 0;
      let allowExhaustSucceed = false;
      let allowExpireSucceed = false;

      const unsub = engine.queues.notifications.registerHandler(
        async (ctx) => {
          if (ctx.message.id === "delayed") {
            delayedClaimedAt.push(Date.now() - delayEnqueuedAt);
          }
          if (ctx.message.template === "receipt") {
            throw ctx.errors.UnsupportedTemplate("Receipts disabled", {
              deadLetter: true,
            });
          }
          if (ctx.message.template === "flaky") {
            flakyCount += 1;
            if (flakyCount === 1) {
              throw ctx.errors.ProviderRejected(
                "Temporary 503",
                { code: "503" },
                { deadLetter: false },
              );
            }
          }
          if (ctx.message.template === "exhaust" && !allowExhaustSucceed) {
            throw new Error("Always failing until operator retries");
          }
          if (ctx.message.template === "expire" && !allowExpireSucceed) {
            throw new Error("Should not run before TTL expiry");
          }
          processedOrder.push(ctx.message.id);
        },
        {
          maxConcurrent: 1,
          retryPolicy: {
            maxAttempts: 2,
            intervalSeconds: 0.02,
            backoffRate: 1,
            maxIntervalSeconds: 1,
            timeoutSeconds: 5,
          },
        },
      );

      // Wait for high/mid/low/flaky-1/delayed to succeed and reject-1/exhaust-1/ttl-1 to dead-letter
      await waitForCondition(async () => {
        const dlCount = await engine.queues.notifications.deadLetters.count();
        return processedOrder.length >= 5 && dlCount === 3;
      });

      // Verify exact priority ordering for the first 3 immediately-eligible items & replay dedup (no duplicates!)
      assert.deepEqual(processedOrder.slice(0, 3), ["high", "mid", "low"]);
      assert.equal(
        processedOrder.filter((x) => x === "high").length,
        1,
        "Replay must not double-enqueue messages",
      );
      assert.ok(processedOrder.includes("flaky-1"));
      assert.ok(processedOrder.includes("delayed"));
      assert.ok(
        (delayedClaimedAt[0] ?? 0) >= 200,
        `Expected delayed message to wait >= 200ms, got ${delayedClaimedAt[0]}ms`,
      );
      assert.equal(flakyCount, 2);

      // Verify dead-letter reasons and recorded attempts
      const rejectDls = await engine.queues.notifications.deadLetters.find(
        ({ reason }) => eq(reason, "handler_reject"),
        { fields: { id: true, payload: true, reason: true, attemptCount: true } },
      );
      assert.equal(rejectDls.length, 1);
      assert.equal(rejectDls[0]!.row.payload.id, "reject-1");
      assert.equal(rejectDls[0]!.row.attemptCount, 1);
      const rejectAtts = await rejectDls[0]!.attempts.find({
        fields: { attemptNumber: true, error: true, deadLetter: true },
      });
      assert.equal(rejectAtts.length, 1);
      assert.equal(rejectAtts[0]!.row.error?.code, "UnsupportedTemplate");
      assert.equal(rejectAtts[0]!.row.deadLetter, true);

      const exhaustDls = await engine.queues.notifications.deadLetters.find(
        ({ reason }) => eq(reason, "max_attempts"),
        { fields: { id: true, payload: true, attemptCount: true } },
      );
      assert.equal(exhaustDls.length, 1);
      assert.equal(exhaustDls[0]!.row.payload.id, "exhaust-1");
      assert.equal(exhaustDls[0]!.row.attemptCount, 2);
      const exhaustAttCount = await exhaustDls[0]!.attempts.count();
      assert.equal(exhaustAttCount, 2);

      const ttlDls = await engine.queues.notifications.deadLetters.find(
        ({ reason }) => eq(reason, "ttl_expired"),
        { fields: { id: true, payload: true, reason: true } },
      );
      assert.equal(ttlDls.length, 1);
      assert.equal(ttlDls[0]!.row.payload.id, "ttl-1");

      // Operator retries `exhaust-1` (preserves original TTL window) and `ttl-1` (overrides TTL)
      allowExhaustSucceed = true;
      allowExpireSucceed = true;

      const retryExhaust = await exhaustDls[0]!.retry();
      assert.deepEqual(retryExhaust, { status: "retried" });
      assert.deepEqual(await exhaustDls[0]!.retry(), { status: "not_found" });

      const retryTtl = await ttlDls[0]!.retry({ ttl: 30 });
      assert.deepEqual(retryTtl, { status: "retried" });

      await waitForCondition(
        () =>
          processedOrder.includes("exhaust-1") &&
          processedOrder.includes("ttl-1"),
      );

      // Operator purges `reject-1`
      const purgeRes = await rejectDls[0]!.purge();
      assert.deepEqual(purgeRes, { status: "purged" });
      assert.deepEqual(await rejectDls[0]!.purge(), { status: "not_found" });
      assert.equal(await engine.queues.notifications.deadLetters.count(), 0);

      // Verify `invalid_payload` dead-letter reason when malformed payload exists in DB
      const qTables = queueTableNames("notifications");
      await db.query(
        `INSERT INTO "s5_queues"."${qTables.live}" (id, payload, priority)
         VALUES ($1, $2::jsonb, 0)`,
        ["corrupt-msg-1", JSON.stringify({ id: 999, template: "bad_enum" })],
      );

      await waitForCondition(async () => {
        const bad = await engine.queues.notifications.deadLetters.find(
          ({ reason }) => eq(reason, "invalid_payload"),
          { fields: { id: true, reason: true } },
        );
        return bad.length === 1 && bad[0]!.row.id === "corrupt-msg-1";
      });

      unsub();
    } finally {
      await engine.shutdown();
      await driver.close();
      await db.close();
    }
  });

  it("3. Topics: xid8 watermarks, SQL filter, single & batch consumers, retry/skip/halt, operator skip/delete, active-standby lock & onOffsetExpired", async () => {
    const db = new PGlite();
    const driver = createPgliteDriver({ db, schemaName: "s5_topics" });

    const orderEvents = defineTopic({
      name: "orderEvents",
      record: z.object({
        orderId: z.string(),
        kind: z.enum(["confirmed", "shipped"]),
        behavior: z
          .enum(["ok", "retry_once", "skip_me", "halt_me"])
          .optional(),
      }),
      metadata: z.object({
        tenantId: z.string(),
        region: z.enum(["eu", "us"]),
      }),
      retention: 1,
    });

    const publishWf = defineWorkflow({
      name: "publish-wf",
      args: z.object({
        batchKey: z.string(),
        passivateAfter: z.boolean().optional(),
        records: z.array(
          z.object({
            orderId: z.string(),
            kind: z.enum(["confirmed", "shipped"]),
            behavior: z
              .enum(["ok", "retry_once", "skip_me", "halt_me"])
              .optional(),
            tenantId: z.string(),
            region: z.enum(["eu", "us"]),
          }),
        ),
      }),
      metadata: z.undefined(),
      result: z.object({ count: z.number() }),
      identity: {
        schema: z.object({ batchKey: z.string() }),
        deriveIdentity: ({ args }) => ({ batchKey: args.batchKey }),
        deriveIdempotencyKey: (id) => `pub:${id.batchKey}`,
      },
      evictAfterSeconds: 0.02,
      topics: { events: orderEvents },
      async execute(ctx) {
        for (const r of ctx.args.records) {
          ctx.topics.events.publish(
            { orderId: r.orderId, kind: r.kind, behavior: r.behavior },
            { metadata: { tenantId: r.tenantId, region: r.region } },
          );
        }
        if (ctx.args.passivateAfter) {
          await ctx.sleep(0.06);
        }
        return { count: ctx.args.records.length };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { publishWf },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });

    await engine.start();

    try {
      // Publish initial batch with passivation to verify replay dedup on topics
      const pub1 = await engine.workflows.publishWf.execute(
        {
          batchKey: "b1",
          passivateAfter: true,
          records: [
            { orderId: "o1", kind: "confirmed", region: "us", tenantId: "t1" }, // filtered out by EU filter
            {
              orderId: "o2",
              kind: "confirmed",
              behavior: "retry_once",
              region: "eu",
              tenantId: "t1",
            },
            {
              orderId: "o3",
              kind: "confirmed",
              behavior: "skip_me",
              region: "eu",
              tenantId: "t1",
            },
            {
              orderId: "o4",
              kind: "confirmed",
              behavior: "halt_me",
              region: "eu",
              tenantId: "t1",
            },
            {
              orderId: "o5",
              kind: "confirmed",
              behavior: "ok",
              region: "eu",
              tenantId: "t1",
            },
            { orderId: "o6", kind: "shipped", region: "eu", tenantId: "t1" }, // filtered out by confirmed filter
          ],
        },
        { metadata: undefined },
      );
      assert.equal(pub1.ok, true);

      // Single-record SQL-filtered consumer (EU + confirmed)
      const singleSeen: string[] = [];
      let o2Attempts = 0;

      const unsubSingle = engine.topics.orderEvents.registerConsumer(
        "eu-confirmed",
        async (ctx) => {
          if (ctx.record.behavior === "retry_once" && ++o2Attempts === 1) {
            throw ctx.errors.TempDown("retry once", { action: "retry" });
          }
          if (ctx.record.behavior === "skip_me") {
            throw ctx.errors.BadOrder(
              "skip bad record",
              { offsetId: ctx.id },
              { action: "skip" },
            );
          }
          if (ctx.record.behavior === "halt_me") {
            throw ctx.errors.BadOrder(
              "halt on o4",
              { offsetId: ctx.id },
              { action: "halt" },
            );
          }
          singleSeen.push(ctx.record.orderId);
        },
        {
          errors: {
            BadOrder: z.object({ offsetId: z.number() }),
            TempDown: true,
          },
          filter: ({ record, metadata }) =>
            and(eq(record.kind, "confirmed"), eq(metadata.region, "eu")),
          retryPolicy: {
            maxAttempts: 3,
            intervalSeconds: 0.02,
            backoffRate: 1,
            maxIntervalSeconds: 1,
          },
          onRetriesExhausted: "halt",
          onOffsetExpired: "skip",
        },
      );

      // Standby consumer with the SAME name should NOT receive records while primary holds lock
      const standbySeen: string[] = [];
      const unsubStandby = engine.topics.orderEvents.registerConsumer(
        "eu-confirmed",
        async (ctx) => {
          standbySeen.push(ctx.record.orderId);
        },
        {
          filter: ({ record, metadata }) =>
            and(eq(record.kind, "confirmed"), eq(metadata.region, "eu")),
          retryPolicy: { maxAttempts: 1, intervalSeconds: 0.02 },
        },
      );

      // Wait until consumer processes o2, skips o3, and halts on o4
      const consumerHandle =
        engine.topics.orderEvents.consumers.get("eu-confirmed");
      await waitForCondition(async () => {
        const row = await consumerHandle.fetchRow();
        return row?.status === "halted";
      });

      assert.deepEqual(singleSeen, ["o2"]);
      assert.equal(standbySeen.length, 0);
      assert.equal(o2Attempts, 2);

      const haltedRow = await consumerHandle.fetchRow();
      assert.equal(haltedRow?.status, "halted");
      assert.equal(haltedRow?.lastError?.type, "BadOrder");
      assert.ok((await consumerHandle.attempts.count()) >= 3);

      // Operator calls skip() -> unblocks consumer, delivers o5, and leapfrogs past non-matching o6!
      const skipRes = await consumerHandle.skip();
      assert.deepEqual(skipRes, { status: "skipped" });

      await waitForCondition(async () => {
        const row = await consumerHandle.fetchRow();
        return singleSeen.includes("o5") && (row?.lastId ?? 0) >= 6;
      });
      assert.deepEqual(singleSeen, ["o2", "o5"]);

      // Failover: unsubscribe primary, publish o7 -> standby acquires lock and delivers o7!
      unsubSingle();
      await new Promise((r) => setTimeout(r, 80));

      await engine.workflows.publishWf.execute(
        {
          batchKey: "b2",
          records: [
            { orderId: "o7", kind: "confirmed", region: "eu", tenantId: "t1" },
          ],
        },
        { metadata: undefined },
      );

      await waitForCondition(() => standbySeen.includes("o7"));
      assert.deepEqual(standbySeen, ["o7"]);
      unsubStandby();

      // Batch consumer: maxRecords: 3 OR intervalSeconds: 0.12
      // Currently 7 records exist in topic -> should flush in batches of [3, 3, 1]!
      const batches: string[][] = [];
      const unsubBatch = engine.topics.orderEvents.registerBatchConsumer(
        "warehouse-batch",
        async (ctx) => {
          batches.push(ctx.records.map((r) => r.record.orderId));
        },
        {
          batch: { maxRecords: 3, intervalSeconds: 0.12 },
          retryPolicy: { maxAttempts: 3, intervalSeconds: 0.02 },
        },
      );

      await waitForCondition(
        () => batches.reduce((acc, b) => acc + b.length, 0) === 7,
      );
      assert.deepEqual(
        batches.flat(),
        ["o1", "o2", "o3", "o4", "o5", "o6", "o7"],
      );
      assert.equal(batches[0]!.length, 3);
      assert.equal(batches[1]!.length, 3);
      assert.equal(batches[2]!.length, 1);
      unsubBatch();

      // Test `onOffsetExpired` ("halt" vs "skip"):
      // Both `exp-halt` and `exp-skip` read up to o7 first, then disconnect.
      const expHaltSeen: string[] = [];
      const expSkipSeen: string[] = [];
      const unsubExpHalt1 = engine.topics.orderEvents.registerConsumer(
        "exp-halt",
        async (ctx) => {
          expHaltSeen.push(ctx.record.orderId);
        },
        {
          retryPolicy: { maxAttempts: 1, intervalSeconds: 0.02 },
          onOffsetExpired: "halt",
        },
      );
      const unsubExpSkip1 = engine.topics.orderEvents.registerConsumer(
        "exp-skip",
        async (ctx) => {
          expSkipSeen.push(ctx.record.orderId);
        },
        {
          retryPolicy: { maxAttempts: 1, intervalSeconds: 0.02 },
          onOffsetExpired: "skip",
        },
      );
      await waitForCondition(
        () => expHaltSeen.length === 7 && expSkipSeen.length === 7,
      );
      unsubExpHalt1();
      unsubExpSkip1();
      await new Promise((r) => setTimeout(r, 80));

      // Publish o8, o9, backdate them past retention (1s), run GC sweep, then publish o10
      await engine.workflows.publishWf.execute(
        {
          batchKey: "b3-expire",
          records: [
            { orderId: "o8", kind: "confirmed", region: "eu", tenantId: "t1" },
            { orderId: "o9", kind: "confirmed", region: "eu", tenantId: "t1" },
          ],
        },
        { metadata: undefined },
      );

      const tTables = topicTableNames("orderEvents");
      await db.query(
        `UPDATE "s5_topics"."${tTables.records}"
         SET created_at = NOW() - INTERVAL '10 seconds'`,
      );
      const swept = await engine.runGarbageCollection();
      assert.equal(swept, 9);

      await engine.workflows.publishWf.execute(
        {
          batchKey: "b4-live",
          records: [
            { orderId: "o10", kind: "confirmed", region: "eu", tenantId: "t1" },
          ],
        },
        { metadata: undefined },
      );

      // Re-register `exp-skip` -> automatically skips expired o8..o9 and reads o10
      const unsubExpSkip2 = engine.topics.orderEvents.registerConsumer(
        "exp-skip",
        async (ctx) => {
          expSkipSeen.push(ctx.record.orderId);
        },
        {
          retryPolicy: { maxAttempts: 1, intervalSeconds: 0.02 },
          onOffsetExpired: "skip",
        },
      );
      await waitForCondition(() => expSkipSeen.includes("o10"));
      assert.equal(expSkipSeen.includes("o8"), false);
      assert.equal(expSkipSeen.includes("o10"), true);
      unsubExpSkip2();

      // Re-register `exp-halt` -> transitions to `offset_expired`; operator skip() resumes and delivers o10!
      const unsubExpHalt2 = engine.topics.orderEvents.registerConsumer(
        "exp-halt",
        async (ctx) => {
          expHaltSeen.push(ctx.record.orderId);
        },
        {
          retryPolicy: { maxAttempts: 1, intervalSeconds: 0.02 },
          onOffsetExpired: "halt",
        },
      );
      const expHaltHandle =
        engine.topics.orderEvents.consumers.get("exp-halt");
      await waitForCondition(async () => {
        const row = await expHaltHandle.fetchRow();
        return row?.status === "offset_expired";
      });
      assert.equal(expHaltSeen.includes("o10"), false);

      await expHaltHandle.skip();
      await waitForCondition(() => expHaltSeen.includes("o10"));
      assert.equal(expHaltSeen.includes("o10"), true);
      unsubExpHalt2();

      // Operator delete() removes consumer row & attempts
      const delRes = await consumerHandle.delete();
      assert.deepEqual(delRes, { status: "deleted" });
      assert.deepEqual(await consumerHandle.delete(), { status: "not_found" });
      assert.equal(await consumerHandle.fetchRow(), undefined);
    } finally {
      await engine.shutdown();
      await driver.close();
      await db.close();
    }
  });

  it("4. Schedules (`defineSchedule` + `ctx.schedules`) & in-body `ctx.ticks` with passivation/replay", async () => {
    const db = new PGlite();
    const driver = createPgliteDriver({ db, schemaName: "s5_schedules" });

    const billingRun = defineWorkflow({
      name: "billing-run",
      args: z.object({ accountId: z.string(), periodIso: z.string(), tickIndex: z.number() }),
      metadata: z.object({ tier: z.enum(["standard", "enterprise"]) }),
      result: z.object({ invoiceId: z.string() }),
      identity: {
        schema: z.object({ accountId: z.string(), periodIso: z.string() }),
        deriveIdentity: ({ args }) => ({
          accountId: args.accountId,
          periodIso: args.periodIso,
        }),
        deriveIdempotencyKey: (id) => `billing:${id.accountId}:${id.periodIso}`,
      },
      async execute(ctx) {
        return {
          invoiceId: `inv:${ctx.args.accountId}:${ctx.args.tickIndex}:${ctx.args.periodIso}`,
        };
      },
    });

    const accountBillingSchedule = defineSchedule({
      name: "account-billing",
      workflow: billingRun,
      params: z.object({ accountId: z.string(), hourUtc: z.number() }),
      metadata: z.object({ createdBy: z.string() }),
      identity: {
        schema: z.object({ accountId: z.string() }),
        deriveIdentity: ({ params }) => ({ accountId: params.accountId }),
        deriveIdempotencyKey: (id) => `acct-billing:${id.accountId}`,
      },
      expression: ({ params }) => `0 ${params.hourUtc} * * *`,
      timezone: "UTC",
      start: ({ tick, params }) => ({
        args: {
          accountId: params.accountId,
          periodIso: tick.scheduledAt.toISOString(),
          tickIndex: tick.index,
        },
        metadata: { tier: "enterprise" as const },
      }),
    });

    const onboardAccount = defineWorkflow({
      name: "onboard-account",
      args: z.object({ accountId: z.string(), hourUtc: z.number() }),
      metadata: z.undefined(),
      result: z.object({ scheduleKey: z.string() }),
      identity: {
        schema: z.object({ accountId: z.string() }),
        deriveIdentity: ({ args }) => ({ accountId: args.accountId }),
        deriveIdempotencyKey: (id) => `onboard:${id.accountId}`,
      },
      schedules: { billing: accountBillingSchedule },
      async execute(ctx) {
        const sched = ctx.schedules.billing.create(
          { accountId: ctx.args.accountId, hourUtc: ctx.args.hourUtc },
          { metadata: { createdBy: "onboarding" } },
        );
        return { scheduleKey: sched.idempotencyKey };
      },
    });

    let tickStepExecutions = 0;
    const recordTickStep = defineStep({
      name: "record-tick",
      args: z.object({ index: z.number(), iso: z.string() }),
      result: z.object({ recorded: z.string() }),
      async execute({ args }) {
        tickStepExecutions += 1;
        return { recorded: `${args.index}:${args.iso}` };
      },
    });

    const tickPollerWf = defineWorkflow({
      name: "tick-poller",
      args: z.object({ key: z.string(), resumeAtIso: z.string() }),
      metadata: z.undefined(),
      result: z.object({
        ticks: z.array(
          z.object({
            index: z.number(),
            scheduledAtIso: z.string(),
            secondsUntilNext: z.number(),
            stepOutput: z.string(),
          }),
        ),
      }),
      identity: {
        schema: z.object({ key: z.string() }),
        deriveIdentity: ({ args }) => ({ key: args.key }),
        deriveIdempotencyKey: (id) => `poller:${id.key}`,
      },
      evictAfterSeconds: 0.02,
      steps: { recordTick: recordTickStep },
      async execute(ctx) {
        const seen: {
          index: number;
          scheduledAtIso: string;
          secondsUntilNext: number;
          stepOutput: string;
        }[] = [];

        const ticks = ctx.ticks("*/5 * * * *", {
          timezone: "UTC",
          resumeAt: new Date(ctx.args.resumeAtIso),
        });

        for await (const tick of ticks) {
          const stepRes = await ctx.steps.recordTick({
            index: tick.index,
            iso: tick.scheduledAt.toISOString(),
          });
          seen.push({
            index: tick.index,
            scheduledAtIso: tick.scheduledAt.toISOString(),
            secondsUntilNext: tick.secondsUntilNext,
            stepOutput: stepRes.recorded,
          });
          // Trigger passivation after tick 1 so ticks 0..1 replay deterministically before tick 2!
          if (tick.index === 1) {
            await ctx.sleep(0.06);
          }
          if (tick.index >= 2) {
            ticks.cancel();
            break;
          }
        }

        return { ticks: seen };
      },
    });

    const engine = new WorkflowEngine({
      driver,
      workflows: { billingRun, onboardAccount, tickPollerWf },
      schedules: { accountBilling: accountBillingSchedule },
      gcIntervalSeconds: null,
      // It writes to storage directly, unannounced, as an outside process
      // might: only the fallback wake finds those writes.
      polling: { fallbackIntervalMs: 100 },
    });

    await engine.start();

    try {
      // A. Create schedule from inside a workflow body (`ctx.schedules.billing.create`)
      const onboardRes = await engine.workflows.onboardAccount.execute(
        { accountId: "acct-42", hourUtc: 6 },
        { metadata: undefined },
      );
      assert.equal(onboardRes.ok, true);
      if (onboardRes.ok) {
        assert.equal(onboardRes.data.scheduleKey, "acct-billing:acct-42");
      }

      const schedHandle = engine.schedules["account-billing"].get({
        accountId: "acct-42",
      });
      const initialRow = await schedHandle.fetchRow();
      assert.equal(initialRow?.status, "active");
      assert.equal(initialRow?.expression, "0 6 * * *");
      assert.equal(initialRow?.timezone, "UTC");
      assert.ok(initialRow?.nextTickAt instanceof Date);
      assert.ok(initialRow!.nextTickAt!.getTime() > Date.now() - 1000);

      // Backdate `next_tick_at` to the most recent past 06:00 UTC slot so exactly ONE tick is due!
      const schedTables = scheduleTableNames("account-billing");
      const nowUtc = new Date();
      const candidateSlot = new Date(
        Date.UTC(
          nowUtc.getUTCFullYear(),
          nowUtc.getUTCMonth(),
          nowUtc.getUTCDate(),
          6,
          0,
          0,
          0,
        ),
      );
      if (candidateSlot.getTime() > nowUtc.getTime() - 60_000) {
        candidateSlot.setUTCDate(candidateSlot.getUTCDate() - 1);
      }
      const nominalSlot = candidateSlot.toISOString();
      const expectedNextSlot = new Date(
        candidateSlot.getTime() + 86_400_000,
      ).toISOString();
      await db.query(
        `UPDATE "s5_schedules"."${schedTables.live}"
         SET next_tick_at = $1::timestamptz
         WHERE idempotency_key = $2`,
        [nominalSlot, "acct-billing:acct-42"],
      );

      // Wait for target `billing-run` workflow to complete for that exact nominal slot!
      const billingHandle = engine.workflows.billingRun.get({
        accountId: "acct-42",
        periodIso: nominalSlot,
      });
      await waitForCondition(async () => {
        const row = await billingHandle.fetchRow({ fields: { status: true } });
        return row?.status === "completed";
      });
      const billingResult = await billingHandle.wait();
      assert.equal(billingResult.ok, true);
      if (billingResult.ok) {
        assert.equal(
          billingResult.data.invoiceId,
          `inv:acct-42:0:${nominalSlot}`,
        );
      }

      // Schedule row advanced `lastTickAt` and `nextTickAt` cleanly
      const afterTickRow = await schedHandle.fetchRow();
      assert.equal(afterTickRow?.lastTickAt?.toISOString(), nominalSlot);
      assert.equal(
        afterTickRow?.nextTickAt?.toISOString(),
        expectedNextSlot,
      );

      // Pause -> backdate -> must NOT fire while paused!
      assert.deepEqual(await schedHandle.pause(), { status: "paused" });
      const pausedSlot = new Date(
        candidateSlot.getTime() - 86_400_000,
      ).toISOString();
      await db.query(
        `UPDATE "s5_schedules"."${schedTables.live}"
         SET next_tick_at = $1::timestamptz
         WHERE idempotency_key = $2`,
        [pausedSlot, "acct-billing:acct-42"],
      );
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        await engine.workflows.billingRun
          .get({ accountId: "acct-42", periodIso: pausedSlot })
          .fetchRow(),
        undefined,
      );

      // Resume -> recomputes future `nextTickAt` (does not fire stale paused slot)
      assert.deepEqual(await schedHandle.resume(), { status: "active" });
      const resumedRow = await schedHandle.fetchRow();
      assert.equal(resumedRow?.status, "active");
      assert.ok(
        resumedRow?.nextTickAt &&
          resumedRow.nextTickAt.getTime() > Date.now(),
      );

      // Delete -> archives cleanly
      assert.deepEqual(await schedHandle.delete(), { status: "deleted" });
      const deletedRow = await schedHandle.fetchRow();
      assert.equal(deletedRow?.status, "deleted");

      // B. In-body `ctx.ticks` with deterministic replay across passivation
      const resumeAt = new Date(Date.now() - 20 * 60_000);
      // Align resumeAt to an exact 5-minute mark so expected tick timestamps are trivial to verify
      const alignedResumeMs =
        Math.floor(resumeAt.getTime() / (5 * 60_000)) * (5 * 60_000);
      const alignedResume = new Date(alignedResumeMs);

      const pollRes = await engine.workflows.tickPollerWf.execute(
        { key: "poll-1", resumeAtIso: alignedResume.toISOString() },
        { metadata: undefined },
      );
      assert.equal(pollRes.ok, true);
      if (pollRes.ok) {
        assert.equal(pollRes.data.ticks.length, 3);
        assert.equal(pollRes.data.ticks[0]!.index, 0);
        assert.equal(
          pollRes.data.ticks[0]!.scheduledAtIso,
          new Date(alignedResumeMs + 5 * 60_000).toISOString(),
        );
        assert.equal(pollRes.data.ticks[0]!.secondsUntilNext, 300);
        assert.equal(pollRes.data.ticks[1]!.index, 1);
        assert.equal(
          pollRes.data.ticks[1]!.scheduledAtIso,
          new Date(alignedResumeMs + 10 * 60_000).toISOString(),
        );
        assert.equal(pollRes.data.ticks[2]!.index, 2);
        assert.equal(
          pollRes.data.ticks[2]!.scheduledAtIso,
          new Date(alignedResumeMs + 15 * 60_000).toISOString(),
        );
      }
      // Step ran exactly 3 times (ticks 0 and 1 replayed from history after passivation!)
      assert.equal(tickStepExecutions, 3);
    } finally {
      await engine.shutdown();
      await driver.close();
      await db.close();
    }
  });
});
