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

Persisted JSONB-backed schemas (`args`, `result`, step `args`/`result`, queue `message`, request `payload`/`response`, topic `record`/`metadata`, schedule `params`, channels, streams, attributes, and error details) use Zod v4 schemas whose wire (`z.input`) side is JSON-serializable (primitives, plain objects, arrays, `void`/`undefined`). Application call sites, handlers, and row reads operate on decoded values (`z.output`): wrap rich decoded types (`Date`, `bigint`, `Map`, `Set`, domain classes) in bidirectional `z.codec(wireJsonSchema, decodedSchema, { decode, encode })`. Plain non-JSON wire schemas (`z.date()`, `z.coerce.*`, `z.bigint()`, `z.map()`, `z.set()`, `z.unknown()`) are rejected at compile time, and unidirectional `.transform()` nodes are rejected at definition time.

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
