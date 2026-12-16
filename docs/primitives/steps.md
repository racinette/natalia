# Steps

A **step** is a named, schema-typed unit of side-effecting work executed outside durable replay. Define a step with `args` and `result` schemas plus an `execute(ctx)` function receiving `{ args, signal }`. Inside a workflow or compensation body, calling `ctx.steps.<slot>(args, opts?)` dispatches an awaitable entry; the worker persists the result and replays that recorded value on subsequent replays without re-invoking `execute`.

```typescript
import { z } from "zod";
import { defineStep, defineWorkflow } from "natalia";

const reserveInventory = defineStep({
  name: "reserveInventory",
  args: z.object({ sku: z.string(), quantity: z.number() }),
  result: z.object({ reservationId: z.string() }),
  retryPolicy: { intervalSeconds: 2, backoffRate: 1.5, timeoutSeconds: 15 },
  async execute(ctx) {
    const res = await fetch("https://warehouse.example/v1/reservations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(ctx.args),
      signal: ctx.signal,
    });
    if (!res.ok) {
      throw new Error(`warehouse returned ${res.status}`);
    }
    return res.json();
  },
});

const fulfillOrder = defineWorkflow({
  name: "fulfill-order",
  args: z.object({ orderId: z.string(), sku: z.string(), quantity: z.number() }),
  metadata: z.undefined(),
  result: z.object({ reservationId: z.string() }),
  identity: {
    schema: z.object({ orderId: z.string() }),
    deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
    deriveIdempotencyKey: (id) => `fulfill:${id.orderId}`,
  },
  steps: { reserveInventory },
  async execute(ctx) {
    const { reservationId } = await ctx.steps.reserveInventory({
      sku: ctx.args.sku,
      quantity: ctx.args.quantity,
    });
    return { reservationId };
  },
});
```

## Retry strategy and call-site `timeout`

- **Definition `retryPolicy`** sets the retry strategy (`intervalSeconds`, `backoffRate`, `maxIntervalSeconds`, per-attempt `timeoutSeconds`). Without a call-site `timeout`, a step retries until `execute` returns.
- **Call-site `{ retry?, timeout? }`** overrides the retry strategy or bounds the invocation using `StepBoundary`:
  - `number` (relative seconds) or `Date` (absolute deadline)
  - `{ maxAttempts: number, seconds?: number }` or `{ deadline: Date, maxAttempts?: number }`

When `timeout` is passed, awaiting the step resolves to `{ ok: true, result: T } | { ok: false, status: "timeout" }`:

```typescript
const reservation = await ctx.steps.reserveInventory(
  { sku: ctx.args.sku, quantity: ctx.args.quantity },
  { timeout: { maxAttempts: 5, seconds: 30 } },
);

if (!reservation.ok) {
  throw ctx.errors.ReservationFailed("Warehouse timed out", { sku: ctx.args.sku });
}
```

## Write-ahead attempts and step compensation

Before invoking `execute`, the worker durably records the **attempt start** (write-ahead). An attempt counts as started even if the worker crashes mid-flight before writing a completion or error. A step's completion commits with the next durable boundary (the next step's write-ahead attempt start, a suspension, compensation, shutdown, or workflow finalization) when no sibling wait is in flight, and immediately when another wait is running concurrently. Forward `execute` implementations must therefore be idempotent (for example passing a deterministic idempotency key to downstream APIs).

A running workflow stays with its engine for as long as the engine is alive, however long a step runs. If the engine dies (the process crashed, or its database connection was lost), another engine finds it gone, claims the workflow and replays it: steps whose completion was committed are not run again, and any in-flight or uncommitted step runs again.

An attempt cut short this way is recorded with `status: "interrupted"`. An engine that shuts down records the attempts it interrupts with `interruption: "worker_shutdown"`, and the next engine retries them at once. An attempt left running by an engine that crashed is recorded with `interruption: "worker_lost"` when another engine resumes the workflow. Both count toward the call's `maxAttempts`: a step called with `{ timeout: { maxAttempts: 1 } }` is not run again after a crash, and settles with `reason: "attempts_exhausted"`.

