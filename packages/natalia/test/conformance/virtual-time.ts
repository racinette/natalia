import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  WorkflowEngine,
  defineQueue,
  defineRequest,
  defineSchedule,
  defineWorkflow,
  type RetentionConfig,
} from "../../src";
import { VirtualClock } from "../../src/internal/clock";
import { eventually, type ConformanceDriver, type ConformanceTarget } from "./harness";

const START = new Date("2026-01-01T00:00:00.000Z");
const HOUR = 3600;
const DAY = 24 * HOUR;

const idArgs = z.object({ id: z.string() });
const identity = (prefix: string) => ({
  schema: idArgs,
  deriveIdentity: ({ args }: { args: { id: string } }) => ({ id: args.id }),
  deriveIdempotencyKey: ({ id }: { id: string }) => `${prefix}:${id}`,
});

const sleeper = defineWorkflow({
  name: "conf-vt-sleeper",
  args: z.object({ id: z.string(), seconds: z.number() }),
  metadata: z.undefined(),
  result: z.string(),
  identity: {
    schema: idArgs,
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => `conf-vt-sleeper:${id}`,
  },
  async execute(ctx) {
    await ctx.sleep(ctx.args.seconds);
    return "woke";
  },
});

const slotRun = defineWorkflow({
  name: "conf-vt-slot-run",
  args: z.object({ slot: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ slot: z.string() }),
    deriveIdentity: ({ args }) => ({ slot: args.slot }),
    deriveIdempotencyKey: ({ slot }) => `conf-vt-slot-run:${slot}`,
  },
  async execute() {},
});

const HOURLY = "conf-vt-hourly";
const hourly = defineSchedule({
  name: HOURLY,
  workflow: slotRun,
  params: z.object({}),
  metadata: z.undefined(),
  identity: {
    schema: z.object({ name: z.string() }),
    deriveIdempotencyKey: ({ name }) => `conf-vt-hourly:${name}`,
  },
  expression: "0 * * * *",
  timezone: "UTC",
  start: ({ tick }) => ({
    args: { slot: tick.scheduledAt.toISOString() },
    metadata: undefined,
  }),
});

const JOBS = "conf-vt-jobs";
const jobs = defineQueue({ name: JOBS, message: idArgs, defaultTtl: null });

