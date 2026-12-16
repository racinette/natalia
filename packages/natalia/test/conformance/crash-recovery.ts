import assert from "node:assert/strict";
import { z } from "zod";
import {
  WorkflowEngine,
  createWorkflowClient,
  defineQueue,
  defineRequest,
  defineStep,
  defineWorkflow,
} from "../../src";
import { getStorageBackend } from "../../src/driver";
import { eq, gt } from "../../src/search";
import type { AttemptInterruption, AttemptStatus } from "../../src";
import { crashable, reportingSignalled } from "./crash";
import {
  EVENTS,
  FAST_RETRY as TOPIC_RETRY,
  definePublishWorkflow,
  publish,
  until,
} from "./topic-fixtures";
import {
  NO_POLLING,
  eventually,
  scenarios,
  type ConformanceDriver,
  type ConformanceTarget,
} from "./harness";

/** Long enough for another engine to take over a crashed engine's work. */
const RECOVERY_MS = 10_000;

const idArgs = z.object({ id: z.string() });
const identity = (prefix: string) => ({
  schema: idArgs,
  deriveIdentity: ({ args }: { args: { id: string } }) => ({ id: args.id }),
  deriveIdempotencyKey: ({ id }: { id: string }) => `${prefix}:${id}`,
});
const FAST_RETRY = { maxAttempts: 2, intervalSeconds: 0.02, backoffRate: 1 } as const;

/** What a scenario checks of an attempt: its number and how it ended. */
interface AttemptSummary {
  readonly attemptNumber: number;
  readonly status: AttemptStatus;
  readonly interruption?: AttemptInterruption | null;
}

/** A promise that settles only when the scenario says so. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const JOBS = "conf-crash-jobs";
const jobs = defineQueue({ name: JOBS, message: idArgs, defaultTtl: 60 });

const RESERVE = "conf-crash-reserve";
const reserve = defineRequest({
  name: RESERVE,
  payload: idArgs,
  response: z.object({ seat: z.string() }),
  compensation: { result: z.object({ released: z.boolean() }) },
});

/** Records which engine ran each step, by the label the scenario sets. */
interface StepLog {
  engine: string;
  readonly ran: string[];
  /** Holds the `slow` step on the first engine until the scenario lets go. */
  readonly hold: ReturnType<typeof deferred<void>>;
  readonly slowStarted: ReturnType<typeof deferred<void>>;
  /** The forward attempts each `charge` compensation was shown. */
  readonly chargeAttempts: AttemptSummary[][];
}