An attempt still running when its scope exits or its workflow ends is recorded with `status: "cancelled"` and `cancelReason: "scope_exit"` or `"workflow_ended"`. See [What an attempt records](../retries.md#what-an-attempt-records).

A step becomes **compensable** by declaring `compensation: { result, undo, ... }` on `defineStep`.

### When `undo` runs

A compensable step is eligible for compensation once **at least one forward attempt start** has been durably recorded:

1. **Eager compensation on unclean entry settlement** — if the step hits its call-site `timeout` (`reason: "timeout"` or `"attempts_exhausted"`) or is left unconsumed when an enclosing `ctx.scope` exits (`reason: "scope_exit"`), compensation runs immediately and is not re-run later.
2. **LIFO unwind on workflow failure** — if the workflow throws a declared `ctx.errors.X(...)` or receives `sigterm()`, all remaining eligible compensable entries unwind in reverse order.
3. If the workflow completes, halts, or receives `sigkill()`, compensation does not run.

### Forward settlement (`ctx.info`) vs remote state

Inside `undo(ctx)`, `ctx.args` holds the decoded forward step arguments and `ctx.info` describes what the engine observed:

| `ctx.info.status` | Fields on `ctx.info` | Engine observation |
| --- | --- | --- |
| `"completed"` | `result`, `attempts` | `execute` returned and its typed `result` was persisted. |
| `"cancelled"` | `reason` (`"timeout" \| "attempts_exhausted" \| "scope_exit" \| "workflow_ended"`), `attempts` | Forward retries stopped without a recorded return. |

Because `"cancelled"` can occur after an outbound HTTP POST already mutated a remote service (for example when the connection dropped while reading the response), **never treat `status === "cancelled"` alone as proof that nothing happened externally**. Reconcile against external truth (lookup by idempotency key, idempotent void/release endpoint, or pre-reach transport evidence in `ctx.info.attempts`) before returning a no-op outcome.

### Dependencies and primitive plane on `compensation`

A step's `compensation` block is a full durable execution unit declaring its own dependencies:

- **Non-compensable** `steps` and `requests` (preventing unbounded recursive compensation chains)
- `childWorkflows` (using the same `ChildWorkflowUnifiedAccessor` as workflow bodies), `externalWorkflows`, `queues`, `topics`, and `schedules`
- Per-instance `channels`, `streams`, `events`, and `attributes`
- Required `result` schema (`z.void()` when no structured summary is needed)

Unhandled throws inside `undo` halt that compensation block (`status: "halted"`). Operators can inspect a compensation block's `halts`, `childWorkflows`, streams, attributes, and events on `CompensationBlockUniqueHandleExternal`, fix and replay, or complete a running/halted block manually via `await compBlock.skip(result)`.

### Compensable step example with reconciliation

```typescript
const releaseGatewayHold = defineStep({
  name: "releaseGatewayHold",
  args: z.object({ gatewayIdempotencyKey: z.string(), chargeId: z.string().optional() }),
  result: z.object({ released: z.boolean() }),
  async execute(ctx) {
    const res = await fetch("https://payments.example/v1/holds/release", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(ctx.args),
      signal: ctx.signal,
    });
    if (!res.ok) {
      throw new Error(`release returned ${res.status}`);
    }
    return res.json();
  },
});

const chargeCard = defineStep({
  name: "chargeCard",
  args: z.object({
    cents: z.number(),
    customerId: z.string(),
    gatewayIdempotencyKey: z.string(),
  }),
  result: z.object({ chargeId: z.string() }),
  compensation: {
    streams: {
      undoAudit: z.object({ phase: z.string(), detail: z.string() }),
    },
    steps: { releaseGatewayHold },
    requests: { operatorRecoverCharge },
    result: z.object({
      status: z.enum(["no_hold_found", "released", "manual_review"]),
      chargeId: z.string().optional(),
      note: z.string().optional(),
    }),
    async undo(ctx) {
      const chargeId =
        ctx.info.status === "completed" ? ctx.info.result.chargeId : undefined;

      // Reconcile and release by gatewayIdempotencyKey even when forward was "cancelled"
      while (true) {
        ctx.streams.undoAudit.write({
          phase: "release_attempt",
          detail: chargeId ?? ctx.args.gatewayIdempotencyKey,
        });

        const release = await ctx.steps.releaseGatewayHold(
          {
            gatewayIdempotencyKey: ctx.args.gatewayIdempotencyKey,
            chargeId,
          },
          { timeout: { maxAttempts: 3, seconds: 30 } },
        );

        if (release.ok) {
          return {
            status: release.result.released
              ? ("released" as const)
              : ("no_hold_found" as const),
            chargeId,
          };
        }

        const decision = await ctx.requests.operatorRecoverCharge({
          customerId: ctx.args.customerId,
          cents: ctx.args.cents,
          gatewayIdempotencyKey: ctx.args.gatewayIdempotencyKey,
          chargeId,
        });

        if (decision.action === "retry") {
          continue;
        }

        return {
          status: "manual_review" as const,
          chargeId,
          note: decision.note,
        };
      }
    },
  },
  async execute(ctx) {
    const res = await fetch("https://payments.example/v1/charges", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": ctx.args.gatewayIdempotencyKey,
      },
      body: JSON.stringify({
        cents: ctx.args.cents,
        customerId: ctx.args.customerId,
      }),
      signal: ctx.signal,
    });
    if (!res.ok) {
      throw new Error(`payment returned ${res.status}`);
    }
    return res.json();
  },
});
```
