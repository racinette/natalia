import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineWorkflow } from "../../src";
import { eq } from "../../src/search";
import {
  ENGINE_OPTIONS,
  rootArgs,
  rootIdentity,
  settled,
  until,
  withEngine,
} from "./child-workflows-support";
import { scenarios, type ConformanceDriver, type ConformanceTarget } from "./harness";

const jobMode = z.enum(["finish", "await-kickoff", "count-kickoffs"]);

/**
 * Root workflow used as the external target, behaviour picked by `mode`:
 * - `finish` completes at once;
 * - `await-kickoff` completes once it receives a `kickoff` message;
 * - `count-kickoffs` also counts further `kickoff` messages arriving within a
 *   short window after the first, exposing duplicate deliveries.
 */
const job = defineWorkflow({
  name: "conf-ext-job",
  args: z.object({ id: z.string(), mode: jobMode }),
  metadata: z.undefined(),
  result: z.object({
    id: z.string(),
    from: z.string().nullable(),
    kickoffs: z.number(),
  }),
  identity: rootIdentity("conf-ext-job"),
  channels: { kickoff: z.object({ from: z.string() }) },
  async execute(ctx) {
    if (ctx.args.mode === "finish") {
      return { id: ctx.args.id, from: null, kickoffs: 0 };
    }
    const first = await ctx.channels.kickoff.receive();
    let kickoffs = 1;
    if (ctx.args.mode === "count-kickoffs") {
      while ((await ctx.channels.kickoff.receive(0.2)) !== undefined) {
        kickoffs += 1;
      }
    }
    return { id: ctx.args.id, from: first.from, kickoffs };
  },
});

/**
 * Root workflow that starts the external jobs listed in `start` (sending each
 * a `kickoff` when asked), sends a `kickoff` to the existing jobs listed in
 * `notify`, and then completes, fails, or holds until it receives `release`.
 */
const dispatcher = defineWorkflow({
  name: "conf-ext-dispatcher",
  args: z.object({
    id: z.string(),
    start: z.array(
      z.object({ id: z.string(), mode: jobMode, kickoff: z.boolean() }),
    ),
    notify: z.array(z.string()),
    then: z.enum(["complete", "fail", "hold"]),
  }),
  metadata: z.undefined(),
  result: z.object({ keys: z.array(z.string()) }),
  identity: rootIdentity("conf-ext-dispatcher"),
  errors: { Aborted: true },
  channels: { release: z.object({}) },
  externalWorkflows: { job },
  async execute(ctx) {
    const keys: string[] = [];
    for (const { id, mode, kickoff } of ctx.args.start) {
      const started = ctx.externalWorkflows.job.start(
        { id, mode },
        { metadata: undefined },
      );
      if (kickoff) started.channels.kickoff.send({ from: ctx.args.id });
      keys.push(started.idempotencyKey);
    }
    for (const id of ctx.args.notify) {
      const existing = ctx.externalWorkflows.job.get({ id });
      existing.channels.kickoff.send({ from: ctx.args.id });
      keys.push(existing.idempotencyKey);
    }
    if (ctx.args.then === "fail") throw ctx.errors.Aborted("dispatcher aborted");
    if (ctx.args.then === "hold") await ctx.channels.release.receive();
    return { keys };
  },
});

function dispatchEngine(driver: ConformanceDriver) {
  return new WorkflowEngine({
    driver,
    workflows: { dispatcher, job },
    ...ENGINE_OPTIONS,
  });
}