function defineWorkflows(log: StepLog) {
  const first = defineStep({
    name: "conf-crash-first",
    args: z.undefined(),
    result: z.string(),
    async execute() {
      log.ran.push(`first@${log.engine}`);
      return `first@${log.engine}`;
    },
  });
  const slow = defineStep({
    name: "conf-crash-slow",
    args: z.undefined(),
    result: z.string(),
    async execute() {
      const engine = log.engine;
      log.ran.push(`slow@${engine}`);
      if (engine === "A") {
        log.slowStarted.resolve();
        await log.hold.promise;
      }
      return `slow@${engine}`;
    },
  });
  const charge = defineStep({
    name: "conf-crash-charge",
    args: z.undefined(),
    result: z.string(),
    async execute() {
      const engine = log.engine;
      log.ran.push(`charge@${engine}`);
      if (engine === "A") {
        log.slowStarted.resolve();
        await log.hold.promise;
      }
      return `charge@${engine}`;
    },
    compensation: {
      result: z.void(),
      async undo(ctx) {
        const attempts = await ctx.info.attempts.find({
          sort: [{ path: "attemptNumber", direction: "asc" }],
        });
        log.chargeAttempts.push(
          attempts.map(({ attemptNumber, status, interruption }) => ({
            attemptNumber,
            status,
            interruption,
          })),
        );
      },
    },
  });
  const charges = defineWorkflow({
    name: "conf-crash-charges",
    args: z.object({ id: z.string(), once: z.boolean() }),
    metadata: z.undefined(),
    result: z.void(),
    identity: {
      schema: idArgs,
      deriveIdentity: ({ args }) => ({ id: args.id }),
      deriveIdempotencyKey: ({ id }) => `conf-crash-charges:${id}`,
    },
    errors: { Declined: true },
    steps: { charge },
    async execute(ctx) {
      if (ctx.args.once) {
        await ctx.steps.charge(undefined, { timeout: { maxAttempts: 1 } });
      } else {
        await ctx.steps.charge(undefined);
      }
      throw ctx.errors.Declined("declined after charging");
    },
  });
  const steps = defineWorkflow({
    name: "conf-crash-steps",
    args: idArgs,
    metadata: z.undefined(),
    result: z.object({ first: z.string(), slow: z.string() }),
    identity: identity("conf-crash-steps"),
    steps: { first, slow },
    async execute(ctx) {
      const firstResult = await ctx.steps.first(undefined);
      const slowResult = await ctx.steps.slow(undefined);
      return { first: firstResult, slow: slowResult };
    },
  });
  const parallelSteps = defineWorkflow({
    name: "conf-crash-parallel-steps",
    args: idArgs,
    metadata: z.undefined(),
    result: z.object({ first: z.string(), slow: z.string() }),
    identity: identity("conf-crash-parallel-steps"),
    steps: { first, slow },
    async execute(ctx) {
      const [firstResult, slowResult] = await Promise.all([
        ctx.steps.first(undefined),
        ctx.steps.slow(undefined),
      ]);
      return { first: firstResult, slow: slowResult };
    },
  });
  const enqueue = defineWorkflow({
    name: "conf-crash-enqueue",
    args: idArgs,
    metadata: z.undefined(),
    result: z.void(),
    identity: identity("conf-crash-enqueue"),
    queues: { jobs },
    async execute(ctx) {
      ctx.queues.jobs.enqueue({ id: ctx.args.id });
    },
  });
  const booking = defineWorkflow({
    name: "conf-crash-booking",
    args: z.object({ id: z.string(), fail: z.boolean() }),
    metadata: z.undefined(),
    result: z.object({ seat: z.string() }),
    identity: {
      schema: idArgs,
      deriveIdentity: ({ args }) => ({ id: args.id }),
      deriveIdempotencyKey: ({ id }) => `conf-crash-booking:${id}`,
    },
    errors: { Declined: true },
    requests: { reserve },
    async execute(ctx) {
      const reserved = await ctx.requests.reserve({ id: ctx.args.id });
      if (ctx.args.fail) throw ctx.errors.Declined("payment declined");
      return reserved;
    },
  });
  return { steps, parallelSteps, enqueue, booking, charges };
}

function newLog(): StepLog {
  return {
    engine: "A",
    ran: [],
    hold: deferred<void>(),
    slowStarted: deferred<void>(),
    chargeAttempts: [],
  };
}

function engineOn(driver: ConformanceDriver, log: StepLog) {
  return new WorkflowEngine({
    driver,
    workflows: defineWorkflows(log),
    gcIntervalSeconds: null,
    polling: NO_POLLING,
  });
}
type Engine = ReturnType<typeof engineOn>;

/**
 * Run `body` with engine A on a crashable view of `driver` and engine B on
 * `driver` itself; B starts only when `body` asks for it, as a replacement
 * process would.
 */
async function withCrashingEngine(
  driver: ConformanceDriver,
  log: StepLog,
  body: (ctx: {
    readonly a: Engine;
    crashA(): Promise<void>;
    startB(): Promise<Engine>;
  }) => Promise<void>,
): Promise<void> {
  const view = crashable(driver);
  const a = engineOn(view.driver, log);
  let b: Engine | undefined;
  await a.start();
  try {
    await body({
      a,
      crashA: async () => {
        await view.crash();
        log.engine = "B";
      },
      startB: async () => {
        b = engineOn(driver, log);
        await b.start();
        return b;
      },
    });
  } finally {
    log.hold.resolve();
    await a.shutdown().catch(() => undefined);
    await b?.shutdown();
  }
}

/** The attempt fields a scenario reads. */
const SUMMARY = { attemptNumber: true, status: true, interruption: true } as const;

/** Attempt rows found with `SUMMARY`, in order. */
function summaries(
  found: readonly {
    readonly row: {
      readonly attemptNumber: number;
      readonly status: AttemptStatus;
      readonly interruption: AttemptInterruption | null;
    };
  }[],
): AttemptSummary[] {
  return found
    .map(({ row }) => ({
      attemptNumber: row.attemptNumber,
      status: row.status,
      interruption: row.interruption,
    }))
    .sort((x, y) => x.attemptNumber - y.attemptNumber);
}

