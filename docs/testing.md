# Testing workflows

`natalia/testing` runs workflow code in your test process without a database. Workflow bodies execute on the real engine against in-memory storage and a virtual clock, so a workflow that sleeps for a week finishes in milliseconds.

## Unit-test a workflow

Pass the workflow and a mock for each step, request, and child workflow the test path reaches. `execute` runs the workflow to its outcome and returns the same result object as `client.workflows.<name>.execute`.

```typescript
import assert from "node:assert/strict";
import { test } from "node:test";
import { createTestHarness } from "natalia/testing";
import { checkout } from "./checkout";

test("charges the card and ships the order", async () => {
  const harness = createTestHarness(checkout, {
    steps: {
      chargeCard: async ({ args }) => ({ chargeId: `ch_${args.orderId}` }),
      sendReceipt: async () => ({ sent: true }),
    },
    requests: {
      fraudApproval: async ({ payload }) => ({ approved: payload.amount < 1000 }),
    },
    childWorkflows: {
      shipOrder: async ({ args }) => ({ trackingId: `trk_${args.orderId}` }),
    },
  });

  const result = await harness.execute(
    { orderId: "o-1", amount: 250 },
    { metadata: { tenantId: "acme" } },
  );

  assert.deepEqual(result, {
    ok: true,
    status: "completed",
    data: { chargeId: "ch_o-1", trackingId: "trk_o-1" },
  });
  assert.deepEqual(harness.lastRun.steps.chargeCard.calls, [
    { orderId: "o-1", amount: 250 },
  ]);
});
```

Mocks replace the implementations of steps, request handlers, and child workflows. Everything around them is the engine's own behavior: argument and result schemas are validated, a throwing step mock is retried on the step's `retryPolicy`, call-site timeouts fire, scopes cancel their branches, and a declared error unwinds compensations in reverse order.

A mock is required for every dependency the workflow reaches. Reaching one without a mock rejects the run with `UnmockedDependencyError`, which names the slot.

## Mocks

### Steps

A step mock is a function of `{ args, signal }` returning the step's result. To test rollback, use the object form and supply the compensation:

```typescript
const harness = createTestHarness(checkout, {
  steps: {
    chargeCard: {
      execute: async () => ({ chargeId: "ch_1" }),
      compensation: async ({ args, info }) => ({ refunded: true }),
    },
  },
  // ...
});
```

`info` is what the step's real `undo` would receive as `ctx.info`: `{ status: "completed", result, attempts }` or `{ status: "cancelled", reason, attempts }`.

### Requests

A request mock is the request's handler: a function of `{ payload, signal, errors }` returning the response. Use `"manual"` to leave the request pending until the test resolves it (see [Drive a run step by step](#drive-a-run-step-by-step)). The object form `{ handler, compensation }` adds a mock for the request's compensation handler.

### Child workflows

A child mock receives the child's decoded `args`, its declared `errors`, and its `channels`:

```typescript
childWorkflows: {
  shipOrder: async ({ args, errors, onCompensate }) => {
    if (args.orderId === "o-404") throw errors.OutOfStock("nothing left");
    onCompensate(async () => {
      cancelled.push(args.orderId);
    });
    return { trackingId: "trk_1" };
  },
},
```

Throwing one of `errors` makes the child fail with that declared error. Handlers registered with `onCompensate` run if the parent later rolls back, in the parent's reverse order alongside its step compensations.

## Time

Every run has its own virtual clock, starting at `2026-01-01T00:00:00Z` (override with `clock: { initialTime }`).

`harness.execute` advances the clock automatically: whenever the workflow is waiting only for time to pass — a `ctx.sleep`, a retry backoff, a timeout, a deadline — the clock jumps to the next timer. `harness.start` leaves the clock under the test's control:

```typescript
const run = await harness.start({ orderId: "o-2", amount: 20, waitForConfirm: true }, {
  metadata: { tenantId: "acme" },
});

await run.clock.advance(59 * 60); // seconds
await run.clock.advanceTo(new Date("2026-01-02T00:00:00Z"));
await run.clock.advanceToNextTimer();
```

Each clock call returns after the workflow has reacted to the new time and stopped making progress again. Set `clock: { mode: "auto" | "manual" }` in the harness options to choose the mode for both `execute` and `start`.

## Drive a run step by step

`harness.start` returns a run you interact with while the workflow is in flight.

