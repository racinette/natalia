# Topics

A **topic** is a global, ordered, append-only event log with a typed `record` schema and optional `metadata` schema. Workflows and step compensation blocks publish records into topics as part of their durable batch commit; named external consumers registered on `client.topics.<definitionName>` independently track their own durable cursors and process records in order with **at-least-once** delivery.

```typescript
import { z } from "zod";
import { defineTopic, defineWorkflow } from "natalia";
import { and, eq } from "natalia/search";

const orderEvents = defineTopic({
  name: "orderEvents",
  record: z.object({
    orderId: z.string(),
    kind: z.enum(["confirmed", "shipped"]),
  }),
  metadata: z.object({ tenantId: z.string(), region: z.string() }),
  retention: 86400 * 14,
});
```

## Publishing from workflows

Declare topics on `defineWorkflow` (or `header.extend` / `defineStep.compensation`) and call synchronous buffered `ctx.topics.<slot>.publish(...)`:

```typescript
const checkout = defineWorkflow({
  name: "checkout",
  args: z.object({ orderId: z.string(), tenantId: z.string(), region: z.string() }),
  metadata: z.undefined(),
  result: z.object({ ok: z.boolean() }),
  identity: {
    schema: z.object({ orderId: z.string() }),
    deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
    deriveIdempotencyKey: (id) => `checkout:${id.orderId}`,
  },
  topics: { events: orderEvents },
  async execute(ctx) {
    ctx.topics.events.publish(
      { orderId: ctx.args.orderId, kind: "confirmed" },
      { metadata: { tenantId: ctx.args.tenantId, region: ctx.args.region } },
    );
    return { ok: true };
  },
});
```

When a topic omits `metadata`, `publish(record)` takes a single argument.

## Consuming on the client

Topics declared on registered workflows (or passed via `{ topics }` to `createWorkflowClient` / `WorkflowEngineConfig`) appear under `client.topics.<definitionName>`.

### Single-record consumers (`registerConsumer`)

```typescript
const unsub = client.topics.orderEvents.registerConsumer(
  "billing-projection",
  async (ctx) => {
    if (!ctx.record.orderId) {
      throw ctx.errors.MalformedOrder(
        "Missing orderId",
        { offsetId: ctx.id },
        { action: "skip" },
      );
    }
    await upsertBillingProjection(ctx.record, ctx.metadata, { signal: ctx.signal });
  },
  {
    errors: {
      MalformedOrder: z.object({ offsetId: z.number() }),
      LedgerFrozen: true,
    },
    filter: ({ record, metadata }) =>
      and(eq(record.kind, "confirmed"), eq(metadata.region, "eu")),
    retryPolicy: { totalTimeoutSeconds: 600, intervalSeconds: 2, backoffRate: 2 },
    onRetriesExhausted: "halt",
    onOffsetExpired: "skip",
  },
);
```

- `filter` uses the `natalia/search` predicate DSL over `{ record, metadata }` and compiles directly to SQL in PostgreSQL; non-matching records advance the consumer's cursor without invoking the handler.
- Delivery is at least once. Each attempt is recorded before the handler runs, so attempts at a record are numbered across workers: when a worker stops during an attempt it is recorded with `interruption: "worker_shutdown"`, and when a worker dies the next worker to hold the consumer records it with `interruption: "worker_lost"` and delivers the record again. `consumer.attempts` lists every attempt, successful ones included. See [What an attempt records](../retries.md#what-an-attempt-records).
- Each consumer declares its own `errors` map. Throwing `ctx.errors.X(..., { action })` selects `"retry"` (record attempt and retry per `retryPolicy`), `"skip"` (advance cursor past this record/batch), or `"halt"` (transition consumer to `status: "halted"` for operator inspection).

### Batch consumers (`registerBatchConsumer`)

Batch consumers flush whenever the in-memory buffer reaches `batch.maxRecords` **or** the oldest buffered record has waited `batch.intervalSeconds`:

```typescript
const unsubWarehouse = client.topics.orderEvents.registerBatchConsumer(
  "warehouse-ingest",
  async (ctx) => {
    // ctx.records: readonly { id, record, metadata }[]
    await bulkInsertWarehouse(ctx.records, { signal: ctx.signal });
  },
  {
    batch: { maxRecords: 500, intervalSeconds: 5 },
    retryPolicy: { intervalSeconds: 5 },
  },
);
```

## Ordering and retention

- **Stable per-topic order:** PostgreSQL publishers append lock-free with `pg_current_xact_id()` (`xid8`), and consumers read rows below the active transaction watermark (`xid < pg_snapshot_xmin(pg_current_snapshot())`) ordered by `(xid, id) ASC`. Every consumer sees the exact same deterministic sequence without cross-publisher lock contention. Note that a long-running transaction anywhere in the PostgreSQL database holds back `pg_snapshot_xmin` and delays topic visibility until that transaction finishes.
- **Per-topic `retention`:** `retention?: number | null` on `defineTopic` controls how many seconds published records remain before the garbage-collection sweep removes them (`null` retains records indefinitely). Retention is independent of consumers; if an offline consumer falls behind expired records, `onOffsetExpired` controls whether it advances automatically (`"skip"`, the default) or parks at `status: "offset_expired"` (`"halt"`).

See [topics-postgresql.md](../implementation-details/topics-postgresql.md) for the full PostgreSQL schema, `xid8` watermark queries, and buffer cursor invariants.

## Operator consumer management

Inspect and recover consumer cursors via `client.topics.<definitionName>.consumers` (or `s.topics.<definitionName>.consumers` inside a session):

```typescript
const halted = await client.topics.orderEvents.consumers.find(({ status }) =>
  eq(status, "halted"),
);

for (const consumer of halted) {
  const attempts = await consumer.attempts.find({ limit: 5 });
  await consumer.skip();   // advance past the faulting record/gap and resume 'active'
}

// Remove a retired consumer's durable cursor row:
await client.topics.orderEvents.consumers.get("legacy-sync").delete();
```

A consumer that a worker is running is changed only by that worker: `skip()` and `delete()` are handed to it and applied between batches, and the unbound call returns once they have been. Inside a session the call returns at once and the worker applies the change after the session commits.

## Reference

### Consumer statuses

| Status | Meaning |
| --- | --- |
| `active` | Eligible to fetch and process records. |
| `halted` | Paused after `action: "halt"` or `onRetriesExhausted: "halt"` (`lastError` populated: the error that exhausted the batch, or `type: "RetryLimitReached"` when the limits were reached before another attempt could start). |
| `offset_expired` | Paused because records after the consumer's cursor expired while `onOffsetExpired: "halt"`. |

### Disposition options

| Option | Default | Effect when triggered |
| --- | --- | --- |
| `onRetriesExhausted` | `"halt"` | Applies when a record (or batch) reaches `retryPolicy.totalTimeoutSeconds` since its first attempt, or `retryPolicy.maxAttempts`. `"halt"` parks consumer at `status: "halted"`; `"skip"` advances cursor past the record/batch. With neither limit set, a failing record is retried until it succeeds. |
| `onOffsetExpired` | `"skip"` | `"skip"` fast-forwards cursor to the earliest retained record; `"halt"` parks at `status: "offset_expired"`. |
