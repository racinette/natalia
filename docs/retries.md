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

## Attempts that did not finish

An attempt is recorded before the handler runs. If the engine stops while a handler is running, the attempt is closed as failed with `type: "WorkerShutdown"` and the work is eligible again at once. If the engine dies instead, the work is claimed by another engine once its lease (`leaseSeconds`, default 30) runs out, and the attempt is closed as failed with `type: "LeaseExpired"`. A topic consumer holds its records through its singleton lock rather than a lease: when another worker takes the consumer over, the attempt left open at the same records is closed as failed with `type: "WorkerLost"`. Both kinds count like any other attempt. When an interrupted attempt was the last one a `maxAttempts` cap allows, the next claim does not run the handler: it records an attempt of `type: "RetriesExhausted"` and exhausts the item at once (a queue message is dead-lettered as `max_attempts`, a request or compensation moves to `manual`). The same holds for a request or topic record whose `totalTimeoutSeconds` passed while it was interrupted; a topic consumer then applies `onRetriesExhausted`.

This is why time is the limit to rely on. With a small `maxAttempts`, a few deploys during a slow handler can use up the cap, and a single genuine failure afterwards exhausts it. A time limit is indifferent to how many times the work was interrupted.

## When to cap attempts

`maxAttempts` is for when the count itself matters. Because abandoned attempts count, `maxAttempts: 1` means a handler never runs twice for the same item, not even after a crash — the guarantee to use for a side effect that cannot be made idempotent. A crash mid-attempt then leaves the item failed for an operator to resolve, instead of retrying it.

A cap also bounds work that keeps taking down the process: every crash is a counted attempt, so a message that kills its worker stops being retried once the cap is reached.