```typescript
const harness = createTestHarness(checkout, {
  steps: { /* ... */ },
  childWorkflows: { /* ... */ },
  requests: { fraudApproval: "manual" },
});

const run = await harness.start(
  { orderId: "o-5", amount: 5000, waitForConfirm: true },
  { metadata: { tenantId: "acme" } },
);

await run.waitUntilIdle();
assert.deepEqual(run.attributes.stage.history, ["fraud"]);

await run.requests.fraudApproval.resolve({ approved: true });
await run.channels.confirm.send({ ok: true });
await run.clock.advance(86_400);

const result = await run.wait();
```

| Call | Effect |
| --- | --- |
| `run.waitUntilIdle()` | Resolves when the workflow has stopped making progress: it is parked on a channel, a request, or a timer, or it has settled. |
| `run.channels.<name>.send(message)` | Delivers a message to one of the workflow's channels. |
| `run.requests.<slot>.resolve(response)` | Resolves the oldest pending request of a slot mocked as `"manual"`. |
| `run.clock.*` | Moves virtual time. |
| `run.sigterm()` / `run.sigkill()` | Terminates the run, with or without compensations. |
| `run.wait()` | Resolves with the workflow's outcome. |
| `run.dispose()` | Stops a run you abandon before it settles. `run.wait()` disposes the run itself. |

## Inspect what the workflow did

The run records the workflow's effects. `harness.lastRun` is the run created by the most recent `execute`, `start`, or `resume`.

| Spy | Contents |
| --- | --- |
| `run.steps.<slot>.calls` | Decoded `args` of every invocation, retries included. |
| `run.requests.<slot>.calls` | Decoded payload of every handler invocation. |
| `run.childWorkflows.<slot>.calls` | Decoded `args` of every child started. |
| `run.compensations.executed` | `{ step, args, info }` for each step compensation that ran, in execution order. |
| `run.queues.<slot>.enqueued` | `{ message, priority }` per enqueued message. |
| `run.topics.<slot>.published` | `{ record, metadata }` per published record. |
| `run.externalWorkflows.<slot>.started` / `.channelSends` | Detached workflows started and channel messages sent to them. |
| `run.attributes.<name>.history` / `.value` | Every value written, and the latest. |
| `run.streams.<name>.written` | Every record written. |
| `run.events.<name>.isSet` | Whether the event was set. |

Queue, topic, external-workflow, attribute, stream, and event spies record an effect when it is durably committed, so a replayed section of a workflow records it once.

## Failures that reject the run

`harness.execute` and `run.wait()` resolve with the workflow's outcome, including `failed` and `terminated`. They reject when the test itself cannot produce an outcome:

| Error | Raised when |
| --- | --- |
| `UnmockedDependencyError` | The workflow reached a step, step compensation, request, request compensation, or child workflow that has no mock. `kind` and `slot` identify it. |
| `WorkflowHaltedInTestError` | The workflow, a child, or a compensation threw an error that is not one of its declared errors. `errorType`, `errorMessage`, and `errorStacktrace` carry the original error. |
| `WorkflowIdleTimeoutError` | On an automatic clock, the workflow is waiting on a channel or a `"manual"` request and no timer is pending. Use `harness.start` to drive it. |
| `AutoClockLimitError` | The automatic clock advanced `clock.maxAutoAdvances` times (default 10000) without the workflow settling. |

## Test a new version against an old history

Deploying changed workflow code replays in-flight instances from their recorded history. To test that, capture the history of a run on the old code and resume it on the new code:

```typescript
const v1 = createTestHarness(checkoutV1, { /* mocks */ });
const v1Run = await v1.start({ orderId: "o-7", amount: 20 }, {
  metadata: { tenantId: "acme" },
});
await v1Run.waitUntilIdle(); // parked mid-flight
const history = v1Run.exportHistory();
await v1Run.dispose();

const v2 = createTestHarness(checkoutV2, {
  /* mocks */
  initialHistory: history,
});
const v2Run = await v2.resume();
await v2Run.clock.advance(86_400);

const result = await v2Run.wait();
assert.equal(v2Run.steps.chargeCard.calls.length, 0); // replayed from history
```

Both definitions must share the workflow `name`. Steps that settled before the export are replayed from history, so their mocks are not called again.

The `patches` option overrides the workflow's [patch](./primitives/patches.md) flags for the harness, which lets one definition stand in for both sides of a rollout:

```typescript
const patched = createTestHarness(checkout, {
  /* mocks */
  patches: { skipFraudUnder100: true },
});
```

