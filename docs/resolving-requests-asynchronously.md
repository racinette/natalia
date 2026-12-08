# Resolving Requests Asynchronously

A request invocation completes when the engine records a typed **response** for it, waking the awaiting workflow with that durable payload.

Resolution can happen through any of four paths:

- A registered forward handler returns the response.
- The forward handler exhausts its retry budget and transitions to `status: "manual"`, after which an external actor calls `request.resolve(response)`.
- The forward handler throws `ctx.errors.X(..., { manual: true })`, parking the request at `status: "manual"` for external resolution.
- No handler is registered on the worker, and an external service, webhook, or operator resolves requests directly via `client.requests.<name>`.

## Atomic commit boundaries

When an external resolver performs a domain side effect before resolving a Natalia request, make the domain write and the request resolution atomic (or idempotent on retry keyed by `request.id`).

### Shared database transaction (`adoptSession`)

When your application table lives in the same PostgreSQL database, adopt your open transaction via `client.adoptSession(foreignTx)` so the domain write and `request.resolve(...)` commit together:

```typescript
await appDb.transaction(async (foreignTx) => {
  const s = client.adoptSession(foreignTx);
  const request = s.requests.reserveFlightTicket.get(requestId);
  const row = await request.fetchRow({ fields: { payload: true, status: true } });

  if (!row || row.status !== "manual") {
    return;
  }

  const reservation = await reserveTicketForCustomer(foreignTx, {
    ticketId: event.ticketId,
    customerId: row.payload.customerId,
    idempotencyKey: request.id,
  });

  await request.resolve(reservation);
});
```

### External services and callbacks

When the domain effect lives in an external service:

- Pass `request.id` as the external provider's idempotency key.
- Handle `{ status: "already_terminal", current: "resolved" | "cancelled" }` from `request.resolve(response)` cleanly on webhook or worker retries (reconciling or releasing the external reservation if the workflow already cancelled the request).

## Timeouts, escalation, and compensation

- **Call-time `timeout`** — when the workflow call passed `{ timeout }` and the boundary elapses before `resolve`, the engine transitions the request to `status: "cancelled"` (`cancelledReason: "timeout"`), aborts any in-flight handler attempt, and delivers `{ ok: false, status: "timeout" }` to the workflow. If the request is compensable and at least one attempt started, eager compensation runs immediately.
- **`escalateToManual(...)`** — aborts any in-flight handler attempt and parks a `pending` or `claimed` request at `status: "manual"`. The workflow continues waiting until `resolve(...)` succeeds or a call-time `timeout` / scope exit cancels the request.
