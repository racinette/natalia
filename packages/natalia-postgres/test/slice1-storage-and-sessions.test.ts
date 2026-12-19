import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import {
  SchemaValidationError,
  SessionClosedError,
  WorkflowEngine,
  createWorkflowClient,
  defineQueue,
  defineRequest,
  defineSchedule,
  defineStep,
  defineTopic,
  defineWorkflow,
  ensureClientSchema,
} from "natalia";
import { createPgliteDriver } from "../src/pglite";
import { NATALIA_TABLES } from "../src";

// =============================================================================
// TEST DOMAIN DEFINITIONS
// =============================================================================

const packChildWorkflow = defineWorkflow({
  name: "pack-shipment",
  args: z.object({ boxCount: z.number() }),
  metadata: z.undefined(),
  result: z.object({ trackingCode: z.string() }),
  async execute(ctx) {
    return { trackingCode: `trk-${ctx.args.boxCount}` };
  },
});

const billingExternalWorkflow = defineWorkflow({
  name: "billing-invoice",
  args: z.object({ invoiceId: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ invoiceId: z.string() }),
    deriveIdentity: ({ args }) => ({ invoiceId: args.invoiceId }),
    deriveIdempotencyKey: ({ invoiceId }) => `inv:${invoiceId}`,
  },
  async execute() {},
});

const reserveStockStep = defineStep({
  name: "reserveStock",
  args: z.object({ sku: z.string(), qty: z.number() }),
  result: z.object({ reservationId: z.string() }),
  compensation: {
    result: z.object({ releasedQty: z.number() }),
    async undo(ctx) {
      return { releasedQty: ctx.args.qty };
    },
  },
  async execute(ctx) {
    return { reservationId: `res-${ctx.args.sku}` };
  },
});

const approveHighValueRequest = defineRequest({
  name: "approveHighValue",
  payload: z.object({ orderId: z.string(), amountCents: z.number() }),
  response: z.object({ approved: z.boolean() }),
  errors: {
    ReviewerOffline: z.object({ queueDepth: z.number() }),
  },
  compensation: {
    result: z.object({ voided: z.boolean() }),
  },
});

const emailDispatchQueue = defineQueue({
  name: "emailDispatch",
  message: z.object({ recipient: z.string(), subject: z.string() }),
  errors: {
    SmtpRejected: z.object({ smtpCode: z.number() }),
  },
  defaultTtl: 300,
});

const orderAuditTopic = defineTopic({
  name: "orderAudit",
  record: z.object({ orderId: z.string(), event: z.string() }),
  metadata: z.object({ tenantId: z.string() }),
});

const isoDateCodec = z.codec(z.iso.datetime(), z.date(), {
  decode: (iso) => new Date(iso),
  encode: (date) => date.toISOString(),
});

const orderArgsSchema = z.object({
  orderId: z.string(),
  path: z.string(),
  amountCents: z.number(),
  dueAt: isoDateCodec,
  coupon: z.string().nullable(),
  notes: z.string().optional(),
  overrideReason: z.string().nullable().optional(),
  tags: z.array(z.string()),
  lineItems: z.array(
    z.object({
      sku: z.string(),
      qty: z.number(),
    }),
  ),
  matrix: z.array(z.array(z.number())),
});

const orderMetadataSchema = z.object({
  tenantId: z.string(),
  priorityScore: z.number(),
  vip: z.boolean(),
});

const orderWorkflow = defineWorkflow({
  name: "fulfill-order",
  args: orderArgsSchema,
  metadata: orderMetadataSchema,
  result: z.object({ shipmentId: z.string() }),
  identity: {
    schema: z.object({ tenantId: z.string(), orderId: z.string() }),
    deriveIdentity: ({ args, metadata }) => ({
      tenantId: metadata.tenantId,
      orderId: args.orderId,
    }),
    deriveIdempotencyKey: ({ tenantId, orderId }) => `${tenantId}:${orderId}`,
  },
  steps: { reserveStock: reserveStockStep },
  requests: { approveHighValue: approveHighValueRequest },
  queues: { emailDispatch: emailDispatchQueue },
  topics: { orderAudit: orderAuditTopic },
  childWorkflows: { pack: packChildWorkflow },
  externalWorkflows: { billing: billingExternalWorkflow },
  async execute(ctx) {
    return { shipmentId: `ship-${ctx.args.orderId}` };
  },
});

