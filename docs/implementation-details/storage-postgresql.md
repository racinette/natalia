# PostgreSQL & TimescaleDB Storage Architecture

Physical table layout, write paths, HOT-update discipline, fencing, and retention mechanics for Natalia on PostgreSQL (with optional TimescaleDB acceleration).

---

## Design Principles

1. **Per-definition table isolation (except steps):** Every top-level workflow, queue, request, topic, and schedule definition owns its own table family. Steps and replay operations are internal to a workflow run and stay grouped per *workflow* definition so replaying an instance reads one sequential log.
2. **Active working set (`_live`) separated from terminal history (`_archive`):** Running entities live in compact `_live` tables sized to active concurrency rather than historical volume. On terminal settlement, rows and their replay logs move atomically into append-only `_archive` tables.
3. **No foreign keys:** Eliminating cross-table FK checks removes trigger lock contention on `_live` writes and permits `_archive` and `topic_<name>` tables to run as partitioned tables or TimescaleDB hypertables.
4. **HOT updates on mutable control rows:** `_live` tables use lowered `fillfactor` and avoid secondary indexes on frequently mutated columns so state heartbeats and cursor advances execute as Postgres Heap-Only Tuple (HOT) updates.
5. **Append-only workflow event log without `UNIQUE` constraints:** Replay history (`wf_<name>_events_*`) never updates rows in place and carries no unique index; single-writer safety is enforced by fencing `lease_epoch` on the workflow's `_live` control row.

---

## Table Topology

| Entity | Live tables (working set) | Archive / log tables (append-only) |
| --- | --- | --- |
| **Workflow (`<wf>`)** | `wf_<wf>_live`, `wf_<wf>_events_live`, `wf_<wf>_children_live`, `wf_<wf>_links_live`, `wf_<wf>_comp_live`, `wf_<wf>_halts_live`, `wf_<wf>_channels_live`, `wf_<wf>_inbox`, `wf_<wf>_keys` | `wf_<wf>_archive`, `wf_<wf>_events_archive`, `wf_<wf>_children_archive`, `wf_<wf>_links_archive`, `wf_<wf>_comp_archive`, `wf_<wf>_halts_archive` |
| **Queue (`<q>`)** | `queue_<q>_live` (active/delayed), `queue_<q>_dead_letters`, `queue_<q>_attempts_live` | `queue_<q>_archive` (`processed`), `queue_<q>_attempts_archive` |
| **Request (`<req>`)** | `req_<req>_live` (`pending` / `manual`), `req_<req>_attempts_live`, `req_<req>_comp_live`, `req_<req>_inbox` | `req_<req>_archive` (`resolved` / `cancelled`), `req_<req>_attempts_archive`, `req_<req>_comp_archive` |
| **Topic (`<topic>`)** | `topic_<topic>_consumers` (`fillfactor = 50`), `topic_<topic>_attempts`, `topic_<topic>_inbox` | `topic_<topic>` (append-only record log) |
| **Schedule (`<sched>`)** | `sched_<sched>_live` (`active` / `paused`), `sched_<sched>_keys` | `sched_<sched>_archive` (`deleted`) |

### Table names

Each definition's tables are named after the definition: the name is lower-cased and every run of characters other than letters and digits becomes `_`. A workflow named `ship-order` uses `wf_ship_order_live`, `wf_ship_order_archive`, and so on.

Provisioning runs in one transaction under an advisory lock on the schema name, so engines that start together on an empty database create the schema and tables one at a time.

The driver checks names when it provisions the schema and throws `InvalidTableNameError` when:

- two definitions of the same kind map to the same table name (for example `ship-order` and `ship_order`), or
- a table name would exceed PostgreSQL's 63-byte identifier limit.

Give such a definition its own table name through the driver's `tableNames` option. The value replaces the name part and must be lower-case letters, digits, and `_`, starting with a letter:

```typescript
const driver = createPostgresDriver({
  connection,
  tableNames: {
    workflows: { ship_order: "ship_order_v2" }, // -> wf_ship_order_v2_live, ...
    queues: { "customer-notification-delivery-retries-eu-west": "notify_retries_eu" },
  },
});
```

`tableNames` accepts `workflows`, `requests`, `queues`, `topics`, and `schedules`, each keyed by definition name.

### Why step entries group by workflow definition

