# Channels

**Channels** are typed, named inbound mailboxes declared on a workflow (or step compensation block). Each workflow instance owns its own private state and receives external signals exclusively through its declared channels.

- **Inside the body (`ctx.channels.<name>`)**: await one message (`receive`), poll synchronously (`receiveNowait`), or multiplex across channels and entries (`ctx.select`).
- **From a handle (`handle.channels.<name>.send(payload)`)**: deliver a message to that specific instance from a client, an operator session, an external workflow handle, or an attached child scope handle.

```typescript
import { z } from "zod";
import { defineWorkflow } from "natalia";

const orderWorkflow = defineWorkflow({
  name: "order",
  args: z.object({ orderId: z.string() }),
  metadata: z.undefined(),
  result: z.object({ status: z.string() }),
  identity: {
    schema: z.object({ orderId: z.string() }),
    deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
    deriveIdempotencyKey: (id) => `order:${id.orderId}`,
  },
  channels: {
    approval: z.object({ approvedBy: z.string() }),
    cancel: z.object({ reason: z.string() }),
  },
  async execute(ctx) {
    const approval = await ctx.channels.approval.receive(3600);
    if (!approval) {
      return { status: "expired" };
    }
    return { status: `approved:${approval.approvedBy}` };
  },
});
```

## Receiving inside a workflow or compensation body

### Blocking and bounded receives

- `await ctx.channels.X.receive()` — waits until a message arrives and returns `T`.
- `await ctx.channels.X.receive(deadline)` — `deadline` is a `TimeBoundary` (`number` seconds or `Date`); resolves to `T | undefined` when the deadline elapses before a message arrives.
- `await ctx.channels.X.receive(deadline, defaultValue)` — returns `T | D` when the deadline elapses.
- `await ctx.channels.X.receiveNowait()` — consumes the next already-queued message immediately or returns `undefined` (or `defaultValue` when supplied).

### Multiplexing with `ctx.select`

`ctx.select` accepts both one-shot `receive(...)` calls and streaming channel handles alongside dispatched entries:

```typescript
const selector = ctx.select({
  cancelOnce: ctx.channels.cancel.receive(300), // one-shot: drops from selector.remaining after firing
  notes: ctx.channels.approval,                 // streaming: yields messages continuously
});

for await (const event of selector) {
  if (event.key === "cancelOnce") {
    if (event.message) {
      return { status: `cancelled:${event.message.reason}` };
    }
  } else {
    ctx.logger.info("received approval message", event.message);
    break;
  }
}
```

If the `for await` loop exits early, any unfired one-shot `receive(...)` is cancelled without consuming a message from the mailbox.

## Sending to an instance

### From the client or an operator session

```typescript
const handle = client.workflows.order.get({ orderId: "o-42" });
const outcome = await handle.channels.approval.send({ approvedBy: "alice" });
// outcome: { ok: true, status: "sent" } | { ok: false, status: "not_found" }

await client.session(async (s) => {
  const bound = s.workflows.order.get({ orderId: "o-42" });
  await bound.channels.cancel.send({ reason: "fraud-hold" });
});
```

### Relaying from parent to an attached child inside `ctx.scope`

Inside `ctx.scope`, attached child handles expose buffered `channels.<name>.send(payload)`:

```typescript
await ctx.scope(
  "cancelable-child",
  { child: ctx.childWorkflows.fulfill({ orderId: ctx.args.orderId }, { metadata: undefined }) },
  async (sctx, { child }) => {
    const cancel = await sctx.channels.cancel.receive();
    child.channels.cancel.send({ reason: cancel.reason });
    return sctx.join(child);
  },
);
```

## Reference

| Operation | Context | Return type | Semantics |
| --- | --- | --- | --- |
| `ctx.channels.X.receive()` | Body / scope / undo | `ChannelReceiveCall<T>` | Suspends until next FIFO message arrives. |
| `ctx.channels.X.receive(deadline)` | Body / scope / undo | `ChannelReceiveCall<T \| undefined>` | Suspends up to `TimeBoundary` (`number` seconds or `Date`). |
| `ctx.channels.X.receiveNowait()` | Body / scope / undo | `Promise<T \| undefined>` | Flushes buffered writes and pops next queued message if present. |
| `handle.channels.X.send(data)` | Client / `s.*` | `Promise<ChannelSendResult>` | `{ ok: true, status: "sent" }` or `{ ok: false, status: "not_found" }`. |
| `childOrExt.channels.X.send(data)` | Body / scope / undo | `void` | Buffered; delivered when the workflow's batch commits. |