function reserveRequest(engine: Pick<Engine, "requests">, id: string) {
  return eventually(async () => {
    const found = await engine.requests[RESERVE].find((r) => eq(r.payload.id, id));
    return found[0];
  });
}

/** How every engine records an attempt its worker abandoned by crashing. */
const ABANDONED = { status: "interrupted", interruption: "worker_lost" } as const;

export function crashRecoveryScenarios(target: ConformanceTarget): void {
  scenarios(target, "Crash recovery", (scenario) => {
    scenario("another engine resumes a crashed engine's workflow, replaying finished steps", async (driver) => {
      const log = newLog();
      await withCrashingEngine(driver, log, async ({ a, crashA, startB }) => {
        await a.workflows.steps.start({ id: "x" }, { metadata: undefined });
        await log.slowStarted.promise;
        await crashA();
        // The crashed engine's step finishing late changes nothing.
        log.hold.resolve();

        const b = await startB();
        const result = await b.workflows.steps
          .get({ id: "x" })
          .wait({ signal: AbortSignal.timeout(RECOVERY_MS) });
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { first: "first@A", slow: "slow@B" },
        });
        assert.deepEqual(log.ran, ["first@A", "slow@A", "slow@B"]);
      });
    });

    scenario("a sibling step that finishes while another runs is not re-run after a crash", async (driver) => {
      const log = newLog();
      const firstCommitted = deferred<void>();
      const backend = getStorageBackend(driver);
      const origCommit = backend.commitWorkflowBatch.bind(backend);
      (backend as { commitWorkflowBatch: typeof backend.commitWorkflowBatch }).commitWorkflowBatch =
        async (input) => {
          const ok = await origCommit(input);
          if (input.newEvents.some((e) => e.kind === "step_settled" && e.slot === "first")) {
            firstCommitted.resolve();
          }
          return ok;
        };
      await withCrashingEngine(driver, log, async ({ a, crashA, startB }) => {
        await a.workflows.parallelSteps.start({ id: "p" }, { metadata: undefined });
        await Promise.all([log.slowStarted.promise, firstCommitted.promise]);
        await crashA();
        log.hold.resolve();

        const b = await startB();
        const result = await b.workflows.parallelSteps
          .get({ id: "p" })
          .wait({ signal: AbortSignal.timeout(RECOVERY_MS) });
        assert.deepEqual(result, {
          ok: true,
          status: "completed",
          data: { first: "first@A", slow: "slow@B" },
        });
        assert.deepEqual(
          log.ran.filter((entry) => entry.startsWith("first@")),
          ["first@A"],
        );
        assert.deepEqual(
          log.ran.filter((entry) => entry.startsWith("slow@")),
          ["slow@A", "slow@B"],
        );
      });
    });

    scenario("a step attempt a crashed engine left running is recorded as interrupted by its worker being lost", async (driver) => {
      const log = newLog();
      await withCrashingEngine(driver, log, async ({ a, crashA, startB }) => {
        await a.workflows.charges.start({ id: "crash", once: false }, { metadata: undefined });
        await log.slowStarted.promise;
        await crashA();

        const b = await startB();
        const result = await b.workflows.charges
          .get({ id: "crash" })
          .wait({ signal: AbortSignal.timeout(RECOVERY_MS) });
        assert.equal(result.status, "failed");
        assert.deepEqual(log.ran, ["charge@A", "charge@B"]);
        assert.deepEqual(log.chargeAttempts, [
          [
            { attemptNumber: 1, ...ABANDONED },
            { attemptNumber: 2, status: "succeeded", interruption: null },
          ],
        ]);
      });
    });

    scenario("a step attempt interrupted by its engine shutting down is recorded as interrupted by the shutdown", async (driver) => {
      const log = newLog();
      await withCrashingEngine(driver, log, async ({ a, startB }) => {
        await a.workflows.charges.start({ id: "stop", once: false }, { metadata: undefined });
        await log.slowStarted.promise;
        await a.shutdown();
        log.engine = "B";

        const b = await startB();
        const result = await b.workflows.charges
          .get({ id: "stop" })
          .wait({ signal: AbortSignal.timeout(RECOVERY_MS) });
        assert.equal(result.status, "failed");
        assert.deepEqual(log.ran, ["charge@A", "charge@B"]);
        assert.deepEqual(log.chargeAttempts, [
          [
            { attemptNumber: 1, status: "interrupted", interruption: "worker_shutdown" },
            { attemptNumber: 2, status: "succeeded", interruption: null },
          ],
        ]);
      });
    });

    scenario("a step capped at one attempt is not run again after its engine crashed", async (driver) => {
      const log = newLog();
      await withCrashingEngine(driver, log, async ({ a, crashA, startB }) => {
        await a.workflows.charges.start({ id: "once", once: true }, { metadata: undefined });
        await log.slowStarted.promise;
        await crashA();

        const b = await startB();
        const result = await b.workflows.charges
          .get({ id: "once" })
          .wait({ signal: AbortSignal.timeout(RECOVERY_MS) });
        assert.equal(result.status, "failed");
        assert.deepEqual(log.ran, ["charge@A"]);
        assert.deepEqual(log.chargeAttempts, [[{ attemptNumber: 1, ...ABANDONED }]]);
      });
    });

    scenario("another engine takes a crashed engine's queue message", async (driver) => {
      const log = newLog();
      await withCrashingEngine(driver, log, async ({ a, crashA, startB }) => {
        const claimed = deferred<void>();
        a.queues[JOBS].registerHandler(
          async () => {
            claimed.resolve();
            await log.hold.promise;
          },
          { retryPolicy: FAST_RETRY },
        );
        await a.workflows.enqueue.execute({ id: "m" }, { metadata: undefined });
        await claimed.promise;
        await crashA();
        log.hold.resolve();

        const b = await startB();
        b.queues[JOBS].registerHandler(
          async () => {
            throw new Error("second engine");
          },
          { retryPolicy: FAST_RETRY },
        );
        const deadLetter = await eventually(
          async () => (await b.queues[JOBS].deadLetters.find({}))[0],
          { timeoutMs: RECOVERY_MS },
        );
        const attempts = await deadLetter.attempts.find({
          fields: { attemptNumber: true, status: true, interruption: true, error: true },
          sort: [{ path: "attemptNumber", direction: "asc" }],
        });
        assert.deepEqual(
          attempts.map((attempt) => attempt.row),
          [
            { attemptNumber: 1, ...ABANDONED, error: null },
            {
              attemptNumber: 2,
              status: "failed",
              interruption: null,
              error: {
                code: null,
                type: "Error",
                message: "second engine",
                details: { status: "unspecified" },
              },
            },
          ],
        );
      });
    });

    scenario("another engine takes a crashed engine's request", async (driver) => {
      const log = newLog();
      await withCrashingEngine(driver, log, async ({ a, crashA, startB }) => {
        const claimed = deferred<void>();
        a.requests[RESERVE].registerHandler(
          async (ctx) => {
            claimed.resolve();
            await log.hold.promise;
            return { seat: `late:${ctx.payload.id}` };
          },
          { retryPolicy: FAST_RETRY },
        );
        await a.workflows.booking.start({ id: "r", fail: false }, { metadata: undefined });
        await claimed.promise;
        await crashA();
        log.hold.resolve();

        const b = await startB();
        b.requests[RESERVE].registerHandler(
          async (ctx) => ({ seat: `seat:${ctx.payload.id}` }),
          { retryPolicy: { ...FAST_RETRY, maxAttempts: 3 } },
        );
        const result = await b.workflows.booking
          .get({ id: "r" })
          .wait({ signal: AbortSignal.timeout(RECOVERY_MS) });
        assert.deepEqual(result, { ok: true, status: "completed", data: { seat: "seat:r" } });

        const request = await reserveRequest(b, "r");
        assert.deepEqual(summaries(await request.attempts.find({ fields: SUMMARY })), [
          { attemptNumber: 1, ...ABANDONED },
          { attemptNumber: 2, status: "succeeded", interruption: null },
        ]);
        assert.equal((await request.attempts.get(1).fetchRow())?.manual, false);
      });
    });

    scenario("an operator's resolve of a request a crashed engine held is applied by the engine that takes the request over", async (driver) => {
      const log = newLog();
      await withCrashingEngine(driver, log, async ({ a, crashA, startB }) => {
        const claimed = deferred<void>();
        a.requests[RESERVE].registerHandler(async (ctx) => {
          claimed.resolve();
          await log.hold.promise;
          return { seat: `late:${ctx.payload.id}` };
        });
        await a.workflows.booking.start({ id: "o", fail: false }, { metadata: undefined });
        await claimed.promise;
        await crashA();

        // The request is still held, by an engine that is gone: the resolve
        // waits in its inbox until B reaps A and takes the request over.
        const operator = reportingSignalled(driver, "resolveRequest");
        const client = createWorkflowClient(defineWorkflows(log), operator.driver);
        const request = await reserveRequest(client, "o");
        const resolving = request.resolve({ seat: "operator" });
        await operator.signalled;
        const b = await startB();
        let handledByB = false;
        b.requests[RESERVE].registerHandler(async () => {
          handledByB = true;
          return { seat: "b" };
        });

        assert.deepEqual(await resolving, { status: "resolved" });
        const result = await b.workflows.booking
          .get({ id: "o" })
          .wait({ signal: AbortSignal.timeout(RECOVERY_MS) });
        assert.deepEqual(result, { ok: true, status: "completed", data: { seat: "operator" } });
        assert.equal(handledByB, false);
        assert.deepEqual(summaries(await request.attempts.find({ fields: SUMMARY })), [
          { attemptNumber: 1, ...ABANDONED },
        ]);
      });
    });

    scenario("another engine runs a crashed engine's request compensation", async (driver) => {
      const log = newLog();
      await withCrashingEngine(driver, log, async ({ a, crashA, startB }) => {
        const claimed = deferred<void>();
        a.requests[RESERVE].registerHandler(
          async (ctx) => ({ seat: `seat:${ctx.payload.id}` }),
          {
            retryPolicy: FAST_RETRY,
            compensation: {
              retryPolicy: FAST_RETRY,
              async handler() {
                claimed.resolve();
                await log.hold.promise;
                return { released: false };
              },
            },
          },
        );
        await a.workflows.booking.start({ id: "c", fail: true }, { metadata: undefined });
        await claimed.promise;
        await crashA();
        log.hold.resolve();

        const b = await startB();
        b.requests[RESERVE].registerHandler(
          async (ctx) => ({ seat: `seat:${ctx.payload.id}` }),
          {
            retryPolicy: FAST_RETRY,
            compensation: {
              retryPolicy: { ...FAST_RETRY, maxAttempts: 3 },
              async handler() {
                return { released: true };
              },
            },
          },
        );
        const result = await b.workflows.booking
          .get({ id: "c" })
          .wait({ signal: AbortSignal.timeout(RECOVERY_MS) });
        assert.equal(result.status, "failed");

        const { compensation } = await reserveRequest(b, "c");
        const row = await compensation.fetchRow();
        assert.equal(row?.status, "completed");
        assert.deepEqual(row?.status === "completed" && row.result, { released: true });
        assert.deepEqual(summaries(await compensation.attempts.find({ fields: SUMMARY })), [
          { attemptNumber: 1, ...ABANDONED },
          { attemptNumber: 2, status: "succeeded", interruption: null },
        ]);
      });
    });

    scenario("a queue message capped at one attempt is dead-lettered, not run again, after its engine crashed", async (driver) => {
      const log = newLog();
      await withCrashingEngine(driver, log, async ({ a, crashA, startB }) => {
        const claimed = deferred<void>();
        const once = { maxAttempts: 1, intervalSeconds: 0.02, backoffRate: 1 } as const;
        a.queues[JOBS].registerHandler(
          async () => {
            claimed.resolve();
            await log.hold.promise;
          },
          { retryPolicy: once },
        );
        await a.workflows.enqueue.execute({ id: "once" }, { metadata: undefined });
        await claimed.promise;
        await crashA();
        log.hold.resolve();

        const b = await startB();
        let ranOnB = 0;
        b.queues[JOBS].registerHandler(
          async () => {
            ranOnB += 1;
          },
          { retryPolicy: once },
        );
        const deadLetter = await eventually(
          async () => (await b.queues[JOBS].deadLetters.find({}))[0],
          { timeoutMs: RECOVERY_MS },
        );
        assert.equal(ranOnB, 0);
        assert.equal((await deadLetter.fetchRow())?.reason, "max_attempts");
        // No attempt is recorded for the run that never happened.
        assert.deepEqual(summaries(await deadLetter.attempts.find({ fields: SUMMARY })), [
          { attemptNumber: 1, ...ABANDONED },
        ]);
      });
    });

    scenario("a request capped at one attempt goes to manual, not run again, after its engine crashed", async (driver) => {
      const log = newLog();
      await withCrashingEngine(driver, log, async ({ a, crashA, startB }) => {
        const claimed = deferred<void>();
        const once = { maxAttempts: 1, intervalSeconds: 0.02, backoffRate: 1 } as const;
        a.requests[RESERVE].registerHandler(
          async (ctx) => {
            claimed.resolve();
            await log.hold.promise;
            return { seat: `late:${ctx.payload.id}` };
          },
          { retryPolicy: once },
        );
        await a.workflows.booking.start({ id: "once", fail: false }, { metadata: undefined });
        await claimed.promise;
        await crashA();
        log.hold.resolve();

        const b = await startB();
        let ranOnB = 0;
        b.requests[RESERVE].registerHandler(
          async (ctx) => {
            ranOnB += 1;
            return { seat: `seat:${ctx.payload.id}` };
          },
          { retryPolicy: once },
        );
        const request = await reserveRequest(b, "once");
        await eventually(
          async () => ((await request.fetchRow())?.status === "manual" ? true : undefined),
          { timeoutMs: RECOVERY_MS },
        );
        assert.equal(ranOnB, 0);
        assert.deepEqual(summaries(await request.attempts.find({ fields: SUMMARY })), [
          { attemptNumber: 1, ...ABANDONED },
        ]);
        assert.equal((await request.fetchRow())?.escalation?.source, "retry_limit");
      });
    });

    scenario("another engine's consumer takes over a crashed engine's topic consumer at its last cursor", async (driver) => {
      const publishWorkflow = definePublishWorkflow();
      const topicEngine = (on: ConformanceDriver) =>
        new WorkflowEngine({
          driver: on,
          workflows: { publish: publishWorkflow },
          gcIntervalSeconds: null,
          polling: NO_POLLING,
        });
      const view = crashable(driver);
      const a = topicEngine(view.driver);
      const b = topicEngine(driver);
      const hold = deferred<void>();
      await a.start();
      try {
        const seenByA: number[] = [];
        a.topics[EVENTS].registerConsumer(
          "failover",
          async (ctx) => {
            seenByA.push(ctx.record.seq);
            if (ctx.record.seq === 2) await hold.promise;
          },
          { retryPolicy: TOPIC_RETRY },
        );
        await publish(a, "crash", [1, 2, 3]);
        await until(() => seenByA.length === 2);
        await view.crash();
        hold.resolve();

        await b.start();
        const seenByB: number[] = [];
        b.topics[EVENTS].registerConsumer(
          "failover",
          async (ctx) => {
            seenByB.push(ctx.record.seq);
          },
          { retryPolicy: TOPIC_RETRY },
        );
        // The record in flight at the crash is delivered again; the one
        // before it is not.
        await until(() => seenByB.length === 2, RECOVERY_MS);
        assert.deepEqual(seenByA, [1, 2]);
        assert.deepEqual(seenByB, [2, 3]);
        // The attempt the crashed engine left running is recorded, and the
        // next one at the same record is numbered on from it.
        const consumer = b.topics[EVENTS].consumers.get("failover");
        assert.deepEqual(
          summaries(
            await consumer.attempts.find(({ status }) => eq(status, "interrupted"), {
              fields: SUMMARY,
            }),
          ),
          [{ attemptNumber: 1, status: "interrupted", interruption: "worker_lost" }],
        );
        assert.equal(
          await consumer.attempts.count(({ attemptNumber }) => eq(attemptNumber, 2)),
          1,
        );
      } finally {
        hold.resolve();
        await a.shutdown().catch(() => undefined);
        await b.shutdown();
      }
    });

    scenario("an operator's skip left for a consumer whose engine then crashed is applied once its lock is let go", async (driver) => {
      const publishWorkflow = definePublishWorkflow();
      const topicEngine = (on: ConformanceDriver) =>
        new WorkflowEngine({
          driver: on,
          workflows: { publish: publishWorkflow },
          gcIntervalSeconds: null,
          polling: NO_POLLING,
        });
      const view = crashable(driver);
      const operator = reportingSignalled(driver, "skipTopicConsumer");
      const a = topicEngine(view.driver);
      const b = topicEngine(operator.driver);
      const hold = deferred<void>();
      await a.start();
      await b.start();
      try {
        const seenByA: number[] = [];
        a.topics[EVENTS].registerConsumer(
          "skipped-over",
          async (ctx) => {
            seenByA.push(ctx.record.seq);
            if (ctx.record.seq === 2) await hold.promise;
          },
          { retryPolicy: TOPIC_RETRY },
        );
        await publish(a, "skip-crash", [1, 2, 3]);
        await until(() => seenByA.length === 2);

        // A is busy with record 2, so the skip waits in the consumer's inbox
        // until A's lock goes with the crash.
        const skipping = b.topics[EVENTS].consumers.get("skipped-over").skip();
        await operator.signalled;
        await view.crash();
        hold.resolve();
        assert.deepEqual(await skipping, { status: "skipped" });

        const seenByB: number[] = [];
        b.topics[EVENTS].registerConsumer(
          "skipped-over",
          async (ctx) => {
            seenByB.push(ctx.record.seq);
          },
          { retryPolicy: TOPIC_RETRY },
        );
        await until(() => seenByB.length === 1, RECOVERY_MS);
        assert.deepEqual(seenByA, [1, 2]);
        assert.deepEqual(seenByB, [3]);
      } finally {
        hold.resolve();
        await a.shutdown().catch(() => undefined);
        await b.shutdown();
      }
    });

    scenario("a topic record capped at one attempt is not delivered again after its consumer's engine crashed", async (driver) => {
      const publishWorkflow = definePublishWorkflow();
      const topicEngine = (on: ConformanceDriver) =>
        new WorkflowEngine({
          driver: on,
          workflows: { publish: publishWorkflow },
          gcIntervalSeconds: null,
          polling: NO_POLLING,
        });
      const view = crashable(driver);
      const a = topicEngine(view.driver);
      const b = topicEngine(driver);
      const hold = deferred<void>();
      const once = {
        retryPolicy: { maxAttempts: 1, intervalSeconds: 0.02, backoffRate: 1 },
        onRetriesExhausted: "skip",
      } as const;
      await a.start();
      try {
        const seenByA: number[] = [];
        a.topics[EVENTS].registerConsumer(
          "once",
          async (ctx) => {
            seenByA.push(ctx.record.seq);
            if (ctx.record.seq === 2) await hold.promise;
          },
          once,
        );
        await publish(a, "crash-once", [1, 2, 3]);
        await until(() => seenByA.length === 2);
        await view.crash();
        hold.resolve();

        await b.start();
        const seenByB: number[] = [];
        b.topics[EVENTS].registerConsumer(
          "once",
          async (ctx) => {
            seenByB.push(ctx.record.seq);
          },
          once,
        );
        await until(() => seenByB.length === 1, RECOVERY_MS);
        assert.deepEqual(seenByB, [3]);
        const consumer = b.topics[EVENTS].consumers.get("once");
        assert.deepEqual(
          summaries(
            await consumer.attempts.find(({ status }) => eq(status, "interrupted"), {
              fields: SUMMARY,
            }),
          ),
          [{ attemptNumber: 1, status: "interrupted", interruption: "worker_lost" }],
        );
        // No attempt is recorded for the run that never happened.
        assert.equal(
          await consumer.attempts.count(({ attemptNumber }) => gt(attemptNumber, 1)),
          0,
        );
      } finally {
        hold.resolve();
        await a.shutdown().catch(() => undefined);
        await b.shutdown();
      }
    });

    scenario("two live engines on one store run each workflow step and each message once", async (driver) => {
      const log = { ...newLog(), engine: "any" };
      const handled: string[] = [];
      const engines = [engineOn(driver, log), engineOn(driver, log)];
      await Promise.all(engines.map((engine) => engine.start()));
      try {
        for (const engine of engines) {
          engine.queues[JOBS].registerHandler(
            async (ctx) => {
              handled.push(ctx.message.id);
            },
            { retryPolicy: FAST_RETRY },
          );
        }
        const ids = Array.from({ length: 12 }, (_, index) => `w${index}`);
        const results = await Promise.all(
          ids.map((id, index) =>
            engines[index % 2]!.workflows.steps.execute({ id }, { metadata: undefined }),
          ),
        );
        assert.ok(results.every((result) => result.status === "completed"));
        assert.equal(log.ran.length, ids.length * 2);

        await Promise.all(
          ids.map((id, index) =>
            engines[index % 2]!.workflows.enqueue.execute({ id }, { metadata: undefined }),
          ),
        );
        await eventually(() => (handled.length >= ids.length ? true : undefined));
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.deepEqual([...handled].sort(), [...ids].sort());
      } finally {
        await Promise.all(engines.map((engine) => engine.shutdown()));
      }
    });
  });
}
