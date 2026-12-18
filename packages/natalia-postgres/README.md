# natalia-postgres

PostgreSQL and in-process PGlite storage drivers for [`natalia`](https://github.com/racinette/natalia).

## Installation

For PostgreSQL 14+ (direct connection or pooler in session mode):

```bash
pnpm add natalia natalia-postgres pg
```

For in-process PostgreSQL via PGlite (no `pg` dependency required):

```bash
pnpm add natalia natalia-postgres @electric-sql/pglite
```

## Entry points

| Subpath | Contents |
| --- | --- |
| `natalia-postgres` | `createPostgresDriver`, `NATALIA_TABLES`, `CommitOutcomeUnknownError`, `UnstorableValueError`. |
| `natalia-postgres/pglite` | `createPgliteDriver`, `NATALIA_TABLES`, `UnstorableValueError`, and PGlite interface types. |

## PostgreSQL usage

```typescript
import { WorkflowEngine } from "natalia";
import { createPostgresDriver } from "natalia-postgres";

const driver = createPostgresDriver({
  connection: process.env.DATABASE_URL!,
  schemaName: "workflows",
  retention: { workflows: 86_400 * 30, requests: 86_400 * 30, queues: 86_400 * 7, topics: 86_400 * 14, schedules: 86_400 * 90 },
  gc: { intervalSeconds: 3_600 }, // or null to invoke driver.runGarbageCollection() from a cron job
  operator: { max: 4, statement_timeout: 60_000 },
  liveness: { timeoutMs: 30_000 },
  lockTimeoutMs: 5_000,
});

const engine = new WorkflowEngine({ driver, workflows: { checkout } });
await engine.start(); // provisions schema & tables, then starts workers
```

- Uses a single persistent worker connection per driver for batched durable commits, `LISTEN`/`NOTIFY` wakeups, and session advisory lock liveness.
- Uses a separate lazy operator pool for `find` / `count` / `fetchRow` reads and `client.session(fn)` transactions.
- `client.adoptSession(pgClient)` participates in any existing `pg.Client` or `pg.PoolClient` transaction.
- Automatically creates hypertables and `policy_retention` jobs when the `timescaledb` extension is installed.

## PGlite usage

```typescript
import { PGlite } from "@electric-sql/pglite";
import { WorkflowEngine } from "natalia";
import { createPgliteDriver } from "natalia-postgres/pglite";

const db = new PGlite();
const driver = createPgliteDriver({ db, schemaName: "workflows" });
const engine = new WorkflowEngine({ driver, workflows: { checkout } });
await engine.start();
```

## Documentation

- [PostgreSQL storage architecture](https://github.com/racinette/natalia/blob/main/docs/implementation-details/storage-postgresql.md)
- [Topics & `xid8` watermarks](https://github.com/racinette/natalia/blob/main/docs/implementation-details/topics-postgresql.md)
- [Operator sessions](https://github.com/racinette/natalia/blob/main/docs/operator-sessions.md)

## Requirements

- Node.js `>= 22.12`
- PostgreSQL `>= 14` (for `createPostgresDriver`)

## License

ISC
