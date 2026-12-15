# Explicit workflow and compensation contracts

Workflow, schedule, and compensation definitions declare explicit schemas for inputs, metadata, and outputs, and invocations pass positional `(args, opts)` with explicit `metadata`.

## Definition time

Every workflow (`defineWorkflowHeader`, `defineWorkflowInterface`, `defineWorkflow`) declares:

| Field | When empty | Example |
| --- | --- | --- |
| `args` | No start payload | `z.undefined()` |
| `metadata` | No caller metadata | `z.undefined()` |
| `result` | No completion payload | `z.void()` |
| `identity` | Required for top-level workflows; omitted for child-only workflows | `{ schema, deriveIdempotencyKey, deriveIdentity? }` |

Persisted JSONB-backed schemas (`args`, `result`, step `args`/`result`, queue `message`, request `payload`/`response`, topic `record`/`metadata`, schedule `params`) statically require JSON-serializable decoded outputs (primitives, plain objects, arrays, `void`/`undefined`, plus `Date` for coerced schemas like `z.coerce.date()`), rejecting `bigint`, `Map`, `Set`, `symbol`, and functions at compile time.

Storage cannot hold the character U+0000 (NUL), so at run time a value containing it in any string or object key fails validation with a `SchemaValidationError`, on every driver. A step result or request response containing it fails that attempt, which is then retried like any other failure; a call such as `start` with arguments containing it rejects. Text taken from a thrown error (its name, message, stack and details) is stored with U+0000 replaced by U+FFFD, so the failure is always recorded. A driver asked to store a JSON value containing U+0000 throws `UnstorableValueError`.

Compensable **steps** and **requests** declare an explicit `compensation.result` schema (`z.void()` when there is no structured return):

```typescript
const notify = defineStep({
  name: "notify",
  args: z.object({ id: z.string() }),
  result: z.object({ sent: z.boolean() }),
  compensation: {
    result: z.void(),
    async undo() {},
  },
  async execute() {
    return { sent: true };
  },
});

const reserve = defineRequest({
  name: "reserve",
  payload: z.object({ id: z.string() }),
  response: z.object({ ok: z.boolean() }),
  compensation: {
    result: z.object({ released: z.boolean() }),
  },
});
```

## Invocation time

All workflow starts and child workflow calls use positional `(args, opts)`. Pass `undefined` for `args` or `opts.metadata` when the corresponding schema is `z.undefined()`.

```typescript
// Client root start — explicit identity (no deriveIdentity on definition)
const { handle } = await client.workflows.report.start(
  { month: "2026-06" },
  {
    metadata: { tenantId: "acme" },
    identity: { tenantId: "acme", month: "2026-06" },
  },
);

await client.workflows.noop.start(undefined, {
  metadata: undefined,
  identity: { key: "noop-1" },
});

// Client root start — derived identity (deriveIdentity declared on definition)
await client.workflows.processOrder.start(
  { orderId: "o-1" },
  { metadata: { tenantId: "acme" } },
);

// Attached child call (inside execute or undo)
await ctx.childWorkflows.processOrder(
  { orderId: "o-1" },
  { metadata: undefined, deadline: 120 },
);

// External root start (inside execute or undo)
ctx.externalWorkflows.reconcile.start(
  { window: "2026-06-29" },
  { metadata: undefined, delay: 60 },
);
```

Optional start timing controls (`delay?: TimeBoundary` and `deadline?: TimeBoundary`, where `TimeBoundary = number | Date`) and `seed?: string` live in the same `opts` bag alongside `metadata`.

## Related guides

- [Workflow identity](./primitives/workflow-identity.md) — derived vs explicit identity and child-only workflows
- [Workflow contract authoring](./header-interface-implementation.md) — header → interface → implementation layering
