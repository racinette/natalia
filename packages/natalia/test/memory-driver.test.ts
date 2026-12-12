import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "../src";
import { createMemoryDriver } from "../src/drivers/memory";
import { VirtualClock } from "../src/internal/clock";

const add = defineStep({
  name: "add",
  args: z.object({ a: z.number(), b: z.number() }),
  result: z.object({ sum: z.number() }),
  async execute(ctx) {
    return { sum: ctx.args.a + ctx.args.b };
  },
});

let flakyCalls = 0;
const flaky = defineStep({
  name: "flaky",
  args: z.object({}),
  result: z.object({ calls: z.number() }),
  retryPolicy: { intervalSeconds: 60, backoffRate: 2 },
  async execute() {
    flakyCalls += 1;
    if (flakyCalls < 3) throw new Error("transient");
    return { calls: flakyCalls };
  },
});

const wf = defineWorkflow({
  name: "mem-basic",
  args: z.object({ id: z.string(), sleep: z.number().optional(), flaky: z.boolean().optional() }),
  metadata: z.undefined(),
  result: z.object({ sum: z.number(), msg: z.string().optional(), calls: z.number().optional() }),
  identity: {
    schema: z.object({ id: z.string() }),
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => `mem:${id}`,
  },
  channels: { inbox: z.object({ text: z.string() }) },
  steps: { add, flaky },
  async execute(ctx) {
    const { sum } = await ctx.steps.add({ a: 1, b: 2 });
    if (ctx.args.flaky) {
      const r = await ctx.steps.flaky({});
      return { sum, calls: r.calls };
    }
    if (ctx.args.sleep !== undefined) {
      await ctx.sleep(ctx.args.sleep);
      return { sum };
    }
    const msg = await ctx.channels.inbox.receive();
    return { sum, msg: msg.text };
  },
});

const idle = () => new Promise<void>((r) => setImmediate(r));
async function settle(rounds = 20) {
  for (let i = 0; i < rounds; i++) await idle();
}

describe("In-memory driver", () => {
  it("runs steps and channel receives under the system clock", async () => {
    const driver = createMemoryDriver();
    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      gcIntervalSeconds: null,
      polling: { workflowPollIntervalMs: 20, channelPollIntervalMs: 20 },
    });
    await engine.start();
    try {
      const { handle } = await engine.workflows.wf.start({ id: "a" }, { metadata: undefined });
      const sent = await handle.channels.inbox.send({ text: "hi" });
      assert.equal(sent.ok, true);
      assert.deepEqual(await handle.wait(), {
        ok: true,
        status: "completed",
        data: { sum: 3, msg: "hi" },
      });
    } finally {
      await engine.shutdown();
      await driver.close();
    }
  });

  it("sleeps and retries on virtual time", async () => {
    const clock = new VirtualClock(new Date("2026-06-01T00:00:00Z"));
    const driver = createMemoryDriver({ clock });
    const engine = new WorkflowEngine({ driver, workflows: { wf }, gcIntervalSeconds: null });
    await engine.start();
    try {
      const { handle } = await engine.workflows.wf.start(
        { id: "sleepy", sleep: 7 * 86400 },
        { metadata: undefined },
      );
      await settle();
      await clock.advance(7 * 86400 - 1);
      await settle();
      assert.equal((await handle.fetchRow())?.status, "running");
      await clock.advance(1);
      assert.deepEqual(await handle.wait(), { ok: true, status: "completed", data: { sum: 3 } });

      flakyCalls = 0;
      const second = await engine.workflows.wf.start({ id: "flaky", flaky: true }, { metadata: undefined });
      await settle();
      assert.equal(flakyCalls, 1);
      await clock.advance(60);
      await settle();
      assert.equal(flakyCalls, 2);
      await clock.advance(120);
      assert.deepEqual(await second.handle.wait(), {
        ok: true,
        status: "completed",
        data: { sum: 3, calls: 3 },
      });
    } finally {
      await engine.shutdown();
      await driver.close();
    }
  });

  it("rolls back session writes when the session callback or adopted transaction fails", async () => {
    const clock = new VirtualClock();
    const driver = createMemoryDriver({ clock });
    const engine = new WorkflowEngine({ driver, workflows: { wf }, gcIntervalSeconds: null });
    await engine.start();
    try {
      await assert.rejects(
        engine.session(async (s) => {
          await s.workflows.wf.start({ id: "rolled-back" }, { metadata: undefined });
          throw new Error("abort session");
        }),
        /abort session/,
      );
      await assert.rejects(
        driver.transaction(async (tx) => {
          const s = engine.adoptSession(tx);
          await s.workflows.wf.start({ id: "rolled-back-2" }, { metadata: undefined });
          throw new Error("abort app transaction");
        }),
        /abort app transaction/,
      );
      await settle();
      assert.equal(await engine.workflows.wf.count({}), 0);

      await driver.transaction(async (tx) => {
        const s = engine.adoptSession(tx);
        await s.workflows.wf.start({ id: "committed", sleep: 1 }, { metadata: undefined });
      });
      await settle();
      assert.equal(await engine.workflows.wf.count({}), 1);
      await clock.advance(1);
      const result = await engine.workflows.wf.get({ id: "committed" }).wait();
      assert.equal(result.ok, true);
    } finally {
      await engine.shutdown();
      await driver.close();
    }
  });
});
