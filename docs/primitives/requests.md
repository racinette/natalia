# Requests

A **request** is a typed, durable call from a workflow to an external handler or resolver. The workflow dispatches a payload and suspends until a typed response is recorded (or a call-time `timeout` elapses). Handlers run on the client outside durable replay.

## Quick start

Define the request:

```typescript
import { z } from "zod";
import { defineRequest, defineWorkflow } from "natalia";

const humanReview = defineRequest({
  name: "humanReview",
  payload: z.object({
    documentId: z.string(),
    summary: z.string(),
  }),
  response: z.object({
    decision: z.enum(["approve", "reject"]),
    note: z.string(),
  }),
  errors: {
    NeedsSeniorReviewer: true,
    RulesEngineUnavailable: z.object({ ruleId: z.string() }),
  },
  retention: 86400 * 30,
});
```

Declare it on a workflow and await it from `execute`:

```typescript
const reviewDocument = defineWorkflow({
  name: "review-document",
  args: z.object({ documentId: z.string(), summary: z.string() }),
  metadata: z.undefined(),
  result: z.object({ approved: z.boolean() }),
  identity: {
    schema: z.object({ documentId: z.string() }),
    deriveIdentity: ({ args }) => ({ documentId: args.documentId }),
    deriveIdempotencyKey: (id) => `review:${id.documentId}`,
  },
  requests: { humanReview },
  async execute(ctx) {
    const { decision } = await ctx.requests.humanReview({
      documentId: ctx.args.documentId,
      summary: ctx.args.summary,
    });
    return { approved: decision === "approve" };
  },
});
```

Register a forward handler on `client.requests.<definitionName>`:

```typescript
const unregister = client.requests.humanReview.registerHandler(
  async (ctx) => {
    const auto = await tryRulesEngine(ctx.payload, { signal: ctx.signal });
    if (auto) {
      return auto;
    }
    throw ctx.errors.NeedsSeniorReviewer("No rule matched — escalate to senior reviewer", {
      manual: true,
    });
  },
  {
    retryPolicy: {
      timeoutSeconds: 60,
      totalTimeoutSeconds: 3600,
      intervalSeconds: 5,
      backoffRate: 2,
    },
  },
);
```

## Calling from workflows

`ctx.requests.<slot>` supports three call forms:

1. **`ctx.requests.<slot>(payload)`** — default priority (`0`), no workflow timeout; resolves directly to `TResponse`.
2. **`ctx.requests.<slot>(payload, { priority })`** — custom priority (**higher values are more urgent**, default `0`, claimed in `priority DESC, created_at ASC, id ASC` order), no workflow timeout; resolves directly to `TResponse`.
3. **`ctx.requests.<slot>(payload, { priority?, timeout })`** — `timeout` is a `TimeBoundary` (`number` seconds or `Date`); resolves to `{ ok: true, result: TResponse } | { ok: false, status: "timeout" }`.

```typescript
// Urgent priority without a timeout:
const urgent = await ctx.requests.humanReview(
  { documentId: "doc-2", summary: "Expedited vendor review" },
  { priority: 10 },
);

// Urgent priority with a 1-hour observation timeout:
const bounded = await ctx.requests.humanReview(
  { documentId: "doc-3", summary: "Time-boxed review" },
  { priority: 5, timeout: 3600 },
);
if (!bounded.ok) {
  // bounded.status === "timeout"
}
```

When a call-time `timeout` elapses (or an enclosing `ctx.scope` exits without consuming the request), the request transitions to `status: "cancelled"` (`cancelledReason: "timeout" | "scope_exit"`), any in-flight handler attempt is aborted, and archive retention (`retention` on `defineRequest`) applies.

When the workflow that issued a request ends while the request is still open (a declared failure or `sigterm` unwinds it, `sigkill` or its `deadline` terminates it), the request is cancelled with `cancelledReason: "workflow_ended"` and any in-flight handler attempt is aborted. This includes requests issued by its child workflows, and a child that outlives its own `deadline` cancels its open requests the same way.

## Handling and manual resolution

Forward handlers receive `{ payload, signal, errors }`:

- `return response` resolves the request (`status: "resolved"`). Business rejections belong in `return` (for example `{ decision: "reject", note: "Policy violation" }`).
- `throw ctx.errors.X(..., { manual: true })` parks the invocation at `status: "manual"`. The request row's `escalation` records why: `source: "handler"` with the error's `code`, `message` and `details`.
- `throw ctx.errors.X(..., { manual: false })` or an unhandled throw records a failed attempt and retries per `retryPolicy`, without limit unless one is set: once `totalTimeoutSeconds` have passed since the request was created, or the optional `maxAttempts` cap is reached, the request moves to `status: "manual"` with `escalation.source: "retry_limit"`. An operator's `escalateToManual(input)` records `escalation.source: "operator"` with the input's `code`, `message` and `details`; it is kept on the request, not added to its attempts. See [Retries and limits](../retries.md).
- When the engine shuts down, a running handler's `signal` aborts and its attempt is recorded as `status: "interrupted"` with `interruption: "worker_shutdown"`. The request (or request compensation) goes back to `pending`, eligible at once, for the next engine, without backoff. The attempt still counts as started for compensation eligibility.
- A claimed request (or request compensation) is leased to its engine for the engine's `leaseSeconds` (default 30), and the engine renews the lease while the handler runs, so a handler may take longer than the lease. If its engine stops renewing (the process crashed), another engine claims it once the lease runs out; the abandoned attempt is then recorded with `interruption: "lease_expired"`. Interrupted attempts count toward `maxAttempts` (see [Retries and limits](../retries.md)). A handler must therefore tolerate running again for the same request.

