# Natalia

Type-safe durable workflow engine for TypeScript and Node.js.

Natalia executes long-running business workflows as ordinary `async` functions with deterministic replay, saga compensations, structured concurrency, transactional operator sessions, and built-in durable messaging primitives—backed by PostgreSQL (with optional TimescaleDB support) or in-process PGlite.

## Features

- **Zod v4 bidirectional codecs:** `natalia` uses Zod v4 schemas (`zod` / `zod/mini`) with bidirectional `encode`/`decode`, so workflows, steps, handlers, and callers work with decoded domain values (`Date`, `bigint`, `Map`, `Set`, custom types) while enforcing JSON-serializable wire representations.
- **Deterministic durable execution:** Steps, sleeps, cron ticks (`ctx.ticks`), channels, child workflows, and external requests persist their outcomes and replay cleanly across restarts, crashes, and passivation.
- **Saga compensations:** Compensable steps and compensable requests unwind automatically in strict LIFO order across parent workflows and attached child sagas, with manual intervention and operator `skip` support.
- **Structured concurrency:** `ctx.scope`, `ctx.select`, `ctx.all`, and `ctx.first` cancel unconsumed branches cleanly on scope exit and unwind their committed work.
- **Built-in durable primitives:** Requests (sync or async human/external resolution), priority queues with dead-lettering, ordered topics with active-standby consumers and `xid8` visibility watermarks, cron schedules, streams, attributes, events, and versioned patches.
- **Transactional operator sessions:** `client.session(fn)` and `client.adoptSession(pgClient)` let you start workflows, send channel messages, or settle requests atomically inside your application's own database transaction.
- **Fast deterministic testing:** `natalia/testing` ships a mocked unit test harness with a virtual clock, compensation and schedule test helpers, and an in-memory driver.

## Packages

| Package | Description |
| --- | --- |
| [`natalia`](./packages/natalia) | Core engine, definition helpers, client, `natalia/search`, `natalia/testing`, and `natalia/driver`. |
| [`natalia-postgres`](./packages/natalia-postgres) | PostgreSQL 14+ (`pg`) and in-process PGlite (`natalia-postgres/pglite`) storage drivers. |

## Quick start

```bash
pnpm add natalia natalia-postgres pg zod
```

```typescript
import { z } from "zod";
import { WorkflowEngine, defineStep, defineWorkflow } from "natalia";
import { createPostgresDriver } from "natalia-postgres";

const chargeCard = defineStep({
  name: "charge-card",
  args: z.object({ orderId: z.string(), cents: z.number() }),
  result: z.object({ receiptId: z.string() }),
  async execute({ args }) {
    return { receiptId: `rcpt_${args.orderId}_${args.cents}` };
  },
  compensation: {
    result: z.object({ refunded: z.boolean() }),
    async undo({ args, info }) {
      // Called in LIFO order if the workflow later fails or receives sigterm.
      return { refunded: info.status === "completed" && args.cents > 0 };
    },
  },
});

const checkout = defineWorkflow({
  name: "checkout",
  args: z.object({ orderId: z.string(), cents: z.number() }),
  metadata: z.undefined(),
  result: z.object({ receiptId: z.string() }),
  identity: {
    schema: z.object({ orderId: z.string() }),
    deriveIdentity: ({ args }) => ({ orderId: args.orderId }),
    deriveIdempotencyKey: ({ orderId }) => `checkout:${orderId}`,
  },
  steps: { chargeCard },
  async execute(ctx) {
    return ctx.steps.chargeCard({
      orderId: ctx.args.orderId,
      cents: ctx.args.cents,
    });
  },
});

const driver = createPostgresDriver({
  connection: process.env.DATABASE_URL!,
});
const engine = new WorkflowEngine({
  driver,
  workflows: { checkout },
});

await engine.start(); // provisions tables, then starts workers

const outcome = await engine.workflows.checkout.execute(
  { orderId: "ord-1", cents: 2500 },
  { metadata: undefined },
);

await engine.shutdown();
await driver.close();
```

### Unit testing without a database

```typescript
import { createTestHarness } from "natalia/testing";

const harness = createTestHarness(checkout, {
  steps: {
    chargeCard: ({ args }) => ({ receiptId: `mock_${args.orderId}` }),
  },
});

const outcome = await harness.execute(
  { orderId: "ord-1", cents: 2500 },
  { metadata: undefined },
);
```

### In-process PostgreSQL with PGlite

```typescript
import { PGlite } from "@electric-sql/pglite";
import { createPgliteDriver } from "natalia-postgres/pglite";

const db = new PGlite();
const driver = createPgliteDriver({ db });
```

## Documentation

See [`docs/README.md`](./docs/README.md) for the complete reference and primitive guides:

- [Workflow identity](./docs/primitives/workflow-identity.md) & [Explicit contracts](./docs/explicit-contracts.md)
- [Steps](./docs/primitives/steps.md), [Requests](./docs/primitives/requests.md), [Child workflows](./docs/primitives/child-workflows.md), & [Scopes / `ctx.select`](./docs/primitives/scopes.md)
- [Channels](./docs/primitives/channels.md), [Queues](./docs/primitives/queues.md), [Topics](./docs/primitives/topics.md), & [Schedules & ticks](./docs/primitives/schedules.md)
- [Error model](./docs/error-model.md) & [Retries and limits](./docs/retries.md)
- [Operator sessions](./docs/operator-sessions.md) & [Search and introspection](./docs/search-and-introspection.md)
- [Testing workflows](./docs/testing.md)
- [PostgreSQL storage architecture](./docs/implementation-details/storage-postgresql.md) & [PostgreSQL topics](./docs/implementation-details/topics-postgresql.md)

## Requirements

- **Node.js:** `>= 22.12`
- **PostgreSQL:** `>= 14` (direct connection or pooler in session mode; TimescaleDB is detected automatically when installed)

## Development

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm lint
pnpm espalier:check && pnpm espalier:lint && pnpm espalier:test
pnpm test          # core unit/memory-conformance + PGlite tests
pnpm smoke:pack    # pack tarballs and verify ESM, CJS, and strict TS consumers
```

To run the real PostgreSQL integration, conformance, concurrency-race, and chaos-recovery suites:

```bash
NATALIA_TEST_PG_URL=postgres://postgres:test@127.0.0.1:5432/postgres pnpm test:pg
```

## License

ISC
