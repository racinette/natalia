# Natalia documentation

## Packages

| Package | Contents |
| --- | --- |
| `natalia` | Definitions, engine, client, `natalia/search` predicates, `natalia/testing`, and the `natalia/driver` storage protocol for driver authors. |
| `natalia-postgres` | PostgreSQL storage: `createPostgresDriver` for a `pg` pool, and `createPgliteDriver` from `natalia-postgres/pglite` for in-process PGlite. |

```bash
pnpm add natalia natalia-postgres pg
```

```typescript
import { Pool } from "pg";
import { WorkflowEngine } from "natalia";
import { createPostgresDriver } from "natalia-postgres";

const driver = createPostgresDriver({ pool: new Pool({ connectionString }) });
const engine = new WorkflowEngine({ driver, workflows: { checkout } });
await engine.start(); // provisions the tables, then runs workflows and handlers
```

Storage is provisioned explicitly: `engine.start()` creates the schema and tables its definitions need, and a process that only uses a client calls `ensureClientSchema(workflows, driver, options)` instead. Using storage that was never provisioned throws `SchemaNotProvisionedError`.

`natalia-postgres` needs PostgreSQL 14 or later, reached directly or through a pooler in session mode. A driver does its work over one connection of its pool, which it keeps: it commits the work of all its engines' runs and handlers together, listens for notifications on it, and holds on it the session advisory lock by which other engines know an engine is alive. `liveness.timeoutMs` (default 30 seconds) bounds how long that connection may go without a sign of life before the server ends it and other engines take over the engine's work; the driver sends a heartbeat when it has been quiet for a third of it, and an engine that stops getting replies stops its runs before the server ends its session. Operator sessions (`client.session`) use connections of their own from the pool.

```typescript
const driver = createPostgresDriver({ pool, liveness: { timeoutMs: 30_000 } });
```

## Start here

- [Workflow identity](./primitives/workflow-identity.md) — identity block, child-only workflows, start options, and `.get` lookup
- [Explicit contracts](./explicit-contracts.md) — required `args` / `metadata` / `result` schemas, positional `(args, opts)` starts, and `compensation.result`
- [Workflow contract authoring](./header-interface-implementation.md) — header → interface → implementation layering
- [Error model](./error-model.md) — declared failures, execution halts, and handler vocabularies
- [Retries and limits](./retries.md) — time limits first, optional attempt caps, and how interrupted attempts count
- [How engines find work](./finding-work.md) — notifications and due timers instead of polling, and the fallback wake
- [Operator sessions](./operator-sessions.md) — one-shot `client.*` calls, transactional `client.session(fn)` / `adoptSession(raw)`, and watch IO
- [Search and introspection](./search-and-introspection.md) — `QueryableNamespace` (`get`, `find`, `count`), `fetchRow` / `fields` projection, and `natalia/search` predicates
- [Testing workflows](./testing.md) — `natalia/testing`: mocked unit harness with a virtual clock, compensation and schedule tests, and the in-memory driver

## Primitives

| Topic | Guide |
| --- | --- |
| Workflow identity | [workflow-identity.md](./primitives/workflow-identity.md) |
| Determinism, clocks, RNG & logging | [determinism.md](./primitives/determinism.md) |
| Schedules & ticks | [schedules.md](./primitives/schedules.md) |
| Steps | [steps.md](./primitives/steps.md) |
| Requests | [requests.md](./primitives/requests.md) |
| Child workflows | [child-workflows.md](./primitives/child-workflows.md) |
| External workflows | [external-workflows.md](./primitives/external-workflows.md) |
| Scopes & `ctx.select` | [scopes.md](./primitives/scopes.md) |
| Channels | [channels.md](./primitives/channels.md) |
| Streams | [streams.md](./primitives/streams.md) |
| Attributes | [attributes.md](./primitives/attributes.md) |
| Events | [events.md](./primitives/events.md) |
| Topics | [topics.md](./primitives/topics.md) |
| Queues | [queues.md](./primitives/queues.md) |
| Patches | [patches.md](./primitives/patches.md) |

## Implementation details

| Topic | Document |
| --- | --- |
| PostgreSQL storage (`_live` / `_archive`) | [storage-postgresql.md](./implementation-details/storage-postgresql.md) |
| Topics (PostgreSQL & `xid8` watermarks) | [topics-postgresql.md](./implementation-details/topics-postgresql.md) |
| API review decisions ledger | [api-decisions.md](./implementation-details/api-decisions.md) |

## Related

- [Resolving requests asynchronously](./resolving-requests-asynchronously.md)
