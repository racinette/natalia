# Determinism, clocks, RNG, logging, and passivation

Workflow orchestration code (`execute` and step compensation `undo`) replays from its persisted step log whenever an evicted or crashed instance resumes. Every time-dependent, random, or logging operation inside a workflow body goes through `ctx` so replay produces identical control-flow decisions without duplicating external output.

## Clocks and durable timers (`ctx.timestamp`, `ctx.date`, `ctx.sleep`, `ctx.sleepUntil`)

`ctx.timestamp` (epoch milliseconds) and `ctx.date` (`Date`) expose the deterministic workflow clock at the current replay point. `ctx.sleep(seconds)` and `ctx.sleepUntil(target)` durably suspend execution until the timer elapses:

```ts
import { z } from "zod";
import { defineStep, defineWorkflow } from "natalia";

const sendReminder = defineStep({
  name: "sendTrialReminder",
  args: z.object({ accountId: z.string(), sentAtIso: z.string() }),
  result: z.void(),
  async execute(ctx) {
    void ctx.args;
  },
});

export const trialLifecycle = defineWorkflow({
  name: "trialLifecycle",
  args: z.object({
    accountId: z.string(),
    trialEndsAtMs: z.number(),
  }),
  metadata: z.undefined(),
  result: z.object({ remindedAtMs: z.number(), completedAtMs: z.number() }),
  identity: {
    schema: z.object({ accountId: z.string() }),
    deriveIdentity: ({ args }) => ({ accountId: args.accountId }),
    deriveIdempotencyKey: ({ accountId }) => accountId,
  },
  steps: { sendReminder },
  async execute(ctx) {
    // Sleep for 24 hours (relative seconds)
    await ctx.sleep(24 * 60 * 60);

    const remindedAtMs = ctx.timestamp;
    await ctx.steps.sendReminder({
      accountId: ctx.args.accountId,
      sentAtIso: ctx.date.toISOString(),
    });

    // Sleep until an absolute timestamp (epoch ms or Date)
    await ctx.sleepUntil(ctx.args.trialEndsAtMs);

    return {
      remindedAtMs,
      completedAtMs: ctx.timestamp,
    };
  },
});
```

To bound a channel receive or an awaited entry without blocking sequentially on `ctx.sleep`, pass a `TimeBoundary` (`number` seconds or `Date`) directly to `ctx.channels.<ch>.receive(deadline)`, `ctx.join(handle, { timeout })`, or an entry's call-site `{ timeout }` / `{ deadline }` option (see [Scopes & `ctx.select`](./scopes.md) and [Channels](./channels.md)). For recurring cron-driven wakeups, see [Schedules & ticks](./schedules.md).

## Deterministic randomness (`rng` and start-time `seed`)

