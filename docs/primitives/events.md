# Events

An **event** is a named, valueless, write-once milestone latch declared on a workflow (or step compensation block) via `events: { <name>: true }`. Inside the body, `ctx.events.<name>.set()` buffers the latch flip idempotently; outside, callers holding a handle wait for the milestone or check it non-blockingly.

```typescript
import { z } from "zod";
import { defineWorkflow } from "natalia";

const order = defineWorkflow({
  name: "order",
  args: z.object({ orderId: z.string(), sku: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ orderId: z.string() }),
    deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
    deriveIdempotencyKey: (id) => `order:${id.orderId}`,
  },
  steps: { reserveInventory },
  events: { inventoryReserved: true, shipped: true },
  async execute(ctx) {
    await ctx.steps.reserveInventory({ sku: ctx.args.sku });
    ctx.events.inventoryReserved.set();
  },
});
```

## Observing from a handle

### Watch (`wait` — unbound `client.*` handles only)

`handle.events.<name>.wait({ signal? })` blocks until the event is set or the instance reaches a terminal state without setting it:

```typescript
const handle = client.workflows.order.get({ orderId: "o-42" });
const res = await handle.events.inventoryReserved.wait({
  signal: AbortSignal.timeout(10_000),
});

if (res.ok) {
  // res.status === "set"
}
```

### Snapshot (`isSet` — available on both `client.*` and `s.*`)

```typescript
const check = await handle.events.inventoryReserved.isSet();
// check.status: "set" | "not_set" | "never" | "not_found"

await client.session(async (s) => {
  const bound = s.workflows.order.get({ orderId: "o-42" });
  const inTx = await bound.events.inventoryReserved.isSet();
});
```

The same event reader surface is available on attached child handles (`parent.childWorkflows.<slot>.get(id).events.<name>`) and step compensation block handles (`compHandle.events.<name>`).

## Reference

| Method | Modes | Outcomes |
| --- | --- | --- |
| `wait({ signal? })` | Unbound `client.*` | `{ ok: true, status: "set" }`, `{ ok: false, status: "never" }`, `{ ok: false, status: "not_found" }` |
| `isSet()` | Unbound `client.*` & session `s.*` | `{ ok: true, status: "set" }`, `{ ok: false, status: "not_set" }`, `{ ok: false, status: "never" }`, `{ ok: false, status: "not_found" }` |