- **Single-scan replay:** Replaying a workflow instance reads `SELECT * FROM wf_<wf>_events_live WHERE workflow_id = $1 ORDER BY seq ASC`. Splitting by step definition would scatter one workflow's history across $N$ step tables and require an $N$-way `UNION` on every wake.
- **No cross-workflow step queries:** The client exposes per-definition namespaces for workflows, queues, requests, topics, and schedules, never `client.steps.<name>`.
- **Aligned retention:** Step history shares the lifetime of its workflow instance. Partitioning `wf_<wf>_events_archive` by the workflow's `finished_at` timestamp drops workflow rows and their event logs together without orphans.

---

## Workflow Live Control Row & Zombie-Worker Fencing

```sql
CREATE TABLE wf_order_live (
  id                TEXT PRIMARY KEY,
  idempotency_key   TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL,          -- 'pending' | 'running' | 'halted'
  sigterm_requested BOOLEAN NOT NULL DEFAULT FALSE,
  lease_owner       TEXT,
  lease_epoch       BIGINT NOT NULL DEFAULT 0,
  wake_at           TIMESTAMPTZ,
  last_seq          INT NOT NULL DEFAULT 0,
  seed              TEXT,
  args              JSONB,
  metadata          JSONB,
  attributes        JSONB NOT NULL DEFAULT '{}'::jsonb,
  events            JSONB NOT NULL DEFAULT '{}'::jsonb,
  patches           JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at        TIMESTAMPTZ,
  scheduled_at      TIMESTAMPTZ,
  deadline_at       TIMESTAMPTZ
) WITH (fillfactor = 70);
```

### Append-only replay event log (no `UNIQUE` index)

```sql
CREATE TABLE wf_order_events_live (
  workflow_id  TEXT NOT NULL,
  seq          INT NOT NULL,
  kind         TEXT NOT NULL,     -- 'step_attempt_started' | 'step_settled' | 'stream_written' | 'event_set' | 'patch_recorded' | ...
  slot         TEXT,
  payload      JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Non-unique read index for replay sequential scans:
CREATE INDEX ON wf_order_events_live (workflow_id, seq);
```

### Batch commit & lease-epoch fencing

A single worker owns an active workflow run at a time. When claiming a batch of runnable workflows, the engine skips reading `wf_<wf>_events_live` for rows with `last_seq = 0` and loads all non-empty replay histories for the batch in a single `WHERE workflow_id = ANY($ids)` query.