Declare named RNG streams on `defineWorkflow` (or inside a step's `compensation` block) under `rng`:

- `true` declares a single named stream accessed directly as `ctx.rng.<name>`.
- A pure key function `(...args) => string` declares a parameterized stream family accessed as `ctx.rng.<name>(...args)`, isolating independent random sequences per domain key (so drawing additional values for one key never shifts draws for another).

```ts
import { z } from "zod";
import { defineWorkflow } from "natalia";

export const assignExperiment = defineWorkflow({
  name: "assignExperiment",
  args: z.object({
    userId: z.string(),
    candidates: z.array(z.string()),
  }),
  metadata: z.undefined(),
  result: z.object({
    correlationId: z.string(),
    cohort: z.enum(["control", "treatment_a", "treatment_b"]),
    orderedCandidates: z.array(z.string()),
  }),
  identity: {
    schema: z.object({ userId: z.string() }),
    deriveIdentity: ({ args }) => ({ userId: args.userId }),
    deriveIdempotencyKey: ({ userId }) => userId,
  },
  rng: {
    correlation: true,
    cohortPicker: true,
    candidateOrder: (bucket: string) => `bucket:${bucket}`,
  },
  async execute(ctx) {
    const correlationId = ctx.rng.correlation.uuidv4();
    const cohort = ctx.rng.cohortPicker.weightedPick([
      { value: "control" as const, weight: 50 },
      { value: "treatment_a" as const, weight: 25 },
      { value: "treatment_b" as const, weight: 25 },
    ]);
    const orderedCandidates = ctx.rng
      .candidateOrder(cohort)
      .shuffle(ctx.args.candidates);

    return { correlationId, cohort, orderedCandidates };
  },
});
```

Callers can pin an explicit `seed` in the start options bag for reproducible simulations and tests:

```ts
const { handle } = await client.workflows.assignExperiment.start(
  { userId: "usr_42", candidates: ["sku_1", "sku_2", "sku_3"] },
  { metadata: undefined, seed: "test-seed-2026" },
);
void handle;
```

## Replay-aware logging (`ctx.logger`)

`ctx.logger` exposes `debug`, `info`, `warn`, and `error`. Log calls execute only when the workflow advances past the replay boundary; during replay of already-recorded history, log calls are suppressed automatically.

```ts
ctx.logger.info("Awaiting warehouse confirmation", {
  workflowId: ctx.workflowId,
  orderId: ctx.args.orderId,
});
```

Inside `defineStep({ execute })`, request handlers, queue handlers, and topic consumers — which do not replay — use your standard application logger (`pino`, `winston`, `console`, etc.).

## Workflow passivation (`evictAfterSeconds`)

Long-sleeping workflows (waiting days on `ctx.sleep`, `ctx.channels.<ch>.receive`, or `ctx.requests.<req>`) do not need to stay resident in worker memory. Configure `evictAfterSeconds` on `defineWorkflow` or set an engine-wide fallback via `defaultEvictAfterSeconds` on `WorkflowEngine`:

- When a workflow blocks for longer than its threshold, the worker evicts the in-memory execution frame.
- When the timer fires, a channel message arrives, or a request resolves, a worker claims the workflow and replays its committed step log to resume from the exact suspension point.
- Setting `evictAfterSeconds: null` disables eviction for that workflow definition even when `defaultEvictAfterSeconds` is set on the engine.

## Reference

### `DeterministicRNG` methods

| Method | Return type | Behavior |
| --- | --- | --- |
| `uuidv4()` | `string` | Deterministic RFC 4122 v4 UUID string. |
| `next()` | `number` | Float in `[0, 1)`. |
| `int(minInclusive?, maxInclusive?)` | `number` | Integer in `[minInclusive, maxInclusive]`. |
| `bool()` | `boolean` | Boolean with `p = 0.5`. |
| `chance(probability)` | `boolean` | Boolean returning `true` with `probability` in `[0, 1]`. |
| `string({ length, alphabet? })` | `string` | Random string of `length` characters drawn from `alphabet` (or default alphanumeric set). |
| `bytes(length)` | `Uint8Array` | `Uint8Array` of `length` deterministic bytes. |
| `pick(array)` | `T` | Single element uniformly chosen from `readonly T[]`. |
| `weightedPick(items)` | `T` | Single element chosen proportionally to `{ value: T, weight: number }`. |
| `shuffle(array)` | `T[]` | New array containing the elements of `array` in deterministic shuffled order. |
| `sample(array, count)` | `T[]` | `count` elements sampled without replacement from `array`. |
| `weightedSample(items, count)` | `T[]` | `count` elements sampled without replacement using item weights. |

### `BaseContext` deterministic utilities

| Property / method | Available in | Description |
| --- | --- | --- |
| `ctx.workflowId` | `WorkflowContext`, `CompensationContext` | Internal unique workflow instance ID (`string`). |
| `ctx.timestamp` | `WorkflowContext`, `CompensationContext` | Deterministic epoch timestamp in milliseconds (`number`). |
| `ctx.date` | `WorkflowContext`, `CompensationContext` | Deterministic `Date` corresponding to `ctx.timestamp`. |
| `ctx.sleep(seconds)` | `WorkflowContext`, `CompensationContext` | Durable relative timer (`BlockingResult<void>`). |
| `ctx.sleepUntil(target)` | `WorkflowContext`, `CompensationContext` | Durable absolute timer (`Date \| number` epoch ms). |
| `ctx.rng.<name>` | `WorkflowContext`, `CompensationContext` | Declared deterministic RNG stream or parameterized stream factory. |
| `ctx.logger` | `WorkflowContext`, `CompensationContext` | Replay-aware `WorkflowLogger` (`debug`, `info`, `warn`, `error`). |
