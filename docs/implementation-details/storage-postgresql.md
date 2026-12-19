# PostgreSQL & TimescaleDB Storage Architecture

Physical table layout, foreign-key invariants, write paths, HOT-update discipline, fencing, and retention mechanics for Natalia on PostgreSQL (with optional TimescaleDB acceleration).

---

## Design Principles

1. **Fixed static schema (23 tables total):** Every primitive shares a fixed, definition-independent set of tables (`NATALIA_TABLES`) scoped by `definition_name` / `queue_name` / `topic_name`. Adding workflows, requests, queues, topics, or schedules requires zero schema migrations or dynamic DDL.
2. **Active working set (`_live`) separated from terminal history (`_archive`):** Running entities live in compact `_live` tables sized to active concurrency rather than historical volume. On terminal settlement, rows and their replay logs move atomically into append-only `_archive` tables.
3. **Real foreign keys on `_live`, zero foreign keys on `_archive`:** `_live` tables enforce referential integrity with PostgreSQL foreign keys (and `ON DELETE CASCADE` on inbox / live channel tables so orphan inbox rows cannot exist). `_archive` tables and `topic_records` carry no foreign keys so they can run as partitioned tables or TimescaleDB hypertables with `drop_chunks` retention.
4. **Unified execution tables:** Root workflows (`kind = 'workflow'`), attached child workflows (`kind = 'child'`), and step compensation blocks (`kind = 'step_compensation'`) all live in `workflows_live` / `workflows_archive`, tied to their root via `root_id`. Requests (`kind = 'request'`) and request compensations (`kind = 'compensation'`) similarly share `requests_live` / `requests_archive`, `request_attempts_*`, and `request_inbox`. External workflow lineage is recorded directly on the caller's existing `"outbound_command"` (`start_external`) event rather than in separate link tables.
5. **HOT updates on mutable control rows:** `_live` tables use lowered `fillfactor` and avoid secondary indexes on frequently mutated columns so state commits and cursor advances execute as Postgres Heap-Only Tuple (HOT) updates.
6. **Composite primary keys on `_live` child tables, constraint-free `_archive` tables:** Live child tables (`workflow_events_live`, `workflow_halts_live`, `request_attempts_live`, `queue_attempts`) enforce composite primary keys (`(workflow_id, seq)`, `(workflow_id, id)`, `(request_id, attempt_number)`, `(message_id, attempt_number)`), while `_archive` tables carry no unique constraints so they can run as TimescaleDB hypertables partitioned on `finished_at`. Single-writer safety on workflow runs is fenced by `lease_epoch` on the `workflows_live` control row.
7. **Deterministic `"C"` collation:** Every `TEXT` column across all 23 tables is declared `TEXT COLLATE "C"`, and compiled search string range/sort queries apply `COLLATE "C"` explicitly (including JSONB `#>> '{}'` text extractions). This guarantees code-unit string ordering independent of database locale (`en_US.utf8`, ICU, `C.UTF-8`) and keeps B-tree indexes immune to OS glibc collation upgrades.

---

## Table Topology

| Subsystem | Live tables (working set) | Archive / log tables (append-only) |
| --- | --- | --- |
| **Workers** | `natalia_workers` | — |
| **Workflows** | `workflows_live`, `workflow_events_live`, `workflow_halts_live`, `workflow_channels_live`, `workflow_inbox` | `workflows_archive`, `workflow_events_archive`, `workflow_halts_archive` |
| **Requests** | `requests_live`, `request_attempts_live`, `request_inbox` | `requests_archive`, `request_attempts_archive` |
| **Queues** | `queue_messages`, `queue_attempts` | — (processed messages delete on ack; dead letters live in `queue_messages` under `dead_lettered_at IS NOT NULL`) |
| **Topics** | `topic_consumers` (`fillfactor = 50`), `topic_meta`, `topic_attempts`, `topic_inbox` | `topic_records` (append-only record log) |
| **Schedules** | `schedules_live` | `schedules_archive` |

Provisioning runs in one transaction under an advisory lock on the schema name (`natalia:ddl:<schema>`), so engines starting together on an empty database create the schema and static tables one at a time. Client-only processes provision the same fixed schema via `ensureClientSchema(driver)`.

### Foreign keys on `_live` tables