Manual requests can be queried and resolved on `client.requests.<definitionName>` (or `s.requests.<definitionName>` inside a session):

```typescript
await client.session(async (s) => {
  const waiting = await s.requests.humanReview.find(
    ({ status }) => eq(status, "manual"),
    { fields: { id: true, payload: true }, sort: [{ path: "priority", direction: "desc" }], limit: 10 },
  );

  for (const req of waiting) {
    await req.resolve({
      decision: "approve",
      note: "Approved by senior reviewer",
    });
  }
});
```

`resolve(response)` and `escalateToManual(input)` both abort any in-flight handler attempt, which is recorded as `status: "cancelled"` (`cancelReason: "resolved"` or `"escalated"`), and return `{ status: "resolved" | "manual" }`, `{ status: "already_terminal", current: "resolved" | "cancelled" }`, or `{ status: "not_found" }`. See [Resolving requests asynchronously](../resolving-requests-asynchronously.md) for atomic resolution patterns with `adoptSession`.

## Write-ahead attempts and request compensation

Before invoking a forward request handler, the worker durably records the **attempt start** (write-ahead). A compensable request (`compensation: { result, errors? }` on `defineRequest`) is eligible for compensation whenever **at least one forward attempt start was recorded** or the request reached `resolved`:

- Unclean entry settlement (call-site `timeout` or unconsumed `ctx.scope` exit) triggers **immediate eager** compensation.
- Workflow failure (`throw ctx.errors.X(...)` or `sigterm()`) triggers **LIFO unwind** of remaining eligible requests.

### Declaring and registering request compensation

```typescript
const reserveFlightTicket = defineRequest({
  name: "reserveFlightTicket",
  payload: z.object({ customerId: z.string(), flightDate: z.string() }),
  response: z.object({ reservationId: z.string(), ticketId: z.string() }),
  retention: 86400 * 30,
  compensation: {
    result: z.object({ released: z.boolean() }),
    errors: {
      ReleaseBlocked: true,
    },
  },
});

client.requests.reserveFlightTicket.registerHandler(
  async (ctx) => reserveTicket(ctx.payload, { signal: ctx.signal }),
  {
    retryPolicy: { timeoutSeconds: 30, maxAttempts: 3 },
    compensation: {
      handler: async (ctx) => {
        const reservation =
          ctx.forward.status === "completed"
            ? ctx.forward.response
            : await lookForReservedTicket(ctx.payload, { signal: ctx.signal });

        if (!reservation) {
          return { released: false };
        }

        try {
          await releaseReservation(reservation.reservationId, { signal: ctx.signal });
        } catch {
          throw ctx.errors.ReleaseBlocked("Provider unavailable during release", {
            manual: false,
          });
        }

        return { released: true };
      },
      retryPolicy: { timeoutSeconds: 30, maxAttempts: 5 },
    },
  },
);
```

On `ctx.forward`:

- `status === "completed"` exposes `response` and `attempts`.
- `status === "cancelled"` exposes `reason` (`"timeout" | "scope_exit" | "workflow_ended"`) and `attempts`. Always reconcile against external state when `status === "cancelled"` before concluding no remote mutation occurred.

### Operator actions on request compensations

Inspect and act on request compensation instances via `client.compensations.requests.<definitionName>`, `workflowHandle.compensations.requests.<slot>`, or `requestHandle.compensation`:

```typescript
const req = client.requests.reserveFlightTicket.get(requestId);
await req.compensation.fetchRow({ fields: { status: true } });

// Non-void compensation.result passes the result object; z.void() passes no arguments (`skip()`)
await req.compensation.skip({ released: true });
```

## Reference

### Forward request statuses

| Status | Terminal | Meaning |
| --- | --- | --- |
| `pending` | no | Recorded; waiting for handler claim or external `resolve`. |
| `claimed` | no | Forward handler attempt in flight. |
| `manual` | no | Parked for external resolution (`manual: true`, retry exhaustion, or `escalateToManual`). |
| `resolved` | yes | Typed response recorded; moved to archive storage and retained per `retention`. |
| `cancelled` | yes | Cancelled (`cancelledReason: "timeout" \| "scope_exit" \| "workflow_ended"`); in-flight handler aborted; moved to archive storage. |

### Request compensation statuses

| Status | Terminal | Meaning |
| --- | --- | --- |
| `pending` | no | Compensation scheduled; waiting for handler claim. |
| `running` | no | Compensation handler running under `compensation.retryPolicy`. |
| `manual` | no | Parked for operator action (`manual: true`, retry exhaustion, or `escalateToManual`). |
| `completed` | yes | Handler returned typed `compensation.result`. |
| `skipped` | yes | Operator completed via `skip(result)` (or `skip()` for `z.void()`). |
