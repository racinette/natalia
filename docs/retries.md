# Retries and limits

Every retried handler in Natalia — steps, request handlers and their compensations, queue handlers, topic consumers — retries a failure with backoff (`intervalSeconds`, `backoffRate`, `maxIntervalSeconds`) until it succeeds or a limit is reached. Limits are by **time** first; a cap on the number of attempts is optional everywhere.

## Limit by time

| Retried work | Time limit | When it is reached |
| --- | --- | --- |
| Step | call-site `timeout` (`seconds`, or `deadline: Date`), and the workflow's `deadline` | the step call fails with `reason: "timeout"` |
| Request handler | `retryPolicy.totalTimeoutSeconds`, measured from the request's creation; the workflow call's `timeout` | the request moves to `manual` |
| Request compensation | `retryPolicy.totalTimeoutSeconds` | the compensation moves to `manual` |
| Queue handler | the message's TTL (`ttl` / `defaultTtl`), measured from eligibility | dead-lettered as `ttl_expired` |
| Topic consumer | `retryPolicy.totalTimeoutSeconds`, measured from the record's first attempt | `onRetriesExhausted` (`"halt"` or `"skip"`) |

Without a limit, failing work is retried until it succeeds, an operator acts on it, or (for steps and requests) its workflow ends.

## What an attempt records

An attempt is recorded before its handler runs, and every attempt is kept, whatever became of it: step attempts (in a step compensation's `ctx.info.attempts`), queue attempts (`deadLetter.attempts`), request and request compensation attempts (`request.attempts`, `compensation.attempts`, `ctx.forward.attempts`), and topic consumer attempts (`consumer.attempts`).

Every attempt row has an `attemptNumber`, a `status`, `startedAt`, and `endedAt` (`null` while it runs):

| `status` | Meaning | Set alongside |
| --- | --- | --- |
| `"running"` | Started; no outcome yet. | — |
| `"succeeded"` | The handler returned. | — |
| `"failed"` | The handler threw. | `error`: `code`, `type`, `message`, `details` |
| `"interrupted"` | Its worker stopped before it ended. | `interruption` |
| `"cancelled"` | The work it was for ended while it ran (steps and requests only). | `cancelReason` |

`error`, `interruption` and `cancelReason` are `null` unless the status calls for them. Queries can filter on any of them, for example `({ status }) => eq(status, "failed")` or `({ error }) => eq(error.code, "Busy")`.

`interruption` says how the attempt was cut short:

- `"worker_shutdown"`: the engine stopped cleanly and recorded it. The work is eligible again at once.
- `"lease_expired"`: the engine died. Another engine takes the work once its lease (`leaseSeconds`, default 30) runs out, and records the attempt then.
- `"worker_lost"`: a topic consumer was taken over by another worker while the attempt ran. A consumer holds its records through its singleton lock rather than a lease.

`cancelReason` is `"scope_exit"` or `"workflow_ended"` for a step, and for a request handler `"request_cancelled"` (its workflow cancelled it), `"resolved"` or `"escalated"` (an operator resolved it or moved it to manual), or `"skipped"` (an operator skipped the compensation).

## Attempts that did not finish

Interrupted attempts count like any other attempt. When earlier attempts, the last one interrupted, already used up a `maxAttempts` cap, the work is exhausted without starting another attempt: a queue message is dead-lettered as `max_attempts`, a request or compensation moves to `manual` with `escalation.source: "retry_limit"`, and a topic consumer applies `onRetriesExhausted`. The same holds when a request's or a topic record's `totalTimeoutSeconds` passed before the next attempt could start.

This is why time is the limit to rely on. With a small `maxAttempts`, a few deploys during a slow handler can use up the cap, and a single genuine failure afterwards exhausts it. A time limit is indifferent to how many times the work was interrupted.

## When to cap attempts

`maxAttempts` is for when the count itself matters. Because abandoned attempts count, `maxAttempts: 1` means a handler never runs twice for the same item, not even after a crash — the guarantee to use for a side effect that cannot be made idempotent. A crash mid-attempt then leaves the item failed for an operator to resolve, instead of retrying it.

A cap also bounds work that keeps taking down the process: every crash is a counted attempt, so a message that kills its worker stops being retried once the cap is reached.