To prevent a stalled worker that was reaped (see [Worker registration](#worker-registration)) from appending duplicate `seq` entries after a new worker has taken over, every batch commit fences on `lease_epoch` in a single data-modifying CTE statement:

```sql
WITH updated AS (
  UPDATE wf_order_live
  SET last_seq = $new_seq,
      lease_owner = $lease_owner,
      wake_at = $wake_at,
      attributes = $attributes,
      events = $events,
      patches = $patches
  WHERE id = $workflow_id
    AND lease_epoch = $expected_epoch
    AND lease_owner IS NOT NULL
  RETURNING id
),
appended AS (
  INSERT INTO wf_order_events_live (workflow_id, created_at, seq, kind, slot, payload)
  SELECT updated.id, NOW(), (e->>'seq')::int, e->>'kind', e->>'slot', e->'payload'
  FROM updated, jsonb_array_elements($new_events::jsonb) AS e
),
resolved AS (
  UPDATE wf_order_halts_live
  SET status = 'resolved', updated_at = NOW()
  WHERE workflow_id IN (SELECT id FROM updated)
    AND comp_id IS NULL
    AND status = 'pending'
    AND (after_step_id IS NULL OR after_step_id < $new_seq)
)
SELECT id -- plus pg_notify on the watch channel when watch-relevant events are appended
FROM updated;
```

Because `UPDATE wf_order_live` acquires the row lock and validates `lease_epoch`, two transactions can never concurrently append events for the same `workflow_id`; when `updated` is empty, `appended` and `resolved` write nothing and any outbound commands in the batch are skipped. No `UNIQUE (workflow_id, seq)` constraint is needed on either `_events_live` or `_events_archive`.

Queue messages, requests and request compensations are fenced the same way on `attempt_count` instead of `lease_epoch`. A claim that takes over a row whose worker was reaped first ends the attempt still running on it with `status = 'interrupted'` and `interruption = 'worker_lost'`. If the claiming worker's retry limits are already used up, the same transaction exhausts the row instead of starting an attempt: it moves a message to the dead letters, or a request or compensation to `manual` with an `escalation` of source `retry_limit`.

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

Each attempt row records `status` (`running`, `succeeded`, `failed`, `interrupted`, `cancelled`), `started_at` and `ended_at`; the error columns (`code`, `message`, `error_type`, `details`) are set on a failed attempt, `interruption` on an interrupted one, and `cancel_reason` on a cancelled one. Rows are kept for every attempt, successful ones included, and move to the archive with the row they belong to. An attempt still running when its request is cancelled, resolved, escalated or skipped is ended as `cancelled` in the same transaction.

---

## HOT Update Discipline

Postgres executes an `UPDATE` as a **Heap-Only Tuple (HOT)** update — bypassing all index writes and allowing single-page opportunistic pruning without vacuum — only when:

1. **No indexed column is modified** by the `UPDATE`, and
2. Free space exists on the same 8 KB heap page.

To preserve HOT updates on `_live` tables:
- Keep `_live` secondary indexes restricted to immutable columns: primary/idempotency keys (`id`, `idempotency_key`), default-order columns (`created_at`, `priority`), immutable parent/owner keys (`workflow_id`, `comp_id`), and partial expiry indexes (`deadline_at WHERE deadline_at IS NOT NULL`, `expires_at WHERE expires_at IS NOT NULL`). Because `_live` holds only active instances and avoids secondary indexes on mutable columns (`status`, `last_seq`, `lease_owner`, `lease_epoch`, `wake_at`, `eligible_at`, `next_tick_at`, `attributes`, `events`, `patches`), batch commits and lease transitions stay eligible for HOT updates.
- Configure `fillfactor = 70` on `_live` tables (`fillfactor = 50` on `topic_<name>_consumers`, where `(last_xid, last_id)` updates on every batch/leapfrog and has zero secondary indexes).

---

## Live-to-Archive Finalization

Keeping live events in `wf_<wf>_events_live` until the workflow settles ensures long-running workflows (e.g. waiting weeks on a human request) never lose early replay events to archive chunk expiration.

When a workflow reaches a terminal status (`completed`, `failed`, or `terminated`), finalization moves the control row, its event log, attached descendants (walked with a recursive CTE over `wf_<wf>_children_live`), halts, lineage links (`wf_<wf>_links_*`), and compensation rows into `_archive`, deletes live channels and inbox entries, and emits watch and settlement notifications — stamping every archived row with the workflow's `finished_at`.

For completions and failures whose outbound commands do not write to the workflow's own live tables, the entire move runs in **one data-modifying CTE statement**, appending any final unpersisted events straight into `wf_<wf>_events_archive` without writing and deleting them in `wf_<wf>_events_live`. Workflows without attached children or step compensations use a non-recursive variant that omits `descendants`, `children_*`, and `comp_*` (and skips `events_live` / `links_live` when unused); nested workflows walk descendants with `WITH RECURSIVE`:

```sql
WITH RECURSIVE deleted_wf AS (
  DELETE FROM wf_order_live
  WHERE id = $workflow_id AND lease_epoch = $expected_epoch AND lease_owner IS NOT NULL
  RETURNING *
),
root AS (
  INSERT INTO wf_order_archive (finished_at, id, idempotency_key, status, result, ...)
  SELECT $finished_at, id, idempotency_key, $terminal_status, $result, ...
  FROM deleted_wf
  RETURNING id
),
descendants(id) AS (
  SELECT id FROM wf_order_children_live
  WHERE parent_id IN (SELECT id FROM root)
     OR parent_id IN (SELECT id FROM wf_order_comp_live WHERE workflow_id IN (SELECT id FROM root))
  UNION ALL
  SELECT c.id FROM wf_order_children_live c JOIN descendants d ON c.parent_id = d.id
),
scope AS (
  SELECT id FROM root
  UNION ALL SELECT id FROM wf_order_comp_live WHERE workflow_id IN (SELECT id FROM root)
  UNION ALL SELECT id FROM descendants
),
moved_events AS (
  DELETE FROM wf_order_events_live WHERE workflow_id IN (SELECT id FROM scope) RETURNING *
),
archived_events AS (
  INSERT INTO wf_order_events_archive (finished_at, workflow_id, seq, kind, slot, payload, created_at)
  SELECT $finished_at, workflow_id, seq, kind, slot, payload, created_at FROM moved_events
  UNION ALL
  SELECT $finished_at, root.id, (e->>'seq')::int, e->>'kind', e->>'slot', e->'payload', NOW()
  FROM root, jsonb_array_elements($final_events::jsonb) AS e
)
-- plus CTEs moving children, halts, links, compensations, and clearing channels & inbox
SELECT id, pg_notify($settlement_channel, $idempotency_key) FROM root;
```

When a workflow is terminated (which must cancel live owned requests before archiving) or has outbound commands targeting its own live tables (`start_external`, `channel_send_child`), the fenced move to `wf_<wf>_archive` runs first, outbound commands and request cancellations execute, and then the archive CTE (flat or recursive depending on whether the workflow can own nested instances) moves owned live rows to `_archive` within the same transaction.

---

## Cross-Table Idempotency & Introspection

### Duplicate `start` and `create`

A single `UNIQUE` index cannot span `_live` and `_archive`, and TimescaleDB hypertables disallow unique indexes that omit the partitioning timestamp (`finished_at`). Each idempotency key of a workflow or schedule is therefore recorded in `wf_<wf>_keys` or `sched_<sched>_keys` (`idempotency_key` primary key, `id` of the record it started), written in the same transaction as the record.

On the common path, starting a workflow (or creating a schedule with a known `nextTickAt`) runs in one CTE statement that claims the key, inserts the live row, checks any already-committed duplicate, and notifies the engine or schedule channel when a new record was created:

```sql
WITH inserted_key AS (
  INSERT INTO wf_<wf>_keys (idempotency_key, id) VALUES ($key, $new_id)
  ON CONFLICT (idempotency_key) DO NOTHING
  RETURNING id
),
inserted_live AS (
  INSERT INTO wf_<wf>_live (created_at, id, idempotency_key, status, wake_at, ...)
  SELECT NOW(), inserted_key.id, $key, 'pending', $wake_at, ...
  FROM inserted_key
  RETURNING id
),
outcome AS (
  SELECT id, true AS created, true AS kept FROM inserted_live
  UNION ALL
  SELECT k.id, false AS created,
         EXISTS (SELECT 1 FROM wf_<wf>_live l WHERE l.id = k.id)
         OR EXISTS (SELECT 1 FROM wf_<wf>_archive a WHERE a.id = k.id) AS kept
  FROM wf_<wf>_keys k
  WHERE k.idempotency_key = $key
    AND NOT EXISTS (SELECT 1 FROM inserted_live)
)
SELECT id, created, kept,
       CASE WHEN created THEN pg_notify($engine_channel, $payload) END
FROM outcome;
```

A start racing another start with the same key waits on the conflicting insert until that transaction ends; when the winner commits after this statement's snapshot (or when a stale key's record was removed outside the sweep, such as by a TimescaleDB chunk drop), a fallback query reads the key and either attaches to the winner or takes over the stale key with a compare-and-set on `id`. Workflow lookups by key read the same table.

A key is held while its record is live or archived. The sweeper deletes keys whose record is in neither table, so once retention purges the archived row the identity can be started again.

### Operator queries (`find`, `count`, `fetchRow`, wait snapshots)

Each workflow, queue, request, and schedule exposes a `UNION ALL` read surface over `_live` and `_archive`:
- Predicates filtering purely active statuses (`status IN ('pending', 'running', 'halted')`) touch only `_live`.
- Predicates filtering purely terminal statuses (`status IN ('completed', 'failed', 'terminated')`) touch only `_archive`.
- Unfiltered queries read `_live UNION ALL _archive`.
- Append-only `_archive` tables carry default-order indexes (`(created_at DESC, id ASC)` on workflows, schedules and request compensations; `(priority DESC, created_at ASC, id ASC)` on requests) plus status-prefixed composites (`(status, ...)`) and `workflow_id` partial indexes on requests, paired with matching immutable sort indexes on `_live` so `LIMIT`-bounded queries use `Index Scan` / `Merge Append` rather than full-table sorts.
- Workflow wait snapshots (`fetchWorkflowWaitSnapshot`) query `_live` and `_archive` in a single CTE statement that short-circuits `_archive` with `WHERE NOT EXISTS (SELECT 1 FROM live_row)` so live workflows avoid touching the archive while still reading both tables from one snapshot. When `execute()` starts a brand-new workflow, it subscribes to workflow settlement notifications before starting and skips the initial snapshot read unless a settlement notification arrived during `startWorkflow`.

---

## Retention Execution: TimescaleDB vs. Plain PostgreSQL

Every definition carries a flat declarative `retention?: number | null` (seconds, or `null` to retain indefinitely; queues also carry `deadLetterRetention?: number | null` on `queue_<q>_dead_letters`). Because retention is uniform per table rather than per row, archive and topic tables require no per-row `retention_deadline_at` column.

### Mode A: TimescaleDB available

- Convert `_archive` tables (partitioned on `finished_at`) and `topic_<name>` tables (partitioned on `created_at`) into hypertables via `create_hypertable(...)`.
- When an `_archive` table's `retention` is a number, register `add_retention_policy('<table_name>', drop_after => make_interval(secs => $retention))` so expired history is reclaimed in $O(1)$ via `drop_chunks` without table bloat or vacuum write amplification. `topic_<name>` tables get no policy: their records are always removed by the sweeper, which maintains the purge watermark used to detect expired consumer offsets.
- Enable columnar compression on `wf_<wf>_events_archive` (`timescaledb.compress_segmentby = 'workflow_id'`, `timescaledb.compress_orderby = 'seq ASC'`) for compact historical replay/audit storage.

### Mode B: Standard PostgreSQL fallback

- Index `(finished_at)` on `_archive` tables (and `(created_at)` on `topic_<name>` tables).
- A background sweeper periodically deletes expired batches (`DELETE FROM <table_name> WHERE ctid IN (SELECT ctid FROM <table_name> WHERE finished_at < NOW() - make_interval(secs => $retention) LIMIT 5000)`).

### Leftover inbox entries (both modes)

A workflow's inbox entry can race with the workflow settling and outlive it; the sweeper deletes `wf_<wf>_inbox` rows whose workflow is no longer in `wf_<wf>_live`, `req_<req>_inbox` rows whose request or compensation is no longer live, and `topic_<topic>_inbox` rows whose consumer was deleted.

## Workflow Inbox

A root workflow's row is written only by the engine that holds its lease. Anything else that has to reach the workflow goes through `wf_<wf>_inbox` (`seq`, `workflow_id`, `kind`, `payload`):

- **Wakes.** A channel message, a settled request or any other change a workflow may be waiting on inserts a `wake` entry in the transaction that makes the change. The claim query treats a workflow with an inbox entry as due, so a parked workflow is claimed at once; the workflow's own row is never written.
- **Signals.** `sigterm`, `sigkill` and a compensation skip lock the workflow's row with `FOR UPDATE`, waiting for a transaction that has it, and read under the lock whether a registered engine holds it. If none does, they apply the change directly. Otherwise they insert an entry (`sigterm`, `sigkill`, or `comp_skip` with the block, step name and result as payload) and notify the engine channel with `inbox:<definition>:<workflowId>`. Deciding under the lock means an owner letting go of the row cannot miss the entry: either it commits first and the signaller sees the row free, or it waits for the signaller and then finds the entry.

The owner applies its inbox in three places, always while it holds the workflow: when the `inbox:` notification arrives (`applyWorkflowInbox`, which then interrupts the run, its unwind or the skipped compensation); in `haltWorkflow` before it lets go of the row, since a halted workflow is claimed by nobody (a skip of the block it would halt on, or a `sigterm`, turns the halt into a requeue); and in the claim, which takes the inboxes of the workflows it claims and applies them before returning them. An engine that receives an `inbox:` notification for a workflow it has not registered yet keeps its id and applies the inbox once the run is registered, so a signal that lands between a claim's snapshot and its commit is not missed.

The passes an engine makes over all of a definition's workflows leave held ones alone too. The deadline sweep archives as `deadline_exceeded` only workflows nobody holds; an engine running one ends it itself when its deadline passes. The requeue of halted workflows at engine start runs in one transaction and skips the children and compensation blocks of roots another engine holds.

## Request Inbox

A claimed request, or a running request compensation, is written only by the worker that holds it. An outsider's action on one goes through `req_<req>_inbox` (`seq`, `target` (`request` or `comp`), `target_id`, `kind`, `payload`), the same way as the workflow inbox:

- **Outsiders.** A cancel (from the workflow that owns the request, including the cancels of a workflow that ends), an operator's resolve, skip or escalation to manual locks the row with `FOR UPDATE` and reads whether a registered worker holds it. If it is, the action is inserted as an entry (`cancel`, `resolve`, `skip` or `escalate`, the action itself as payload; nothing is inserted while an entry of the same kind waits) and the handler is told to abort on the request's abort channel; the call returns `signalled`. If it is not, the outsider ends the attempt a lost holder left running as `worker_lost`, applies whatever the holder left in the inbox, and then its own action.
- **The holder.** Completing or ending an attempt locks the row on that attempt and then takes the inbox; if anything was left, it is applied in arrival order instead of the worker's own outcome. A worker whose handler was aborted by something other than its own timeout or shutdown applies the inbox (`applyRequestInbox`, `applyRequestCompInbox`) and keeps the claim while nothing is there yet, as after a request's deadline, until its workflow's cancel arrives.
- **Lost holders.** The claim first applies the inboxes of rows no registered worker holds, ending the abandoned attempt as `worker_lost`.

A cancel, resolve or skip settles the row, so later entries have nothing to act on; an escalation moves it to `manual` and the entries after it still apply. Applying an entry sends the settlement notification, so the unbound client and the workflow that left it try again and see how the row ended.

## Topic Consumer Inbox

A topic consumer is written only by the worker holding its session advisory lock (namespace 2, the consumer's `lock_id`). An operator's `skip` or `delete` locks the consumer's row and then reads `pg_locks` for that lock; if nobody holds it, it takes the lock for its own transaction with `pg_try_advisory_xact_lock`, so no worker can start holding it before the change commits. (The lock table is read first because on a single shared connection, as with PGlite, taking a lock the session already holds succeeds.) A consumer nobody holds is changed at once, after anything left in its inbox. A held one gets an entry in `topic_<topic>_inbox` (`seq`, `consumer_name`, `kind`; nothing is added while one of the same kind waits) and `inbox:<consumer>` on the topic channel; the call returns `signalled`.

The holder applies its inbox when acquiring leadership and whenever the driver delivers an `inbox` or `skipped` event for it, announcing `skipped:<consumer>` or `deleted:<consumer>`. An unbound client waits with `settleTopicConsumerInbox`, which reports whether anything still waits and applies it itself once nobody holds the lock any more, so a skip left for a worker that died is applied when its connection lets go of the lock.

## Notifications, Reconciliation, and Due Times

A driver listens on its connection (`event-hub.ts`) with one PostgreSQL `LISTEN` per channel, multiplexing target-scoped subscriptions in memory and decoding `NOTIFY` payloads into typed domain events (`EngineWakeupEvent`, `TopicEvent`) at the driver boundary. A write that makes work available sends `pg_notify` in its transaction, so the notification is delivered when the write commits. If the connection is lost (a network fault, a server restart, `pg_terminate_backend`) while channels are listened on, the driver reconnects with a backoff from 100 ms to 5 s, issues `LISTEN` for every channel again, and reconciles internally — querying live inbox and consumer tables to synthesize any missed `inbox`, `deleted`, `skipped`, or request-abort events and waking targeted watchers without exposing reconnects to core.

While at least one subscriber is active (and `reconcileIntervalMs` is enabled, default `10_000` ms), the driver runs one background reconciliation loop that reaps crashed peer worker registrations and runs the same internal event synthesis pass. This bounds recovery time for missed notifications, silent session-lock drops from crashed peers or standby topic consumers, and out-of-band SQL writes.

Work that becomes due by time alone is found with `nextDueAt`: the earliest future time, over a definition's live rows, at which a row becomes claimable or expires, using the claim's own conditions, paired with the same statement's `now()` so workers sleep for an exact relative duration independent of host clock skew. Rows a registered worker holds are left out; when a worker is reaped, the worker channel announces what it held:

| Definition | Due times read |
| --- | --- |
| Workflow | `wake_at`, `deadline_at`, of `pending` and `running` rows |
| Queue | `eligible_at`, `expires_at` |
| Request | `eligible_at` of `pending` rows, in `req_<req>_live` and `req_<req>_comp_live` |
| Schedule | `next_tick_at` of `active` rows |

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

## 10. U+0000 (NUL) Character Handling

PostgreSQL cannot store `U+0000` (NUL) in either `TEXT` or `JSONB` columns. `natalia-postgres` enforces this at its SQL encoding boundary:

- User-supplied `JSONB` payloads and `TEXT` parameters containing `U+0000` are rejected with `UnstorableValueError` (exported from `natalia-postgres`).
- Fault and failure records (halt errors, step/queue/request/topic attempt errors, escalations, and workflow error envelopes) replace `U+0000` with `U+FFFD` before persistence so recording an arbitrary thrown error never fails.
