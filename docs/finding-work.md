# How engines find work

The engine and its workers never poll storage on their own. They act on two signals:

- **Backend events.** Workers and clients subscribe to typed domain events from the storage driver (workflow wakeups/inboxes, targeted settlements, primitive watches, channel messages, queue/request/schedule/topic events). How those events are delivered and reconciled across disconnects or polling cycles is entirely owned by the driver: `createPostgresDriver` uses `LISTEN`/`NOTIFY` with automatic reconnect catch-up and background reconciliation, while in-process drivers (`createMemoryDriver`, `createPgliteDriver`) deliver events directly in process. A polling-only driver implements the same subscription interface by reading state and pushing domain events on its own schedule.
- **Due timers.** Work that becomes due by time alone has no write to announce it: a sleep ending, a retry or a delayed message coming due, a deadline or a message's TTL passing, a schedule's next tick. After each pass over its work, an engine (and each queue, request and schedule worker) asks storage for the earliest such time (`nextDueAt` on the driver) and sets one timer on the backend clock for it.

Waits inside a running workflow (a sleep, a channel `receive`, a request, a child workflow, `ctx.select`) are in-process promises driven by timers and backend events. So are waiting calls on the client, such as `handle.wait()`.

## Driver reconciliation on PostgreSQL

A `LISTEN`/`NOTIFY` message can still be missed, a peer engine can crash (releasing its PostgreSQL session advisory lock without a `NOTIFY`), or an external process can write to Natalia's tables directly.

`createPostgresDriver` handles this inside the driver with a single background reconciliation loop (`reconcileIntervalMs`, default `10_000` ms) that runs only while at least one subscription is active:

```typescript
const driver = createPostgresDriver({
  connection: process.env.DATABASE_URL!,
  reconcileIntervalMs: 10_000,
});
```

On each reconciliation tick, the driver reaps registrations of crashed peers (whose session advisory locks are no longer held) and synthesizes any missed domain events from live inbox and consumer tables for active subscribers so engines, workers, standby topic consumers, and waiters stay current without core ever knowing a reconnect or reconciliation occurred. Set `reconcileIntervalMs: null` to disable background reconciliation; it is also automatically disabled under a `VirtualClock`.

## Topic records held back by an open transaction

On PostgreSQL, a topic record is delivered only once every transaction older than it has ended so records reach consumers in commit order (see [Topics on PostgreSQL](./implementation-details/topics-postgresql.md)). Because the end of an unrelated transaction sends no notification, the PostgreSQL driver schedules a local backoff wake (starting at 25 ms, doubling up to 1 s) whenever a fetch sees records held behind `xmin`, without exposing MVCC watermarks to core.
