import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineQueue, defineWorkflow } from "../../src";
import { FAST_POLLING, eventually, type ConformanceDriver } from "./harness";

export const JOBS = "conf-queues-jobs";
export const SLOW_JOBS = "conf-queues-slow-jobs";

const jobs = defineQueue({
  name: JOBS,
  message: z.object({ id: z.string() }),
  errors: {
    Rejected: true,
    Throttled: z.object({ retryAfter: z.number() }),
  },
  defaultTtl: 60,
});

/** Same storage name as `jobs`, but a schema the stored `jobs` payloads fail. */
const strictJobs = defineQueue({
  name: JOBS,
  message: z.object({ id: z.string(), tenant: z.string() }),
  defaultTtl: 60,
});

const slowJobs = defineQueue({
  name: SLOW_JOBS,
  message: z.object({ id: z.string() }),
  defaultDelay: 0.2,
  defaultTtl: 60,
});

const itemSchema = z.object({
  id: z.string(),
  priority: z.number().optional(),
  delay: z.number().optional(),
  delayUntil: z.string().optional(),
  ttl: z.number().nullable().optional(),
});
type Item = z.infer<typeof itemSchema>;

/**
 * A workflow that enqueues `items` onto `jobs`, then optionally sleeps long
 * enough to be passivated and replayed. `onRun` fires each time the body runs.
 */
export function defineEnqueueWorkflow(onRun?: () => void) {
  return defineWorkflow({
    name: "conf-queues-enqueue",
    args: z.object({
      key: z.string(),
      items: z.array(itemSchema),
      sleepSeconds: z.number().optional(),
    }),
    metadata: z.undefined(),
    result: z.object({ enqueued: z.number() }),
    identity: {
      schema: z.object({ key: z.string() }),
      deriveIdentity: ({ args }) => ({ key: args.key }),
      deriveIdempotencyKey: ({ key }) => `conf-queues-enqueue:${key}`,
    },
    evictAfterSeconds: 0.02,
    queues: { jobs },
    async execute(ctx) {
      onRun?.();
      for (const item of ctx.args.items) {
        ctx.queues.jobs.enqueue(
          { id: item.id },
          {
            priority: item.priority,
            delay: item.delayUntil ? new Date(item.delayUntil) : item.delay,
            ttl: item.ttl,
          },
        );
      }
      if (ctx.args.sleepSeconds !== undefined) {
        await ctx.sleep(ctx.args.sleepSeconds);
      }
      return { enqueued: ctx.args.items.length };
    },
  });
}

const enqueueWorkflow = defineEnqueueWorkflow();

const enqueueSlowWorkflow = defineWorkflow({
  name: "conf-queues-enqueue-slow",
  args: z.object({ id: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ id: z.string() }),
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => `conf-queues-enqueue-slow:${id}`,
  },
  queues: { slowJobs },
  async execute(ctx) {
    ctx.queues.slowJobs.enqueue({ id: ctx.args.id });
  },
});

/** Declares `strictJobs` so an engine can register a handler for it. */
export const strictWorkflow = defineWorkflow({
  name: "conf-queues-strict",
  args: z.object({ id: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ id: z.string() }),
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => `conf-queues-strict:${id}`,
  },
  queues: { strictJobs },
  async execute() {},
});

function createEngine(driver: ConformanceDriver, enqueue = enqueueWorkflow) {
  return new WorkflowEngine({
    driver,
    workflows: { enqueue, enqueueSlow: enqueueSlowWorkflow },
    gcIntervalSeconds: null,
    polling: FAST_POLLING,
  });
}
export type Engine = ReturnType<typeof createEngine>;

/** Start an engine on `driver`, run `body`, and always shut the engine down. */
export async function withEngine(
  driver: ConformanceDriver,
  body: (engine: Engine) => Promise<void>,
  enqueue = enqueueWorkflow,
): Promise<void> {
  const engine = createEngine(driver, enqueue);
  await engine.start();
  try {
    await body(engine);
  } finally {
    await engine.shutdown();
  }
}

/** Enqueue `items` in one workflow commit and wait for that workflow to finish. */
export async function enqueue(
  engine: Engine,
  key: string,
  items: readonly Item[],
): Promise<void> {
  const result = await engine.workflows.enqueue.execute(
    { key, items: [...items] },
    { metadata: undefined },
  );
  assert.equal(result.ok, true);
}

/** Retries quickly, three attempts at most. */
export const FAST_RETRY = {
  maxAttempts: 3,
  intervalSeconds: 0.02,
  backoffRate: 1,
} as const;

/** Let real time pass; only for scenarios about elapsed time. */
export const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Wait until the queue holds exactly `count` dead letters. */
export async function deadLetterCount(engine: Engine, count: number): Promise<void> {
  await eventually(async () =>
    (await engine.queues[JOBS].deadLetters.count()) === count ? true : undefined,
  );
}

/** The only dead letter in the queue, with its full row. */
export async function onlyDeadLetter(engine: Engine) {
  await deadLetterCount(engine, 1);
  const found = await engine.queues[JOBS].deadLetters.find({
    fields: {
      id: true,
      queueName: true,
      payload: true,
      reason: true,
      priority: true,
      attemptCount: true,
      deadLetteredAt: true,
      createdAt: true,
    },
  });
  assert.equal(found.length, 1);
  return found[0]!;
}
