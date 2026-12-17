import assert from "node:assert/strict";
import { z } from "zod";
import { SchemaValidationError, defineStep, defineWorkflow } from "../../src";
import { scenarios, type ConformanceTarget } from "./harness";
import { START, idArgs, idIdentity, pause, soon, startEngine } from "./primitives-support";

/** Returns the first `inbox` message. */
const echoWorkflow = defineWorkflow({
  name: "conf-primitives-echo",
  args: idArgs,
  metadata: z.undefined(),
  result: z.object({ text: z.string() }),
  identity: idIdentity("conf-primitives-echo"),
  channels: { inbox: z.object({ text: z.string() }) },
  async execute(ctx) {
    const message = await ctx.channels.inbox.receive();
    return { text: message.text };
  },
});

/** Waits for `go`, then drains `inbox` without blocking. */
const drainWorkflow = defineWorkflow({
  name: "conf-primitives-drain",
  args: idArgs,
  metadata: z.undefined(),
  result: z.object({ drained: z.array(z.string()), afterEmpty: z.string() }),
  identity: idIdentity("conf-primitives-drain"),
  channels: {
    inbox: z.object({ text: z.string() }),
    go: z.object({}),
  },
  async execute(ctx) {
    await ctx.channels.go.receive();
    const drained: string[] = [];
    for (;;) {
      const message = await ctx.channels.inbox.receiveNowait();
      if (message === undefined) break;
      drained.push(message.text);
    }
    const afterEmpty = await ctx.channels.inbox.receiveNowait("EMPTY");
    return {
      drained,
      afterEmpty: typeof afterEmpty === "string" ? afterEmpty : afterEmpty.text,
    };
  },
});

/** Receives on `inbox` with a deadline; `mode` picks the overload. */
const boundedWorkflow = defineWorkflow({
  name: "conf-primitives-bounded",
  args: z.object({
    id: z.string(),
    seconds: z.number(),
    withDefault: z.boolean(),
  }),
  metadata: z.undefined(),
  result: z.object({ outcome: z.string() }),
  identity: idIdentity("conf-primitives-bounded"),
  channels: { inbox: z.object({ text: z.string() }) },
  async execute(ctx) {
    if (ctx.args.withDefault) {
      const received = await ctx.channels.inbox.receive(ctx.args.seconds, "DEFAULT");
      return { outcome: typeof received === "string" ? received : received.text };
    }
    const received = await ctx.channels.inbox.receive(ctx.args.seconds);
    return { outcome: received === undefined ? "UNDEFINED" : received.text };
  },
});

