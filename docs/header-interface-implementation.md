# Workflow contract authoring: header, interface, implementation

Workflow contracts can be authored in a single `defineWorkflow` call or split across three layers (`defineWorkflowHeader` → `.extend` → `.implement`) so services and clients can share public types and break circular workflow references without importing execution bodies.

## Contract fields and start shape

Every workflow header or definition declares:

- **`name`** — definition name literal.
- **`args`** — start payload schema (`z.undefined()` when empty).
- **`metadata`** — caller/operator metadata schema (`z.undefined()` when empty).
- **`result`** — completion schema (`z.void()` when empty).
- **`identity`** — [workflow identity](./primitives/workflow-identity.md) block for top-level workflows, or omitted for child-only workflows.

Starts everywhere take positional `(args, opts)`:

```typescript
await client.workflows.report.start(
  { month: "2026-06" },
  {
    metadata: { tenantId: "acme" },
    identity: { tenantId: "acme", month: "2026-06" },
  },
);

await client.workflows.processOrder.start(
  { orderId: "o-42" },
  { metadata: { tenantId: "acme" } },
);
```

## Three layers

### 1. Header (`defineWorkflowHeader`)

The minimal graph reference (`WorkflowReference`): locked core fields (`name`, `args`, `metadata`, `result`, optional `identity`), optional `channels`, and optional `errors`. Use headers to break import cycles across `childWorkflows` and `externalWorkflows`.

```typescript
const fulfillOrderHeader = defineWorkflowHeader({
  name: "fulfill-order",
  args: z.object({ orderId: z.string() }),
  metadata: z.object({ tenantId: z.string() }),
  result: z.object({ shipped: z.boolean() }),
  identity: {
    schema: z.object({ tenantId: z.string(), orderId: z.string() }),
    deriveIdentity: ({ args, metadata }) => ({
      tenantId: metadata.tenantId,
      orderId: args.orderId,
    }),
    deriveIdempotencyKey: (id) => `${id.tenantId}:${id.orderId}`,
  },
  channels: {
    expedite: z.object({ priority: z.enum(["normal", "high"]) }),
  },
});
```

### 2. Interface (`header.extend` or `defineWorkflowInterface`)

The full public contract (`WorkflowHeader`): adds client-visible declarations (`streams`, `events`, `attributes`, step interfaces, `requests`, `queues`, `topics`, `schedules`, `childWorkflows`, `patches`, `rng`, `retention`, `evictAfterSeconds`).

Header-locked fields (`name`, `args`, `metadata`, `result`, `errors`, `channels`, `identity`) are fixed on the header and cannot be overridden in `.extend({ ... })`.

When a client holds a handle typed only from a `WorkflowHeader` reference, calling `handle.extend(fulfillOrderInterface)` widens the handle to the full public interface without I/O.

### 3. Implementation (`interface.implement` or `defineWorkflow`)

The executable `WorkflowDefinition`: supplies concrete `execute`, step implementations, and implementation-only `externalWorkflows` dependencies.

## Summary

| Layer | Conceptual type | Role |
| --- | --- | --- |
| **Header** | `WorkflowReference` | Graph-safe reference for `childWorkflows`, `externalWorkflows`, and `defineSchedule`. |
| **Interface** | `WorkflowHeader` | Full public contract for `createWorkflowClient` and operator introspection. |
| **Implementation** | `WorkflowDefinition` | Executable definition registered on `WorkflowEngine`. |

See [Explicit contracts](./explicit-contracts.md) and [Workflow identity](./primitives/workflow-identity.md) for schema and identity rules.
