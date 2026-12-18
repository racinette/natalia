import assert from "node:assert/strict";
import { z } from "zod";
import {
  WorkflowEngine,
  defineSchedule,
  defineStep,
  defineWorkflow,
} from "../../src";
import { eq } from "../../src/search";
import {
  scenarios,
  type ConformanceDriver,
  type ConformanceTarget,
} from "./harness";

const REPORT = "conf-schedules-report";
const DIGEST = "conf-schedules-digest";

/** The workflow both schedules start on each tick. */
const runWorkflow = defineWorkflow({
  name: "conf-schedules-run",
  args: z.object({ subject: z.string(), slot: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ subject: z.string(), slot: z.string() }),
    deriveIdentity: ({ args }) => ({ subject: args.subject, slot: args.slot }),
    deriveIdempotencyKey: ({ subject, slot }) =>
      `conf-schedules-run:${subject}:${slot}`,
  },
  async execute() {},
});

/** Hourly at `params.minute`; identity derived from `params.team`. */
const report = defineSchedule({
  name: REPORT,
  workflow: runWorkflow,
  params: z.object({ team: z.string(), minute: z.number() }),
  metadata: z.object({ owner: z.string() }),
  identity: {
    schema: z.object({ team: z.string() }),
    deriveIdentity: ({ params }) => ({ team: params.team }),
    deriveIdempotencyKey: ({ team }) => `conf-schedules-report:${team}`,
  },
  expression: ({ params }) => `${params.minute} * * * *`,
  timezone: "UTC",
  start: ({ tick, params }) => ({
    args: { subject: params.team, slot: tick.scheduledAt.toISOString() },
    metadata: undefined,
  }),
});

/**
 * Daily at 09:00 in `params.zone`; identity supplied by the caller. Deleted
 * rows become eligible for the retention sweep after 50ms.
 */
const digest = defineSchedule({
  name: DIGEST,
  workflow: runWorkflow,
  params: z.object({ zone: z.string(), expression: z.string().optional() }),
  metadata: z.object({ owner: z.string() }),
  identity: {
    schema: z.object({ name: z.string() }),
    deriveIdempotencyKey: ({ name }) => `conf-schedules-digest:${name}`,
  },
  expression: ({ params }) => params.expression ?? "0 9 * * *",
  timezone: ({ params }) => params.zone,
  start: ({ tick }) => ({
    args: { subject: "digest", slot: tick.scheduledAt.toISOString() },
    metadata: undefined,
  }),
});

/** Applies one buffered `ctx.schedules` command to a `report` schedule. */
const manageWorkflow = defineWorkflow({
  name: "conf-schedules-manage",
  args: z.object({
    key: z.string(),
    team: z.string(),
    action: z.enum(["create", "pause", "resume", "delete"]),
    minute: z.number().optional(),
  }),
  metadata: z.undefined(),
  result: z.object({ scheduleKey: z.string() }),
  identity: {
    schema: z.object({ key: z.string() }),
    deriveIdentity: ({ args }) => ({ key: args.key }),
    deriveIdempotencyKey: ({ key }) => `conf-schedules-manage:${key}`,
  },
  schedules: { report },
  async execute(ctx) {
    const { team, action } = ctx.args;
    if (action === "create") {
      const created = ctx.schedules.report.create(
        { team, minute: ctx.args.minute ?? 0 },
        { metadata: { owner: "workflow" } },
      );
      return { scheduleKey: created.idempotencyKey };
    }
    const existing = ctx.schedules.report.get({ team });
    if (action === "pause") existing.pause();
    if (action === "resume") existing.resume();
    if (action === "delete") existing.delete();
    return { scheduleKey: existing.idempotencyKey };
  },
});

const tickSchema = z.object({
  index: z.number(),
  scheduledAt: z.string(),
  nextScheduledAt: z.string(),
  secondsUntilNext: z.number(),
});
type Tick = z.infer<typeof tickSchema>;

