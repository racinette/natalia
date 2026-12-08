# Scopes and `ctx.select`

A **scope** is a named structured-concurrency boundary inside a workflow or compensation body. Open one with `ctx.scope(name, entries, callback)` to dispatch steps, requests, and attached child workflows concurrently and own their lifecycles for the duration of the callback.

```typescript
await ctx.scope(
  "fan-out",
  {
    normalize: ctx.steps.normalize({ orderId: ctx.args.orderId }),
    approval: ctx.requests.approval({ orderId: ctx.args.orderId }),
  },
  async (sctx, handles) => {
    const normalized = await sctx.join(handles.normalize);
    const approval = await sctx.join(handles.approval);
    return { normalized, approval };
  },
);
```

The callback executes as sequential replay-safe code while the dispatched entries run concurrently. `ctx.scope(...)` returns an `AwaitableEntry<R>`, so scopes compose and nest like any other entry.

## Scope exit and unconsumed entries

An entry is **consumed** once the body observes its settlement via `ctx.join(handle)` or `ctx.select(...)` yields its result (even when that result is `{ ok: false, ... }`).

When a scope exits, every **unconsumed** entry is automatically **cancelled**:

- **Steps** — retries stop and any in-flight attempt return is discarded. If the step declares `compensation` and at least one attempt start was persisted, eager compensation runs immediately (`ctx.info.status === "cancelled"`, `reason: "scope_exit"`).
- **Requests** — transition to `status: "cancelled"` (`cancelledReason: "scope_exit"`), aborting any in-flight handler attempt. If compensable and at least one attempt start was persisted (or already `resolved`), eager compensation runs immediately.
- **Attached child workflows** — transition to `status: "terminated"` (`reason: "terminated_by_parent"`), unwinding their own eligible compensations.

This makes early cancellation structural: wrap an entry in `ctx.scope`, race it against a channel or sibling entry via `ctx.select`, and return from the scope to cancel the unconsumed entry cleanly.

## Core API

### `ctx.scope(name, entries, callback)`

- **`name`** — string literal appended to the workflow's scope path. Reusing an ancestor scope's literal name is rejected at compile time.
- **`entries`** — top-level object whose properties are dispatched entries, arrays/tuples of entries, or `ReadonlyMap`s of entries.
- **`callback(sctx, handles)`** — receives the nested scope context (full workflow context except root-only `ticks`) and `handles` mirroring `entries` (where attached child entries also gain `channels.<name>.send(...)`).

### `ctx.join(handle, opts?)`

Observe a single handle's settlement:

- Without `{ timeout }`, resolves to the entry's settlement value.
- With `{ timeout: TimeBoundary }` (`number` seconds or `Date`), adds `{ ok: false, status: "join_timeout" }`. A **join timeout** bounds only your current wait — the entry keeps running in the scope and can be joined again later. By contrast, an entry's own call-site `timeout` / `deadline` cancels the entry itself and settles as `{ ok: false, status: "timeout" }`.

### `ctx.select(sources)`

Available in every workflow, scope, and compensation context. `ctx.select` multiplexes **channels** and **dispatched entries** into a single `AsyncIterable` of completion/message events:

- **One-shot channel receive (`ctx.channels.X.receive(deadline?)`)** — top-level key; yields `{ key, message }` once and drops out of `selector.remaining`. If the `for await` loop exits early (`break` / `return`), an unresolved one-shot receive is dropped without consuming a queued message.
- **Streaming channel handle (`ctx.channels.X`)** — top-level key; yields `{ key, message }` for each arriving message and stays in `selector.remaining` permanently.
- **Dispatched entries (single, array/tuple, or map)** — yields `{ key, result }` (plus `index` for arrays/tuples, `mapKey` for maps) with the entry's full settlement union preserved (including `{ ok: false, status: "failed" | "timeout" }` on child workflows and timed steps/requests), dropping the top-level key from `selector.remaining` once all items under that key settle.

```typescript
await ctx.scope(
  "cancelable-payment",
  {
    payment: ctx.childWorkflows.processPayment(
      { orderId: ctx.args.orderId },
      { metadata: undefined, deadline: 120 },
    ),
  },
  async (sctx, { payment }) => {
    for await (const ev of sctx.select({
      cancel: sctx.channels.operatorCancel.receive(120),
      payment,
    })) {
      if (ev.key === "cancel") {
        if (ev.message) {
          // Returning without consuming `payment` cancels and compensates it on scope exit
          return { cancelled: true as const, reason: ev.message.reason };
        }
      } else {
        return { cancelled: false as const, outcome: ev.result };
      }
    }
  },
);
```

### Convenience combinators

Each combinator opens a named scope over `entries` and applies the same scope-exit cancellation rule to unconsumed entries:

| Combinator | Consumes | Result shape |
| --- | --- | --- |
| `ctx.all(name, entries)` | Every entry | `{ ok: true, result }` (matching input shape) or `{ ok: false, error: SomeEntriesFailed }` |
| `ctx.first(name, entries)` | First entry to succeed (cancels losers) | `{ ok: true, result: { key, ... } }` or `{ ok: false, error: NoEntryCompleted }` |
| `ctx.atLeast(name, count, entries)` | First `count` successes (cancels remainder) | `{ ok: true, result: KeyedSuccess[] }` or `{ ok: false, error: QuorumNotMet }` |
| `ctx.atMost(name, count, entries)` | Up to `count` successes (cancels remainder) | `KeyedSuccess[]` |
| `ctx.some(name, entries)` | All entries that succeed | `KeyedSuccess[]` |

Entries that hit their own call-site `timeout` / `deadline` count as failed entries in `all`, `first`, and `atLeast`.

## Examples

### Parallel quotes with `ctx.all` and `ctx.first`

```typescript
const all = await ctx.all("collect", {
  inventory: ctx.steps.reserveInventory({ sku: ctx.args.sku }),
  pricing: ctx.steps.quote({ sku: ctx.args.sku }),
});
if (all.ok) {
  ctx.logger.info("collected", { price: all.result.pricing });
}

const winner = await ctx.first("race-vendors", {
  vendorA: ctx.steps.quote({ vendor: "a" }),
  vendorB: ctx.steps.quote({ vendor: "b" }),
});
```

### Tuple and map entries with `ctx.select`

```typescript
await ctx.scope(
  "regional-quotes",
  {
    quotes: [ctx.steps.quote({ vendor: "a" }), ctx.steps.quote({ vendor: "b" })],
  },
  async (sctx, handles) => {
    for await (const ev of sctx.select(handles)) {
      // ev.key === "quotes", ev.index: number, ev.result
    }
  },
);
```
