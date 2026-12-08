# Child Workflows

An **attached child workflow** is a workflow invoked as a parent-owned entry via `ctx.childWorkflows.<slot>(args, opts)`. Its lifecycle is bound to the calling workflow (or step compensation block) under structured concurrency, and its outcome resolves as a typed value rather than a thrown exception.

```typescript
import { z } from "zod";
import { defineWorkflow } from "natalia";

const validatePayment = defineWorkflow({
  name: "validate-payment",
  args: z.object({ orderId: z.string(), cents: z.number() }),
  metadata: z.undefined(),
  result: z.object({ authCode: z.string() }),
  errors: {
    CardDeclined: z.object({ reason: z.string() }),
  },
  channels: {
    abort: z.object({ reason: z.string() }),
  },
  async execute(ctx) {
    return { authCode: `auth:${ctx.args.orderId}` };
  },
});

const checkout = defineWorkflow({
  name: "checkout",
  args: z.object({ orderId: z.string(), cents: z.number() }),
  metadata: z.undefined(),
  result: z.object({ authCode: z.string() }),
  identity: {
    schema: z.object({ orderId: z.string() }),
    deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
    deriveIdempotencyKey: (id) => `checkout:${id.orderId}`,
  },
  errors: {
    PaymentFailed: z.object({ reason: z.string() }),
  },
  childWorkflows: { validatePayment },
  async execute(ctx) {
    const payment = await ctx.childWorkflows.validatePayment(
      { orderId: ctx.args.orderId, cents: ctx.args.cents },
      { metadata: undefined, deadline: 60 },
    );

    if (!payment.ok) {
      throw ctx.errors.PaymentFailed("Payment failed", {
        reason: payment.status === "timeout" ? "timeout" : payment.error.details.reason,
      });
    }

    return { authCode: payment.result.authCode };
  },
});
```

For independent root workflows that outlive the caller and carry their own global identity, use [`externalWorkflows`](./external-workflows.md).

## Defining and invoking child workflows

A child workflow can omit `identity` (making it **child-only**) or declare `identity` so it can also run at top level. When invoked via `ctx.childWorkflows.<slot>`, any `identity` block on the child is ignored — attached children are keyed deterministically by parent instance and call position.

The same `ctx.childWorkflows.<slot>(args, opts)` accessor is used in both workflow `execute` bodies and step compensation `undo` bodies.

### Call options

| Option | Type | Meaning |
| --- | --- | --- |
| `metadata` | `InferInput<child.metadata>` | Required (`undefined` when child `metadata` is `z.undefined()`). |
| `delay` | `TimeBoundary` (`number` \| `Date`) | Optional delay before the child becomes eligible to run. |
| `deadline` | `TimeBoundary` (`number` \| `Date`) | Optional execution window measured from eligibility (when numeric seconds) or absolute `Date`. Adds `{ ok: false, status: "timeout" }` to the awaited union. |
| `seed` | `string` | Optional deterministic RNG seed override. |

## Observing and messaging an attached child

- **Direct `await`**: resolves to `{ ok: true, result }` or `{ ok: false, status: "failed", error }` (plus `{ ok: false, status: "timeout" }` when `deadline` was passed).
- **Inside `ctx.scope`**: `handles.<slot>` exposes `channels.<name>.send(...)` while the child runs, and `sctx.join(handles.<slot>, { timeout? })` or `sctx.select(...)` observes its completion.
- **Unconsumed scope exit or parent failure**: if a scope exits without consuming the child, the child is terminated (`reason: "terminated_by_parent"`) and unwinds its own eligible compensations. If a completed child's parent later fails (or receives `sigterm`), the child's eligible compensations unwind in LIFO order with the parent's saga.

## Operator introspection

Attached child instances are excluded from global `client.workflows.<def>.find(...)` queries and are inspected through their parent workflow (or parent step compensation block) handle:

```typescript
const parent = client.workflows.checkout.get({ orderId: "o-42" });

const runningChildren = await parent.childWorkflows.validatePayment.find(
  ({ status }) => eq(status, "running"),
  { fields: { id: true, args: true, status: true } },
);

for (const child of runningChildren) {
  await child.channels.abort.send({ reason: "operator-abort" });
}
```

Attached child handles expose `id` (branded `AttachedChildWorkflowId<W>`), `fetchRow`, `channels`, `streams`, `events`, `attributes`, and header `.extend(...)`. Lifecycle signals (`sigterm`, `sigkill`) live on the owning root workflow handle.
