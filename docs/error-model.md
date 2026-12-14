# Error Model

Natalia classifies outcomes by **where** code runs and **how** the outcome is expressed. An unhandled `throw new Error("oops")` inside a step handler records a failed attempt and schedules a retry; the same unhandled throw inside a workflow body pauses the workflow instance in an execution halt so an operator can fix the code and replay without losing state.

The runtime separates two execution planes:

- **Workflow bodies** (`execute`, `ctx.scope` callbacks) — durable, replayed, compensation-aware orchestration. They declare a typed business failure vocabulary (`errors`) and observe dispatched child/step/request events as **returned values**.
- **Handlers** (step `execute`, request forward/compensation handlers, queue handlers, topic consumers) — ephemeral workers retried outside replay. Each uses its own handler error vocabulary (`AttemptError`, request `ctx.errors`, queue `ctx.errors`, topic `ctx.errors`).

## Workflow bodies: four outcome paths

| Outcome | How it is expressed | Engine behavior |
| --- | --- | --- |
| **Success** | `return` a value matching `result` | Terminal `completed`; caller receives `{ ok: true, status: "completed", data }`. |
| **Declared business failure** | `throw ctx.errors.X(...)` for a code in `errors` | Terminal `failed`; LIFO compensation runs for eligible entries; caller receives `{ ok: false, status: "failed", error }`. |
| **Engine event** | `await` an entry and receive `{ ok: false, ... }` | Workflow keeps running and branches on the value in normal TypeScript control flow. |
| **Unmodeled fault** | Any other `throw` (bugs, `TypeError`, removed error codes) | **Execution halt** (`status: "halted"`); workflow pauses in place with no compensation until patched and replayed or terminated. |

### Declared business failures

Declare externally visible business failures on `defineWorkflow` (or `defineWorkflowHeader`):

```typescript
const orderWorkflow = defineWorkflow({
  name: "order",
  args: z.object({ orderId: z.string(), amount: z.number() }),
  metadata: z.undefined(),
  result: z.object({ receiptId: z.string() }),
  identity: {
    schema: z.object({ orderId: z.string() }),
    deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
    deriveIdempotencyKey: (id) => `order:${id.orderId}`,
  },
  errors: {
    OrderInvalid: z.object({ orderId: z.string() }),
    InsufficientFunds: z.object({ amount: z.number(), balance: z.number() }),
    Cancelled: true,
  },
  async execute(ctx) {
    if (ctx.args.amount <= 0) {
      throw ctx.errors.OrderInvalid("Amount must be positive", {
        orderId: ctx.args.orderId,
      });
    }
    return { receiptId: `rcpt:${ctx.args.orderId}` };
  },
});
```

Schema-backed codes take `(message, details)`; `true` marker codes take `(message)`. Throwing `ctx.errors.X(...)` transitions the workflow to `failed` and unwinds eligible compensations in reverse completion order.

### Engine events arrive as values

Timeouts on steps or requests and failures/timeouts on attached child workflows resolve as discriminated unions rather than throwing exceptions:

```typescript
const child = await ctx.childWorkflows.processPayment(
  { orderId: ctx.args.orderId },
  { metadata: undefined, deadline: 120 },
);

if (!child.ok) {
  if (child.status === "timeout") {
    throw ctx.errors.Cancelled("Payment timed out");
  }
  throw ctx.errors.OrderInvalid("Payment rejected", {
    orderId: ctx.args.orderId,
  });
}
```

### Unrecognized throws halt execution

Any throw in a workflow body other than a currently declared `ctx.errors.X(...)` puts the workflow into `status: "halted"` and creates a `pending` `HaltRecord`:

- Deploying a fix (guarded with [patches](./primitives/patches.md) when history diverges) replays past the halt and transitions the halt record to `resolved`.
- A replay that halts again before getting past it (the fault is not fixed yet) keeps the same pending record and updates it with the latest error: a workflow, child or compensation block has at most one pending halt.
- Operator termination (`handle.sigterm()` or `handle.sigkill()`) ends the workflow as `terminated` (`reason: "terminated_by_signal"`) and marks the pending halt `abandoned` (`sigterm` runs eligible compensations; `sigkill` stops immediately without compensation).

## What the external caller sees

`client.workflows.<def>.execute(args, opts)` resolves to `WorkflowResult`:

```typescript
type WorkflowResult<T, TError> =
  | { ok: true;  status: "completed";  data: T }
  | { ok: false; status: "failed";     error: TError }
  | { ok: false; status: "terminated"; reason: "deadline_exceeded" | "terminated_by_signal" | "terminated_by_parent" };
```

`handle.wait()` on a grounded handle returns `WorkflowWaitResult<T, TError>`, adding `| { ok: false; status: "not_found" }` when no row exists for that handle's identity.

```typescript
const result = await client.workflows.order.execute(
  { orderId: "o-1", amount: 500 },
  { metadata: undefined },
);

if (!result.ok && result.status === "failed") {
  switch (result.error.code) {
    case "OrderInvalid":
      console.error(result.error.details.orderId);
      break;
    case "InsufficientFunds":
      console.error(result.error.details.balance);
      break;
    case "Cancelled":
      break;
  }
}
```

## Compensation isolation

Step compensation `undo` runs as an isolated execution block without `ctx.errors`. It reports outcomes by returning a value matching `compensation.result` (`z.void()` when no structured value is needed). An unhandled throw inside `undo` halts that compensation block (`status: "halted"`), which can be fixed via patch + replay or completed manually by an operator calling `compBlock.skip(result)` (marking the compensation halt `skipped`).

## Handler vocabularies

| Primitive | Declared disposition throw | Unhandled throw |
| --- | --- | --- |
| **Steps** | — (return value on success) | Record the attempt as failed (`AttemptError` sets its `error.type` and `error.details`) and retry |
| **Requests (forward & compensation)** | `throw ctx.errors.X(..., { manual: true \| false })` (`RequestHandlerDeclaredError`) | Record failed attempt and retry; retry exhaustion parks at `status: "manual"` |
| **Queues** | `throw ctx.errors.X(..., { deadLetter: true \| false })` (`QueueHandlerDeclaredError`) | Record failed attempt and retry; retry exhaustion moves to dead letters |
| **Topics** | `throw ctx.errors.X(..., { action: "skip" \| "halt" \| "retry" })` (`TopicHandlerDeclaredError`) | Record failed attempt and retry; exhaustion applies `onRetriesExhausted` (`"halt"` default, or `"skip"`) |

See the primitive guides for full lifecycle details: [steps](./primitives/steps.md), [requests](./primitives/requests.md), [queues](./primitives/queues.md), and [topics](./primitives/topics.md).