export function externalWorkflowScenarios(target: ConformanceTarget): void {
  scenarios(target, "External workflows: start and messaging", (scenario) => {
    scenario("starts an external workflow that runs to completion", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "j", mode: "finish", kickoff: false }],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        await settled(handle);
        assert.deepEqual(await settled(engine.workflows.job.get({ id: "j" })), {
          ok: true,
          status: "completed",
          data: { id: "j", from: null, kickoffs: 0 },
        });
      });
    });

    scenario("exposes the target's idempotency key on started and looked-up handles", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "started", mode: "finish", kickoff: false }],
            notify: ["looked-up"],
            then: "complete",
          },
          { metadata: undefined },
        );
        assert.deepEqual(await settled(handle), {
          ok: true,
          status: "completed",
          data: { keys: ["conf-ext-job:started", "conf-ext-job:looked-up"] },
        });
      });
    });

    scenario("delivers a channel message to the external workflow it just started", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "j", mode: "await-kickoff", kickoff: true }],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        await settled(handle);
        assert.deepEqual(await settled(engine.workflows.job.get({ id: "j" })), {
          ok: true,
          status: "completed",
          data: { id: "j", from: "d", kickoffs: 1 },
        });
      });
    });

    scenario("delivers a channel message to an existing workflow looked up by identity", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const existing = await engine.workflows.job.start(
          { id: "j", mode: "await-kickoff" },
          { metadata: undefined },
        );
        await engine.workflows.dispatcher.start(
          { id: "d", start: [], notify: ["j"], then: "complete" },
          { metadata: undefined },
        );
        assert.deepEqual(await settled(existing.handle), {
          ok: true,
          status: "completed",
          data: { id: "j", from: "d", kickoffs: 1 },
        });
      });
    });

    scenario("attaches to an existing instance instead of starting a second one", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const existing = await engine.workflows.job.start(
          { id: "j", mode: "await-kickoff" },
          { metadata: undefined },
        );
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "j", mode: "finish", kickoff: true }],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        await settled(handle);
        // The first start's args win: the job waited for the kickoff.
        assert.deepEqual(await settled(existing.handle), {
          ok: true,
          status: "completed",
          data: { id: "j", from: "d", kickoffs: 1 },
        });
        assert.equal(await engine.workflows.job.count(), 1);
      });
    });

    scenario("lists a started external workflow among its definition's root workflows", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "j", mode: "finish", kickoff: false }],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        await settled(handle);
        await settled(engine.workflows.job.get({ id: "j" }));
        const jobs = await engine.workflows.job.find({
          fields: { idempotencyKey: true, attached: true, status: true },
        });
        assert.deepEqual(
          jobs.map((found) => found.row),
          [{ idempotencyKey: "conf-ext-job:j", attached: false, status: "completed" }],
        );
      });
    });

    scenario("terminates an external workflow that outlives the deadline it was started with", async (driver) => {
      const caller = defineWorkflow({
        name: "conf-ext-deadline-caller",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ key: z.string() }),
        identity: rootIdentity("conf-ext-deadline-caller"),
        externalWorkflows: { job },
        async execute(ctx) {
          const started = ctx.externalWorkflows.job.start(
            { id: "j", mode: "await-kickoff" },
            { metadata: undefined, deadline: 0.05 },
          );
          return { key: started.idempotencyKey };
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { caller, job }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.caller.start(
            { id: "c" },
            { metadata: undefined },
          );
          await settled(handle);
          assert.deepEqual(await settled(engine.workflows.job.get({ id: "j" })), {
            ok: false,
            status: "terminated",
            reason: "deadline_exceeded",
          });
        },
      );
    });

    scenario("does not run a delayed external workflow before its delay has passed", async (driver) => {
      const caller = defineWorkflow({
        name: "conf-ext-delay-caller",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ key: z.string() }),
        identity: rootIdentity("conf-ext-delay-caller"),
        externalWorkflows: { job },
        async execute(ctx) {
          const started = ctx.externalWorkflows.job.start(
            { id: "j", mode: "finish" },
            { metadata: undefined, delay: 0.5 },
          );
          return { key: started.idempotencyKey };
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { caller, job }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.caller.start(
            { id: "c" },
            { metadata: undefined },
          );
          await settled(handle);
          const target = engine.workflows.job.get({ id: "j" });
          const early = await target.fetchRow({
            fields: { status: true, startedAt: true },
          });
          assert.deepEqual(early, { status: "pending", startedAt: null });
          assert.equal((await settled(target)).status, "completed");
        },
      );
    });

    scenario("does not start or message an external workflow again when the caller is replayed", async (driver) => {
      let callerReplays = 0;
      const caller = defineWorkflow({
        name: "conf-ext-replay-caller",
        args: rootArgs,
        metadata: z.undefined(),
        result: z.object({ key: z.string() }),
        identity: rootIdentity("conf-ext-replay-caller"),
        evictAfterSeconds: 0.02,
        externalWorkflows: { job },
        async execute(ctx) {
          // Counts body executions, so more than one proves a replay happened.
          callerReplays += 1;
          const started = ctx.externalWorkflows.job.start(
            { id: "j", mode: "count-kickoffs" },
            { metadata: undefined },
          );
          started.channels.kickoff.send({ from: "caller" });
          // Blocks for longer than `evictAfterSeconds`, forcing a replay.
          await ctx.sleep(0.15);
          return { key: started.idempotencyKey };
        },
      });
      await withEngine(
        new WorkflowEngine({ driver, workflows: { caller, job }, ...ENGINE_OPTIONS }),
        async (engine) => {
          const { handle } = await engine.workflows.caller.start(
            { id: "c" },
            { metadata: undefined },
          );
          await settled(handle);
          assert.ok(callerReplays > 1, "the caller body was never replayed");
          assert.deepEqual(await settled(engine.workflows.job.get({ id: "j" })), {
            ok: true,
            status: "completed",
            data: { id: "j", from: "caller", kickoffs: 1 },
          });
          assert.equal(await engine.workflows.job.count(), 1);
          assert.equal(await handle.externalWorkflows.job.count(), 1);
        },
      );
    });
  });

  scenarios(target, "External workflows: independence from the caller", (scenario) => {
    scenario("keeps an external workflow running after its caller completed", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "j", mode: "await-kickoff", kickoff: false }],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        assert.equal((await settled(handle)).status, "completed");
        const target = engine.workflows.job.get({ id: "j" });
        await until(
          async () => (await target.fetchRow({ fields: { status: true } }))?.status === "running",
        );
        await target.channels.kickoff.send({ from: "operator" });
        assert.deepEqual(await settled(target), {
          ok: true,
          status: "completed",
          data: { id: "j", from: "operator", kickoffs: 1 },
        });
      });
    });

    scenario("keeps an external workflow running after its caller failed", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "j", mode: "await-kickoff", kickoff: false }],
            notify: [],
            then: "fail",
          },
          { metadata: undefined },
        );
        assert.equal((await settled(handle)).status, "failed");
        const target = engine.workflows.job.get({ id: "j" });
        await until(
          async () => (await target.fetchRow({ fields: { status: true } }))?.status === "running",
        );
        await target.channels.kickoff.send({ from: "operator" });
        assert.deepEqual(await settled(target), {
          ok: true,
          status: "completed",
          data: { id: "j", from: "operator", kickoffs: 1 },
        });
      });
    });

    scenario("keeps an external workflow running after its caller was terminated", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "j", mode: "await-kickoff", kickoff: false }],
            notify: [],
            then: "hold",
          },
          { metadata: undefined },
        );
        const target = engine.workflows.job.get({ id: "j" });
        await until(
          async () => (await target.fetchRow({ fields: { status: true } }))?.status === "running",
        );
        await handle.sigterm();
        assert.equal((await settled(handle)).status, "terminated");
        await target.channels.kickoff.send({ from: "operator" });
        assert.deepEqual(await settled(target), {
          ok: true,
          status: "completed",
          data: { id: "j", from: "operator", kickoffs: 1 },
        });
      });
    });
  });

  scenarios(target, "External workflows: caller lineage", (scenario) => {
    scenario("finds the external workflows a caller started", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [
              { id: "a", mode: "finish", kickoff: false },
              { id: "b", mode: "finish", kickoff: false },
            ],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        await settled(handle);
        const started = await handle.externalWorkflows.job.find({
          fields: { idempotencyKey: true, args: true },
        });
        assert.deepEqual(
          started
            .map((found) => found.row)
            .sort((left, right) => left.args.id.localeCompare(right.args.id)),
          [
            { idempotencyKey: "conf-ext-job:a", args: { id: "a", mode: "finish" } },
            { idempotencyKey: "conf-ext-job:b", args: { id: "b", mode: "finish" } },
          ],
        );
      });
    });

    scenario("counts the external workflows a caller started", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [
              { id: "a", mode: "finish", kickoff: false },
              { id: "b", mode: "finish", kickoff: false },
            ],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        await settled(handle);
        assert.equal(await handle.externalWorkflows.job.count(), 2);
      });
    });

    scenario("finds the external workflows started by a caller that is still running", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "a", mode: "finish", kickoff: false }],
            notify: [],
            then: "hold",
          },
          { metadata: undefined },
        );
        // The job only exists once the caller's first batch has committed.
        const target = engine.workflows.job.get({ id: "a" });
        await until(
          async () => (await target.fetchRow({ fields: { status: true } }))?.status === "completed",
        );
        const started = await handle.externalWorkflows.job.find({
          fields: { idempotencyKey: true },
        });
        assert.deepEqual(
          started.map((found) => found.row.idempotencyKey),
          ["conf-ext-job:a"],
        );
        assert.deepEqual(await handle.fetchRow({ fields: { status: true } }), {
          status: "running",
        });
      });
    });

    scenario("records a lineage link when start attaches to an existing instance", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const existing = await engine.workflows.job.start(
          { id: "j", mode: "finish" },
          { metadata: undefined },
        );
        await settled(existing.handle);
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "j", mode: "finish", kickoff: false }],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        await settled(handle);
        assert.equal(await handle.externalWorkflows.job.count(), 1);
      });
    });

    scenario("links one external workflow to every caller that started it", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const start = [{ id: "shared", mode: "finish" as const, kickoff: false }];
        const first = await engine.workflows.dispatcher.start(
          { id: "d1", start, notify: [], then: "complete" },
          { metadata: undefined },
        );
        const second = await engine.workflows.dispatcher.start(
          { id: "d2", start, notify: [], then: "complete" },
          { metadata: undefined },
        );
        await settled(first.handle);
        await settled(second.handle);
        assert.equal(await first.handle.externalWorkflows.job.count(), 1);
        assert.equal(await second.handle.externalWorkflows.job.count(), 1);
        assert.equal(await engine.workflows.job.count(), 1);
      });
    });

    scenario("records no lineage link for a workflow only looked up by identity", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const existing = await engine.workflows.job.start(
          { id: "j", mode: "await-kickoff" },
          { metadata: undefined },
        );
        const { handle } = await engine.workflows.dispatcher.start(
          { id: "d", start: [], notify: ["j"], then: "complete" },
          { metadata: undefined },
        );
        await settled(handle);
        await settled(existing.handle);
        assert.equal(await handle.externalWorkflows.job.count(), 0);
        assert.deepEqual(await handle.externalWorkflows.job.find(), []);
      });
    });

    scenario("scopes lineage lookups to the caller they are asked of", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const first = await engine.workflows.dispatcher.start(
          {
            id: "d1",
            start: [{ id: "of-d1", mode: "finish", kickoff: false }],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        const second = await engine.workflows.dispatcher.start(
          {
            id: "d2",
            start: [{ id: "of-d2", mode: "finish", kickoff: false }],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        await settled(first.handle);
        await settled(second.handle);
        const ofSecond = await second.handle.externalWorkflows.job.find({
          fields: { args: true },
        });
        assert.deepEqual(
          ofSecond.map((found) => found.row.args.id),
          ["of-d2"],
        );
      });
    });

    scenario("filters a settled caller's external workflows by their current status", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [
              { id: "waiting", mode: "await-kickoff", kickoff: false },
              { id: "done", mode: "finish", kickoff: false },
            ],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        await settled(handle);
        await settled(engine.workflows.job.get({ id: "done" }));
        const waiting = engine.workflows.job.get({ id: "waiting" });
        await until(
          async () => (await waiting.fetchRow({ fields: { status: true } }))?.status === "running",
        );

        const lineage = handle.externalWorkflows.job;
        const idsWith = async (wanted: "running" | "completed") => {
          const found = await lineage.find(({ status }) => eq(status, wanted), {
            fields: { args: true },
          });
          return found.map((target) => target.row.args.id);
        };
        assert.deepEqual(await idsWith("running"), ["waiting"]);
        assert.deepEqual(await idsWith("completed"), ["done"]);
        assert.equal(await lineage.count(({ status }) => eq(status, "running")), 1);
        assert.equal(await lineage.count(({ status }) => eq(status, "completed")), 1);
      });
    });

    scenario("filters a running caller's external workflows by their current status", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [
              { id: "waiting", mode: "await-kickoff", kickoff: false },
              { id: "done", mode: "finish", kickoff: false },
            ],
            notify: [],
            then: "hold",
          },
          { metadata: undefined },
        );
        // The jobs only exist once the caller's first batch has committed.
        const done = engine.workflows.job.get({ id: "done" });
        await until(
          async () => (await done.fetchRow({ fields: { status: true } }))?.status === "completed",
        );
        const waiting = engine.workflows.job.get({ id: "waiting" });
        await until(
          async () => (await waiting.fetchRow({ fields: { status: true } }))?.status === "running",
        );

        const lineage = handle.externalWorkflows.job;
        const idsWith = async (wanted: "running" | "completed") => {
          const found = await lineage.find(({ status }) => eq(status, wanted), {
            fields: { args: true },
          });
          return found.map((target) => target.row.args.id);
        };
        assert.deepEqual(await idsWith("running"), ["waiting"]);
        assert.deepEqual(await idsWith("completed"), ["done"]);
      });
    });

    scenario("waits for an external workflow's result through the caller's lineage", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "j", mode: "await-kickoff", kickoff: true }],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        await settled(handle);
        const [started] = await handle.externalWorkflows.job.find();
        assert.ok(started);
        assert.deepEqual(await settled(started), {
          ok: true,
          status: "completed",
          data: { id: "j", from: "d", kickoffs: 1 },
        });
      });
    });

    scenario("grounds a started external workflow by identity through the caller's lineage", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "j", mode: "finish", kickoff: false }],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        await settled(handle);
        const started = handle.externalWorkflows.job.get({ id: "j" });
        assert.equal(started.idempotencyKey, "conf-ext-job:j");
        assert.deepEqual(await settled(started), {
          ok: true,
          status: "completed",
          data: { id: "j", from: null, kickoffs: 0 },
        });
      });
    });

    scenario("terminates an external workflow signalled through the caller's lineage", async (driver) => {
      await withEngine(dispatchEngine(driver), async (engine) => {
        const { handle } = await engine.workflows.dispatcher.start(
          {
            id: "d",
            start: [{ id: "j", mode: "await-kickoff", kickoff: false }],
            notify: [],
            then: "complete",
          },
          { metadata: undefined },
        );
        await settled(handle);
        const [started] = await handle.externalWorkflows.job.find();
        assert.ok(started);
        assert.deepEqual(await started.sigterm(), { status: "terminated" });
        assert.deepEqual(await settled(engine.workflows.job.get({ id: "j" })), {
          ok: false,
          status: "terminated",
          reason: "terminated_by_signal",
        });
      });
    });
  });
}