/**
 * A workflow that reads `count` ticks from `ctx.ticks`, running one step per
 * tick. `onRun` fires each time the body runs and `onStep` each time the step
 * actually executes.
 */
function defineTickerWorkflow(onRun?: () => void, onStep?: () => void) {
  const recordTick = defineStep({
    name: "conf-schedules-record-tick",
    args: z.object({ index: z.number() }),
    result: z.object({ index: z.number() }),
    async execute(ctx) {
      onStep?.();
      return { index: ctx.args.index };
    },
  });

  return defineWorkflow({
    name: "conf-schedules-ticker",
    args: z.object({
      key: z.string(),
      expression: z.string(),
      timezone: z.string().optional(),
      resumeAt: z.string().optional(),
      count: z.number(),
      /** `iterate` breaks out of the loop, `cancel` relies on `cancel()`, `sleep` calls `sleep()`. */
      mode: z.enum(["iterate", "cancel", "sleep"]),
      sleepSecondsAfterFirst: z.number().optional(),
    }),
    metadata: z.undefined(),
    result: z.object({ ticks: z.array(tickSchema) }),
    identity: {
      schema: z.object({ key: z.string() }),
      deriveIdentity: ({ args }) => ({ key: args.key }),
      deriveIdempotencyKey: ({ key }) => `conf-schedules-ticker:${key}`,
    },
    evictAfterSeconds: 0.02,
    steps: { recordTick },
    async execute(ctx) {
      onRun?.();
      const { count, mode } = ctx.args;
      const ticks = ctx.ticks(ctx.args.expression, {
        timezone: ctx.args.timezone,
        resumeAt: ctx.args.resumeAt ? new Date(ctx.args.resumeAt) : undefined,
      });
      const seen: Tick[] = [];
      const record = async (tick: {
        readonly index: number;
        readonly scheduledAt: Date;
        readonly nextScheduledAt: Date;
        readonly secondsUntilNext: number;
      }) => {
        await ctx.steps.recordTick({ index: tick.index });
        seen.push({
          index: tick.index,
          scheduledAt: tick.scheduledAt.toISOString(),
          nextScheduledAt: tick.nextScheduledAt.toISOString(),
          secondsUntilNext: tick.secondsUntilNext,
        });
        if (seen.length === 1 && ctx.args.sleepSecondsAfterFirst !== undefined) {
          await ctx.sleep(ctx.args.sleepSecondsAfterFirst);
        }
      };

      if (mode === "sleep") {
        while (seen.length < count) {
          await record(await ticks.sleep());
        }
        return { ticks: seen };
      }
      for await (const tick of ticks) {
        await record(tick);
        if (seen.length >= count) {
          if (mode === "iterate") break;
          ticks.cancel();
        }
      }
      return { ticks: seen };
    },
  });
}

const tickerWorkflow = defineTickerWorkflow();

function createEngine(driver: ConformanceDriver, ticker = tickerWorkflow) {
  return new WorkflowEngine({
    driver,
    workflows: { run: runWorkflow, manage: manageWorkflow, ticker },
    schedules: { digest },
    gcIntervalSeconds: null,
  });
}
type Engine = ReturnType<typeof createEngine>;

/** Start an engine on `driver`, run `body`, and always shut the engine down. */
async function withEngine(
  driver: ConformanceDriver,
  body: (engine: Engine) => Promise<void>,
  ticker = tickerWorkflow,
): Promise<void> {
  const engine = createEngine(driver, ticker);
  await engine.start();
  try {
    await body(engine);
  } finally {
    await engine.shutdown();
  }
}