const explicitKeyAuditWorkflow = defineWorkflow({
  name: "nightly-audit",
  args: z.undefined(),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ day: z.string() }),
    deriveIdempotencyKey: ({ day }) => `audit:${day}`,
  },
  async execute() {},
});

const nightlyAuditSchedule = defineSchedule({
  name: "nightly-audit-schedule",
  workflow: explicitKeyAuditWorkflow,
  params: z.object({ region: z.string(), hourUtc: z.number() }),
  metadata: z.object({ owner: z.string() }),
  identity: {
    schema: z.object({ region: z.string() }),
    deriveIdentity: ({ params }) => ({ region: params.region }),
    deriveIdempotencyKey: ({ region }) => `sched:${region}`,
  },
  expression: ({ params }) => `0 ${params.hourUtc} * * *`,
  timezone: "UTC",
  start: ({ tick, params }) => ({
    args: undefined,
    metadata: undefined,
    identity: { day: `${params.region}:${tick.scheduledAt.toISOString()}` },
  }),
});

// =============================================================================
// INTEGRATION TEST SUITE (PGLITE)
// =============================================================================

describe("Slice 1 — Storage foundation, DDL invariants, and sessions", () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.waitReady;
  });

  after(async () => {
    await db.close();
  });

  it("provisions the static 23-table schema with live FKs, composite live PKs, idempotency triggers, zero archive FKs/UNIQUE indexes, and HOT fillfactors", async () => {
    const schemaName = "slice1_ddl";
    const driver = createPgliteDriver({ db, schemaName });
    const engine = new WorkflowEngine({
      driver,
      workflows: {
        order: orderWorkflow,
        audit: explicitKeyAuditWorkflow,
        billing: billingExternalWorkflow,
      },
      schedules: { nightlyAudit: nightlyAuditSchedule },
    });

    await engine.start();
    // Idempotent second call:
    await ensureClientSchema(driver);

    // 1. Verify exact set of 23 static tables exists in the schema.
    const tablesRes = await db.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = $1 ORDER BY tablename`,
      [schemaName],
    );
    assert.deepEqual(
      tablesRes.rows.map((r) => r.tablename),
      Object.values(NATALIA_TABLES).sort(),
    );

    // 2. Verify zero foreign keys on _archive tables, and real foreign keys on _live / inbox / queue / topic child tables.
    const fkTablesRes = await db.query<{ tbl: string }>(
      `SELECT DISTINCT tbl.relname AS tbl
       FROM pg_constraint c
       JOIN pg_class tbl ON tbl.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = c.connamespace
       WHERE n.nspname = $1 AND c.contype = 'f'
       ORDER BY tbl.relname`,
      [schemaName],
    );
    assert.deepEqual(
      fkTablesRes.rows.map((r) => r.tbl),
      [
        NATALIA_TABLES.queue_attempts,
        NATALIA_TABLES.request_attempts_live,
        NATALIA_TABLES.request_inbox,
        NATALIA_TABLES.topic_attempts,
        NATALIA_TABLES.topic_inbox,
        NATALIA_TABLES.workflow_channels_live,
        NATALIA_TABLES.workflow_events_live,
        NATALIA_TABLES.workflow_halts_live,
        NATALIA_TABLES.workflow_inbox,
        NATALIA_TABLES.workflows_live,
      ].sort(),
    );

    // 3. Verify fillfactor = 70 on workflows_live and fillfactor = 50 on topic_consumers.
    const relOpts = await db.query<{ relname: string; reloptions: string[] | null }>(
      `SELECT c.relname, c.reloptions
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = ANY($2::text[])`,
      [schemaName, [NATALIA_TABLES.workflows_live, NATALIA_TABLES.topic_consumers]],
    );
    const optsByName = new Map(
      relOpts.rows.map((r) => [r.relname, r.reloptions ?? []]),
    );
    assert.deepEqual(optsByName.get(NATALIA_TABLES.workflows_live), ["fillfactor=70"]);
    assert.deepEqual(optsByName.get(NATALIA_TABLES.topic_consumers), ["fillfactor=50"]);

    // 4. Verify zero UNIQUE indexes on archive tables (TimescaleDB hypertable compatibility).
    const uniqueArchiveIdx = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM pg_index i
       JOIN pg_class tbl ON tbl.oid = i.indrelid
       JOIN pg_namespace n ON n.oid = tbl.relnamespace
       WHERE n.nspname = $1
         AND tbl.relname LIKE '%_archive'
         AND i.indisunique = TRUE`,
      [schemaName],
    );
    assert.equal(uniqueArchiveIdx.rows[0]?.cnt, 0);

    // 5. Verify xid8 + pg_snapshot_xmin topic columns work natively in PGlite.
    await db.query(
      `INSERT INTO "${schemaName}"."${NATALIA_TABLES.topic_records}" (topic_name, record, metadata)
       VALUES ($1, $2::jsonb, $3::jsonb)`,
      [
        "orderAudit",
        JSON.stringify({ orderId: "o-1", event: "created" }),
        JSON.stringify({ tenantId: "acme" }),
      ],
    );
    const topicVisible = await db.query<{ id: string }>(
      `SELECT id
       FROM "${schemaName}"."${NATALIA_TABLES.topic_records}"
       WHERE topic_name = 'orderAudit'
         AND xid < pg_snapshot_xmin(pg_current_snapshot())`,
    );
    assert.equal(topicVisible.rows.length, 1);

    // 6. Verify HOT-update invariant: no mutable column is indexed on any live table,
    //    and immutable/archive read & expiry indexes are provisioned.
    const mutableLiveIndexes = await db.query<{
      tbl: string;
      idx: string;
      col: string;
    }>(
      `SELECT tbl.relname AS tbl, idx.relname AS idx, att.attname AS col
       FROM pg_index i
       JOIN pg_class tbl ON tbl.oid = i.indrelid
       JOIN pg_class idx ON idx.oid = i.indexrelid
       JOIN pg_namespace n ON n.oid = tbl.relnamespace
       JOIN pg_attribute att ON att.attrelid = tbl.oid AND att.attnum = ANY(i.indkey)
       WHERE n.nspname = $1
         AND (tbl.relname LIKE '%_live' OR tbl.relname = '${NATALIA_TABLES.queue_messages}')
         AND att.attname = ANY($2::text[])`,
      [
        schemaName,
        [
          "status",
          "last_seq",
          "lease_owner",
          "lease_epoch",
          "wake_at",
          "eligible_at",
          "next_tick_at",
          "attributes",
          "events",
          "patches",
        ],
      ],
    );
    assert.deepEqual(mutableLiveIndexes.rows, []);

    const expectedIndexes = [
      "workflows_live_created_idx",
      "workflows_live_deadline_idx",
      "workflows_archive_created_idx",
      "workflows_archive_status_idx",
      "workflow_events_live_pkey",
      "workflow_halts_live_pkey",
      "request_attempts_live_pkey",
      "queue_attempts_pkey",
      "queue_messages_order_idx",
      "queue_messages_exp_idx",
      "queue_messages_dead_idx",
      "workflow_events_live_ext_link_idx",
      "workflow_events_archive_ext_link_idx",
    ];
    const presentIndexes = await db.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes
       WHERE schemaname = $1 AND indexname = ANY($2::text[])`,
      [schemaName, expectedIndexes],
    );
    assert.deepEqual(
      presentIndexes.rows.map((r) => r.indexname).sort(),
      [...expectedIndexes].sort(),
    );

    // 7. Verify BEFORE INSERT idempotency triggers are provisioned on workflows_live, requests_live, and schedules_live.
    const triggers = await db.query<{ tgname: string }>(
      `SELECT t.tgname
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND NOT t.tgisinternal
       ORDER BY t.tgname`,
      [schemaName],
    );
    assert.deepEqual(
      triggers.rows.map((r) => r.tgname),
      [
        "requests_live_idempotency_trg",
        "schedules_live_idempotency_trg",
        "workflows_live_idempotency_trg",
      ],
    );

    // 8. Verify every TEXT column across all tables uses deterministic "C" collation.
    const nonCTextColumns = await db.query<{
      tbl: string;
      col: string;
      coll: string | null;
    }>(
      `SELECT c.relname AS tbl, a.attname AS col, col.collname AS coll
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_type t ON t.oid = a.atttypid
       LEFT JOIN pg_collation col ON col.oid = a.attcollation
       WHERE n.nspname = $1
         AND c.relkind IN ('r', 'p')
         AND a.attnum > 0
         AND NOT a.attisdropped
         AND t.typname = 'text'
         AND COALESCE(col.collname, '') <> 'C'
       ORDER BY c.relname, a.attname`,
      [schemaName],
    );
    assert.deepEqual(nonCTextColumns.rows, []);

    await engine.shutdown();
    await driver.close();
  });

  it("handles workflow start, duplicate attach across _live and _archive, Date coercion, undefined args, and GC retention sweep", async () => {
    const schemaName = "slice1_lifecycle";
    const driver = createPgliteDriver({ db, schemaName, retention: 30 });
    const engine = new WorkflowEngine({
      driver,
      workflows: {
        order: orderWorkflow,
        audit: explicitKeyAuditWorkflow,
      },
    });
    await engine.start();

    const dueIso = "2026-08-15T12:00:00.000Z";
    const first = await engine.workflows.order.start(
      {
        orderId: "ord-100",
        path: "/checkout/v2",
        amountCents: 4500,
        dueAt: new Date(dueIso),
        coupon: null,
        tags: ["priority"],
        lineItems: [{ sku: "sku-a", qty: 2 }],
        matrix: [[1, 2]],
      },
      {
        metadata: { tenantId: "acme", priorityScore: 10, vip: true },
        delay: 30,
        deadline: 120,
        seed: "seed-100",
      },
    );
    assert.equal(first.created, true);
    assert.equal(first.handle.idempotencyKey, "acme:ord-100");

    // Duplicate start attaches idempotently to the live row.
    const dupLive = await engine.workflows.order.start(
      {
        orderId: "ord-100",
        path: "/checkout/v2",
        amountCents: 99999,
        dueAt: new Date(dueIso),
        coupon: null,
        tags: [],
        lineItems: [],
        matrix: [],
      },
      {
        metadata: { tenantId: "acme", priorityScore: 1, vip: false },
      },
    );
    assert.equal(dupLive.created, false);
    assert.equal(dupLive.handle.id, first.handle.id);

    // Synchronous `.get(identity)` grounding + `fetchRow()` with bidirectional codec decoding:
    const grounded = engine.workflows.order.get({
      tenantId: "acme",
      orderId: "ord-100",
    });
    const fullRow = await grounded.fetchRow();
    assert.ok(fullRow);
    assert.equal(fullRow.id, first.handle.id);
    assert.equal(fullRow.status, "pending");
    assert.equal(fullRow.args.amountCents, 4500);
    assert.ok(fullRow.args.dueAt instanceof Date);
    assert.equal(fullRow.args.dueAt.toISOString(), dueIso);
    assert.equal(fullRow.args.coupon, null);
    assert.equal(fullRow.args.notes, undefined);
    assert.ok(fullRow.scheduledAt instanceof Date);
    assert.ok(fullRow.deadlineAt instanceof Date);
    assert.equal(
      fullRow.deadlineAt.getTime() - fullRow.scheduledAt.getTime(),
      120_000,
    );

    // Non-existent grounded handle returns `undefined` on `fetchRow()`.
    const missing = engine.workflows.order.get({
      tenantId: "acme",
      orderId: "does-not-exist",
    });
    assert.equal(await missing.fetchRow(), undefined);

    // Explicit-identity workflow with `z.undefined()` args & metadata:
    const auditStart = await engine.workflows.audit.start(undefined, {
      metadata: undefined,
      identity: { day: "2026-12-09" },
    });
    assert.equal(auditStart.created, true);
    const auditRow = await auditStart.handle.fetchRow();
    assert.ok(auditRow);
    assert.equal(auditRow.args, undefined);
    assert.equal(auditRow.metadata, undefined);

    // Simulate live -> archive finalization with an already-expired `finished_at`
    // and verify duplicate start still attaches BEFORE GC, then becomes reusable AFTER GC!
    await db.query(
      `WITH moved AS (
         DELETE FROM "${schemaName}"."${NATALIA_TABLES.workflows_live}"
         WHERE id = $1
         RETURNING *
       )
       INSERT INTO "${schemaName}"."${NATALIA_TABLES.workflows_archive}" (
         finished_at, id, kind, definition_name, root_id, root_definition_name,
         idempotency_key, status, result, result_defined,
         args, metadata, created_at, completed_at
       )
       SELECT
         NOW() - INTERVAL '120 seconds', id, kind, definition_name, root_id, root_definition_name,
         idempotency_key, 'completed',
         NULL, TRUE, args, metadata, created_at, NOW() - INTERVAL '120 seconds'
       FROM moved`,
      [auditStart.handle.id],
    );

    const dupArchived = await engine.workflows.audit.start(undefined, {
      metadata: undefined,
      identity: { day: "2026-12-09" },
    });
    assert.equal(dupArchived.created, false);
    assert.equal(dupArchived.handle.id, auditStart.handle.id);

    const archivedFetch = await engine.workflows.audit
      .get({ day: "2026-12-09" })
      .fetchRow({ fields: { status: true, result: true } });
    assert.deepEqual(archivedFetch, {
      status: "completed",
      result: undefined,
    });

    // Run GC (`retention: 30` seconds < 120 seconds age) -> purges the
    // archived row and immediately frees its idempotency key.
    const sweptCount = await driver.runGarbageCollection();
    assert.equal(sweptCount, 1);

    const afterSweep = await engine.workflows.audit.start(undefined, {
      metadata: undefined,
      identity: { day: "2026-12-09" },
    });
    assert.equal(afterSweep.created, true);
    assert.notEqual(afterSweep.handle.id, auditStart.handle.id);

    // An archived workflow removed outside the sweep (as TimescaleDB drops a
    // chunk) frees its idempotency key immediately; the next start creates a new run.
    await db.query(
      `WITH moved AS (
         DELETE FROM "${schemaName}"."${NATALIA_TABLES.workflows_live}"
         WHERE id = $1
         RETURNING *
       )
       INSERT INTO "${schemaName}"."${NATALIA_TABLES.workflows_archive}" (
         finished_at, id, kind, definition_name, root_id, root_definition_name,
         idempotency_key, status, result, result_defined,
         args, metadata, created_at, completed_at
       )
       SELECT NOW(), id, kind, definition_name, root_id, root_definition_name,
         idempotency_key, 'completed', NULL, TRUE, args, metadata, created_at, NOW()
       FROM moved`,
      [afterSweep.handle.id],
    );
    await db.query(
      `DELETE FROM "${schemaName}"."${NATALIA_TABLES.workflows_archive}" WHERE id = $1`,
      [afterSweep.handle.id],
    );
    const afterDrop = await engine.workflows.audit.start(undefined, {
      metadata: undefined,
      identity: { day: "2026-12-09" },
    });
    assert.equal(afterDrop.created, true);
    assert.notEqual(afterDrop.handle.id, afterSweep.handle.id);
    assert.equal(
      (await engine.workflows.audit.get({ day: "2026-12-09" }).fetchRow())?.id,
      afterDrop.handle.id,
    );

    // Invalid schema input rejects with SchemaValidationError.
    await assert.rejects(
      () =>
        engine.workflows.order.start(
          {
            orderId: "bad",
            path: "/bad",
            amountCents: "not-a-number" as unknown as number,
            dueAt: new Date(dueIso),
            coupon: null,
            tags: [],
            lineItems: [],
            matrix: [],
          },
          { metadata: { tenantId: "acme", priorityScore: 0, vip: false } },
        ),
      (err: unknown) => err instanceof SchemaValidationError,
    );

    assert.throws(
      () =>
        engine.workflows.audit.get({
          day: 123 as unknown as string,
        }),
      (err: unknown) => err instanceof SchemaValidationError,
    );

    await engine.shutdown();
    await driver.close();
  });

  it("enforces operator session atomicity, rollback, SessionClosedError, watch omission, and foreign adoptSession", async () => {
    const schemaName = "slice1_sessions";
    const driver = createPgliteDriver({ db, schemaName });
    const client = createWorkflowClient({ audit: explicitKeyAuditWorkflow }, driver);
    await ensureClientSchema(driver);

    await db.exec(
      `CREATE TABLE IF NOT EXISTS "${schemaName}".app_ledger (entry_key TEXT PRIMARY KEY)`,
    );

    let leakedSession: unknown;
    let leakedHandle: { fetchRow(): Promise<unknown> } | undefined;

    await client.session(async (s) => {
      leakedSession = s;
      assert.equal(s.origin, "engine");
      assert.deepEqual(s.capabilities, { atomic: true, isolated: true });

      // Watch methods are omitted at runtime on session-bound namespaces & handles:
      assert.equal("execute" in s.workflows.audit, false);
      const { handle } = await s.workflows.audit.start(undefined, {
        metadata: undefined,
        identity: { day: "tx-committed" },
      });
      assert.equal("wait" in handle, false);
      leakedHandle = handle;

      const visibleInsideTx = await s.workflows.audit.count();
      assert.equal(visibleInsideTx, 1);
    });

    assert.equal(await client.workflows.audit.count(), 1);

    // Using `s` or a handle bound to `s` after `client.session` settles throws `SessionClosedError`:
    assert.throws(
      () => (leakedSession as { readonly raw: unknown }).raw,
      (err: unknown) => err instanceof SessionClosedError,
    );
    assert.throws(
      () =>
        (
          leakedSession as {
            workflows: { audit: { get(id: { day: string }): unknown } };
          }
        ).workflows.audit.get({ day: "tx-committed" }),
      (err: unknown) => err instanceof SessionClosedError,
    );
    await assert.rejects(
      () => leakedHandle!.fetchRow(),
      (err: unknown) => err instanceof SessionClosedError,
    );

    // Throwing inside `client.session` rolls back all writes in the transaction:
    await assert.rejects(async () => {
      await client.session(async (s) => {
        await s.workflows.audit.start(undefined, {
          metadata: undefined,
          identity: { day: "tx-rolled-back" },
        });
        assert.equal(await s.workflows.audit.count(), 2);
        throw new Error("boom");
      });
    }, /boom/);

    assert.equal(await client.workflows.audit.count(), 1);

    // `adoptSession(tx)` shares a foreign PGlite transaction atomically:
    await assert.rejects(async () => {
      await db.transaction(async (foreignTx) => {
        const s = client.adoptSession(foreignTx);
        assert.equal(s.origin, "adopted");
        await foreignTx.query(
          `INSERT INTO "${schemaName}".app_ledger (entry_key) VALUES ($1)`,
          ["rolled-back-entry"],
        );
        await s.workflows.audit.start(undefined, {
          metadata: undefined,
          identity: { day: "adopted-rolled-back" },
        });
        throw new Error("foreign-abort");
      });
    }, /foreign-abort/);

    assert.equal(await client.workflows.audit.count(), 1);

    await db.transaction(async (foreignTx) => {
      const s = client.adoptSession(foreignTx);
      await foreignTx.query(
        `INSERT INTO "${schemaName}".app_ledger (entry_key) VALUES ($1)`,
        ["committed-entry"],
      );
      await s.workflows.audit.start(undefined, {
        metadata: undefined,
        identity: { day: "adopted-committed" },
      });
    });

    assert.equal(await client.workflows.audit.count(), 2);
    const ledgerCount = await db.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM "${schemaName}".app_ledger`,
    );
    assert.equal(ledgerCount.rows[0]?.cnt, 1);

    await driver.close();
  });

  it("rejects workflow and schedule creation inside REPEATABLE READ or SERIALIZABLE adopted sessions", async () => {
    const schemaName = "slice1_isolation";
    const driver = createPgliteDriver({ db, schemaName });
    const client = createWorkflowClient(
      { audit: explicitKeyAuditWorkflow },
      driver,
      { schedules: { nightlyAudit: nightlyAuditSchedule } },
    );
    await ensureClientSchema(driver);

    try {
      for (const iso of ["REPEATABLE READ", "SERIALIZABLE"] as const) {
        await assert.rejects(
          () =>
            db.transaction(async (tx) => {
              await tx.query(`SET TRANSACTION ISOLATION LEVEL ${iso}`);
              const s = client.adoptSession(tx);
              await s.workflows.audit.start(undefined, {
                metadata: undefined,
                identity: { day: `wf-${iso}` },
              });
            }),
          (err: unknown) =>
            (err as { code?: string; message?: string })?.code === "0A000" &&
            /READ COMMITTED/.test(String((err as { message?: string })?.message)),
        );

        await assert.rejects(
          () =>
            db.transaction(async (tx) => {
              await tx.query(`SET TRANSACTION ISOLATION LEVEL ${iso}`);
              const s = client.adoptSession(tx);
              await s.schedules["nightly-audit-schedule"].create(
                { region: `sched-${iso}`, hourUtc: 2 },
                { metadata: { owner: "ops" } },
              );
            }),
          (err: unknown) =>
            (err as { code?: string; message?: string })?.code === "0A000" &&
            /READ COMMITTED/.test(String((err as { message?: string })?.message)),
        );
        await assert.rejects(
          () =>
            db.transaction(async (tx) => {
              await tx.query(`SET TRANSACTION ISOLATION LEVEL ${iso}`);
              await tx.query(
                `INSERT INTO "${schemaName}"."${NATALIA_TABLES.requests_live}"
                 (id, kind, definition_name, status)
                 VALUES ($1, 'request', 'approve', 'pending')`,
                [`req-${iso}`],
              );
            }),
          (err: unknown) =>
            (err as { code?: string; message?: string })?.code === "0A000" &&
            /READ COMMITTED/.test(String((err as { message?: string })?.message)),
        );
      }

      // READ COMMITTED adopted session succeeds and deduplicates cleanly within the same tx.
      await db.transaction(async (tx) => {
        const s = client.adoptSession(tx);
        const first = await s.workflows.audit.start(undefined, {
          metadata: undefined,
          identity: { day: "rc-ok" },
        });
        const dup = await s.workflows.audit.start(undefined, {
          metadata: undefined,
          identity: { day: "rc-ok" },
        });
        assert.equal(first.created, true);
        assert.equal(dup.created, false);
        assert.equal(dup.handle.id, first.handle.id);

        const firstSched = await s.schedules["nightly-audit-schedule"].create(
          { region: "rc-region", hourUtc: 3 },
          { metadata: { owner: "ops" } },
        );
        const dupSched = await s.schedules["nightly-audit-schedule"].create(
          { region: "rc-region", hourUtc: 3 },
          { metadata: { owner: "ops" } },
        );
        assert.equal(firstSched.created, true);
        assert.equal(dupSched.created, false);
        assert.equal(dupSched.handle.id, firstSched.handle.id);
      });
    } finally {
      await driver.close();
    }
  });
});
