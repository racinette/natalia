# Schedules and Ticks

Natalia provides two distinct primitives for cron-driven work:

- **Detached schedules (`defineSchedule`, `client.schedules`, `ctx.schedules`)** — durable, parameterized cron definitions stored as independent schedule rows in PostgreSQL. Each tick starts (or idempotently attaches to) a top-level workflow instance with its own bounded history.
- **In-body tick loops (`ctx.ticks`)** — an async iterator inside a running workflow body for bounded periodic polling.

## Detached schedules (`defineSchedule`)

A schedule definition lives in code and binds deterministic cron and payload derivation functions to a target top-level workflow. Runtime schedule instances supply `params` and `metadata`.

```typescript
import { z } from "zod";
import { defineSchedule, defineWorkflow } from "natalia";

const billingRun = defineWorkflow({
  name: "billing-run",
  args: z.object({ accountId: z.string(), periodIso: z.string() }),
  metadata: z.object({ tier: z.enum(["standard", "enterprise"]) }),
  result: z.object({ invoiceId: z.string() }),
  identity: {
    schema: z.object({ accountId: z.string(), periodIso: z.string() }),
    deriveIdentity: ({ args }) => ({
      accountId: args.accountId,
      periodIso: args.periodIso,
    }),
    deriveIdempotencyKey: (id) => `billing:${id.accountId}:${id.periodIso}`,
  },
  retention: 86400 * 90,
  async execute(ctx) {
    return { invoiceId: `inv:${ctx.args.accountId}:${ctx.args.periodIso}` };
  },
});

export const accountBillingSchedule = defineSchedule({
  name: "account-billing",
  workflow: billingRun,
  params: z.object({ accountId: z.string(), hourUtc: z.number() }),
  metadata: z.object({ createdBy: z.string() }),
  identity: {
    schema: z.object({ accountId: z.string() }),
    deriveIdentity: ({ params }) => ({ accountId: params.accountId }),
    deriveIdempotencyKey: (id) => `acct-billing:${id.accountId}`,
  },
  expression: ({ params }) => `0 ${params.hourUtc} * * *`,
  timezone: "UTC",
  retention: 86400 * 365,
  start: ({ tick, params }) => ({
    args: {
      accountId: params.accountId,
      periodIso: tick.scheduledAt.toISOString(),
    },
    metadata: { tier: "enterprise" as const },
    deadline: 1800,
  }),
});
```

## Cron expressions

Expressions use standard cron syntax: five fields, `minute hour day-of-month month day-of-week`, or six with a leading `second` field. A five-field expression ticks on second 0 of each matching minute.

| Field | Values | Names |
|---|---|---|
| `second` (six fields only) | 0–59 | |
| `minute` | 0–59 | |
| `hour` | 0–23 | |
| `day-of-month` | 1–31 | |
| `month` | 1–12 | `JAN`–`DEC` |
| `day-of-week` | 0–7 (0 and 7 are Sunday) | `SUN`–`SAT` |

Each field takes `*`, a value, a range `a-b`, a step `*/n` or `a-b/n`, or a comma-separated list of these. When both `day-of-month` and `day-of-week` are restricted, a day matches if either does. Times are wall-clock times in the schedule's IANA `timezone`. Daylight-saving changes are handled as Vixie cron handles them:

- An expression with a fixed time of day (no `*` in its second, minute or hour field, such as `30 2 * * *`) fires a time the change skips once, at the first instant after the gap (03:00 when 02:00–03:00 is skipped), and a time the change repeats only on its first occurrence.
- Any other expression (such as `*/15 * * * *` or `0 */2 * * *`) follows the wall clock as it runs: it does not fire for the skipped stretch, and fires during both passes of a repeated one.

```text
0 9 * * MON-FRI      09:00:00 on weekdays
*/15 * * * *         every 15 minutes
30 */5 * * * *       second 30 of every fifth minute
*/10 * * * * *       every 10 seconds
```

`tick.scheduledAt` is always the **nominal cron slot timestamp** rather than the wall-clock time at which a worker claimed the schedule. Failover or delayed firing therefore derives the exact same target workflow identity and attaches idempotently without duplicating runs.