- `workflows_live.root_id` and `workflows_live.parent_id` reference `workflows_live(id)`.
- `workflow_events_live.workflow_id` and `workflow_halts_live.workflow_id` reference `workflows_live(id)`.
- `workflow_channels_live.root_id` and `workflow_inbox.workflow_id` reference `workflows_live(id) ON DELETE CASCADE`. (Parent-to-child channel sends inside `ctx.scope` may be written before the child row is inserted, so `workflow_channels_live` anchors its FK to `root_id` while routing by `target_id`.)
- `request_attempts_live.request_id` references `requests_live(id)`, and `request_inbox.request_id` references `requests_live(id) ON DELETE CASCADE`.
- `topic_attempts.(topic_name, consumer_name)` and `topic_inbox.(topic_name, consumer_name)` reference `topic_consumers(topic_name, name) ON DELETE CASCADE`.
- `queue_attempts.message_id` references `queue_messages(id) ON DELETE CASCADE`, so message ack, `deadLetter.purge()`, and dead-letter GC each remove attempt history automatically in a single `DELETE`.

Concurrent wakes and channel sends (`workflow-wake.ts`, `primitives.ts`, `request-settlement.ts`) insert into `workflow_inbox` / `workflow_channels_live` using `INSERT ... SELECT ... FROM workflows_live ... FOR KEY SHARE`. `FOR KEY SHARE` does not conflict with `FOR NO KEY UPDATE` (normal workflow commits), preserves HOT updates, and safely yields zero rows instead of raising `23503` if a concurrent archive deletes the workflow row.

---

## Workflow Live Control Row & Zombie-Worker Fencing

```sql
CREATE TABLE workflows_live (
  id                   TEXT PRIMARY KEY,
  kind                 TEXT NOT NULL,          -- 'workflow' | 'child' | 'step_compensation'
  definition_name      TEXT NOT NULL,
  root_id              TEXT NOT NULL REFERENCES workflows_live(id),
  root_definition_name TEXT NOT NULL,
  parent_id            TEXT REFERENCES workflows_live(id),
  child_slot           TEXT,
  idempotency_key      TEXT,
  status               TEXT NOT NULL,          -- 'pending' | 'running' | 'halted'
  sigterm_requested    BOOLEAN NOT NULL DEFAULT FALSE,
  lease_owner          TEXT,
  lease_epoch          BIGINT NOT NULL DEFAULT 0,
  wake_at              TIMESTAMPTZ,
  last_seq             INT NOT NULL DEFAULT 0,
  seed                 TEXT,
  args                 JSONB,
  metadata             JSONB,
  info                 JSONB,
  result               JSONB,
  result_defined       BOOLEAN NOT NULL DEFAULT FALSE,
  error                JSONB,
  termination_reason   TEXT,
  attributes           JSONB NOT NULL DEFAULT '{}'::jsonb,
  events               JSONB NOT NULL DEFAULT '{}'::jsonb,
  patches              JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at           TIMESTAMPTZ,
  completed_at         TIMESTAMPTZ,
  failed_at            TIMESTAMPTZ,
  terminated_at        TIMESTAMPTZ,
  halted_at            TIMESTAMPTZ,
  skipped_at           TIMESTAMPTZ,
  scheduled_at         TIMESTAMPTZ,
  deadline_at          TIMESTAMPTZ
) WITH (fillfactor = 70);
```

### Append-only replay event log

```sql
CREATE TABLE workflow_events_live (
  workflow_id  TEXT NOT NULL REFERENCES workflows_live(id),
  seq          INT NOT NULL,
  kind         TEXT NOT NULL,     -- 'step_attempt_started' | 'step_settled' | 'outbound_command' | 'stream_written' | ...
  slot         TEXT,
  payload      JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workflow_id, seq)
);

-- Partial index for external workflow lineage queries (`caller.externalWorkflows.<slot>`):
CREATE INDEX workflow_events_live_ext_link_idx
  ON workflow_events_live (workflow_id, slot)
  WHERE kind = 'outbound_command' AND (payload->>'cmdKind') = 'start_external';
```

### Batch commit & lease-epoch fencing

A single worker owns an active workflow run at a time. When claiming a batch of runnable workflows, the engine skips reading `workflow_events_live` for rows with `last_seq = 0` and loads all non-empty replay histories for the batch in a single `WHERE workflow_id = ANY($ids)` query.

