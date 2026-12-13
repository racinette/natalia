import assert from "node:assert/strict";
import { z } from "zod";
import { WorkflowEngine, defineTopic, defineWorkflow } from "../../src";
import { FAST_POLLING, eventually, type ConformanceDriver } from "./harness";

export const EVENTS = "conf-topics-events";
export const PLAIN = "conf-topics-plain";
export const SHORT_LIVED = "conf-topics-short-lived";

const kindSchema = z.enum(["created", "shipped"]);
const regionSchema = z.enum(["eu", "us"]);

const events = defineTopic({
  name: EVENTS,
  record: z.object({ seq: z.number(), kind: kindSchema }),
  metadata: z.object({ region: regionSchema }),
});

const plain = defineTopic({
  name: PLAIN,
  record: z.object({ seq: z.number() }),
});

/** Records become eligible for the retention sweep 50ms after publishing. */
const shortLived = defineTopic({
  name: SHORT_LIVED,
  record: z.object({ seq: z.number() }),
  retention: 0.05,
});

const publishedSchema = z.object({
  seq: z.number(),
  kind: kindSchema.optional(),
  region: regionSchema.optional(),
});
type Published = z.infer<typeof publishedSchema>;
type TopicSlot = "events" | "plain" | "shortLived";

/**
 * A workflow that publishes `records` to one topic, then optionally sleeps
 * long enough to be passivated and replayed. `onRun` fires each time the body
 * runs.
 */
export function definePublishWorkflow(onRun?: () => void) {
  return defineWorkflow({
    name: "conf-topics-publish",
    args: z.object({
      key: z.string(),
      topic: z.enum(["events", "plain", "shortLived"]),
      records: z.array(publishedSchema),
      sleepSeconds: z.number().optional(),
    }),
    metadata: z.undefined(),
    result: z.void(),
    identity: {
      schema: z.object({ key: z.string() }),
      deriveIdentity: ({ args }) => ({ key: args.key }),
      deriveIdempotencyKey: ({ key }) => `conf-topics-publish:${key}`,
    },
    evictAfterSeconds: 0.02,
    topics: { events, plain, shortLived },
    async execute(ctx) {
      onRun?.();
      for (const record of ctx.args.records) {
        if (ctx.args.topic === "events") {
          ctx.topics.events.publish(
            { seq: record.seq, kind: record.kind ?? "created" },
            { metadata: { region: record.region ?? "eu" } },
          );
        } else {
          ctx.topics[ctx.args.topic].publish({ seq: record.seq });
        }
      }
      if (ctx.args.sleepSeconds !== undefined) {
        await ctx.sleep(ctx.args.sleepSeconds);
      }
    },
  });
}

const publishWorkflow = definePublishWorkflow();

function createEngine(driver: ConformanceDriver, publish = publishWorkflow) {
  return new WorkflowEngine({
    driver,
    workflows: { publish },
    gcIntervalSeconds: null,
    polling: FAST_POLLING,
  });
}
type Engine = ReturnType<typeof createEngine>;

/** Start an engine on `driver`, run `body`, and always shut the engine down. */
export async function withEngine(
  driver: ConformanceDriver,
  body: (engine: Engine) => Promise<void>,
  publish = publishWorkflow,
): Promise<void> {
  const engine = createEngine(driver, publish);
  await engine.start();
  try {
    await body(engine);
  } finally {
    await engine.shutdown();
  }
}

/** Publish `records` in one workflow commit and wait for that workflow. */
export async function publish(
  engine: Engine,
  key: string,
  records: readonly (number | Published)[],
  topic: TopicSlot = "events",
): Promise<void> {
  const result = await engine.workflows.publish.execute(
    {
      key,
      topic,
      records: records.map((r) => (typeof r === "number" ? { seq: r } : r)),
    },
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

/** Let real time pass; only for scenarios about elapsed time or absence. */
export const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

export const until = (condition: () => boolean, timeoutMs = 5000) =>
  eventually(() => (condition() ? true : undefined), { timeoutMs });

interface ConsumerProbe {
  fetchRow(): Promise<
    { readonly status: string; readonly lastId: number } | undefined
  >;
}

/** Wait until the consumer's durable cursor has reached record `id`. */
export const cursorAt = (consumer: ConsumerProbe, id: number) =>
  eventually(async () =>
    (await consumer.fetchRow())?.lastId === id ? true : undefined,
  );

/** Wait until the consumer row reports `status`. */
export const statusIs = (consumer: ConsumerProbe, status: string) =>
  eventually(async () =>
    (await consumer.fetchRow())?.status === status ? true : undefined,
  );
