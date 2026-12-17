# Search and introspection

Every operator-facing collection in Natalia — top-level workflows, child workflows, external workflow lineage, step and request compensations, requests, queue dead letters, topic consumers, schedules, halts, and handler attempt logs — exposes the same `QueryableNamespace` contract (`get`, `find`, `count`) backed by row-scoped predicates from `natalia/search`.

## Querying with `find`, `count`, and `fields` prefetch

`find` takes an optional predicate callback `(row) => Predicate | true` and an options bag (`fields`, `sort`, `limit`). Predicates and `sort` paths match the raw JSON stored in the database (`z.input<S>` for JSONB-backed columns such as `args`, `metadata`, `result`, `payload`, `response`, `message`, `record`, and `params`, and `Date` for SQL timestamp columns like `createdAt`). When `fields` is provided, each returned handle includes a projected `handle.row` snapshot whose JSONB fields are decoded through their schemas (`z.output<S>`):

```ts
import { and, contains, eq, gte, in_, some } from "natalia/search";

const problemOrders = await client.workflows.fulfillOrder.find(
  (w) =>
    and(
      in_(w.status, ["failed", "halted"]),
      eq(w.metadata.region, "eu-west"),
      contains(w.metadata.tags, "express"),
      gte(w.createdAt, new Date("2026-01-01T00:00:00Z")),
      some(w.args.lineItems, (item) => gte(item.quantity, 10)),
    ),
  {
    fields: { status: true, args: true, error: true, createdAt: true },
    sort: [{ path: "createdAt", direction: "desc" }],
    limit: 50,
  },
);

for (const handle of problemOrders) {
  // `handle.row` has type Pick<WorkflowRow<...>, "status" | "args" | "error" | "createdAt">
  if (handle.row.status === "halted") {
    await handle.sigterm();
  }
}

const totalProblemOrders = await client.workflows.fulfillOrder.count((w) =>
  in_(w.status, ["failed", "halted"]),
);
```

Omit the predicate (or pass `whereTrue`) to query the entire scoped namespace:

```ts
import { whereTrue } from "natalia/search";

const latestTen = await client.workflows.fulfillOrder.find({
  fields: { status: true, createdAt: true },
  sort: [{ path: "createdAt", direction: "desc" }],
  limit: 10,
});

const totalAll = await client.workflows.fulfillOrder.count(whereTrue);
```

## Grounding by identity with `get` and fresh reads with `fetchRow`

`.get(id)` constructs a handle synchronously without performing I/O. Read row columns on demand with `fetchRow()` (full row) or `fetchRow({ fields })` (projected columns):

```ts
const orderHandle = client.workflows.fulfillOrder.get({
  tenantId: "acme",
  orderId: "ord_1042",
});

// Projected snapshot; returns `undefined` when no row exists
const summary = await orderHandle.fetchRow({
  fields: { status: true, result: true },
});

// Full WorkflowRow snapshot; always performs a fresh database read
const fullRow = await orderHandle.fetchRow();
```

`fetchRow` always reads fresh database state — it never reads from or mutates an earlier prefetched `handle.row`.

## Navigating nested operator namespaces

Handles expose scoped `QueryableNamespace` collections for child entities owned by that instance:

```ts
import { eq } from "natalia/search";

const order = client.workflows.fulfillOrder.get({
  tenantId: "acme",
  orderId: "ord_1042",
});

// Halts recorded on this workflow instance
const openHalts = await order.halts.find(
  (h) => eq(h.status, "pending"),
  { fields: { status: true, afterStepId: true, errorType: true, errorMessage: true } },
);
void openHalts;

// Attached child workflows spawned under slot `packShipment`
const childRuns = await order.childWorkflows.packShipment.find({
  fields: { status: true, result: true },
});

// External workflows started by this workflow under slot `notifyBilling`
const billingLineage = await order.externalWorkflows.notifyBilling.find(
  (w) => eq(w.status, "running"),
);

// Compensations scoped to this workflow (also available globally on `client.compensations.*`)
const stepUndos = await order.compensations.steps.reserveInventory.find(
  (c) => eq(c.status, "halted"),
  { fields: { status: true, args: true, haltedAt: true } },
);

for (const undoHandle of stepUndos) {
  const undoHalts = await undoHandle.halts.find({
    fields: { status: true, errorMessage: true },
  });
  void undoHalts;
}
```

