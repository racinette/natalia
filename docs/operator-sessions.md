# Operator sessions

Unbound calls on `client.*` run in an implicit one-shot transaction. When you need multiple reads and mutations to share one consistent snapshot or commit atomically together — or when you want Natalia operations to participate in an application transaction you already opened — use a **session-bound client** (`client.session` or `client.adoptSession`).

## Quick start

```typescript
import { createWorkflowClient } from "natalia";
import { eq } from "natalia/search";
import { postgresDriver } from "./postgres-driver";
import { orderWorkflow } from "./workflows";

const client = createWorkflowClient({ order: orderWorkflow }, postgresDriver);

// Single one-shot calls use `client` directly:
const { handle, created } = await client.workflows.order.start(
  { orderId: "o-101" },
  { metadata: undefined },
);

// Multi-operation atomic read-decide-act uses `client.session`:
await client.session(async (s) => {
  const haltedBlocks = await s.compensations.steps.bookHotel.find(
    ({ status }) => eq(status, "halted"),
    { fields: { id: true, args: true }, limit: 50 },
  );

  for (const block of haltedBlocks) {
    await block.skip({ kind: "manual_refund" });
  }
});
```

Inside `client.session(async (s) => ...)`, call methods on `s.*` (and on handles obtained from `s.*`). The driver opens the transaction before the callback runs, commits when the callback resolves, and rolls back if the callback throws. Using `s` or any handle bound to `s` after the callback settles throws `SessionClosedError`.

> [!WARNING]
> Inside a `client.session(async (s) => ...)` callback, always call `s.*` rather than unbound `client.*`. Unbound `client.*` calls (including watch calls like `execute` and `wait`) run outside the session's transaction: they do not see its uncommitted writes, and one that needs a row the session has locked waits for the session, which is waiting for it. To rebind an existing identity inside a session without I/O, call `s.workflows.<def>.get(identity)`.

## Obtaining a session

| Entry | When to use |
| --- | --- |
| `client.*` (unbound) | Single queries, starts, commands, handler registrations, and all long-poll watch calls. |
| `client.session(fn)` | Multi-operation operator scripts where the storage driver owns transaction acquire, commit, and rollback. |
| `client.adoptSession(raw)` | Natalia reads and commands inside a **foreign transaction** your application already opened. Your code owns commit and rollback. |

### Adopting a foreign transaction

```typescript
await appDb.transaction(async (foreignTx) => {
  const s = client.adoptSession(foreignTx);

  const { handle } = await s.workflows.order.start(
    { orderId: "o-102" },
    { metadata: undefined },
  );
  await handle.channels.payment.send({ amount: 2500 });
  await appDb.insert(auditTable).values({ orderId: "o-102" });
  // foreignTx commits both the application row and the Natalia start + channel send together
});
```

## Session metadata and capabilities

Every bound session `s` exposes `OperatorSession<TRaw>` metadata alongside the client namespaces (`s.workflows`, `s.requests`, `s.queues`, `s.topics`, `s.schedules`, `s.compensations`):

```typescript
interface OperatorSession<TRaw> {
  readonly capabilities: {
    readonly atomic: boolean;   // multi-op batches commit or roll back as one unit
    readonly isolated: boolean; // reads share a consistent snapshot
  };
  readonly origin: "engine" | "adopted";
  readonly raw: TRaw;           // underlying driver transaction handle
}
```

## Snapshot / command IO vs Watch IO

### Snapshot and command methods (available on both `client.*` and `s.*`)

Short-lived database operations: starts, queries, row fetches, signals, channel sends, non-blocking reads, dead-letter actions, request resolutions, and schedule commands.

```typescript
const { handle } = await s.workflows.order.start({ orderId: "o-1" }, { metadata: undefined });
await handle.fetchRow({ fields: { status: true } });
await s.workflows.order.find(({ status }) => eq(status, "running"));
await handle.channels.approval.send({ approved: true });
await handle.streams.metrics.readNowait(0);
await handle.attributes.progress.getNowait();
await handle.events.orderReady.isSet();
await handle.sigterm();
await deadLetter.retry();
await request.resolve(response);
```

### Signals to running workflows, requests and topic consumers

A `sigterm`, `sigkill` or compensation `skip` for a workflow no engine is running takes effect in the call (or the session) itself. A workflow an engine is running is changed only by that engine: the signal is left in the workflow's inbox, and the engine applies it as soon as the call or session commits. Either way the call reports the signal as taken (`terminated`, `skipped`).

An unbound `sigkill()` waits until the workflow has actually been archived, and reports `already_terminal` if it settled some other way first. Inside a session nothing can be waited for, so the kill is applied after the session commits: read the workflow's status afterwards with `handle.wait()` or `fetchRow()`. If the engine running the workflow is gone, the signal is applied by whichever engine claims the workflow once it finds that engine gone.

A request a handler is working on, and a request compensation being run, are likewise changed only by the worker running them: a `resolve`, `escalateToManual` or compensation `skip` is left for that worker, which aborts the handler and applies it. An unbound call waits until it has, and reports what happened (`resolved`, `manual`, `skipped`, or `already_terminal` if a cancel left before it settled the request first). Inside a session the call reports the action as taken. If the worker is gone, the action is applied once it is found gone, by the next claim or by the call itself.

A topic consumer a worker is running is changed only by that worker too: `skip()` and `delete()` are left for it and applied between batches. An unbound call waits until they have been applied; inside a session it reports `skipped` or `deleted` at once.

### Watch methods and worker registrations (available on unbound `client.*` only)

Long-poll waits hold no open database transaction while waiting for notifications, so they exist exclusively on unbound `client.*` and handles obtained from `client.*` — TypeScript omits them from `s.*` at compile time:

- `client.workflows.<def>.execute(args, opts)`
- `handle.wait({ signal })`
- `handle.streams.<name>.read(offset, { signal })`
- `handle.events.<name>.wait({ signal })`
- `handle.attributes.<name>.get({ afterVersion, signal })`
- Process-level registrations: `registerHandler`, `registerConsumer`, `registerBatchConsumer`

```typescript
const handle = client.workflows.order.get({ orderId: "o-1" });
await handle.events.orderReady.wait({ signal: AbortSignal.timeout(60_000) });
await handle.streams.metrics.read(0, { signal: AbortSignal.timeout(60_000) });
const terminal = await handle.wait({ signal: AbortSignal.timeout(300_000) });
```

## Related guides

- [Streams](./primitives/streams.md) — `readNowait(offset)` snapshots vs blocking `read(offset, { signal })`
- [Events](./primitives/events.md) — `isSet()` snapshots vs `wait({ signal })`
- [Attributes](./primitives/attributes.md) — `getNowait()` snapshots vs `get({ afterVersion, signal })`
- [Resolving requests asynchronously](./resolving-requests-asynchronously.md) — atomic request resolution with `adoptSession`
