# Workflow identity

Top-level workflows declare an **identity block** that defines how globally addressable instances are keyed and looked up:

1. **Typed identity** — a JSON object matching `identity.schema`.
2. **Persisted key** — `deriveIdempotencyKey` maps the decoded identity object to the stored `idempotency_key` string.

Workflows that run exclusively as [attached children](./child-workflows.md) omit `identity`.

```typescript
import { z } from "zod";
import { defineWorkflow } from "natalia";

const processOrder = defineWorkflow({
  name: "process-order",
  args: z.object({ orderId: z.string() }),
  metadata: z.object({ tenantId: z.string() }),
  result: z.object({ ok: z.boolean() }),
  identity: {
    schema: z.object({ tenantId: z.string(), orderId: z.string() }),
    deriveIdentity: ({ args, metadata }) => ({
      tenantId: metadata.tenantId,
      orderId: args.orderId,
    }),
    deriveIdempotencyKey: (id) => `${id.tenantId}:order:${id.orderId}`,
  },
  async execute(ctx) {
    ctx.logger.info("processing", { orderId: ctx.args.orderId });
    return { ok: true };
  },
});

const { handle, created } = await client.workflows.processOrder.start(
  { orderId: "o-42" },
  { metadata: { tenantId: "acme" } },
);

const existing = client.workflows.processOrder.get({
  tenantId: "acme",
  orderId: "o-42",
});
```

## Declaring identity

Declare `identity` on `defineWorkflow`, `defineWorkflowHeader`, or `defineWorkflowInterface` whenever the workflow can be started or looked up as an independent root (`client.workflows`, `ctx.externalWorkflows`, or `defineSchedule`).

```typescript
identity: {
  schema: z.object({ /* identity fields */ }),
  deriveIdempotencyKey: (identity) => string,
  deriveIdentity?: ({ args, metadata }) => identity,
}
```

| Field | Required | Role |
| --- | --- | --- |
| `schema` | yes | JSON object schema for the identity value passed to `.get(...)` and `deriveIdempotencyKey`. |
| `deriveIdempotencyKey` | yes | Maps decoded identity (`z.output<schema>`) to the persisted idempotency key string. |
| `deriveIdentity` | no | Builds decoded identity (`z.output<schema>`) from decoded `args` and `metadata` at start time. |

### Child-only workflows

When a workflow only runs as a parent-owned entry under `childWorkflows`, omit `identity`:

```typescript
const validateCart = defineWorkflow({
  name: "validate-cart",
  args: z.object({ items: z.array(z.string()) }),
  metadata: z.undefined(),
  result: z.object({ valid: z.boolean() }),
  async execute(ctx) {
    return { valid: ctx.args.items.length > 0 };
  },
});
```

Child-only workflows are accepted in `childWorkflows` maps and rejected at compile time by `createWorkflowClient`, `WorkflowEngine`, `externalWorkflows`, and `defineSchedule`. When a workflow that declares `identity` is invoked via `ctx.childWorkflows.<slot>`, its `identity` block is ignored because attached children are keyed by parent instance and call position.

## Starting workflows and idempotent attach

All workflow starts pass positional `(args, opts)` where `opts` includes `metadata` (pass `undefined` when the schema is `z.undefined()`) and optional `delay`, `deadline`, and `seed`.

### Derived identity (`deriveIdentity` present)

Pass `args` and `{ metadata }`. The engine computes `deriveIdentity({ args, metadata })`, validates the identity object, and derives the idempotency key:

```typescript
const { handle, created } = await client.workflows.processOrder.start(
  { orderId: "o-42" },
  { metadata: { tenantId: "acme" } },
);
```

### Explicit identity (`deriveIdentity` absent)

Pass `identity` inside `opts`:

```typescript
const nightlyAudit = defineWorkflow({
  name: "nightly-audit",
  args: z.undefined(),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ date: z.string() }),
    deriveIdempotencyKey: (id) => `audit:${id.date}`,
  },
  async execute() {},
});

const { handle, created } = await client.workflows.nightlyAudit.start(
  undefined,
  {
    metadata: undefined,
    identity: { date: "2026-06-29" },
  },
);
```

### Duplicate starts attach idempotently

If a live or retained archived workflow row already exists for the derived `idempotency_key`:

- `client.workflows.<def>.start(args, opts)` (and `s.workflows.<def>.start`) attaches to that existing row and returns `{ handle, created: false }`.
- `client.workflows.<def>.execute(args, opts)` attaches to the existing row and returns its terminal `WorkflowResult`.
- `ctx.externalWorkflows.<slot>.start(args, opts)` attaches to the existing row and records the caller-to-target lineage link.

An idempotency key becomes reusable once archive retention removes the previous row.

## Looking up instances

`.get(identity)` is synchronous and takes the decoded `identity.schema` output shape:

```typescript
const handle = client.workflows.processOrder.get({
  tenantId: "acme",
  orderId: "o-42",
});

const partner = ctx.externalWorkflows.partner.get({ token: "partner-1" });
```

Handles expose the derived string key on `handle.idempotencyKey`, and `find` / `count` predicates can filter on the `idempotencyKey` row column. A handle from `get(identity)` does no I/O, so it has no `id` (its type is `GroundedWorkflowHandleExternal`); read it with `fetchRow({ fields: { id: true } })`. Handles from `start` and `find` carry `id`.

## Reference

| Definition kind | `identity` on definition | `identity` in `start` `opts` | Top-level startable |
| --- | --- | --- | --- |
| Derived identity | `schema` + `deriveIdentity` + `deriveIdempotencyKey` | omitted | yes |
| Explicit identity | `schema` + `deriveIdempotencyKey` | required | yes |
| Child-only | omitted | — | no (`childWorkflows` only) |

### Header-locked fields

On `defineWorkflowHeader(...).extend({ ... })`, these fields are locked on the header: `name`, `args`, `metadata`, `result`, `errors`, `channels`, and `identity`.

### Related guides

- [External workflows](./external-workflows.md) — starting and messaging independent roots from a workflow body
- [Child workflows](./child-workflows.md) — parent-owned child invocations
- [Schedules & ticks](./schedules.md) — recurring scheduled starts using deterministic tick identities
