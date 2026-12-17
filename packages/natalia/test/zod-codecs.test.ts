import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  SchemaValidationError,
  WorkflowEngine,
  defineQueue,
  defineRequest,
  defineSchedule,
  defineStep,
  defineTopic,
  defineWorkflow,
} from "../src";
import { and, eq } from "../src/search";
import {
  createCompensationTestHarness,
  createMemoryDriver,
  createTestHarness,
  evaluateSchedule,
} from "../src/testing";

const isoDateCodec = z.codec(z.iso.datetime(), z.date(), {
  decode: (iso) => new Date(iso),
  encode: (date) => date.toISOString(),
});

const bigintCodec = z.codec(z.string().regex(/^-?\d+$/), z.bigint(), {
  decode: (s) => BigInt(s),
  encode: (n) => n.toString(),
});

const stringMapCodec = z.codec(
  z.array(z.tuple([z.string(), z.string()])),
  z.map(z.string(), z.string()),
  {
    decode: (entries) => new Map(entries),
    encode: (map) => [...map.entries()],
  },
);

const stringSetCodec = z.codec(z.array(z.string()), z.set(z.string()), {
  decode: (items) => new Set(items),
  encode: (set) => [...set],
});

describe("Zod v4 bidirectional codecs", () => {
  describe("eager definition-time validation", () => {
    it("rejects unidirectional .transform() across define* builders", () => {
      const badTransform = z.string().transform((s) => s.toUpperCase());
      const nestedTransform = z.object({
        items: z.array(z.object({ label: badTransform })).optional(),
      });

      assert.throws(
        () =>
          defineWorkflow({
            name: "bad-wf-args",
            args: nestedTransform as never,
            metadata: z.undefined(),
            result: z.void(),
            async execute() {},
          }),
        (err: unknown) => err instanceof TypeError && /transform/.test(err.message),
      );

      assert.throws(
        () =>
          defineStep({
            name: "bad-step-result",
            args: z.undefined(),
            result: badTransform as never,
            async execute() {
              return "" as never;
            },
          }),
        (err: unknown) => err instanceof TypeError && /transform/.test(err.message),
      );

      assert.throws(
        () =>
          defineRequest({
            name: "bad-req-payload",
            payload: badTransform as never,
            response: z.void(),
          }),
        (err: unknown) => err instanceof TypeError && /transform/.test(err.message),
      );

      assert.throws(
        () =>
          defineQueue({
            name: "bad-queue-msg",
            message: badTransform as never,
          }),
        (err: unknown) => err instanceof TypeError && /transform/.test(err.message),
      );

      assert.throws(
        () =>
          defineTopic({
            name: "bad-topic-rec",
            record: badTransform as never,
          }),
        (err: unknown) => err instanceof TypeError && /transform/.test(err.message),
      );

      assert.throws(
        () =>
          defineWorkflow({
            name: "bad-channel-transform",
            args: z.undefined(),
            metadata: z.undefined(),
            result: z.void(),
            channels: { ch: badTransform as never },
            async execute() {},
          }),
        (err: unknown) => err instanceof TypeError && /transform/.test(err.message),
      );

      assert.throws(
        () =>
          defineWorkflow({
            name: "bad-error-transform",
            args: z.undefined(),
            metadata: z.undefined(),
            result: z.void(),
            errors: { Boom: badTransform as never },
            async execute() {},
          }),
        (err: unknown) => err instanceof TypeError && /transform/.test(err.message),
      );
    });

    it("rejects non-JSON wire types and z.coerce.* at definition time", () => {
      const rejected = [
        z.date(),
        z.coerce.date(),
        z.coerce.number(),
        z.bigint(),
        z.map(z.string(), z.string()),
        z.set(z.string()),
        z.nan(),
        z.unknown(),
        z.any(),
        z.symbol(),
        z.literal(1n),
        z.pipe(z.string(), z.date() as never),
      ];
      for (const schema of rejected) {
        assert.throws(
          () =>
            defineStep({
              name: "rejected-wire",
              args: schema as never,
              result: z.void(),
              async execute() {},
            }),
          TypeError,
        );
      }
    });

    it("accepts codecs, overwrite, z.json(), plain JSON pipes, and recursive z.lazy()", () => {
      type JsonTree = {
        readonly name: string;
        readonly children?: readonly JsonTree[];
      };
      const treeSchema: z.ZodType<JsonTree, JsonTree> = z.lazy(() =>
        z.object({
          name: z.string(),
          children: z.array(treeSchema).optional(),
        }),
      );

      const okStep = defineStep({
        name: "accepted-codec-step",
        args: z.object({
          at: isoDateCodec,
          big: bigintCodec,
          map: stringMapCodec,
          set: stringSetCodec,
          trimmed: z.string().trim().pipe(z.string().min(1)),
          upper: z.string().overwrite((s) => s.toUpperCase()),
          raw: z.json(),
          tree: treeSchema,
        }),
        result: z.void(),
        async execute() {},
      });
      assert.equal(okStep.name, "accepted-codec-step");
    });
  });

  describe("round-trip codecs across workflow, steps, child, primitives, and search", () => {
    it("round-trips Date, bigint, Map, and Set through storage while search matches raw JSON", async () => {
      const driver = createMemoryDriver();
      const bigVal = 9_007_199_254_740_993n;
      const startAt = new Date("2026-06-15T10:00:00.000Z");
      const metaAt = new Date("2026-06-15T09:00:00.000Z");

      const bumpStep = defineStep({
        name: "codec-bump-step",
        args: z.object({ amount: bigintCodec, at: isoDateCodec }),
        result: z.object({ nextAmount: bigintCodec, tags: stringSetCodec }),
        async execute({ args }) {
          assert.equal(typeof args.amount, "bigint");
          assert.ok(args.at instanceof Date);
          return {
            nextAmount: args.amount + 2n,
            tags: new Set(["alpha", "beta"]),
          };
        },
      });

      const childWf = defineWorkflow({
        name: "codec-child-wf",
        args: z.object({ labels: stringMapCodec, at: isoDateCodec }),
        metadata: z.object({ createdAt: isoDateCodec }),
        result: z.object({ labels: stringMapCodec }),
        errors: {
          ChildBoom: z.object({ at: isoDateCodec, amount: bigintCodec }),
        },
        async execute(ctx) {
          assert.ok(ctx.args.labels instanceof Map);
          assert.ok(ctx.args.at instanceof Date);
          if (ctx.args.labels.get("fail") === "yes") {
            throw ctx.errors.ChildBoom("boom", {
              at: ctx.args.at,
              amount: bigVal,
            });
          }
          const copy = new Map(ctx.args.labels);
          copy.set("seen", "true");
          return { labels: copy };
        },
      });

      const mainWf = defineWorkflow({
        name: "codec-main-wf",
        args: z.object({
          id: z.string(),
          at: isoDateCodec,
          amount: bigintCodec,
          failChild: z.boolean().optional(),
        }),
        metadata: z.object({ issuedAt: isoDateCodec }),
        result: z.object({
          total: bigintCodec,
          tags: stringSetCodec,
          labels: stringMapCodec,
          receivedAt: isoDateCodec,
        }),
        identity: {
          schema: z.object({ id: z.string(), at: isoDateCodec }),
          deriveIdentity: ({ args, metadata }) => {
            assert.ok(args.at instanceof Date);
            assert.ok(metadata.issuedAt instanceof Date);
            return { id: args.id, at: args.at };
          },
          deriveIdempotencyKey: (id) => {
            assert.ok(id.at instanceof Date);
            return `${id.id}@${id.at.toISOString()}`;
          },
        },
        errors: {
          MainFail: z.object({ at: isoDateCodec, amount: bigintCodec }),
        },
        channels: {
          inbox: z.object({ receivedAt: isoDateCodec }),
        },
        attributes: {
          state: z.object({ tags: stringSetCodec }),
        },
        streams: {
          audit: z.object({ amount: bigintCodec }),
        },
        steps: { bumpStep },
        childWorkflows: { childWf },
        async execute(ctx) {
          assert.ok(ctx.args.at instanceof Date);
          assert.equal(typeof ctx.args.amount, "bigint");

          const stepped = await ctx.steps.bumpStep({
            amount: ctx.args.amount,
            at: ctx.args.at,
          });
          assert.equal(typeof stepped.nextAmount, "bigint");
          assert.ok(stepped.tags instanceof Set);

          ctx.attributes.state.set({ tags: stepped.tags });
          ctx.streams.audit.write({ amount: stepped.nextAmount });

          const labels = new Map<string, string>([["k", "v"]]);
          if (ctx.args.failChild) labels.set("fail", "yes");
          const childRes = await ctx.childWorkflows.childWf(
            { labels, at: ctx.args.at },
            { metadata: { createdAt: ctx.args.at } },
          );
          if (!childRes.ok) {
            assert.equal(childRes.status, "failed");
            assert.equal(childRes.error.code, "ChildBoom");
            assert.ok(childRes.error.details.at instanceof Date);
            assert.equal(childRes.error.details.amount, bigVal);
            throw ctx.errors.MainFail("propagated", {
              at: childRes.error.details.at,
              amount: childRes.error.details.amount,
            });
          }
          assert.ok(childRes.result.labels instanceof Map);

          const msg = await ctx.channels.inbox.receive();
          assert.ok(msg.receivedAt instanceof Date);

          return {
            total: stepped.nextAmount,
            tags: stepped.tags,
            labels: childRes.result.labels,
            receivedAt: msg.receivedAt,
          };
        },
      });

      const engine = new WorkflowEngine({
        driver,
        workflows: { mainWf },
        gcIntervalSeconds: null,
      });
      await engine.start();
      try {
        const msgAt = new Date("2026-06-15T11:30:00.000Z");
        const { handle } = await engine.workflows.mainWf.start(
          { id: "ok-1", at: startAt, amount: bigVal },
          { metadata: { issuedAt: metaAt } },
        );

        await handle.channels.inbox.send({ receivedAt: msgAt });
        const result = await handle.wait();
        assert.equal(result.ok, true);
        if (result.ok) {
          assert.equal(result.data.total, bigVal + 2n);
          assert.deepEqual(result.data.tags, new Set(["alpha", "beta"]));
          assert.deepEqual(
            result.data.labels,
            new Map([
              ["k", "v"],
              ["seen", "true"],
            ]),
          );
          assert.deepEqual(result.data.receivedAt, msgAt);
        }

        // Grounding by decoded identity (`Date`) and reading decoded row/attr/stream.
        const grounded = engine.workflows.mainWf.get({ id: "ok-1", at: startAt });
        const row = await grounded.fetchRow();
        assert.ok(row);
        assert.deepEqual(row.args.at, startAt);
        assert.equal(row.args.amount, bigVal);
        assert.deepEqual(row.metadata.issuedAt, metaAt);
        assert.equal(row.result?.total, bigVal + 2n);

        const attr = await grounded.attributes.state.getNowait();
        assert.equal(attr.status, "ok");
        if (attr.status === "ok") {
          assert.deepEqual(attr.value.tags, new Set(["alpha", "beta"]));
        }

        const chunk = await grounded.streams.audit.readNowait(0);
        assert.equal(chunk.status, "read");
        if (chunk.status === "read") {
          assert.equal(chunk.data.amount, bigVal + 2n);
        }

        // Search predicates query raw stored JSON strings while `handle.row` decodes them!
        const found = await engine.workflows.mainWf.find(
          (w) =>
            and(
              eq(w.args.at, startAt.toISOString()),
              eq(w.args.amount, bigVal.toString()),
              eq(w.metadata.issuedAt, metaAt.toISOString()),
            ),
          { fields: { args: true, metadata: true, result: true } },
        );
        assert.equal(found.length, 1);
        assert.ok(found[0]!.row.args.at instanceof Date);
        assert.equal(found[0]!.row.args.amount, bigVal);

        // Declared error details decode back to Date + bigint on both wait() and fetchRow().
        const failRes = await engine.workflows.mainWf.execute(
          { id: "fail-1", at: startAt, amount: bigVal, failChild: true },
          { metadata: { issuedAt: metaAt } },
        );
        assert.equal(failRes.ok, false);
        if (!failRes.ok && failRes.status === "failed") {
          assert.equal(failRes.error.code, "MainFail");
          assert.deepEqual(failRes.error.details.at, startAt);
          assert.equal(failRes.error.details.amount, bigVal);
        }
        const failRow = await engine.workflows.mainWf
          .get({ id: "fail-1", at: startAt })
          .fetchRow();
        assert.ok(failRow?.error);
        assert.deepEqual(failRow.error.details, { at: startAt, amount: bigVal });
      } finally {
        await engine.shutdown();
        await driver.close();
      }
    });

    it("round-trips codecs across requests, queues, topics (with raw JSON filter), and schedules", async () => {
      const driver = createMemoryDriver();
      const at = new Date("2026-07-01T00:00:00.000Z");
      const big = 123_456_789_012_345_678n;

      const req = defineRequest({
        name: "codec-req",
        payload: z.object({ at: isoDateCodec, amount: bigintCodec }),
        response: z.object({ approvedAt: isoDateCodec, approvedAmount: bigintCodec }),
        errors: {
          Denied: z.object({ until: isoDateCodec }),
        },
      });

      const queue = defineQueue({
        name: "codec-queue",
        message: z.object({ at: isoDateCodec, tags: stringSetCodec }),
        defaultTtl: 60,
      });

      const topic = defineTopic({
        name: "codec-topic",
        record: z.object({ at: isoDateCodec, amount: bigintCodec }),
        metadata: z.object({ region: z.string(), taggedAt: isoDateCodec }),
      });

      const wf = defineWorkflow({
        name: "codec-messaging-wf",
        args: z.object({ id: z.string(), at: isoDateCodec }),
        metadata: z.undefined(),
        result: z.object({ approvedAt: isoDateCodec, approvedAmount: bigintCodec }),
        identity: {
          schema: z.object({ id: z.string() }),
          deriveIdentity: ({ args }) => ({ id: args.id }),
          deriveIdempotencyKey: ({ id }) => `msg:${id}`,
        },
        requests: { req },
        queues: { queue },
        topics: { topic },
        async execute(ctx) {
          ctx.queues.queue.enqueue({ at: ctx.args.at, tags: new Set(["q"]) });
          ctx.topics.topic.publish(
            { at: ctx.args.at, amount: big },
            { metadata: { region: "eu", taggedAt: ctx.args.at } },
          );
          ctx.topics.topic.publish(
            { at: ctx.args.at, amount: 0n },
            { metadata: { region: "us", taggedAt: ctx.args.at } },
          );
          return ctx.requests.req({ at: ctx.args.at, amount: big });
        },
      });

      const sched = defineSchedule({
        name: "codec-schedule",
        workflow: wf,
        params: z.object({ baseAt: isoDateCodec }),
        metadata: z.object({ createdAt: isoDateCodec }),
        identity: {
          schema: z.object({ baseAt: isoDateCodec }),
          deriveIdentity: ({ params }) => ({ baseAt: params.baseAt }),
          deriveIdempotencyKey: ({ baseAt }) => `sched:${baseAt.toISOString()}`,
        },
        expression: "0 0 * * *",
        start: ({ tick, params }) => {
          assert.ok(params.baseAt instanceof Date);
          return {
            args: { id: `tick-${tick.index}`, at: params.baseAt },
            metadata: undefined,
          };
        },
      });

      // evaluateSchedule with decoded codec params/metadata
      const ticks = await evaluateSchedule(sched, {
        params: { baseAt: at },
        metadata: { createdAt: at },
        from: new Date("2026-07-01T00:00:00.000Z"),
        count: 1,
      });
      assert.equal(ticks.length, 1);
      assert.equal(ticks[0]!.targetIdempotencyKey, "msg:tick-0");

      const engine = new WorkflowEngine({
        driver,
        workflows: { wf },
        schedules: { sched },
        gcIntervalSeconds: null,
      });
      await engine.start();
      try {
        const seenQueue: Array<{ at: Date; tags: Set<string> }> = [];
        const seenTopic: Array<{ at: Date; amount: bigint; taggedAt: Date }> = [];

        engine.requests["codec-req"].registerHandler(async (ctx) => {
          assert.ok(ctx.payload.at instanceof Date);
          assert.equal(ctx.payload.amount, big);
          return {
            approvedAt: new Date(ctx.payload.at.getTime() + 1_000),
            approvedAmount: ctx.payload.amount + 1n,
          };
        });

        engine.queues["codec-queue"].registerHandler(async (ctx) => {
          assert.ok(ctx.message.at instanceof Date);
          assert.ok(ctx.message.tags instanceof Set);
          seenQueue.push(ctx.message);
        });

        engine.topics["codec-topic"].registerConsumer(
          "eu-only",
          async (ctx) => {
            assert.ok(ctx.record.at instanceof Date);
            assert.equal(typeof ctx.record.amount, "bigint");
            assert.ok(ctx.metadata.taggedAt instanceof Date);
            seenTopic.push({
              at: ctx.record.at,
              amount: ctx.record.amount,
              taggedAt: ctx.metadata.taggedAt,
            });
          },
          {
            // Filter matches raw stored JSON wire representation (`string`)
            filter: ({ record, metadata }) =>
              and(
                eq(record.amount, big.toString()),
                eq(metadata.region, "eu"),
              ),
          },
        );

        const res = await engine.workflows.wf.execute(
          { id: "r1", at },
          { metadata: undefined },
        );
        assert.equal(res.ok, true);
        if (res.ok) {
          assert.equal(res.data.approvedAmount, big + 1n);
          assert.deepEqual(res.data.approvedAt, new Date(at.getTime() + 1_000));
        }

        // Wait briefly for queue and topic handlers to process.
        const deadline = Date.now() + 2_000;
        while ((seenQueue.length === 0 || seenTopic.length === 0) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.equal(seenQueue.length, 1);
        assert.deepEqual(seenQueue[0], { at, tags: new Set(["q"]) });
        assert.equal(seenTopic.length, 1);
        assert.deepEqual(seenTopic[0], { at, amount: big, taggedAt: at });

        // Schedule create + fetchRow with decoded params/metadata.
        const { handle: schedHandle } = await engine.schedules["codec-schedule"].create(
          { baseAt: at },
          { metadata: { createdAt: at } },
        );
        const schedRow = await schedHandle.fetchRow();
        assert.ok(schedRow);
        assert.deepEqual(schedRow.params.baseAt, at);
        assert.deepEqual(schedRow.metadata.createdAt, at);
      } finally {
        await engine.shutdown();
        await driver.close();
      }
    });

    it("exposes decoded values on test harness mocks, spies, and compensation harness", async () => {
      const at = new Date("2026-08-01T12:00:00.000Z");
      const amount = 500_000_000_000_000n;

      const reserve = defineStep({
        name: "harness-codec-reserve",
        args: z.object({ at: isoDateCodec, amount: bigintCodec }),
        result: z.object({ reservedAt: isoDateCodec }),
        compensation: {
          result: z.object({ refundedAt: isoDateCodec, refundedAmount: bigintCodec }),
          async undo(ctx) {
            assert.ok(ctx.args.at instanceof Date);
            assert.equal(ctx.args.amount, amount);
            assert.equal(ctx.info.status, "completed");
            if (ctx.info.status === "completed") {
              assert.ok(ctx.info.result.reservedAt instanceof Date);
            }
            return {
              refundedAt: new Date(ctx.args.at.getTime() + 60_000),
              refundedAmount: ctx.args.amount,
            };
          },
        },
        async execute() {
          throw new Error("should be mocked");
        },
      });

      const queue = defineQueue({
        name: "harness-codec-queue",
        message: z.object({ at: isoDateCodec }),
        defaultTtl: 60,
      });

      const wf = defineWorkflow({
        name: "harness-codec-wf",
        args: z.object({ at: isoDateCodec, amount: bigintCodec }),
        metadata: z.undefined(),
        result: z.object({ reservedAt: isoDateCodec }),
        identity: {
          schema: z.object({ at: isoDateCodec }),
          deriveIdentity: ({ args }) => ({ at: args.at }),
          deriveIdempotencyKey: ({ at: d }) => d.toISOString(),
        },
        steps: { reserve },
        queues: { queue },
        attributes: { latest: z.object({ at: isoDateCodec }) },
        streams: { log: z.object({ amount: bigintCodec }) },
        async execute(ctx) {
          ctx.attributes.latest.set({ at: ctx.args.at });
          ctx.streams.log.write({ amount: ctx.args.amount });
          ctx.queues.queue.enqueue({ at: ctx.args.at });
          return ctx.steps.reserve({ at: ctx.args.at, amount: ctx.args.amount });
        },
      });

      const harness = createTestHarness(wf, {
        steps: {
          reserve: ({ args }) => {
            assert.ok(args.at instanceof Date);
            assert.equal(args.amount, amount);
            return { reservedAt: new Date(args.at.getTime() + 5_000) };
          },
        },
      });
      const res = await harness.execute({ at, amount }, { metadata: undefined });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.deepEqual(res.data.reservedAt, new Date(at.getTime() + 5_000));
      }
      assert.deepEqual(harness.lastRun.attributes.latest.value, { at });
      assert.deepEqual(harness.lastRun.streams.log.written, [{ amount }]);
      assert.deepEqual(harness.lastRun.queues.queue.enqueued, [
        { message: { at }, priority: 0 },
      ]);

      const compHarness = createCompensationTestHarness(reserve);
      const compOutcome = await compHarness.run({
        args: { at, amount },
        info: { status: "completed", result: { reservedAt: at } },
      });
      assert.deepEqual(compOutcome.result, {
        refundedAt: new Date(at.getTime() + 60_000),
        refundedAmount: amount,
      });
    });

    it("throws SchemaValidationError when decoded values fail schema validation", async () => {
      const driver = createMemoryDriver();
      const wf = defineWorkflow({
        name: "codec-validation-err",
        args: z.object({ id: z.string(), at: isoDateCodec }),
        metadata: z.undefined(),
        result: z.void(),
        identity: {
          schema: z.object({ id: z.string() }),
          deriveIdentity: ({ args }) => ({ id: args.id }),
          deriveIdempotencyKey: ({ id }) => id,
        },
        async execute() {},
      });
      const engine = new WorkflowEngine({
        driver,
        workflows: { wf },
        gcIntervalSeconds: null,
      });
      await engine.start();
      try {
        await assert.rejects(
          () =>
            engine.workflows.wf.start(
              { id: "bad", at: "2026-01-01T00:00:00.000Z" as unknown as Date },
              { metadata: undefined },
            ),
          (err: unknown) => err instanceof SchemaValidationError,
        );
      } finally {
        await engine.shutdown();
        await driver.close();
      }
    });
  });
});
