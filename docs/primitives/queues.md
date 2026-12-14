# Queues

A **queue** holds typed work items that workflows enqueue and competing client workers process with **at-least-once** delivery. Workflows buffer enqueues into their durable batch commit; workers claim eligible messages outside workflow replay, so queue handlers must be idempotent.

## Quick start

Define the queue with `name`, `message` schema, optional `errors`, defaults, and declarative archive retentions:

```typescript
import { z } from "zod";
import { defineQueue, defineWorkflow } from "natalia";

const notifications = defineQueue({
  name: "notifications",
  message: z.object({
    userId: z.string(),
    template: z.enum(["welcome", "receipt"]),
    body: z.string(),
  }),
  errors: {
    UnsupportedTemplate: true,
    ProviderRejected: z.object({ code: z.string(), orderId: z.string() }),
  },
  defaultTtl: 3600,
  retention: 86400 * 7,
  deadLetterRetention: 86400 * 30,
});
```

Declare the queue on a workflow (or step `compensation` block) and enqueue synchronously:

```typescript
const onboarding = defineWorkflow({
  name: "onboarding",
  args: z.object({ userId: z.string() }),
  metadata: z.undefined(),
  result: z.object({ ok: z.boolean() }),
  identity: {
    schema: z.object({ userId: z.string() }),
    deriveIdentity: ({ args }) => ({ userId: args.userId }),
    deriveIdempotencyKey: (id) => `onboarding:${id.userId}`,
  },
  queues: { notifications },
  async execute(ctx) {
    ctx.queues.notifications.enqueue(
      { userId: ctx.args.userId, template: "welcome", body: "Welcome!" },
      { priority: 10, delay: 60, ttl: 1800 },
    );
    return { ok: true };
  },
});
```

Register a competing worker handler on `client.queues.<definitionName>`:

```typescript
const unregister = client.queues.notifications.registerHandler(
  async (ctx) => {
    if (ctx.message.template === "receipt") {
      throw ctx.errors.UnsupportedTemplate("Receipt emails are disabled", {
        deadLetter: true,
      });
    }
    await sendEmailIdempotently(ctx.message, { signal: ctx.signal });
  },
  {
    maxConcurrent: 10,
    retryPolicy: {
      timeoutSeconds: 30,
      intervalSeconds: 1,
      backoffRate: 2,
      maxIntervalSeconds: 60,
    },
  },
);
```

## Priority, delay, and TTL

`ctx.queues.<slot>.enqueue(message, opts?)` accepts:

- **`priority?: number`** — **higher values are more urgent** (default `0`). Eligible messages are claimed in `priority DESC, eligible_at ASC, id ASC` order.
- **`delay?: TimeBoundary`** — `number` (seconds from batch commit) or `Date` (absolute eligible timestamp). Omit or pass `0` for immediate eligibility.
- **`ttl?: TimeBoundary | null`** — required on `enqueue` when the queue omits `defaultTtl`. Numeric `ttl` is a **processing window in seconds measured from eligibility** (`expires_at = eligible_at + ttl`), `Date` is an absolute expiry timestamp, and `null` disables expiry.

## Handling messages and retention

Handlers receive `{ message, signal, errors }`:

- Returning normally marks the message `processed` and moves it to archive storage under `retention` (`number` seconds, or `null` to keep forever).
- `throw ctx.errors.X(..., { deadLetter: true })` immediately transitions the message to `dead_lettered` (`reason: "handler_reject"`).
- `throw ctx.errors.X(..., { deadLetter: false })` or any unhandled throw records a failed attempt and retries with backoff until the message's TTL runs out (`ttl_expired`). An optional `retryPolicy.maxAttempts` also caps the attempts (`max_attempts`); `retryPolicy` and its fields may all be omitted. See [Retries and limits](../retries.md).
- Dead-lettered rows are retained according to `deadLetterRetention` on `defineQueue`.
- When the engine shuts down, a running handler's `signal` aborts and its attempt is recorded as `status: "interrupted"` with `interruption: "worker_shutdown"`. The message is eligible again at once, for the next engine, without backoff.
- A claimed message is leased to its engine for the engine's `leaseSeconds` (default 30), and the engine renews the lease while the handler runs, so a handler may take longer than the lease. If its engine stops renewing (the process crashed), the message becomes claimable again once the lease runs out; the abandoned attempt is then recorded with `interruption: "lease_expired"`. Interrupted attempts count toward `maxAttempts` (see [Retries and limits](../retries.md)). Delivery is therefore at least once: a handler must tolerate seeing a message again.

## Dead letters and TTL window reset on `retry`

Inspect, retry, or purge dead letters via `client.queues.<definitionName>.deadLetters` (or `s.queues.<definitionName>.deadLetters` inside a session):

```typescript
const expired = await client.queues.notifications.deadLetters.find(
  ({ reason }) => eq(reason, "ttl_expired"),
  { fields: { id: true, payload: true }, limit: 20 },
);

for (const dl of expired) {
  // Restarts the original processing window from `now`
  await dl.retry();
}

// Or override the processing window explicitly on retry:
const specific = client.queues.notifications.deadLetters.get(deadLetterId);
await specific.retry({ ttl: 7200 });
await specific.purge();
```

Calling `deadLetter.retry()` preserves `priority` and resets `expires_at` by applying the message's original processing window (`original_expires_at - original_eligible_at`) starting from `now` (messages originally enqueued with `ttl: null` remain non-expiring). Pass `{ ttl }` (`TimeBoundary | null`) to set a custom processing window or remove expiry on retry.

## Reference

### Dead-letter reasons

| Reason | Trigger |
| --- | --- |
| `max_attempts` | `retryPolicy.maxAttempts` exhausted, including by interrupted attempts. |
| `ttl_expired` | `expires_at` elapsed before a handler succeeded. |
| `invalid_payload` | Stored payload failed `message` schema validation before handler invocation. |
| `handler_reject` | Handler threw `ctx.errors.X(..., { deadLetter: true })`. |

### Dead-letter command outcomes

| Command | Outcomes |
| --- | --- |
| `retry(opts?)` | `{ status: "retried" }`, `{ status: "not_found" }` |
| `purge()` | `{ status: "purged" }`, `{ status: "not_found" }` |