To prevent a stalled worker that was reaped (see [Worker registration](#worker-registration)) from appending duplicate `seq` entries after a new worker has taken over, every batch commit fences on `lease_epoch` in a single data-modifying CTE statement:

```sql
WITH updated AS (
  UPDATE workflows_live
  SET last_seq = $new_seq,
      lease_owner = $lease_owner,
      wake_at = $wake_at,
      attributes = $attributes,
      events = $events,
      patches = $patches
  WHERE id = $workflow_id
    AND kind = 'workflow'
    AND lease_epoch = $expected_epoch
    AND lease_owner IS NOT NULL
  RETURNING id
),
appended AS (
  INSERT INTO workflow_events_live (workflow_id, created_at, seq, kind, slot, payload)
  SELECT updated.id, NOW(), (e->>'seq')::int, e->>'kind', e->>'slot', e->'payload'
  FROM updated, jsonb_array_elements($new_events::jsonb) AS e
),
resolved AS (
  UPDATE workflow_halts_live
  SET status = 'resolved', updated_at = NOW()
  WHERE workflow_id IN (SELECT id FROM updated)
    AND status = 'pending'
    AND after_seq < $new_seq
)
SELECT id -- plus pg_notify on the watch channel when watch-relevant events are appended
FROM updated;
```

Because `UPDATE workflows_live` acquires the row lock and validates `lease_epoch`, two transactions can never concurrently append events for the same `workflow_id`; when `updated` is empty, `appended` and `resolved` write nothing and any outbound commands in the batch are skipped. When a batch includes `start_external` outbound commands, the commit locks and fences `workflows_live` first, executes the outbound starts to obtain each `targetWorkflowId`, stamps `targetWorkflowId` onto the `"outbound_command"` events, and inserts them into `workflow_events_live`. `PRIMARY KEY (workflow_id, seq)` on `workflow_events_live` serves replay scans and acts as a database-level guardrail, while `workflow_events_archive` omits unique constraints for TimescaleDB hypertable compatibility.

Queue messages, requests, and request compensations are fenced the same way on `attempt_count` instead of `lease_epoch`. A claim that takes over a row whose worker was reaped first ends the attempt still running on it with `status = 'interrupted'` and `interruption = 'worker_lost'`. If the claiming worker's retry limits are already used up, the same transaction exhausts the row instead of starting an attempt: it marks a queue message dead-lettered (`dead_lettered_at = NOW()`, `dead_letter_reason = 'max_attempts'`), or moves a request or compensation to `manual` with an `escalation` of source `retry_limit`.

### The driver's connection

A driver does all of its own work over one connection, which it opens and keeps: reads and writes, the workers' session advisory locks, `LISTEN`, and a heartbeat. Because a worker's lock and its writes share the connection, a worker whose connection is gone can write nothing more under its registration.

- **Group commit.** Operations waiting for the connection run together in one transaction (up to 64 per batch), and each result is released once the transaction commits. An operation that fails rolls the transaction back: the others run again without it in the next batch, and it runs again in a transaction of its own, failing only if it fails there too. One that hits a deadlock or `lock_timeout` (5 s) is queued again behind the others and temporarily shrinks the group-commit batch limit (recovering back to 64 on clean commits) to break multi-key deadlock cycles across connections. Advisory locks, `LISTEN` and the heartbeat run outside transactions, one at a time, and concurrent `listen()` callers on the same channel all await the server `LISTEN` before returning.
- **Liveness.** The connection sets `idle_session_timeout`, `idle_in_transaction_session_timeout`, `client_connection_check_interval` and `tcp_user_timeout` from the liveness timeout (30 s by default), so the server ends it when it goes quiet. It sends `SELECT 1` when it has been quiet for a third of the timeout. The driver ends the connection itself, losing its workers, once five sixths of the timeout pass after a statement was sent without a reply: before the server can end the session and other engines take its work over.
- **A lost connection.** A batch whose connection is lost before `COMMIT` is sent committed nothing and runs again on a new connection. Before `COMMIT`, the batch reads `pg_current_xact_id_if_assigned()`; if the connection is lost during `COMMIT`, the driver asks `pg_xact_status` on the new connection, keeps the batch's results if it committed and runs it again if it aborted. A batch still in progress after 10 s, or one the driver cannot ask about, fails with `CommitOutcomeUnknownError` rather than run twice.
- **The operator pool.** Operator reads (`find`, `count`, `fetchRow`, wait snapshots) run on a separate `pg` pool, opened on first use with `default_transaction_read_only=on` and a `statement_timeout` of 60 s unless configured otherwise, so a slow read holds up nothing the driver runs. An unbound client call is no session: its reads run on this pool, and its writes (starts, signals, operator actions) are committed with the driver's other work on its connection. `driver.session(fn)` runs the caller's code, so it runs in a `BEGIN READ WRITE` transaction on a connection of that pool.
- **Prepared statements.** Both the driver's connection and the operator read pool maintain a bounded two-hit cache (256 named statements per scope) of single-statement queries and DML, plus a named statement for `pg_current_xact_id_if_assigned()`. A SQL string is assigned a server-side name on its second execution so hot paths skip repeated parse and planning overhead while one-off filters and DDL do not occupy statement slots. The driver's cache resets whenever the connection reconnects; `driver.session(fn)` and adopted raw connections stay uncached.

### Worker registration

What a worker claims stays its own for as long as the worker is registered; nothing expires and nothing is renewed. `natalia_workers` (`id`, `lock_key`, `registered_at`) holds one row per registered worker, one per schema:

- **Registering.** A worker takes a key from `natalia_workers_lock_key_seq` and the session advisory lock `(namespace, lock_key)` on the driver's connection, where the namespace is a hash of the schema name (lock keys are per schema, advisory locks per database), and only then inserts its row, so a registration whose lock is free always belongs to a worker that is gone. A key whose lock is still held (the sequence wraps) is skipped.
- **Holding.** A row is held while `lease_owner` names a registered worker. Claims, deadline sweeps, due times and inbox checks test liveness through an `InitPlan` array of `natalia_workers` backed by a schema-local `VOLATILE` SQL helper `natalia_worker_alive(TEXT)`. Avoiding a `NOT EXISTS` anti-join prevents PostgreSQL's `EvalPlanQual` recheck from re-evaluating against a `NULL` join rowmark under concurrent `FOR UPDATE SKIP LOCKED` claims or `DELETE` expirations, and the `VOLATILE` fallback reads `natalia_workers` under a fresh `READ COMMITTED` snapshot so workers registered after the outer statement began are still seen without calling the function on `NULL` or already-known live owners.
- **Reaping.** On each pass over its work, an engine and each queue and request worker (at most once per fallback interval) deletes the registrations whose lock nobody holds in `pg_locks`, and sends `pg_notify` on the schema's worker channel. Every driver listening on the schema then calls all its subscribers with an empty payload, so they look again at the work the lost workers held.
- **Leaving.** A worker that shuts down deletes its row, announces it on the worker channel and releases its lock. If the driver's connection is lost, the worker is told it is lost, stops its runs, registers anew, and reaps its old registration before claiming again.

Each attempt row records `status` (`running`, `succeeded`, `failed`, `interrupted`, `cancelled`), `started_at` and `ended_at`; the error columns (`error_code`, `error_message`, `error_type`, `error_details`) are set on a failed attempt, `interruption` on an interrupted one, and `cancel_reason` on a cancelled request attempt. Rows are kept for every attempt, successful ones included, and move to the archive with the row they belong to. An attempt still running when its request is cancelled, resolved, escalated or skipped is ended as `cancelled` in the same transaction.

---

## HOT Update Discipline

Postgres executes an `UPDATE` as a **Heap-Only Tuple (HOT)** update — bypassing all index writes and allowing single-page opportunistic pruning without vacuum — only when:

1. **No indexed column is modified** by the `UPDATE`, and
2. Free space exists on the same 8 KB heap page.

To preserve HOT updates on `_live` tables:
- Keep `_live` (and `queue_messages`) secondary indexes restricted to immutable columns on the hot path: primary/idempotency keys (`id`, `definition_name`, `idempotency_key`), default-order columns (`created_at`, `priority`), immutable parent/owner keys (`root_id`, `parent_id`, `workflow_id`, `queue_name`, `topic_name`), and partial expiry/dead-letter indexes (`deadline_at WHERE deadline_at IS NOT NULL`, `expires_at WHERE dead_lettered_at IS NULL AND expires_at IS NOT NULL`, `dead_lettered_at DESC WHERE dead_lettered_at IS NOT NULL`). Because active rows avoid secondary indexes on frequently mutated columns (`status`, `last_seq`, `lease_owner`, `lease_epoch`, `wake_at`, `eligible_at`, `next_tick_at`, `attributes`, `events`, `patches`), batch commits and lease transitions stay eligible for HOT updates.
- Configure `fillfactor = 70` on `_live` tables (`fillfactor = 50` on `topic_consumers` and `topic_meta`, where `(last_xid, last_id)` / `(purged_xid, purged_id)` update frequently and have no secondary indexes).

---

## Live-to-Archive Finalization

Keeping live events in `workflow_events_live` until the workflow settles ensures long-running workflows (e.g. waiting weeks on a human request) never lose early replay events to archive chunk expiration.

Because every root workflow, attached child workflow, and step compensation block in an execution tree shares the root's `root_id`, finalization needs **no recursive CTE**: deleting `WHERE root_id = $root_id` from `workflows_live` collects the entire execution tree in one flat statement. PostgreSQL evaluates `NO ACTION` foreign keys at end-of-statement, so deleting `workflows_live`, `workflow_events_live`, `workflow_halts_live`, `workflow_channels_live`, and `workflow_inbox` together in a single CTE statement is atomic and FK-safe:

```sql
WITH fenced AS (
  SELECT id FROM workflows_live
  WHERE id = $root_id AND kind = 'workflow'
    AND lease_epoch = $expected_epoch AND lease_owner IS NOT NULL
  FOR UPDATE
),
deleted_tree AS (
  DELETE FROM workflows_live
  WHERE root_id IN (SELECT id FROM fenced)
  RETURNING *
),
archived_tree AS (
  INSERT INTO workflows_archive (finished_at, id, kind, definition_name, root_id, ...)
  SELECT $finished_at, id, kind, definition_name, root_id, ...
  FROM deleted_tree
  RETURNING id, kind
),
moved_events AS (
  DELETE FROM workflow_events_live
  WHERE workflow_id IN (SELECT id FROM deleted_tree)
  RETURNING *
),
archived_events AS (
  INSERT INTO workflow_events_archive (finished_at, workflow_id, seq, kind, slot, payload, created_at)
  SELECT $finished_at, workflow_id, seq, kind, slot, payload, created_at FROM moved_events
  UNION ALL
  SELECT $finished_at, $root_id, (e->>'seq')::int, e->>'kind', e->>'slot', e->'payload', NOW()
  FROM fenced, jsonb_array_elements($final_events::jsonb) AS e
)
-- plus CTEs moving workflow_halts_live -> workflow_halts_archive, clearing workflow_channels_live & workflow_inbox
SELECT id, pg_notify($settlement_channel, $settlement_key)
FROM archived_tree WHERE kind = 'workflow';
```

When a workflow is terminated (which cancels all live owned requests in one query across `requests_live`) or has outbound commands, those operations execute inside the same transaction after fencing the root row.

---

## Cross-Table Idempotency & Introspection

### Duplicate `start`, `create`, and request `upsert`

A single `UNIQUE` index cannot span `_live` and `_archive`, and TimescaleDB hypertables disallow unique indexes that omit the partitioning timestamp (`finished_at`). Instead of maintaining separate key tables that must be swept and vacuumed, `workflows_live` (`WHEN (NEW.kind = 'workflow')`), `requests_live`, and `schedules_live` enforce cross-table uniqueness with `BEFORE INSERT` triggers (`workflows_live_idempotency_trg`, `requests_live_idempotency_trg`, and `schedules_live_idempotency_trg`):

1. **Isolation check:** Rejects any transaction not running under `READ COMMITTED` (or `READ UNCOMMITTED`) with `ERRCODE = '0A000'`, preventing frozen-snapshot write skew in `REPEATABLE READ` / `SERIALIZABLE` adopted sessions.
2. **Serialization:** Acquires `pg_advisory_xact_lock(hashtextextended(<length-prefixed schema, kind, key>, 0))` in PostgreSQL's 1-arg `bigint` lock space (disjoint from the 2-arg worker and topic advisory locks).
3. **Single-snapshot check:** Queries `_live` and `_archive` in a fresh `READ COMMITTED` snapshot inside the trigger; because archival moves rows atomically, a live→archive transition is always visible in one table or the other. When a matching row already exists, the trigger returns `NULL` to suppress the insert cleanly (without aborting adopted sessions or group-commit batches).

On the common path (brand-new insert or already-committed duplicate), starting a workflow, upserting a request / request compensation, or creating a schedule completes in one group-committable CTE statement. When a concurrent insert or archival commits while the trigger waited on the advisory lock (invisible in the outer CTE's pre-wait snapshot), a single fallback lookup reads the winner under a fresh `READ COMMITTED` snapshot. Because no separate key table exists, purging an archived row — including an $O(1)$ TimescaleDB chunk drop — immediately frees its idempotency key.

### Operator queries (`find`, `count`, `fetchRow`, wait snapshots)

Each workflow, request, and schedule exposes a `UNION ALL` read surface over `_live` and `_archive`, filtered by `definition_name` / `kind` (queue dead letters read `queue_messages WHERE dead_lettered_at IS NOT NULL` directly):
- Predicates filtering purely active statuses (`status IN ('pending', 'running', 'halted')`) touch only `_live`.
- Predicates filtering purely terminal statuses (`status IN ('completed', 'failed', 'terminated')`) touch only `_archive`.
- Unfiltered queries read `_live UNION ALL _archive`.
- Append-only `_archive` tables carry default-order indexes (`(kind, definition_name, created_at DESC, id ASC)` on workflows; `(kind, definition_name, priority DESC, created_at ASC, id ASC)` on requests; `(definition_name, created_at DESC, id ASC)` on schedules) plus status-prefixed composites, paired with matching immutable sort indexes on `_live`.
- Workflow wait snapshots (`fetchWorkflowWaitSnapshot`) query `workflows_live` and `workflows_archive` in a single CTE statement that short-circuits `workflows_archive` with `WHERE NOT EXISTS (SELECT 1 FROM live_row)`.

---

## Retention Execution: TimescaleDB vs. Plain PostgreSQL

Retention and garbage collection are owned entirely by `natalia-postgres` (core `WorkflowEngine` and `StorageBackend` have no retention policy or GC loop). `createPostgresDriver` / `createPgliteDriver` accept `retention?: PostgresRetentionConfig` — either a scalar number of seconds / `null` (which applies to workflow, request, topic, topic-attempt, and schedule history while keeping `deadLetters: null`), or a per-category object `{ workflows?, requests?, deadLetters?, topics?, topicAttempts?, schedules? }` (`topicAttempts` inherits `topics` when omitted). Omitting `retention` retains everything indefinitely.

Background sweeping is configured via `gc?: PostgresGcConfig` (`{ intervalSeconds?, batchSize?, onError? }`): `createPostgresDriver` defaults `intervalSeconds` to `3600` (1 hour) when any finite retention is set on a real clock, and `null` otherwise (or on `createPgliteDriver`). Pass `gc: { intervalSeconds: null }` to disable background sweeps and invoke `await driver.runGarbageCollection(batchSize?)` manually (e.g. from a standalone cron job without spinning up a `WorkflowEngine`).

### Mode A: TimescaleDB available

- Convert `_archive` tables (partitioned on `finished_at`) and `topic_records` (partitioned on `created_at`) into hypertables via `create_hypertable(...)`.
- When a category's retention is a positive number of seconds, register `add_retention_policy('<table_name>', drop_after => make_interval(secs => $retention))` on its archive tables so expired history is reclaimed in $O(1)$ via `drop_chunks` without table bloat or vacuum write amplification. `topic_records` gets no chunk-drop policy: its records are always removed by the sweeper, which maintains per-topic purge watermarks in `topic_meta`.

### Mode B: Standard PostgreSQL fallback

- Index `(finished_at)` on `_archive` tables (and `(created_at)` on `topic_records`).
- The background sweeper periodically deletes expired batches (`DELETE FROM <table> WHERE ctid IN (SELECT ctid FROM <table> WHERE finished_at < NOW() - make_interval(secs => $retention) LIMIT $batchSize)`), purges expired dead letters in `queue_messages` (cascading to `queue_attempts`) when `retention.deadLetters` is configured, and purges expired `topic_records` (advancing per-topic watermarks in `topic_meta`) along with settled `topic_attempts` no longer referenced as a consumer's current attempt.
- Because `workflow_inbox`, `request_inbox`, `topic_inbox`, and `workflow_channels_live` all enforce `ON DELETE CASCADE` foreign keys, no orphaned inbox sweep is needed.

---

## Workflow Inbox

A root workflow's row is written only by the engine that holds its lease. Anything else that has to reach the workflow goes through `workflow_inbox` (`seq`, `workflow_id`, `kind`, `payload`):

- **Wakes.** A channel message, a settled request or any other change a workflow may be waiting on inserts a `wake` entry in the transaction that makes the change (locking `workflows_live` `FOR KEY SHARE` so a concurrent archive safely drops the wake). The claim query treats a workflow with an inbox entry as due, so a parked workflow is claimed at once; the workflow's own row is never written.
- **Signals.** `sigterm`, `sigkill` and a compensation skip lock the workflow's row with `FOR UPDATE`, waiting for a transaction that has it, and read under the lock whether a registered engine holds it. If none does, they apply the change directly. Otherwise they insert an entry (`sigterm`, `sigkill`, or `comp_skip` with the block, step name and result as payload) and notify the engine channel with `inbox:<definition>:<workflowId>`. Deciding under the lock means an owner letting go of the row cannot miss the entry: either it commits first and the signaller sees the row free, or it waits for the signaller and then finds the entry.

The owner applies its inbox in three places, always while it holds the workflow: when the `inbox:` notification arrives (`applyWorkflowInbox`, which then interrupts the run, its unwind or the skipped compensation); in `haltWorkflow` before it lets go of the row, since a halted workflow is claimed by nobody (a skip of the block it would halt on, or a `sigterm`, turns the halt into a requeue); and in the claim, which takes the inboxes of the workflows it claims and applies them before returning them. An engine that receives an `inbox:` notification for a workflow it has not registered yet keeps its id and applies the inbox once the run is registered, so a signal that lands between a claim's snapshot and its commit is not missed.

The passes an engine makes over all of a definition's workflows leave held ones alone too. The deadline sweep archives as `deadline_exceeded` only workflows nobody holds; an engine running one ends it itself when its deadline passes. The requeue of halted workflows at engine start runs in one transaction and skips children and compensation blocks whose root another engine holds.

## Request Inbox

A claimed request, or a running request compensation, is written only by the worker that holds it. An outsider's action on one goes through `request_inbox` (`seq`, `request_id`, `kind`, `payload`), the same way as the workflow inbox:

- **Outsiders.** A cancel (from the workflow that owns the request, including bulk cancels across all live owned requests in a single query on `requests_live` when a workflow ends), an operator's resolve, skip or escalation to manual locks the row with `FOR UPDATE` and reads whether a registered worker holds it. If it is, the action is inserted as an entry (`cancel`, `resolve`, `skip` or `escalate`, the action itself as payload; nothing is inserted while an entry of the same kind waits) and the handler is told to abort on the request's abort channel; the call returns `signalled`. If it is not, the outsider ends the attempt a lost holder left running as `worker_lost`, applies whatever the holder left in the inbox, and then its own action.
- **The holder.** Completing or ending an attempt locks the row on that attempt and then takes the inbox; if anything was left, it is applied in arrival order instead of the worker's own outcome. A worker whose handler was aborted by something other than its own timeout or shutdown applies the inbox (`applyRequestInbox`, `applyRequestCompInbox`) and keeps the claim while nothing is there yet, as after a request's deadline, until its workflow's cancel arrives.
- **Lost holders.** The claim first applies the inboxes of rows no registered worker holds, ending the abandoned attempt as `worker_lost`.

A cancel, resolve or skip settles the row, so later entries have nothing to act on; an escalation moves it to `manual` and the entries after it still apply. Applying an entry sends the settlement notification, so the unbound client and the workflow that left it try again and see how the row ended.

## Topic Consumer Inbox

A topic consumer is written only by the worker holding its session advisory lock `(topicLockNamespace(schema), lock_id)`, where `lock_id` is assigned by an identity column on `topic_consumers` and the per-schema namespace lies in `[2^29, 2^30)` (disjoint from worker registrations in `[2^30, 2^31)`). An operator's `skip` or `delete` locks the consumer's row in `topic_consumers` and then reads `pg_locks` for that lock; if nobody holds it, it takes the lock for its own transaction with `pg_try_advisory_xact_lock`, so no worker can start holding it before the change commits. (The lock table is read first because on a single shared connection, as with PGlite, taking a lock the session already holds succeeds.) A consumer nobody holds is changed at once, after anything left in its inbox. A held one gets an entry in `topic_inbox` (`seq`, `topic_name`, `consumer_name`, `kind`; nothing is added while one of the same kind waits) and `inbox:<consumer>` on the topic channel; the call returns `signalled`.

The holder applies its inbox when acquiring leadership and whenever the driver delivers an `inbox` or `skipped` event for it, announcing `skipped:<consumer>` or `deleted:<consumer>`. An unbound client waits with `settleTopicConsumerInbox`, which reports whether anything still waits and applies it itself once nobody holds the lock any more, so a skip left for a worker that died is applied when its connection lets go of the lock.

## Notifications, Reconciliation, and Due Times

A driver listens on its connection (`event-hub.ts`) with one PostgreSQL `LISTEN` per channel, multiplexing target-scoped subscriptions in memory and decoding `NOTIFY` payloads into typed domain events (`EngineWakeupEvent`, `TopicEvent`) at the driver boundary. A write that makes work available sends `pg_notify` in its transaction, so the notification is delivered when the write commits. If the connection is lost (a network fault, a server restart, `pg_terminate_backend`) while channels are listened on, the driver reconnects with a backoff from 100 ms to 5 s, issues `LISTEN` for every channel again, and reconciles internally — querying `workflow_inbox`, `request_inbox`, `topic_inbox`, and `topic_consumers` to synthesize any missed `inbox`, `deleted`, `skipped`, or request-abort events and waking targeted watchers without exposing reconnects to core.

While at least one subscriber is active (and `reconcileIntervalMs` is enabled, default `10_000` ms), the driver runs one background reconciliation loop that reaps crashed peer worker registrations and runs the same internal event synthesis pass. This bounds recovery time for missed notifications, silent session-lock drops from crashed peers or standby topic consumers, and out-of-band SQL writes.

Work that becomes due by time alone is found with `nextDueAt`: the earliest future time, over a definition's live rows, at which a row becomes claimable or expires, using the claim's own conditions, paired with the same statement's `now()` so workers sleep for an exact relative duration independent of host clock skew. Rows a registered worker holds are left out; when a worker is reaped, the worker channel announces what it held:

| Definition | Due times read |
| --- | --- |
| Workflow | `wake_at`, `deadline_at`, of `pending` and `running` root rows in `workflows_live` |
| Queue | `eligible_at`, `expires_at` of live rows (`dead_lettered_at IS NULL`) in `queue_messages` |
| Request | `eligible_at` of `pending` rows (`kind = 'request'` / `'compensation'`) in `requests_live` |
| Schedule | `next_tick_at` of `active` rows in `schedules_live` |

The session advisory lock that keeps a topic consumer single-instance ends with its connection. A clean release sends `pg_notify` on the topic's channel so a standby takes over at once; a holder that dies releases it unannounced, and standbys find out on the driver's next reconciliation tick.

## Clock Synchronization

When `createPostgresDriver` is constructed without an explicit `clock` override, the backend provides a monotonic-anchored remote clock (`SyncedClock`) synchronized to PostgreSQL:

- **Initialization.** `clock.ready()` samples `SELECT clock_timestamp() AS now` over the transport connection and anchors an offset against `performance.now()` using Cristian's midpoint estimator (`remoteTime - (t0 + t1) / 2`), selecting the lowest-RTT calibration probe. Reading `clock.now()` or `clock.date()` before initialization completes throws instead of falling back to the host wall clock; engines and worker loops await `clock.ready()` on startup.
- **Ongoing calibration.** The transport refreshes the offset on reconnect, on its idle liveness heartbeat, and periodically under sustained load, filtering isolated high-RTT spikes while snapping to confirmed large clock steps. Local elapsed durations (handler timeouts, eviction windows, batch intervals, heartbeats) use `clock.monotonicNow()` so clock re-syncs never distort them.
- **SQL-anchored boundaries.** Relative start delays/deadlines, retry backoffs, schedule creation/resumption, and `nextDueAt` evaluate against PostgreSQL `now()` directly in SQL, so even stateless operator sessions (`adoptSession`) need no driver-side clock sync.

## Virtual Time (tests)

A driver created with a virtual `clock` wraps its SQL transport so that storage keeps the clock's time:

- **`now()` substitution.** Every time the driver writes or compares is `now()` in its SQL, never `current_timestamp` or `clock_timestamp()`, and every insert sets its timestamp columns rather than leaving them to their `DEFAULT now()`. The wrapper replaces `now()` in each statement with the clock's time as a `timestamptz` literal, fixed for the length of a transaction as PostgreSQL's `now()` is, and rejects a statement that reads another database clock.
- **Wakes.** Under a virtual clock background reconciliation is disabled. After a statement that writes, or a transaction, the wrapper reads the earliest future value among the columns that hold a due time (`wake_at`, `scheduled_at`, `deadline_at`, `eligible_at`, `expires_at`, `next_tick_at`) across the schema's live tables, and sets a clock timer for it before returning the result. When the timer fires it sends `pg_notify` on each engine, queue, request, compensation, schedule and topic channel that is being listened on, then looks for the next due time.

## U+0000 (NUL) Character Handling

PostgreSQL cannot store `U+0000` (NUL) in either `TEXT` or `JSONB` columns. `natalia-postgres` enforces this at its SQL encoding boundary:

- User-supplied `JSONB` payloads and `TEXT` parameters containing `U+0000` are rejected with `UnstorableValueError` (exported from `natalia-postgres`).
- Fault and failure records (halt errors, step/queue/request/topic attempt errors, escalations, and workflow error envelopes) replace `U+0000` with `U+FFFD` before persistence so recording an arbitrary thrown error never fails.
