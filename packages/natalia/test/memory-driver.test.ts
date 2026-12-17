import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "../src";
import { STORAGE_BACKEND_SYMBOL } from "../src/driver";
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
      polling: { fallbackIntervalMs: 60_000 },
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

  it("commits once per sequential step and rides the last settlement onto finalize", async () => {
    const inc = defineStep({
      name: "inc",
      args: z.number(),
      result: z.number(),
      async execute({ args }) {
        return args + 1;
      },
    });
    const seqWf = defineWorkflow({
      name: "mem-seq-commits",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.number(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `seq:${id}`,
      },
      steps: { inc },
      async execute(ctx) {
        let v = 0;
        for (let i = 0; i < 3; i++) v = await ctx.steps.inc(v);
        return v;
      },
    });

    const driver = createMemoryDriver();
    const backend = driver[STORAGE_BACKEND_SYMBOL];
    const batches: string[][] = [];
    const finalizedEvents: string[][] = [];
    const origCommit = backend.commitWorkflowBatch.bind(backend);
    const origFinalize = backend.finalizeWorkflow.bind(backend);
    (backend as { commitWorkflowBatch: typeof backend.commitWorkflowBatch }).commitWorkflowBatch =
      async (input) => {
        batches.push(input.newEvents.map((e) => e.kind));
        return origCommit(input);
      };
    (backend as { finalizeWorkflow: typeof backend.finalizeWorkflow }).finalizeWorkflow =
      async (input) => {
        finalizedEvents.push(input.newEvents.map((e) => e.kind));
        return origFinalize(input);
      };

    const engine = new WorkflowEngine({
      driver,
      workflows: { seqWf },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();
    try {
      const res = await engine.workflows.seqWf.execute({ id: "1" }, { metadata: undefined });
      assert.deepEqual(res, { ok: true, status: "completed", data: 3 });
      assert.deepEqual(batches, [
        ["step_dispatched", "step_attempt_started"],
        ["step_attempt_ended", "step_settled", "step_dispatched", "step_attempt_started"],
        ["step_attempt_ended", "step_settled", "step_dispatched", "step_attempt_started"],
      ]);
      assert.deepEqual(finalizedEvents, [["step_attempt_ended", "step_settled"]]);
    } finally {
      await engine.shutdown();
      await driver.close();
    }
  });

  it("flushes a finished step immediately when a sibling step is still running", async () => {
    const releaseSlow = Promise.withResolvers<void>();
    const fastCommitted = Promise.withResolvers<void>();
    const fast = defineStep({
      name: "fast",
      args: z.undefined(),
      result: z.string(),
      async execute() {
        return "fast-ok";
      },
    });
    const slow = defineStep({
      name: "slow",
      args: z.undefined(),
      result: z.string(),
      async execute() {
        await releaseSlow.promise;
        return "slow-ok";
      },
    });
    const parallelWf = defineWorkflow({
      name: "mem-parallel-commits",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.tuple([z.string(), z.string()]),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `par:${id}`,
      },
      steps: { fast, slow },
      async execute(ctx) {
        return Promise.all([ctx.steps.fast(undefined), ctx.steps.slow(undefined)]);
      },
    });

    const driver = createMemoryDriver();
    const backend = driver[STORAGE_BACKEND_SYMBOL];
    const finalizedSlots: (string | null | undefined)[][] = [];
    const origCommit = backend.commitWorkflowBatch.bind(backend);
    const origFinalize = backend.finalizeWorkflow.bind(backend);
    (backend as { commitWorkflowBatch: typeof backend.commitWorkflowBatch }).commitWorkflowBatch =
      async (input) => {
        const ok = await origCommit(input);
        if (input.newEvents.some((e) => e.kind === "step_settled" && e.slot === "fast")) {
          fastCommitted.resolve();
        }
        return ok;
      };
    (backend as { finalizeWorkflow: typeof backend.finalizeWorkflow }).finalizeWorkflow =
      async (input) => {
        finalizedSlots.push(
          input.newEvents.filter((e) => e.kind === "step_settled").map((e) => e.slot),
        );
        return origFinalize(input);
      };

    const engine = new WorkflowEngine({
      driver,
      workflows: { parallelWf },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();
    try {
      const { handle } = await engine.workflows.parallelWf.start(
        { id: "p1" },
        { metadata: undefined },
      );
      // Must persist `fast` while `slow` is still blocked.
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          fastCommitted.promise,
          new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(
              () => reject(new Error("fast step_settled was not flushed while slow ran")),
              2000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timeoutHandle);
      }
      releaseSlow.resolve();
      const res = await handle.wait({ signal: AbortSignal.timeout(5_000) });
      assert.deepEqual(res, { ok: true, status: "completed", data: ["fast-ok", "slow-ok"] });
      // `slow` finished with no other wait active, so its settlement rode onto finalize.
      assert.deepEqual(finalizedSlots, [["slow"]]);
    } finally {
      releaseSlow.resolve();
      await engine.shutdown();
      await driver.close();
    }
  });

  it("execute() skips the initial wait snapshot for a newly created workflow and still resolves duplicates", async () => {
    const simpleWf = defineWorkflow({
      name: "mem-exec-snap",
      args: z.object({ id: z.string() }),
      metadata: z.undefined(),
      result: z.string(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `exec-snap:${id}`,
      },
      async execute(ctx) {
        return `done:${ctx.args.id}`;
      },
    });

    const driver = createMemoryDriver();
    const backend = driver[STORAGE_BACKEND_SYMBOL];
    let snapshotReads = 0;
    const origFetch = backend.fetchWorkflowWaitSnapshot.bind(backend);
    (
      backend as {
        fetchWorkflowWaitSnapshot: typeof backend.fetchWorkflowWaitSnapshot;
      }
    ).fetchWorkflowWaitSnapshot = async (...args) => {
      snapshotReads += 1;
      return origFetch(...args);
    };

    const engine = new WorkflowEngine({
      driver,
      workflows: { simpleWf },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();
    try {
      const first = await engine.workflows.simpleWf.execute(
        { id: "1" },
        { metadata: undefined },
      );
      assert.deepEqual(first, { ok: true, status: "completed", data: "done:1" });
      assert.equal(snapshotReads, 1);

      // Duplicate execute() attaches to the already-completed run and reads immediately.
      const dup = await engine.workflows.simpleWf.execute(
        { id: "1" },
        { metadata: undefined },
      );
      assert.deepEqual(dup, { ok: true, status: "completed", data: "done:1" });
      assert.equal(snapshotReads, 2);
    } finally {
      await engine.shutdown();
      await driver.close();
    }
  });

  it("round-trips strings containing U+0000 without imposing PostgreSQL text restrictions", async () => {
    const echo = defineStep({
      name: "echo",
      args: z.string(),
      result: z.string(),
      async execute(ctx) {
        return ctx.args;
      },
    });
    const wf = defineWorkflow({
      name: "mem-nul-roundtrip",
      args: z.object({ id: z.string(), value: z.string() }),
      metadata: z.undefined(),
      result: z.string(),
      identity: {
        schema: z.object({ id: z.string() }),
        deriveIdentity: ({ args }) => ({ id: args.id }),
        deriveIdempotencyKey: ({ id }) => `mem-nul:${id}`,
      },
      steps: { echo },
      async execute(ctx) {
        return ctx.steps.echo(ctx.args.value);
      },
    });

    const driver = createMemoryDriver();
    const engine = new WorkflowEngine({
      driver,
      workflows: { wf },
      gcIntervalSeconds: null,
      polling: { fallbackIntervalMs: 60_000 },
    });
    await engine.start();
    try {
      const res = await engine.workflows.wf.execute(
        { id: "1", value: "a\u0000b" },
        { metadata: undefined },
      );
      assert.deepEqual(res, { ok: true, status: "completed", data: "a\u0000b" });
    } finally {
      await engine.shutdown();
      await driver.close();
    }
  });
});
