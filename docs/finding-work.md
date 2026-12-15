# How engines find work

An engine and the handlers registered on it do not poll storage for work. They act on two signals:

- **Notifications.** Every write that makes work available announces it: starting a workflow, sending it a message, resolving a request, enqueuing a message, publishing a record, creating a schedule. On PostgreSQL these are `LISTEN`/`NOTIFY` notifications; the in-memory driver delivers them in process.
- **Due timers.** Work that becomes due by time alone has no write to announce it: a sleep ending, a retry or a delayed message coming due, a deadline or a message's TTL passing, a schedule's next tick. After each pass over its work, an engine (and each queue, request and schedule worker) asks storage for the earliest such time (`nextDueAt` on the driver) and sets one timer for it.

Waits inside a running workflow (a sleep, a channel `receive`, a request, a child workflow, `ctx.select`) are in-process promises: timers for time, notifications for messages and settlements. So are waiting calls on the client, such as `handle.wait()`.

## The fallback wake

A notification can still be lost, for example while a dropped connection reconnects. On PostgreSQL the driver reconnects a lost listening connection by itself and then tells every subscriber to look again, so nothing waits on the next notification to find what was missed.

Beyond that, the engine and its workers re-read storage every `polling.fallbackIntervalMs` (default 10 seconds). This bounds how late work runs when a notification is lost some other way. It is also how engines notice that another engine died, which nothing announces: each engine registers as a worker while it runs, and at most once per fallback interval it removes the registrations of workers that are gone (on PostgreSQL, those whose session lock nobody holds) and announces what they held to every engine. A standby topic consumer notices that the instance holding the consumer died the same way.

```typescript
const engine = new WorkflowEngine({
  driver,
  workflows,
  polling: { fallbackIntervalMs: 10_000 },
});
```

Writing to Natalia's tables directly, outside the engine and client, announces nothing: such a change is found by the fallback wake.

## Topic records held back by an open transaction

A topic record is delivered only once every transaction older than it has ended, so records reach consumers in commit order (see [Topics on PostgreSQL](./implementation-details/topics-postgresql.md)). The transaction holding a record back may have nothing to do with the topic, and its end sends no notification. While records are held back, a consumer looks again after 25 ms, backing off to once a second until they can be delivered.