Handler-backed handles (`RequestHandleExternal`, `RequestCompensationUniqueHandleExternal`, `DeadLetterHandleExternal`, `TopicConsumerHandleExternal`) expose `.attempts` using the same `QueryableNamespace` contract:

```ts
import { eq } from "natalia/search";

const deadLetters = await client.queues.sendInvoiceEmail.deadLetters.find(
  (dl) => eq(dl.reason, "max_attempts"),
  { fields: { payload: true, attemptCount: true } },
);

for (const dl of deadLetters) {
  const failedAttempts = await dl.attempts.find(
    (a) => eq(a.status, "failed"),
    {
      fields: { attemptNumber: true, error: true },
      sort: [{ path: "attemptNumber", direction: "desc" }],
    },
  );
  void failedAttempts;
}
```

Inside step compensation `ctx.info.attempts` and request compensation `ctx.forward.attempts`, `.get` and `.find` return plain attempt row snapshots directly (`Promise<StepAttempt | undefined>` and `Promise<readonly StepAttempt[]>` for steps) rather than operator handles because historical forward attempts are immutable observations. Attempt rows are described in [What an attempt records](./retries.md#what-an-attempt-records).

## Predicate DSL (`natalia/search`)

The `WhereScope<TRow>` passed to predicate callbacks mirrors the row's nested object structure (`args`, `metadata`, `payload`, `result`, `error`, and scalar columns). Leaf fields produce `FieldRef<T>` values and array fields produce `ArrayRef<TElement>` values:

```ts
import {
  and,
  contains,
  eq,
  every,
  gt,
  gte,
  in_,
  isMissing,
  isNull,
  isNullish,
  lt,
  lte,
  ne,
  not,
  notIn,
  or,
  some,
} from "natalia/search";

const matching = await client.requests.approveRefund.find((r) =>
  and(
    not(in_(r.status, ["resolved", "cancelled"])),
    or(gt(r.priority, 10), eq(r.payload.expedited, true)),
    notIn(r.payload.currency, ["JPY"]),
    gte(r.payload.amountCents, 5_000),
    lt(r.createdAt, new Date("2026-06-01T00:00:00Z")),
    lte(r.payload.retryBudget, 3),
    isNull(r.claimedAt),
    isMissing(r.payload.notes),
    isNullish(r.payload.reviewerOverride),
    contains(r.payload.flags, "high-value"),
    every(r.payload.items, (item) => ne(item.sku, "")),
    some(r.payload.approvals, (approval) => eq(approval.role, "finance")),
  ),
);
```

## Reference

### Combinators and operators (`natalia/search`)

| Export | Target | Type constraint & behavior |
| --- | --- | --- |
| `and(...predicates)` | `Predicate[]` | Logical conjunction of predicates. |
| `or(...predicates)` | `Predicate[]` | Logical disjunction of predicates. |
| `not(predicate)` | `Predicate` | Logical negation of a predicate. |
| `whereTrue` | `WhereScope<TRow>` | Unconditional match (`WHERE TRUE`) within the namespace scope. |
| `eq(field, value)` / `ne(field, value)` | `FieldRef<T>` | Exact equality / inequality against `T` (including union members, booleans, `null`, `undefined`). |
| `in_(field, values)` / `notIn(field, values)` | `FieldRef<T>` | Set membership / exclusion against `readonly T[]`. |
| `gt` / `gte` / `lt` / `lte` | `FieldRef<T>` | Range comparison on homogeneous comparable scalars (`string`, `number`, `bigint`, `Date`, including nullable/optional leaves). Heterogeneous unions (such as `string \| number`) and booleans are rejected at compile time. |
| `isNull(field)` | `ValueRef<T>` | Matches `null`; requires `null` in `T`. Accepts object columns as well as scalar fields (`isNull(w.result)`). |
| `isMissing(field)` | `ValueRef<T>` | Matches `undefined` (omitted JSON property); requires `undefined` in `T`. |
| `isNullish(field)` | `ValueRef<T>` | Matches `null` or `undefined`; requires both `null` and `undefined` in `T`. |
| `contains(arrayField, value)` | `ArrayRef<E>` | Array contains element `value: E`. |
| `some(arrayField, (item) => pred)` | `ArrayRef<E>` | At least one array element satisfies `pred` (supports nested objects and nested arrays). |
| `every(arrayField, (item) => pred)` | `ArrayRef<E>` | Every array element satisfies `pred`. |
| `asc(field)` / `desc(field)` | `FieldRef<T>` | A `SortKey` for the `sort` option's function form; `T` must be sortable as in the path rules below. |

### `sort` path rules

`sort` takes either entries by path, `[{ path: "createdAt", direction: "desc" }]`, or a function of the row's where scope that returns `asc` / `desc` entries, `(w) => [desc(w.createdAt), asc(w.args.amount)]`. Branded ids such as `WorkflowId` are scalar fields: `eq(w.id, id)` compares ids, and `sort` accepts `"id"`.

| Field shape | Allowed in `sort` (`{ path, direction }`)? |
| --- | --- |
| Top-level or nested dotted scalar (`string`, `number`, `bigint`, `Date`, nullable/optional) | Yes (for example `"createdAt"`, `"metadata.priority"`, `"payload.amountCents"`). |
| Boolean, array, object container, heterogeneous union (`string \| number`), or path traversing through array elements | No — rejected at compile time by `ComparablePath<TRow>`. |

Field refs address every key as one segment, including a key that contains a dot (`w.args["unit.price"]`). In a `path` string, keys are joined with `.`, and a `.` or `\` inside a key is escaped with `\` (`"args.unit\\.price"` in a JavaScript string literal); `asc(field)` and `desc(field)` produce the escaped form.

### Queryable namespaces across Natalia

| Namespace path | Grounding key for `.get(key)` | Row type (`fetchRow` / `fields`) |
| --- | --- | --- |
| `client.workflows.<slot>` | Decoded workflow identity (`z.output<IdentitySchema>`) | `WorkflowRow<TArgs, TResult, TMetadata>` |
| `wfHandle.childWorkflows.<slot>` | `AttachedChildWorkflowId<W>` | `WorkflowRow<TArgs, TResult, TMetadata>` |
| `compHandle.childWorkflows.<slot>` | `AttachedChildWorkflowId<W>` | `WorkflowRow<TArgs, TResult, TMetadata>` |
| `wfHandle.externalWorkflows.<slot>` | Decoded target workflow identity | `WorkflowRow<TArgs, TResult, TMetadata>` |
| `client.compensations.steps.<stepName>` / `wfHandle.compensations.steps.<stepName>` | `CompensationId<TStep>` | `CompensationBlockRow<TStep, TArgs, TCompResult>` |
| `client.compensations.requests.<reqName>` / `wfHandle.compensations.requests.<reqName>` | `RequestCompensationInstanceId` | `RequestCompensationRow<TPayload, TCompResult>` |
| `client.requests.<reqName>` | `RequestId<TRequestName>` | `RequestRow<TRequestName, TPayload, TResponse>` |
| `client.queues.<queueName>.deadLetters` | `DeadLetterId<TQueueName>` | `DeadLetterRow<TQueueName, TMessage>` |
| `client.topics.<topicName>.consumers` | Consumer `name: string` | `TopicConsumerRow<TTopicName>` |
| `client.schedules.<scheduleName>` | Decoded schedule identity (`z.output<IdentitySchema>`) | `ScheduleRow<TScheduleName, TParams, TMetadata>` |
| `wfHandle.halts` / `compHandle.halts` | Halt number (`number`) | `HaltRecord` |
| `reqHandle.attempts` / `reqCompHandle.attempts` | Attempt number (`number`) | `RequestHandlerAttempt<TErrors>` |
| `deadLetterHandle.attempts` | Attempt number (`number`) | `QueueHandlerAttempt<TErrors>` |
| `topicConsumerHandle.attempts` | Attempt id (`number`) | `TopicConsumerAttempt` |