If the target workflow omits `deriveIdentity`, `start` must also return `identity` for that tick's workflow start.

## Managing schedules from the client

Register schedules either through a workflow's `schedules` map or directly on `createWorkflowClient` / `WorkflowEngineConfig`, then access `client.schedules.<definitionName>` (or `s.schedules.<definitionName>` inside a session):

```typescript
const { handle, created } = await client.schedules["account-billing"].create(
  { accountId: "acct-42", hourUtc: 6 },
  { metadata: { createdBy: "billing-api" } },
);

const row = await handle.fetchRow();
await handle.pause();
await handle.resume();
await handle.delete();

const active = await client.schedules["account-billing"].find(({ status }) =>
  eq(status, "active"),
);
```

Duplicate `create` calls with the same schedule `idempotency_key` attach to the existing live or retained schedule row and return `{ handle, created: false }`.

## Managing schedules from a workflow body

Declare `schedules` on `defineWorkflow` (or `header.extend` / `step.compensation`) to buffer schedule lifecycle commands atomically with the workflow's batch commit:

```typescript
const onboardAccount = defineWorkflow({
  name: "onboard-account",
  args: z.object({ accountId: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ accountId: z.string() }),
    deriveIdentity: ({ args }) => ({ accountId: args.accountId }),
    deriveIdempotencyKey: (id) => `onboard:${id.accountId}`,
  },
  schedules: { billing: accountBillingSchedule },
  async execute(ctx) {
    const sched = ctx.schedules.billing.create(
      { accountId: ctx.args.accountId, hourUtc: 6 },
      { metadata: { createdBy: "onboarding" } },
    );
    ctx.logger.info("scheduled billing", { key: sched.idempotencyKey });
  },
});
```

Schedules created via `ctx.schedules.<slot>.create(...)` are detached resources that outlive the creating workflow. Use `ctx.schedules.<slot>.get(identity)` to buffer `.pause()`, `.resume()`, or `.delete()` commands on an existing schedule.

## Bounded in-body loops (`ctx.ticks`)

Inside a root workflow `execute` body, `ctx.ticks(expression, options?)` yields `ScheduleTick` values aligned to a cron expression:

```typescript
let checks = 0;
for await (const tick of ctx.ticks("*/5 * * * *", { timezone: "UTC" })) {
  const status = await ctx.steps.checkExport({ asOf: tick.scheduledAt.toISOString() });
  if (status.ready || ++checks >= 12) {
    break;
  }
}
```

Each awaited tick records a step in the workflow's replay log. Use `ctx.ticks` for bounded polling windows inside one workflow run, and use `defineSchedule` (or `ctx.externalWorkflows.<slot>.start`) for open-ended recurring work so each run starts with a fresh event log.

## Reference

### `ScheduleTick` fields

| Field | Type | Meaning |
| --- | --- | --- |
| `scheduledAt` | `Date` | Nominal cron slot timestamp for this tick. |
| `nextScheduledAt` | `Date` | Nominal cron slot timestamp for the following tick. |
| `secondsUntilNext` | `number` | Seconds between `scheduledAt` and `nextScheduledAt`. |
| `index` | `number` | Zero-based tick counter within the schedule or `ctx.ticks` iterator. |

### Schedule statuses and operator outcomes

| Status | Meaning |
| --- | --- |
| `active` | Eligible to fire on `nextTickAt`. |
| `paused` | Durable cursor preserved; ticks are not dispatched while paused. |
| `deleted` | Terminal; moved to archive storage and retained per `retention`. |

| Command | Outcomes |
| --- | --- |
| `pause()` | `{ status: "paused" }`, `{ status: "already_terminal", current: "deleted" }`, `{ status: "not_found" }` |
| `resume()` | `{ status: "active" }`, `{ status: "already_terminal", current: "deleted" }`, `{ status: "not_found" }` |
| `delete()` | `{ status: "deleted" }`, `{ status: "already_terminal", current: "deleted" }`, `{ status: "not_found" }` |