export function channelScenarios(target: ConformanceTarget): void {
  scenarios(target, "Channels", (scenario) => {
    scenario("delivers a message sent from a handle to a waiting receive", async (driver) => {
      const engine = await startEngine(driver, { echoWorkflow });
      try {
        const { handle } = await engine.workflows.echoWorkflow.start({ id: "a" }, START);
        assert.deepEqual(await handle.channels.inbox.send({ text: "hello" }), {
          ok: true,
          status: "sent",
        });
        assert.deepEqual(await handle.wait(), {
          ok: true,
          status: "completed",
          data: { text: "hello" },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("delivers a message sent through a handle obtained with get()", async (driver) => {
      const engine = await startEngine(driver, { echoWorkflow });
      try {
        const { handle } = await engine.workflows.echoWorkflow.start({ id: "a" }, START);
        const looked = engine.workflows.echoWorkflow.get({ id: "a" });
        assert.deepEqual(await looked.channels.inbox.send({ text: "by-identity" }), {
          ok: true,
          status: "sent",
        });
        const result = await handle.wait();
        assert.deepEqual(result.ok && result.data, { text: "by-identity" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("delivers a message sent from an operator session once it commits", async (driver) => {
      const engine = await startEngine(driver, { echoWorkflow });
      try {
        const { handle } = await engine.workflows.echoWorkflow.start({ id: "a" }, START);
        await engine.session(async (s) => {
          const bound = s.workflows.echoWorkflow.get({ id: "a" });
          assert.deepEqual(await bound.channels.inbox.send({ text: "from-session" }), {
            ok: true,
            status: "sent",
          });
        });
        const result = await handle.wait();
        assert.deepEqual(result.ok && result.data, { text: "from-session" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("discards a message sent in an operator session that rolls back", async (driver) => {
      const engine = await startEngine(driver, { echoWorkflow });
      try {
        const { handle } = await engine.workflows.echoWorkflow.start({ id: "a" }, START);
        await assert.rejects(
          engine.session(async (s) => {
            await s.workflows.echoWorkflow
              .get({ id: "a" })
              .channels.inbox.send({ text: "rolled-back" });
            throw new Error("abandon session");
          }),
          /abandon session/,
        );
        await handle.channels.inbox.send({ text: "committed" });
        const result = await handle.wait();
        assert.deepEqual(result.ok && result.data, { text: "committed" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("receives several messages in the order they were sent", async (driver) => {
      const engine = await startEngine(driver, { drainWorkflow });
      try {
        const { handle } = await engine.workflows.drainWorkflow.start({ id: "a" }, START);
        for (const text of ["one", "two", "three", "four"]) {
          await handle.channels.inbox.send({ text });
        }
        await handle.channels.go.send({});
        const result = await handle.wait();
        assert.deepEqual(result.ok && result.data.drained, ["one", "two", "three", "four"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("keeps the order of messages sent within one operator session", async (driver) => {
      const engine = await startEngine(driver, { drainWorkflow });
      try {
        const { handle } = await engine.workflows.drainWorkflow.start({ id: "a" }, START);
        await engine.session(async (s) => {
          const bound = s.workflows.drainWorkflow.get({ id: "a" });
          await bound.channels.inbox.send({ text: "one" });
          await bound.channels.inbox.send({ text: "two" });
          await bound.channels.inbox.send({ text: "three" });
          await bound.channels.go.send({});
        });
        const result = await handle.wait();
        assert.deepEqual(result.ok && result.data.drained, ["one", "two", "three"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("receiveNowait consumes each queued message exactly once", async (driver) => {
      const engine = await startEngine(driver, { drainWorkflow });
      try {
        const { handle } = await engine.workflows.drainWorkflow.start({ id: "a" }, START);
        await handle.channels.inbox.send({ text: "only" });
        await handle.channels.go.send({});
        const result = await handle.wait();
        assert.deepEqual(result.ok && result.data.drained, ["only"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("receiveNowait returns undefined, or the given default, on an empty mailbox", async (driver) => {
      const engine = await startEngine(driver, { drainWorkflow });
      try {
        const { handle } = await engine.workflows.drainWorkflow.start({ id: "a" }, START);
        await handle.channels.go.send({});
        assert.deepEqual(await handle.wait(), {
          ok: true,
          status: "completed",
          data: { drained: [], afterEmpty: "EMPTY" },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("receive with a deadline resolves to undefined when no message arrives", async (driver) => {
      const engine = await startEngine(driver, { boundedWorkflow });
      try {
        const result = await engine.workflows.boundedWorkflow.execute(
          { id: "a", seconds: 0.03, withDefault: false },
          START,
        );
        assert.deepEqual(result.ok && result.data, { outcome: "UNDEFINED" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("receive with a deadline and a default resolves to the default when no message arrives", async (driver) => {
      const engine = await startEngine(driver, { boundedWorkflow });
      try {
        const result = await engine.workflows.boundedWorkflow.execute(
          { id: "a", seconds: 0.03, withDefault: true },
          START,
        );
        assert.deepEqual(result.ok && result.data, { outcome: "DEFAULT" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("receive with a deadline returns a message that arrives before the deadline", async (driver) => {
      const engine = await startEngine(driver, { boundedWorkflow });
      try {
        const { handle } = await engine.workflows.boundedWorkflow.start(
          { id: "a", seconds: 30, withDefault: true },
          START,
        );
        await handle.channels.inbox.send({ text: "in-time" });
        const result = await handle.wait({ signal: soon() });
        assert.deepEqual(result.ok && result.data, { outcome: "in-time" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a message sent after a receive deadline expired stays queued for the next receive", async (driver) => {
      const lateWorkflow = defineWorkflow({
        name: "conf-primitives-late",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ first: z.string(), second: z.string() }),
        identity: idIdentity("conf-primitives-late"),
        channels: { inbox: z.object({ text: z.string() }) },
        events: { expired: true },
        async execute(ctx) {
          const first = await ctx.channels.inbox.receive(0.03);
          ctx.events.expired.set();
          const second = await ctx.channels.inbox.receive();
          return { first: first?.text ?? "UNDEFINED", second: second.text };
        },
      });
      const engine = await startEngine(driver, { lateWorkflow });
      try {
        const { handle } = await engine.workflows.lateWorkflow.start({ id: "a" }, START);
        await handle.events.expired.wait({ signal: soon() });
        await handle.channels.inbox.send({ text: "late" });
        const result = await handle.wait();
        assert.deepEqual(result.ok && result.data, { first: "UNDEFINED", second: "late" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("async iteration over a channel yields messages in send order", async (driver) => {
      const iterateWorkflow = defineWorkflow({
        name: "conf-primitives-iterate",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ seen: z.array(z.string()) }),
        identity: idIdentity("conf-primitives-iterate"),
        channels: { inbox: z.object({ text: z.string() }) },
        async execute(ctx) {
          const seen: string[] = [];
          for await (const message of ctx.channels.inbox) {
            seen.push(message.text);
            if (message.text === "stop") break;
          }
          return { seen };
        },
      });
      const engine = await startEngine(driver, { iterateWorkflow });
      try {
        const { handle } = await engine.workflows.iterateWorkflow.start({ id: "a" }, START);
        for (const text of ["one", "two", "stop"]) {
          await handle.channels.inbox.send({ text });
        }
        const result = await handle.wait();
        assert.deepEqual(result.ok && result.data.seen, ["one", "two", "stop"]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("channels of one instance have separate mailboxes", async (driver) => {
      const twoChannelWorkflow = defineWorkflow({
        name: "conf-primitives-two-channels",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ order: z.array(z.string()) }),
        identity: idIdentity("conf-primitives-two-channels"),
        channels: {
          first: z.object({ text: z.string() }),
          second: z.object({ text: z.string() }),
        },
        async execute(ctx) {
          const a = await ctx.channels.first.receive();
          const b = await ctx.channels.second.receive();
          return { order: [a.text, b.text] };
        },
      });
      const engine = await startEngine(driver, { twoChannelWorkflow });
      try {
        const { handle } = await engine.workflows.twoChannelWorkflow.start({ id: "a" }, START);
        await handle.channels.second.send({ text: "sent-first-to-second" });
        await handle.channels.first.send({ text: "sent-second-to-first" });
        const result = await handle.wait();
        assert.deepEqual(result.ok && result.data.order, [
          "sent-second-to-first",
          "sent-first-to-second",
        ]);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a message is delivered only to the instance it was sent to", async (driver) => {
      const engine = await startEngine(driver, { echoWorkflow });
      try {
        const a = await engine.workflows.echoWorkflow.start({ id: "a" }, START);
        const b = await engine.workflows.echoWorkflow.start({ id: "b" }, START);
        await b.handle.channels.inbox.send({ text: "for-b" });
        await a.handle.channels.inbox.send({ text: "for-a" });
        const [resultA, resultB] = await Promise.all([a.handle.wait(), b.handle.wait()]);
        assert.deepEqual(resultA.ok && resultA.data, { text: "for-a" });
        assert.deepEqual(resultB.ok && resultB.data, { text: "for-b" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("sending to a workflow that was never started reports not_found", async (driver) => {
      const engine = await startEngine(driver, { echoWorkflow });
      try {
        const missing = engine.workflows.echoWorkflow.get({ id: "missing" });
        assert.deepEqual(await missing.channels.inbox.send({ text: "x" }), {
          ok: false,
          status: "not_found",
        });
        await engine.session(async (s) => {
          const bound = s.workflows.echoWorkflow.get({ id: "missing" });
          assert.deepEqual(await bound.channels.inbox.send({ text: "x" }), {
            ok: false,
            status: "not_found",
          });
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("sending to a settled workflow is accepted as a no-op and reports sent", async (driver) => {
      const engine = await startEngine(driver, { echoWorkflow });
      try {
        const { handle } = await engine.workflows.echoWorkflow.start({ id: "a" }, START);
        await handle.channels.inbox.send({ text: "finish" });
        await handle.wait();
        // `not_found` means "no instance row"; a settled instance still has one.
        assert.deepEqual(await handle.channels.inbox.send({ text: "too-late" }), {
          ok: true,
          status: "sent",
        });
        assert.deepEqual(await handle.wait(), {
          ok: true,
          status: "completed",
          data: { text: "finish" },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("rejects a payload that violates the channel schema and delivers nothing", async (driver) => {
      const engine = await startEngine(driver, { echoWorkflow });
      try {
        const { handle } = await engine.workflows.echoWorkflow.start({ id: "a" }, START);
        const invalid = { text: 42 } as unknown as { text: string };
        await assert.rejects(handle.channels.inbox.send(invalid), SchemaValidationError);
        await assert.rejects(
          engine.session((s) =>
            s.workflows.echoWorkflow.get({ id: "a" }).channels.inbox.send(invalid),
          ),
          SchemaValidationError,
        );
        await handle.channels.inbox.send({ text: "valid" });
        const result = await handle.wait();
        assert.deepEqual(result.ok && result.data, { text: "valid" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("decodes a received payload through the channel schema", async (driver) => {
      const isoDateCodec = z.codec(z.iso.datetime(), z.date(), {
        decode: (iso) => new Date(iso),
        encode: (date) => date.toISOString(),
      });
      const decodeWorkflow = defineWorkflow({
        name: "conf-primitives-decode",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ at: isoDateCodec, tag: z.string() }),
        identity: idIdentity("conf-primitives-decode"),
        channels: {
          inbox: z.object({
            at: isoDateCodec,
            tag: z.string().overwrite((value) => value.toUpperCase()),
          }),
        },
        async execute(ctx) {
          const message = await ctx.channels.inbox.receive();
          assert.ok(message.at instanceof Date);
          return { at: message.at, tag: message.tag };
        },
      });
      const engine = await startEngine(driver, { decodeWorkflow });
      try {
        const sentAt = new Date("2026-04-01T12:30:00.000Z");
        const { handle } = await engine.workflows.decodeWorkflow.start({ id: "a" }, START);
        await handle.channels.inbox.send({ at: sentAt, tag: "urgent" });
        const result = await handle.wait();
        assert.deepEqual(result.ok && result.data, { at: sentAt, tag: "URGENT" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a message wakes a passivated workflow, which resumes without re-running its steps", async (driver) => {
      let bodyRuns = 0;
      let stepRuns = 0;
      const once = defineStep({
        name: "conf-primitives-passivate-once",
        args: z.object({}),
        result: z.object({ run: z.number() }),
        async execute() {
          stepRuns += 1;
          return { run: stepRuns };
        },
      });
      const passivatingWorkflow = defineWorkflow({
        name: "conf-primitives-passivate",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ stepRun: z.number(), text: z.string() }),
        identity: idIdentity("conf-primitives-passivate"),
        evictAfterSeconds: 0.02,
        steps: { once },
        channels: { inbox: z.object({ text: z.string() }) },
        events: { waiting: true },
        async execute(ctx) {
          bodyRuns += 1;
          const step = await ctx.steps.once({});
          ctx.events.waiting.set();
          const message = await ctx.channels.inbox.receive();
          return { stepRun: step.run, text: message.text };
        },
      });
      const engine = await startEngine(driver, { passivatingWorkflow });
      try {
        const { handle } = await engine.workflows.passivatingWorkflow.start({ id: "a" }, START);
        await handle.events.waiting.wait({ signal: soon() });
        // Passivation has no public signal; give the 20ms eviction threshold
        // ample time to pass before sending.
        await pause(200);
        await handle.channels.inbox.send({ text: "wake-up" });
        assert.deepEqual(await handle.wait({ signal: soon() }), {
          ok: true,
          status: "completed",
          data: { stepRun: 1, text: "wake-up" },
        });
        assert.equal(stepRuns, 1);
        assert.ok(bodyRuns >= 2, `expected a replay after passivation, body ran ${bodyRuns}x`);
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a session that sends before the workflow passivates and commits afterwards still wakes it", async (driver) => {
      const sleeperWorkflow = defineWorkflow({
        name: "conf-primitives-session-wake",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ text: z.string() }),
        identity: idIdentity("conf-primitives-session-wake"),
        evictAfterSeconds: 0.1,
        channels: { inbox: z.object({ text: z.string() }) },
        events: { waiting: true },
        async execute(ctx) {
          ctx.events.waiting.set();
          const message = await ctx.channels.inbox.receive();
          return { text: message.text };
        },
      });
      const engine = await startEngine(driver, { sleeperWorkflow });
      try {
        const { handle } = await engine.workflows.sleeperWorkflow.start({ id: "a" }, START);
        await handle.events.waiting.wait({ signal: soon() });
        await engine.session(async (s) => {
          await s.workflows.sleeperWorkflow.get({ id: "a" }).channels.inbox.send({ text: "wake" });
          // Hold the session open past the 100ms eviction threshold, so the
          // send is still uncommitted when the workflow passivates.
          await pause(350);
        });
        assert.deepEqual(await handle.wait({ signal: soon() }), {
          ok: true,
          status: "completed",
          data: { text: "wake" },
        });
      } finally {
        await engine.shutdown();
      }
    });
  });
}