/** Let real time pass; only for scenarios about elapsed time or absence. */
const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reject if `work` has not settled within `ms`, so a hang fails fast. */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Not settled within ${ms}ms`)),
      ms,
    );
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** A minute of the hour about half an hour away, so an hourly schedule on it cannot fire mid-scenario. */
const farMinute = () => (new Date().getUTCMinutes() + 30) % 60;

const createReport = (engine: Engine, team: string, minute = farMinute()) =>
  engine.schedules[REPORT].create({ team, minute }, { metadata: { owner: "ops" } });

/** Run one buffered `ctx.schedules` command in a workflow and return the schedule key it reported. */
async function manage(
  engine: Engine,
  action: "create" | "pause" | "resume" | "delete",
  team: string,
  minute?: number,
): Promise<string> {
  const result = await engine.workflows.manage.execute(
    { key: `${action}:${team}:${minute ?? ""}`, team, action, minute },
    { metadata: undefined },
  );
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  return result.data.scheduleKey;
}

/** Run the ticker workflow and return the ticks it saw. */
async function readTicks(
  engine: Engine,
  args: Parameters<Engine["workflows"]["ticker"]["execute"]>[0],
): Promise<Tick[]> {
  const result = await within(
    engine.workflows.ticker.execute(args, { metadata: undefined }),
    2000,
  );
  assert.equal(result.ok, true);
  assert.ok(result.ok);
  return result.data.ticks;
}

const FIVE_MINUTES = 5 * 60_000;

/** A five-minute cron slot about an hour ago, so the next few slots are already due. */
const pastFiveMinuteSlot = () =>
  Math.floor((Date.now() - 60 * 60_000) / FIVE_MINUTES) * FIVE_MINUTES;

export function scheduleScenarios(target: ConformanceTarget): void {
  scenarios(target, "Schedules", (scenario) => {
    scenario("creates an active schedule whose next tick is the next cron slot", async (driver) => {
      await withEngine(driver, async (engine) => {
        const minute = farMinute();
        const before = Date.now();
        const { handle, created } = await createReport(engine, "alpha", minute);
        assert.equal(created, true);
        assert.equal(handle.idempotencyKey, "conf-schedules-report:alpha");

        const row = await handle.fetchRow();
        assert.ok(row);
        assert.equal(row.id, handle.id);
        assert.equal(row.scheduleName, REPORT);
        assert.equal(row.idempotencyKey, "conf-schedules-report:alpha");
        assert.equal(row.status, "active");
        assert.deepEqual(row.params, { team: "alpha", minute });
        assert.deepEqual(row.metadata, { owner: "ops" });
        assert.equal(row.expression, `${minute} * * * *`);
        assert.equal(row.timezone, "UTC");
        assert.equal(row.lastTickAt, null);
        assert.equal(row.deletedAt, null);
        assert.ok(row.createdAt instanceof Date);
        assert.ok(row.nextTickAt instanceof Date);
        assert.equal(row.nextTickAt.getUTCMinutes(), minute);
        assert.equal(row.nextTickAt.getTime() % 60_000, 0);
        assert.ok(row.nextTickAt.getTime() > before);
        assert.ok(row.nextTickAt.getTime() <= before + 60 * 60_000);
      });
    });

    scenario("derives a schedule's timezone from its params and uses a caller-supplied identity", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle, created } = await engine.schedules[DIGEST].create(
          { zone: "Asia/Kolkata" },
          { metadata: { owner: "ops" }, identity: { name: "india" } },
        );
        assert.equal(created, true);
        assert.equal(handle.idempotencyKey, "conf-schedules-digest:india");
        const row = await handle.fetchRow();
        assert.equal(row?.expression, "0 9 * * *");
        assert.equal(row?.timezone, "Asia/Kolkata");
        // 09:00 in India is 03:30 UTC all year round.
        assert.equal(row?.nextTickAt?.toISOString().slice(11), "03:30:00.000Z");
      });
    });

    scenario("starts a six-field schedule's workflow on each matching second", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.schedules[DIGEST].create(
          { zone: "UTC", expression: "* * * * * *" },
          { metadata: { owner: "ops" }, identity: { name: "every-second" } },
        );
        const row = await handle.fetchRow();
        assert.equal(row?.nextTickAt?.getUTCMilliseconds(), 0);

        const deadline = Date.now() + 6_000;
        while ((await engine.workflows.run.count()) < 2) {
          assert.ok(Date.now() < deadline, "the schedule did not tick twice within 6s");
          await pause(50);
        }
        const runs = await engine.workflows.run.find({ fields: { args: true } });
        const slots = runs.map((run) => Date.parse(run.row.args.slot)).sort();
        assert.equal(slots[1]! - slots[0]!, 1000);
      });
    });

    scenario("rejects a schedule with an invalid cron expression or timezone", async (driver) => {
      await withEngine(driver, async (engine) => {
        const digests = engine.schedules[DIGEST];
        await assert.rejects(
          digests.create(
            { zone: "UTC", expression: "not a cron" },
            { metadata: { owner: "ops" }, identity: { name: "bad-cron" } },
          ),
        );
        await assert.rejects(
          digests.create(
            { zone: "Mars/Olympus_Mons" },
            { metadata: { owner: "ops" }, identity: { name: "bad-zone" } },
          ),
        );
        assert.equal(await digests.count(), 0);
      });
    });

    scenario("attaches a duplicate create to the existing schedule", async (driver) => {
      await withEngine(driver, async (engine) => {
        const minute = farMinute();
        const first = await createReport(engine, "alpha", minute);
        const second = await engine.schedules[REPORT].create(
          { team: "alpha", minute: (minute + 1) % 60 },
          { metadata: { owner: "someone-else" } },
        );
        assert.equal(first.created, true);
        assert.equal(second.created, false);
        assert.equal(second.handle.id, first.handle.id);
        assert.equal(second.handle.idempotencyKey, first.handle.idempotencyKey);

        // The existing schedule keeps what it was created with.
        const row = await second.handle.fetchRow();
        assert.deepEqual(row?.params, { team: "alpha", minute });
        assert.deepEqual(row?.metadata, { owner: "ops" });
        assert.equal(await engine.schedules[REPORT].count(), 1);
      });
    });

    scenario("concurrent creates of one schedule agree on a single schedule", async (driver) => {
      await withEngine(driver, async (engine) => {
        const minute = farMinute();
        const creates = await Promise.all(
          Array.from({ length: 8 }, () =>
            engine.schedules[REPORT].create(
              { team: "racing", minute },
              { metadata: { owner: "ops" } },
            ),
          ),
        );
        assert.equal(new Set(creates.map((c) => c.handle.id)).size, 1);
        assert.equal(creates.filter((c) => c.created).length, 1);
        assert.equal(await engine.schedules[REPORT].count(), 1);
      });
    });

    scenario("grounds a handle from the schedule's identity", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle: created } = await createReport(engine, "alpha");
        const handle = engine.schedules[REPORT].get({ team: "alpha" });
        assert.equal(handle.idempotencyKey, created.idempotencyKey);
        assert.equal((await handle.fetchRow())?.id, created.id);
        assert.deepEqual(await handle.fetchRow({ fields: { status: true } }), {
          status: "active",
        });
      });
    });

    scenario("gives a handle grounded from the schedule's identity no id until its row is read", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle: created } = await createReport(engine, "alpha");
        const handle = engine.schedules[REPORT].get({ team: "alpha" });
        assert.equal("id" in handle, false);
        assert.equal((await handle.fetchRow())?.id, created.id);
      });
    });

    scenario("pauses a schedule and keeps its cursor", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await createReport(engine, "alpha");
        const before = await handle.fetchRow();
        assert.deepEqual(await handle.pause(), { status: "paused" });
        const paused = await handle.fetchRow();
        assert.equal(paused?.status, "paused");
        assert.deepEqual(paused?.nextTickAt, before?.nextTickAt);
        assert.equal(paused?.lastTickAt, null);
        // Pausing again is not an error.
        assert.deepEqual(await handle.pause(), { status: "paused" });
      });
    });

    scenario("resumes a paused schedule with a next tick in the future", async (driver) => {
      await withEngine(driver, async (engine) => {
        const minute = farMinute();
        const { handle } = await createReport(engine, "alpha", minute);
        await handle.pause();
        assert.deepEqual(await handle.resume(), { status: "active" });
        const row = await handle.fetchRow();
        assert.equal(row?.status, "active");
        assert.ok(row?.nextTickAt);
        assert.ok(row.nextTickAt.getTime() > Date.now());
        assert.equal(row.nextTickAt.getUTCMinutes(), minute);
        // Resuming an active schedule is not an error.
        assert.deepEqual(await handle.resume(), { status: "active" });
      });
    });

    scenario("deletes a schedule but keeps its row as deleted", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await createReport(engine, "alpha");
        assert.deepEqual(await handle.delete(), { status: "deleted" });
        const row = await handle.fetchRow();
        assert.ok(row);
        assert.equal(row.status, "deleted");
        assert.equal(row.id, handle.id);
        assert.ok(row.deletedAt instanceof Date);
        assert.deepEqual(row.params.team, "alpha");
      });
    });

    scenario("reports already_terminal for commands on a deleted schedule", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await createReport(engine, "alpha");
        await handle.delete();
        const terminal = { status: "already_terminal", current: "deleted" };
        assert.deepEqual(await handle.pause(), terminal);
        assert.deepEqual(await handle.resume(), terminal);
        assert.deepEqual(await handle.delete(), terminal);
        assert.equal((await handle.fetchRow())?.status, "deleted");
      });
    });

    scenario("reports not_found for a schedule that was never created", async (driver) => {
      await withEngine(driver, async (engine) => {
        const handle = engine.schedules[REPORT].get({ team: "nobody" });
        assert.equal(await handle.fetchRow(), undefined);
        assert.deepEqual(await handle.pause(), { status: "not_found" });
        assert.deepEqual(await handle.resume(), { status: "not_found" });
        assert.deepEqual(await handle.delete(), { status: "not_found" });
        assert.equal(await engine.schedules[REPORT].count(), 0);
      });
    });

    scenario("attaches a create to a deleted schedule that is still retained", async (driver) => {
      await withEngine(driver, async (engine) => {
        const first = await createReport(engine, "alpha");
        await first.handle.delete();
        const second = await createReport(engine, "alpha");
        assert.equal(second.created, false);
        assert.equal(second.handle.id, first.handle.id);
        assert.equal((await second.handle.fetchRow())?.status, "deleted");
      });
    });

    scenario(
      "forgets a deleted schedule once its retention has passed and been swept",
      async (driver) => {
        await withEngine(driver, async (engine) => {
          const create = () =>
            engine.schedules[DIGEST].create(
              { zone: "UTC" },
              { metadata: { owner: "ops" }, identity: { name: "short" } },
            );
          const first = await create();
          await first.handle.delete();
          await pause(120);
          await engine.runGarbageCollection();
          assert.equal(await first.handle.fetchRow(), undefined);
          assert.deepEqual(await first.handle.pause(), { status: "not_found" });

          const second = await create();
          assert.equal(second.created, true);
          assert.notEqual(second.handle.id, first.handle.id);
          assert.equal((await second.handle.fetchRow())?.status, "active");
        });
      },
      { retention: { schedules: 0.05 } },
    );

    scenario("finds and counts schedules by status", async (driver) => {
      await withEngine(driver, async (engine) => {
        const reports = engine.schedules[REPORT];
        const active = await createReport(engine, "active-team");
        const paused = await createReport(engine, "paused-team");
        const deleted = await createReport(engine, "deleted-team");
        await paused.handle.pause();
        await deleted.handle.delete();

        for (const [status, expected] of [
          ["active", active],
          ["paused", paused],
          ["deleted", deleted],
        ] as const) {
          assert.equal(await reports.count(({ status: s }) => eq(s, status)), 1);
          const found = await reports.find(({ status: s }) => eq(s, status), {
            fields: { status: true, params: true },
          });
          assert.equal(found.length, 1);
          assert.equal(found[0]!.id, expected.handle.id);
          assert.equal(found[0]!.idempotencyKey, expected.handle.idempotencyKey);
          assert.equal(found[0]!.row.status, status);
          assert.equal(found[0]!.row.params.team, `${status}-team`);
        }
        assert.equal(await reports.count(), 3);
      });
    });

    scenario("finds schedules by params with sort and limit, and acts through found handles", async (driver) => {
      await withEngine(driver, async (engine) => {
        const reports = engine.schedules[REPORT];
        const minute = farMinute();
        await createReport(engine, "b", minute);
        await createReport(engine, "c", minute);
        await createReport(engine, "a", (minute + 1) % 60);

        const sameMinute = await reports.find(
          ({ params }) => eq(params.minute, minute),
          {
            sort: [{ path: "params.team", direction: "desc" }],
            fields: { params: true },
          },
        );
        assert.deepEqual(
          sameMinute.map((s) => s.row.params.team),
          ["c", "b"],
        );
        const firstByTeam = await reports.find({
          sort: [{ path: "params.team", direction: "asc" }],
          limit: 1,
        });
        assert.equal(firstByTeam.length, 1);
        assert.equal(firstByTeam[0]!.idempotencyKey, "conf-schedules-report:a");

        assert.deepEqual(await firstByTeam[0]!.pause(), { status: "paused" });
        assert.equal(
          (await reports.get({ team: "a" }).fetchRow())?.status,
          "paused",
        );
      });
    });

    scenario("does not start the target workflow before the first cron slot", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await createReport(engine, "alpha");
        await pause(150);
        assert.equal(await engine.workflows.run.count(), 0);
        assert.equal((await handle.fetchRow())?.lastTickAt, null);
      });
    });

    scenario("creates a schedule from inside a workflow", async (driver) => {
      await withEngine(driver, async (engine) => {
        const minute = farMinute();
        const key = await manage(engine, "create", "alpha", minute);
        assert.equal(key, "conf-schedules-report:alpha");
        const row = await engine.schedules[REPORT].get({ team: "alpha" }).fetchRow();
        assert.equal(row?.status, "active");
        assert.deepEqual(row?.params, { team: "alpha", minute });
        assert.deepEqual(row?.metadata, { owner: "workflow" });
        assert.equal(row?.expression, `${minute} * * * *`);
        assert.equal(row?.nextTickAt?.getUTCMinutes(), minute);
      });
    });

    scenario("attaches an in-workflow create to an existing schedule", async (driver) => {
      await withEngine(driver, async (engine) => {
        const minute = farMinute();
        const { handle } = await createReport(engine, "alpha", minute);
        await manage(engine, "create", "alpha", (minute + 1) % 60);
        assert.equal(await engine.schedules[REPORT].count(), 1);
        const row = await handle.fetchRow();
        assert.equal(row?.id, handle.id);
        assert.deepEqual(row?.params, { team: "alpha", minute });
        assert.deepEqual(row?.metadata, { owner: "ops" });
      });
    });

    scenario("pauses, resumes and deletes a schedule from inside a workflow", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await createReport(engine, "alpha");
        assert.equal(await manage(engine, "pause", "alpha"), handle.idempotencyKey);
        assert.equal((await handle.fetchRow())?.status, "paused");
        await manage(engine, "resume", "alpha");
        assert.equal((await handle.fetchRow())?.status, "active");
        await manage(engine, "delete", "alpha");
        assert.equal((await handle.fetchRow())?.status, "deleted");
      });
    });

    scenario("yields in-workflow ticks at the cron slots strictly after resumeAt", async (driver) => {
      await withEngine(driver, async (engine) => {
        const slot = pastFiveMinuteSlot();
        const ticks = await readTicks(engine, {
          key: "aligned",
          expression: "*/5 * * * *",
          resumeAt: new Date(slot).toISOString(),
          count: 3,
          mode: "iterate",
        });
        assert.deepEqual(
          ticks,
          [0, 1, 2].map((index) => ({
            index,
            scheduledAt: new Date(slot + (index + 1) * FIVE_MINUTES).toISOString(),
            nextScheduledAt: new Date(slot + (index + 2) * FIVE_MINUTES).toISOString(),
            secondsUntilNext: 300,
          })),
        );
      });
    });

    scenario("evaluates in-workflow ticks in the given timezone", async (driver) => {
      await withEngine(driver, async (engine) => {
        const ticks = await readTicks(engine, {
          key: "zoned",
          expression: "0 9 * * *",
          timezone: "Asia/Kolkata",
          resumeAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
          count: 2,
          mode: "iterate",
        });
        assert.equal(ticks.length, 2);
        for (const tick of ticks) {
          assert.equal(tick.scheduledAt.slice(11), "03:30:00.000Z");
          assert.equal(tick.secondsUntilNext, 86_400);
        }
        assert.equal(ticks[0]!.nextScheduledAt, ticks[1]!.scheduledAt);
      });
    });

    scenario("returns each due tick from sleep() on the ticks handle", async (driver) => {
      await withEngine(driver, async (engine) => {
        const slot = pastFiveMinuteSlot();
        const ticks = await readTicks(engine, {
          key: "sleep",
          expression: "*/5 * * * *",
          resumeAt: new Date(slot + 1000).toISOString(),
          count: 2,
          mode: "sleep",
        });
        assert.deepEqual(
          ticks.map((t) => [t.index, t.scheduledAt]),
          [
            [0, new Date(slot + FIVE_MINUTES).toISOString()],
            [1, new Date(slot + 2 * FIVE_MINUTES).toISOString()],
          ],
        );
      });
    });

    scenario("ends the tick iteration when the handle is cancelled", async (driver) => {
      await withEngine(driver, async (engine) => {
        const ticks = await readTicks(engine, {
          key: "cancel",
          expression: "*/5 * * * *",
          resumeAt: new Date(pastFiveMinuteSlot()).toISOString(),
          count: 2,
          mode: "cancel",
        });
        assert.deepEqual(
          ticks.map((t) => t.index),
          [0, 1],
        );
      });
    });

    scenario("replays earlier ticks without re-running their steps after passivation", async (driver) => {
      let bodyRuns = 0;
      let stepRuns = 0;
      const ticker = defineTickerWorkflow(
        () => {
          bodyRuns += 1;
        },
        () => {
          stepRuns += 1;
        },
      );
      await withEngine(
        driver,
        async (engine) => {
          const slot = pastFiveMinuteSlot();
          const ticks = await readTicks(engine, {
            key: "replay",
            expression: "*/5 * * * *",
            resumeAt: new Date(slot).toISOString(),
            count: 3,
            mode: "iterate",
            sleepSecondsAfterFirst: 0.3,
          });
          // The body ran again from the top, so the first tick was replayed.
          assert.ok(bodyRuns >= 2, `body ran ${bodyRuns} time(s)`);
          assert.equal(stepRuns, 3);
          assert.deepEqual(
            ticks.map((t) => [t.index, t.scheduledAt]),
            [0, 1, 2].map((index) => [
              index,
              new Date(slot + (index + 1) * FIVE_MINUTES).toISOString(),
            ]),
          );
        },
        ticker,
      );
    });

    scenario("suspends the workflow until a tick that is still in the future", async (driver) => {
      await withEngine(driver, async (engine) => {
        const { handle } = await engine.workflows.ticker.start(
          {
            key: "future",
            expression: `${farMinute()} * * * *`,
            count: 1,
            mode: "iterate",
          },
          { metadata: undefined },
        );
        await pause(150);
        const row = await handle.fetchRow({ fields: { status: true } });
        assert.ok(
          row?.status === "pending" || row?.status === "running",
          `status is ${row?.status}`,
        );
      });
    });
  });
}
