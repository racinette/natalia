import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineWorkflow } from "../../src";
import { FAST_POLLING, scenarios, type ConformanceTarget } from "./harness";
import { channelScenarios } from "./primitives-channels";
import { START, idArgs, idIdentity, isAbortError, soon, startEngine } from "./primitives-support";

/**
 * Writes two metrics, sets `started` and two `progress` versions, parks on
 * `go`, then writes a third metric, sets `finished` and a third `progress`
 * version. `unused` and `untouched` are declared but never written.
 */
const ioWorkflow = defineWorkflow({
  name: "conf-primitives-io",
  args: idArgs,
  metadata: z.undefined(),
  result: z.object({
    metricOffsets: z.array(z.number()),
    auditOffsets: z.array(z.number()),
  }),
  identity: idIdentity("conf-primitives-io"),
  channels: { go: z.object({}) },
  streams: {
    metrics: z.object({ n: z.number() }),
    audit: z.object({ note: z.string() }),
  },
  events: { started: true, finished: true, unused: true },
  attributes: {
    progress: z.object({ percent: z.number() }),
    untouched: z.object({ value: z.string() }),
  },
  async execute(ctx) {
    const metricOffsets = [
      ctx.streams.metrics.write({ n: 0 }),
      ctx.streams.metrics.write({ n: 1 }),
    ];
    const auditOffsets = [ctx.streams.audit.write({ note: "begin" })];
    ctx.attributes.progress.set({ percent: 10 });
    ctx.attributes.progress.set({ percent: 50 });
    ctx.events.started.set();
    ctx.events.started.set();

    await ctx.channels.go.receive();

    metricOffsets.push(ctx.streams.metrics.write({ n: 2 }));
    ctx.attributes.progress.set({ percent: 100 });
    ctx.events.finished.set();
    return { metricOffsets, auditOffsets };
  },
});