const enqueueLater = defineWorkflow({
  name: "conf-vt-enqueue-later",
  args: z.object({ id: z.string(), delay: z.number() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: idArgs,
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => `conf-vt-enqueue-later:${id}`,
  },
  queues: { jobs },
  async execute(ctx) {
    ctx.queues.jobs.enqueue({ id: ctx.args.id }, { delay: ctx.args.delay });
  },
});

const CHARGE = "conf-vt-charge";
const charge = defineRequest({
  name: CHARGE,
  payload: idArgs,
  response: z.object({ attempts: z.number() }),
});

const charger = defineWorkflow({
  name: "conf-vt-charger",
  args: idArgs,
  metadata: z.undefined(),
  result: z.object({ attempts: z.number() }),
  identity: identity("conf-vt-charger"),
  requests: { charge },
  async execute(ctx) {
    return ctx.requests.charge({ id: ctx.args.id });
  },
});

function engineOn(driver: ConformanceDriver) {
  return new WorkflowEngine({
    driver,
    workflows: { sleeper, slotRun, enqueueLater, charger },
    schedules: { hourly },
    gcIntervalSeconds: null,
  });
}
type Engine = ReturnType<typeof engineOn>;

/** Wait until the clock holds a timer due at `at`: whatever is to happen then is in place. */
function timerAt(clock: VirtualClock, at: Date): Promise<true> {
  return eventually(() => (clock.hasTimerAt(at) ? true : undefined));
}

/** Let real time pass; for asserting that nothing happens. */
const quiet = (ms = 150) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const after = (seconds: number) => new Date(START.getTime() + seconds * 1000);

/**
 * Scenarios that move time by hand. Each runs on a driver keeping time by a
 * `VirtualClock`, so days pass in milliseconds and every time the storage
 * stores or compares (wakes, retries, deadlines, schedule ticks, retention)
 * follows the clock.
 */
export function virtualTimeScenarios(target: ConformanceTarget): void {
  describe(`Virtual time [${target.name}]`, () => {
    const scenario = (
      title: string,
      body: (clock: VirtualClock, driver: ConformanceDriver) => Promise<void>,
      options?: { readonly retention?: RetentionConfig },
    ) =>
      it(title, async (t) => {
        const clock = new VirtualClock(START);
        const driver = await target.createDriver({
          clock,
          retention: options?.retention,
        });
        t.after(() => driver.close());
        await body(clock, driver);
      });

    const withEngine = async (
      driver: ConformanceDriver,
      body: (engine: Engine) => Promise<void>,
    ) => {
      const engine = engineOn(driver);
      await engine.start();
      try {
        await body(engine);
      } finally {
        await engine.shutdown();
      }
    };

    scenario("wakes a workflow sleeping for a week when the week has passed, not before", async (clock, driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.sleeper.start(
          { id: "week", seconds: 7 * DAY },
          { metadata: undefined },
        );
        await timerAt(clock, after(7 * DAY));
        await clock.advance(7 * DAY - 1);
        await quiet();
        assert.equal((await handle.fetchRow())?.status, "running");

        await clock.advance(1);
        const result = await handle.wait({ signal: AbortSignal.timeout(5_000) });
        assert.deepEqual(result, { ok: true, status: "completed", data: "woke" });
        assert.equal((await handle.fetchRow())?.completedAt?.toISOString(), after(7 * DAY).toISOString());
      });
    });

    scenario("terminates a workflow whose deadline passes while it sleeps", async (clock, driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.sleeper.start(
          { id: "late", seconds: DAY },
          { metadata: undefined, deadline: HOUR },
        );
        await timerAt(clock, after(HOUR));
        await clock.advance(HOUR);
        const result = await handle.wait({ signal: AbortSignal.timeout(5_000) });
        assert.equal(result.ok, false);
        assert.equal(result.status, "terminated");
      });
    });

    scenario("starts a scheduled workflow at each tick as time passes", async (clock, driver) => {
      await withEngine(driver, async (engine) => {
        await engine.schedules[HOURLY].create({}, { metadata: undefined, identity: { name: "a" } });
        for (const hour of [1, 2, 3]) {
          await timerAt(clock, after(hour * HOUR));
          await clock.advance(HOUR);
          await eventually(async () =>
            (await engine.workflows.slotRun.count()) === hour ? true : undefined,
          );
        }
        const runs = await engine.workflows.slotRun.find({ fields: { args: true } });
        assert.deepEqual(
          runs.map((run) => run.row.args.slot).sort(),
          [1, 2, 3].map((hour) => after(hour * HOUR).toISOString()),
        );
      });
    });

    scenario("starts every tick a schedule missed while no engine was running", async (clock, driver) => {
      await withEngine(driver, async (engine) => {
        await engine.schedules[HOURLY].create({}, { metadata: undefined, identity: { name: "b" } });
      });
      await clock.advance(5 * HOUR + 30 * 60);

      await withEngine(driver, async (engine) => {
        await eventually(async () =>
          (await engine.workflows.slotRun.count()) === 5 ? true : undefined,
        );
        await quiet();
        assert.equal(await engine.workflows.slotRun.count(), 5);
        const row = await engine.schedules[HOURLY].get({ name: "b" }).fetchRow();
        assert.equal(row?.nextTickAt?.toISOString(), after(6 * HOUR).toISOString());
      });
    });

    scenario("delivers a delayed queue message once its delay has passed", async (clock, driver) => {
      await withEngine(driver, async (engine) => {
        const delivered: number[] = [];
        engine.queues[JOBS].registerHandler(async () => {
          delivered.push(clock.now());
        });
        await engine.workflows.enqueueLater.execute(
          { id: "later", delay: 2 * HOUR },
          { metadata: undefined },
        );
        await timerAt(clock, after(2 * HOUR));
        await clock.advance(2 * HOUR - 1);
        await quiet();
        assert.deepEqual(delivered, []);
        await clock.advance(1);
        await eventually(() => (delivered.length === 1 ? true : undefined));
        assert.deepEqual(delivered, [after(2 * HOUR).getTime()]);
      });
    });

    scenario("retries a request handler after its retry interval", async (clock, driver) => {
      await withEngine(driver, async (engine) => {
        let attempts = 0;
        engine.requests[CHARGE].registerHandler(
          async () => {
            attempts += 1;
            if (attempts === 1) throw new Error("gateway down");
            return { attempts };
          },
          { retryPolicy: { intervalSeconds: 10 * 60, backoffRate: 1, maxIntervalSeconds: HOUR } },
        );
        const { handle } = await engine.workflows.charger.start(
          { id: "c" },
          { metadata: undefined },
        );
        await eventually(() => (attempts === 1 ? true : undefined));
        await timerAt(clock, after(10 * 60));
        await clock.advance(10 * 60);
        const result = await handle.wait({ signal: AbortSignal.timeout(5_000) });
        assert.deepEqual(result, { ok: true, status: "completed", data: { attempts: 2 } });
      });
    });

    scenario(
      "keeps a finished workflow for its retention period and removes it after",
      async (clock, driver) => {
        await withEngine(driver, async (engine) => {
          const result = await engine.workflows.sleeper.execute(
            { id: "kept", seconds: 0 },
            { metadata: undefined },
          );
          assert.equal(result.ok, true);
          const handle = engine.workflows.sleeper.get({ id: "kept" });

          await clock.advance(DAY);
          await engine.runGarbageCollection();
          assert.equal((await handle.fetchRow())?.status, "completed");

          await clock.advance(1);
          await engine.runGarbageCollection();
          assert.equal(await handle.fetchRow(), undefined);
        });
      },
      { retention: { workflows: DAY } },
    );
  });
}
