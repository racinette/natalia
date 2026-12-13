# External Workflows

An **external workflow** is an independent top-level workflow instance with its own [workflow identity](./workflow-identity.md) and lifecycle. Declare target headers or definitions under `externalWorkflows` on `defineWorkflow`, `.implement({ externalWorkflows })`, or `defineStep.compensation`, and interact with them through `ctx.externalWorkflows.<slot>`:

- **`.get(identity)`** — reference an existing top-level instance by its decoded identity object.
- **`.start(args, opts)`** — durably start a new top-level instance (or idempotently attach if a live or retained instance already exists for that derived `idempotency_key`).

Both operations are synchronous and buffered (committed with the workflow's next batch) and return a send-only `ExternalWorkflowHandle` exposing `idempotencyKey` and `channels.<name>.send(...)`.

```typescript
// Reference an existing root instance and message its channel
const partner = ctx.externalWorkflows.partner.get({ token: "partner-1" });
partner.channels.notify.send({ orderId: ctx.args.orderId });

// Start (or attach to) an independent root workflow
const reconcile = ctx.externalWorkflows.reconcile.start(
  { window: "2026-06-29" },
  { metadata: undefined, delay: 300, deadline: 3600 },
);
reconcile.channels.kickoff.send({ source: ctx.workflowId });
```

Because external workflows are independent roots, target definitions in `externalWorkflows` must declare an `identity` block — child-only workflows without `identity` are rejected at compile time.

## Start options and identity

`ctx.externalWorkflows.<slot>.start(args, opts)` shares the exact `(args, opts)` contract of `client.workflows.<def>.start(args, opts)`:

- When the target declares `deriveIdentity`, pass `{ metadata, delay?, deadline?, seed? }`.
- When the target omits `deriveIdentity`, also pass `identity` matching `identity.schema`.
- Numeric `deadline` is an execution window measured from eligibility (after `delay` elapses); a `Date` deadline is an absolute timestamp.

An external workflow started via `.start(...)` outlives the caller and is unaffected if the caller completes, fails, or terminates.

## Operator lineage introspection

Every `ctx.externalWorkflows.<slot>.start(...)` call records a durable lineage link from the caller workflow to the target root instance (including when `.start(...)` idempotently attaches to an already-created instance). Operators can query all external workflows started by a specific caller instance through `callerHandle.externalWorkflows.<slot>`:

```typescript
const coordinator = client.workflows.coordinator.get({ id: "coord-1" });

const startedReconciles = await coordinator.externalWorkflows.reconcile.find(
  ({ status }) => eq(status, "running"),
  { fields: { id: true, idempotencyKey: true, status: true } },
);

for (const target of startedReconciles) {
  // Full WorkflowHandleExternal: wait, sigterm, sigkill, streams, events, attributes
  await target.sigterm();
}
```

`callerHandle.externalWorkflows.<slot>` is a full `QueryableNamespace` (`find`, `count`, `get(identity)`): `find` returns `WorkflowHandleExternal<TargetW>`, and `get(identity)` returns `GroundedWorkflowHandleExternal<TargetW>`, which has no `id`. Lookups via `ctx.externalWorkflows.<slot>.get(identity)` inside a body send messages without creating lineage rows.