export function primitiveScenarios(target: ConformanceTarget): void {
  channelScenarios(target);

  scenarios(target, "Streams", (scenario) => {
    scenario("write returns consecutive zero-based offsets per stream", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.channels.go.send({});
        assert.deepEqual(await handle.wait(), {
          ok: true,
          status: "completed",
          data: { metricOffsets: [0, 1, 2], auditOffsets: [0] },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("readNowait returns the record written at an offset", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        assert.deepEqual(await handle.streams.metrics.readNowait(0), {
          ok: true,
          status: "read",
          offset: 0,
          data: { n: 0 },
        });
        assert.deepEqual(await handle.streams.metrics.readNowait(1), {
          ok: true,
          status: "read",
          offset: 1,
          data: { n: 1 },
        });
        assert.deepEqual(await handle.streams.audit.readNowait(0), {
          ok: true,
          status: "read",
          offset: 0,
          data: { note: "begin" },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("readNowait reports not_set for an unwritten offset of an active workflow", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        assert.deepEqual(await handle.streams.metrics.readNowait(2), {
          ok: false,
          status: "not_set",
        });
        assert.deepEqual(await handle.streams.audit.readNowait(1), {
          ok: false,
          status: "not_set",
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("read waits until the requested offset is written", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        const watch = handle.streams.metrics.read(2, { signal: soon() });
        await handle.channels.go.send({});
        assert.deepEqual(await watch, {
          ok: true,
          status: "read",
          offset: 2,
          data: { n: 2 },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("read resolves immediately for an offset that is already written", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        assert.deepEqual(
          await handle.streams.metrics.read(1, { signal: soon() }),
          { ok: true, status: "read", offset: 1, data: { n: 1 } },
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a pending read past the end resolves never when the workflow settles", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        const watch = handle.streams.metrics.read(3, { signal: soon() });
        await handle.channels.go.send({});
        assert.deepEqual(await watch, { ok: false, status: "never" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("reading past the end of a settled workflow reports never", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.channels.go.send({});
        await handle.wait();
        assert.deepEqual(await handle.streams.metrics.readNowait(3), {
          ok: false,
          status: "never",
        });
        assert.deepEqual(
          await handle.streams.metrics.read(3, { signal: soon() }),
          { ok: false, status: "never" },
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("records of a settled workflow stay readable", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.channels.go.send({});
        await handle.wait();
        for (const offset of [0, 1, 2]) {
          assert.deepEqual(await handle.streams.metrics.readNowait(offset), {
            ok: true,
            status: "read",
            offset,
            data: { n: offset },
          });
        }
        assert.deepEqual(
          await handle.streams.metrics.read(2, { signal: soon() }),
          { ok: true, status: "read", offset: 2, data: { n: 2 } },
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("reading a stream of a workflow that was never started reports not_found", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const missing = engine.workflows.ioWorkflow.get({ id: "missing" });
        assert.deepEqual(await missing.streams.metrics.readNowait(0), {
          ok: false,
          status: "not_found",
        });
        assert.deepEqual(
          await missing.streams.metrics.read(0, { signal: soon() }),
          { ok: false, status: "not_found" },
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("an operator session reads stream records with readNowait", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        await engine.session(async (s) => {
          const bound = s.workflows.ioWorkflow.get({ id: "a" });
          assert.deepEqual(await bound.streams.metrics.readNowait(1), {
            ok: true,
            status: "read",
            offset: 1,
            data: { n: 1 },
          });
          assert.deepEqual(await bound.streams.metrics.readNowait(2), {
            ok: false,
            status: "not_set",
          });
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("aborting a pending stream read rejects with AbortError", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        const controller = new AbortController();
        const watch = handle.streams.metrics.read(2, { signal: controller.signal });
        controller.abort();
        await assert.rejects(watch, isAbortError);
      } finally {
        await engine.shutdown();
      }
    });
  });

  scenarios(target, "Events", (scenario) => {
    scenario("isSet reports set once the workflow has set the event", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.streams.metrics.read(0, { signal: soon() });
        assert.deepEqual(await handle.events.started.isSet(), { ok: true, status: "set" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("isSet reports not_set for an unset event of an active workflow", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        assert.deepEqual(await handle.events.finished.isSet(), {
          ok: false,
          status: "not_set",
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("wait resolves when the workflow sets the event", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        const watch = handle.events.finished.wait({ signal: soon() });
        await handle.channels.go.send({});
        assert.deepEqual(await watch, { ok: true, status: "set" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a pending wait resolves never when the workflow settles without setting the event", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        const watch = handle.events.unused.wait({ signal: soon() });
        await handle.channels.go.send({});
        assert.deepEqual(await watch, { ok: false, status: "never" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("an event never set by a settled workflow reports never", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.channels.go.send({});
        await handle.wait();
        assert.deepEqual(await handle.events.unused.isSet(), { ok: false, status: "never" });
        assert.deepEqual(
          await handle.events.unused.wait({ signal: soon() }),
          { ok: false, status: "never" },
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("an event set before settlement stays set afterwards", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.channels.go.send({});
        await handle.wait();
        assert.deepEqual(await handle.events.started.isSet(), { ok: true, status: "set" });
        assert.deepEqual(await handle.events.finished.isSet(), { ok: true, status: "set" });
        assert.deepEqual(
          await handle.events.finished.wait({ signal: soon() }),
          { ok: true, status: "set" },
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("an event of a workflow that was never started reports not_found", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const missing = engine.workflows.ioWorkflow.get({ id: "missing" });
        assert.deepEqual(await missing.events.started.isSet(), {
          ok: false,
          status: "not_found",
        });
        assert.deepEqual(
          await missing.events.started.wait({ signal: soon() }),
          { ok: false, status: "not_found" },
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("an operator session checks events with isSet", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        await engine.session(async (s) => {
          const bound = s.workflows.ioWorkflow.get({ id: "a" });
          assert.deepEqual(await bound.events.started.isSet(), { ok: true, status: "set" });
          assert.deepEqual(await bound.events.finished.isSet(), {
            ok: false,
            status: "not_set",
          });
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("aborting a pending event wait rejects with AbortError", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        const controller = new AbortController();
        const watch = handle.events.finished.wait({ signal: controller.signal });
        controller.abort();
        await assert.rejects(watch, isAbortError);
      } finally {
        await engine.shutdown();
      }
    });
  });

  scenarios(target, "Attributes", (scenario) => {
    scenario("getNowait returns the latest value with a version counting every set", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        assert.deepEqual(await handle.attributes.progress.getNowait(), {
          ok: true,
          status: "ok",
          version: 2,
          value: { percent: 50 },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("getNowait reports not_set for an attribute an active workflow has not set", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        assert.deepEqual(await handle.attributes.untouched.getNowait(), {
          ok: false,
          status: "not_set",
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("get without afterVersion waits for the first value", async (driver) => {
      const firstValueWorkflow = defineWorkflow({
        name: "conf-primitives-first-value",
        args: idArgs,
        metadata: z.undefined(),
        result: z.void(),
        identity: idIdentity("conf-primitives-first-value"),
        channels: { go: z.object({}) },
        events: { parked: true },
        attributes: { phase: z.object({ name: z.string() }) },
        async execute(ctx) {
          ctx.events.parked.set();
          await ctx.channels.go.receive();
          ctx.attributes.phase.set({ name: "running" });
          await ctx.channels.go.receive();
        },
      });
      const engine = await startEngine(driver, { firstValueWorkflow });
      try {
        const { handle } = await engine.workflows.firstValueWorkflow.start({ id: "a" }, START);
        await handle.events.parked.wait({ signal: soon() });
        const watch = handle.attributes.phase.get({ signal: soon() });
        await handle.channels.go.send({});
        assert.deepEqual(await watch, {
          ok: true,
          status: "ok",
          version: 1,
          value: { name: "running" },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("get without afterVersion resolves immediately with the current value", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        assert.deepEqual(
          await handle.attributes.progress.get({ signal: soon() }),
          { ok: true, status: "ok", version: 2, value: { percent: 50 } },
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("get with afterVersion waits for a strictly newer version", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        const watch = handle.attributes.progress.get({
          afterVersion: 2,
          signal: soon(),
        });
        await handle.channels.go.send({});
        assert.deepEqual(await watch, {
          ok: true,
          status: "ok",
          version: 3,
          value: { percent: 100 },
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("get with an afterVersion older than the current version resolves immediately", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        assert.deepEqual(
          await handle.attributes.progress.get({
            afterVersion: 1,
            signal: soon(),
          }),
          { ok: true, status: "ok", version: 2, value: { percent: 50 } },
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a pending get resolves never when the workflow settles without a newer version", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        const newer = handle.attributes.progress.get({
          afterVersion: 3,
          signal: soon(),
        });
        const first = handle.attributes.untouched.get({ signal: soon() });
        await handle.channels.go.send({});
        assert.deepEqual(await newer, { ok: false, status: "never" });
        assert.deepEqual(await first, { ok: false, status: "never" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("the last value of a settled workflow stays readable", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.channels.go.send({});
        await handle.wait();
        const expected = { ok: true, status: "ok", version: 3, value: { percent: 100 } };
        assert.deepEqual(await handle.attributes.progress.getNowait(), expected);
        assert.deepEqual(
          await handle.attributes.progress.get({ signal: soon() }),
          expected,
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("an attribute a settled workflow will not set again reports never", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.channels.go.send({});
        await handle.wait();
        assert.deepEqual(await handle.attributes.untouched.getNowait(), {
          ok: false,
          status: "never",
        });
        assert.deepEqual(
          await handle.attributes.progress.get({
            afterVersion: 3,
            signal: soon(),
          }),
          { ok: false, status: "never" },
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("an attribute of a workflow that was never started reports not_found", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const missing = engine.workflows.ioWorkflow.get({ id: "missing" });
        assert.deepEqual(await missing.attributes.progress.getNowait(), {
          ok: false,
          status: "not_found",
        });
        assert.deepEqual(
          await missing.attributes.progress.get({ signal: soon() }),
          { ok: false, status: "not_found" },
        );
      } finally {
        await engine.shutdown();
      }
    });

    scenario("an operator session reads attributes with getNowait", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        await engine.session(async (s) => {
          const bound = s.workflows.ioWorkflow.get({ id: "a" });
          assert.deepEqual(await bound.attributes.progress.getNowait(), {
            ok: true,
            status: "ok",
            version: 2,
            value: { percent: 50 },
          });
          assert.deepEqual(await bound.attributes.untouched.getNowait(), {
            ok: false,
            status: "not_set",
          });
        });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("aborting a pending attribute get rejects with AbortError", async (driver) => {
      const engine = await startEngine(driver, { ioWorkflow });
      try {
        const { handle } = await engine.workflows.ioWorkflow.start({ id: "a" }, START);
        await handle.events.started.wait({ signal: soon() });
        const controller = new AbortController();
        const watch = handle.attributes.progress.get({
          afterVersion: 2,
          signal: controller.signal,
        });
        controller.abort();
        await assert.rejects(watch, isAbortError);
      } finally {
        await engine.shutdown();
      }
    });
  });

  scenarios(target, "Primitives under replay", (scenario) => {
    scenario("replay after passivation does not duplicate stream writes, event sets or attribute versions", async (driver) => {
      let bodyRuns = 0;
      const replayedWorkflow = defineWorkflow({
        name: "conf-primitives-replayed",
        args: idArgs,
        metadata: z.undefined(),
        result: z.object({ offsets: z.array(z.number()) }),
        identity: idIdentity("conf-primitives-replayed"),
        evictAfterSeconds: 0.02,
        streams: { log: z.object({ line: z.string() }) },
        events: { marked: true },
        attributes: { state: z.object({ name: z.string() }) },
        async execute(ctx) {
          bodyRuns += 1;
          const first = ctx.streams.log.write({ line: "before" });
          ctx.events.marked.set();
          ctx.attributes.state.set({ name: "before" });

          // Far longer than the eviction threshold, so the instance is
          // passivated and the code above is replayed when the timer fires.
          await ctx.sleep(0.3);

          const second = ctx.streams.log.write({ line: "after" });
          ctx.attributes.state.set({ name: "after" });
          return { offsets: [first, second] };
        },
      });
      const engine = await startEngine(driver, { replayedWorkflow });
      try {
        const { handle } = await engine.workflows.replayedWorkflow.start({ id: "a" }, START);
        assert.deepEqual(await handle.wait({ signal: soon() }), {
          ok: true,
          status: "completed",
          data: { offsets: [0, 1] },
        });
        assert.ok(bodyRuns >= 2, `expected a replay after passivation, body ran ${bodyRuns}x`);

        assert.deepEqual(await handle.streams.log.readNowait(0), {
          ok: true,
          status: "read",
          offset: 0,
          data: { line: "before" },
        });
        assert.deepEqual(await handle.streams.log.readNowait(1), {
          ok: true,
          status: "read",
          offset: 1,
          data: { line: "after" },
        });
        assert.deepEqual(await handle.streams.log.readNowait(2), {
          ok: false,
          status: "never",
        });
        assert.deepEqual(await handle.attributes.state.getNowait(), {
          ok: true,
          status: "ok",
          version: 2,
          value: { name: "after" },
        });
        assert.deepEqual(await handle.events.marked.isSet(), { ok: true, status: "set" });
      } finally {
        await engine.shutdown();
      }
    });

    scenario("a second engine resumes a parked workflow without duplicating its earlier writes", async (driver) => {
      // A short lease lets the second engine claim the run soon after the
      // first one stops, whether or not shutdown hands the lease back.
      const config = {
        driver,
        workflows: { ioWorkflow },
        gcIntervalSeconds: null,
        polling: FAST_POLLING,
        leaseSeconds: 0.3,
      };
      const first = new WorkflowEngine(config);
      const second = new WorkflowEngine(config);
      await first.start();
      try {
        const started = await first.workflows.ioWorkflow.start({ id: "a" }, START);
        await started.handle.events.started.wait({ signal: soon() });
        await first.shutdown();

        await second.start();
        const handle = second.workflows.ioWorkflow.get({ id: "a" });
        await handle.channels.go.send({});
        assert.deepEqual(await handle.wait({ signal: soon() }), {
          ok: true,
          status: "completed",
          data: { metricOffsets: [0, 1, 2], auditOffsets: [0] },
        });
        assert.deepEqual(await handle.streams.metrics.readNowait(2), {
          ok: true,
          status: "read",
          offset: 2,
          data: { n: 2 },
        });
        assert.deepEqual(await handle.streams.metrics.readNowait(3), {
          ok: false,
          status: "never",
        });
        assert.deepEqual(await handle.streams.audit.readNowait(1), {
          ok: false,
          status: "never",
        });
        assert.deepEqual(await handle.attributes.progress.getNowait(), {
          ok: true,
          status: "ok",
          version: 3,
          value: { percent: 100 },
        });
      } finally {
        await first.shutdown();
        await second.shutdown();
      }
    });
  });
}