## Test a step's compensation

`createCompensationTestHarness` runs a step's `undo` on its own. You supply the forward call's `args` and how it ended; the steps, requests, and child workflows that `undo` calls are mocked the same way as in a workflow harness.

```typescript
import { createCompensationTestHarness } from "natalia/testing";

const harness = createCompensationTestHarness(placeHold, {
  steps: {
    lookupHold: async () => ({ holdId: null }),
    releaseHold: async () => ({ released: true }),
  },
});

const outcome = await harness.run({
  args: { idempotencyKey: "k-2", amount: 10 },
  info: { status: "cancelled" },
});

assert.deepEqual(outcome.result, { status: "no_hold_found" });
assert.deepEqual(outcome.steps.lookupHold.calls, [{ idempotencyKey: "k-2" }]);
```

| `info` | `undo` sees |
| --- | --- |
| `{ status: "completed", result }` | `ctx.info.status === "completed"` with the decoded `result`. |
| `{ status: "cancelled" }` | `ctx.info.status === "cancelled"` with one failed attempt in `ctx.info.attempts`. |

`outcome` carries `undo`'s return value as `result` and the `steps`, `requests`, `childWorkflows`, `queues`, and `topics` spies.

## Test a schedule

`evaluateSchedule` computes a schedule's upcoming ticks and what each one starts, with no engine involved:

```typescript
import { evaluateSchedule } from "natalia/testing";

const ticks = await evaluateSchedule(accountBillingSchedule, {
  params: { accountId: "acct-1", hourUtc: 3 },
  metadata: { createdBy: "ops" },
  from: new Date("2026-03-01T12:00:00Z"),
  count: 2,
});

assert.equal(ticks[0].tick.scheduledAt.toISOString(), "2026-03-02T03:00:00.000Z");
assert.equal(ticks[0].start.args.periodIso, "2026-03-02T03:00:00.000Z");
```

Each entry holds the `tick` passed to the schedule's `start`, the `start` payload it returned, and `targetIdempotencyKey`, the idempotency key of the workflow instance that tick starts. Ticks are those strictly after `from`.

## Integration tests with real implementations

To run workflows together with their real steps, request handlers, queue and topic consumers, and schedules, give a regular engine the in-memory driver:

```typescript
import { WorkflowEngine } from "natalia";
import { VirtualClock, createMemoryDriver } from "natalia/testing";

const clock = new VirtualClock(new Date("2026-06-01T00:00:00Z"));
const driver = createMemoryDriver({ clock });
const engine = new WorkflowEngine({ driver, workflows: { checkout } });
await engine.start();

const { handle } = await engine.workflows.checkout.start(
  { orderId: "o-1", amount: 250 },
  { metadata: { tenantId: "acme" } },
);
await clock.advance(86_400);
const result = await handle.wait();

await engine.shutdown();
await driver.close();
```

The engine and client APIs behave as they do on PostgreSQL, including `engine.session` and `engine.adoptSession`; `driver.transaction(fn)` opens the transaction to adopt. With a `VirtualClock`, sleeps, deadlines, retry backoffs, message delays, and schedule ticks follow `clock.advance(seconds)`, `clock.advanceTo(date)`, and `clock.advanceToNextTimer()`. Omit `clock` to run on real time.

State lives in the driver instance and is discarded with it.

### Virtual time on PostgreSQL

The PostgreSQL and PGlite drivers take a `clock` too, to run the same kind of test against a real database:

```typescript
import { PGlite } from "@electric-sql/pglite";
import { createPgliteDriver } from "natalia-postgres/pglite";
import { VirtualClock } from "natalia/testing";

const clock = new VirtualClock(new Date("2026-06-01T00:00:00Z"));
const driver = createPgliteDriver({ db: new PGlite(), clock });
```

Every time the driver stores or compares then comes from the clock rather than the database's `now()`. Moving the clock wakes the engine for whatever has come due: a sleeping workflow, a retry, a delayed message, a deadline, a schedule tick. The engine reacts in real time after the clock moves, so wait for the outcome (`handle.wait()`, or polling a query) rather than asserting right after `advance`. Before moving the clock past a time something waits for, `clock.hasTimerAt(date)` tells whether that wait is in place yet. Leases do not expire under a virtual clock, since handlers run in real time while virtual time may jump by days.

The option is for tests: a driver on a virtual clock does extra work after each write to find the next due time.
