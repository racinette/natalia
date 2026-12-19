import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import {
  createWorkflowClient,
  defineQueue,
  defineRequest,
  defineSchedule,
  defineStep,
  defineTopic,
  defineWorkflow,
  defineWorkflowHeader,
  ensureClientSchema,
} from "natalia";
import {
  and,
  asc,
  contains,
  desc,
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
  whereTrue,
} from "natalia/search";
import { NATALIA_TABLES } from "../src";
import { createPgliteDriver } from "../src/pglite";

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

const orderHeader = defineWorkflowHeader({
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

describe("Slice 1 — Search SQL compiler, schedules, and nested operator namespaces", () => {
  let db: PGlite;

  before(async () => {
    db = new PGlite();
    await db.waitReady;
  });

  after(async () => {
    await db.close();
  });

  it("compiles the full natalia/search DSL, fields prefetch vs fresh fetchRow, and JSONB/scalar sorting", async () => {
    const schemaName = "slice1_search";
    const driver = createPgliteDriver({ db, schemaName });
    const client = createWorkflowClient(
      { order: orderHeader },
      driver,
    );
    await ensureClientSchema(driver);

    await client.workflows.order.start(
      {
        orderId: "o-1",
        path: "/api/v1/orders",
        amountCents: 1500,
        dueAt: new Date("2026-03-01T00:00:00.000Z"),
        coupon: null,
        // `notes` omitted (`undefined`), `overrideReason` explicitly `null`
        overrideReason: null,
        tags: ["vip", "express"],
        lineItems: [
          { sku: "keyboard", qty: 1 },
          { sku: "cable", qty: 3 },
        ],
        matrix: [
          [0, 0],
          [0, 5],
        ],
      },
      {
        metadata: { tenantId: "acme", priorityScore: 20, vip: true },
      },
    );

    await client.workflows.order.start(
      {
        orderId: "o-2",
        path: "/api/v2/orders",
        amountCents: 12000,
        dueAt: new Date("2026-04-01T00:00:00.000Z"),
        coupon: "SAVE20",
        notes: "leave at door",
        // `overrideReason` omitted (`undefined`)
        tags: ["standard"],
        lineItems: [{ sku: "monitor", qty: 12 }],
        matrix: [
          [-1, -2],
          [0, 0],
        ],
      },
      {
        metadata: { tenantId: "acme", priorityScore: 100, vip: false },
      },
    );

    await client.workflows.order.start(
      {
        orderId: "o-3",
        path: "/api/v2/orders",
        amountCents: 500,
        dueAt: new Date("2026-05-01T00:00:00.000Z"),
        coupon: null,
        notes: "gift wrap",
        overrideReason: "manager-approved",
        tags: ["vip", "gift"],
        lineItems: [{ sku: "sticker", qty: 2 }],
        matrix: [[10]],
      },
      {
        metadata: { tenantId: "globex", priorityScore: 5, vip: true },
      },
    );

    // 1. Unconditional `count` & `whereTrue`
    assert.equal(await client.workflows.order.count(), 3);
    assert.equal(await client.workflows.order.count(whereTrue), 3);

    // 2. Field literally named `path` + `contains` + nested `some` over 2D scalar `matrix`
    const matrixAndPath = await client.workflows.order.find(
      (w) =>
        and(
          eq(w.args.path, "/api/v1/orders"),
          contains(w.args.tags, "express"),
          some(w.args.matrix, (row) => some(row, (cell) => gt(cell, 0))),
        ),
      { fields: { idempotencyKey: true, args: true } },
    );
    assert.equal(matrixAndPath.length, 1);
    assert.equal(matrixAndPath[0]!.row.idempotencyKey, "acme:o-1");

    // 3. `isNull` vs `isMissing` vs `isNullish` in PostgreSQL JSONB!
    const couponNull = await client.workflows.order.count((w) =>
      isNull(w.args.coupon),
    );
    assert.equal(couponNull, 2); // o-1 and o-3

    const notesMissing = await client.workflows.order.find(
      (w) => isMissing(w.args.notes),
      { fields: { idempotencyKey: true } },
    );
    assert.deepEqual(
      notesMissing.map((h) => h.row.idempotencyKey),
      ["acme:o-1"],
    );

    // `overrideReason` is `null` on o-1, `undefined` (missing) on o-2, `"manager-approved"` on o-3:
    const overrideNullOnly = await client.workflows.order.find(
      (w) => isNull(w.args.overrideReason),
      { fields: { idempotencyKey: true } },
    );
    assert.deepEqual(
      overrideNullOnly.map((h) => h.row.idempotencyKey),
      ["acme:o-1"],
    );

    const overrideMissingOnly = await client.workflows.order.find(
      (w) => isMissing(w.args.overrideReason),
      { fields: { idempotencyKey: true } },
    );
    assert.deepEqual(
      overrideMissingOnly.map((h) => h.row.idempotencyKey),
      ["acme:o-2"],
    );

    const overrideNullish = await client.workflows.order.count((w) =>
      isNullish(w.args.overrideReason),
    );
    assert.equal(overrideNullish, 2); // o-1 and o-2

    // 4. `every` over array of objects & array of scalars + `in_` / `notIn` / `or` / `not` / ranges
    const complex = await client.workflows.order.find(
      (w) =>
        and(
          in_(w.metadata.tenantId, ["acme", "globex"]),
          notIn(w.args.orderId, ["o-3"]),
          or(gte(w.args.amountCents, 10000), eq(w.metadata.vip, true)),
          lt(w.args.amountCents, 20000),
          lte(w.metadata.priorityScore, 100),
          not(eq(w.status, "failed")),
          every(w.args.lineItems, (item) =>
            and(ne(item.sku, ""), gte(item.qty, 1)),
          ),
        ),
      {
        fields: { idempotencyKey: true, metadata: true },
        // Numeric JSONB sort: 100 > 20 > 5 (not lexicographic "20" > "100"!)
        sort: [{ path: "metadata.priorityScore", direction: "desc" }],
      },
    );
    assert.deepEqual(
      complex.map((h) => h.row.idempotencyKey),
      ["acme:o-2", "acme:o-1"],
    );

    // 5. `asc` / `desc` helpers + `limit`
    const ascScopeCheck = asc(
      (
        { __kind: "field", path: "createdAt" } as unknown as Parameters<
          typeof asc
        >[0]
      ),
    );
    const descScopeCheck = desc(
      (
        { __kind: "field", path: "createdAt" } as unknown as Parameters<
          typeof desc
        >[0]
      ),
    );
    assert.equal(ascScopeCheck.direction, "asc");
    assert.equal(descScopeCheck.direction, "desc");

    const topOne = await client.workflows.order.find({
      fields: { idempotencyKey: true, status: true },
      sort: [{ path: "metadata.priorityScore", direction: "desc" }],
      limit: 1,
    });
    assert.equal(topOne.length, 1);
    assert.equal(topOne[0]!.row.idempotencyKey, "acme:o-2");
    assert.deepEqual(Object.keys(topOne[0]!.row).sort(), [
      "idempotencyKey",
      "status",
    ]);

    // 6. Verify `fetchRow()` always performs a fresh DB read without mutating `handle.row`
    await db.query(
      `UPDATE "${schemaName}"."${NATALIA_TABLES.workflows_live}"
       SET status = 'halted'
       WHERE kind = 'workflow' AND definition_name = 'fulfill-order' AND idempotency_key = 'acme:o-2'`,
    );
    assert.equal(topOne[0]!.row.status, "pending");
    const fresh = await topOne[0]!.fetchRow({ fields: { status: true } });
    assert.deepEqual(fresh, { status: "halted" });
    assert.equal(topOne[0]!.row.status, "pending");

    // 7. Header handle `.extend(orderWorkflow)` widens the handle cleanly without I/O
    const widened = topOne[0]!.extend(orderWorkflow);
    assert.equal(widened.idempotencyKey, "acme:o-2");
    const widenedHalts = await widened.halts.count();
    assert.equal(widenedHalts, 0);

    await driver.close();
  });

  it("supports schedule lifecycle (create, duplicate attach, pause, resume, delete to archive) and nested operator namespaces", async () => {
    const schemaName = "slice1_schedules_and_nested";
    const driver = createPgliteDriver({ db, schemaName });
    const client = createWorkflowClient(
      {
        order: orderWorkflow,
        audit: explicitKeyAuditWorkflow,
        billing: billingExternalWorkflow,
      },
      driver,
      { schedules: { "nightly-audit-schedule": nightlyAuditSchedule } },
    );
    await ensureClientSchema(driver);

    // 1. Schedule lifecycle
    const s1 = await client.schedules["nightly-audit-schedule"].create(
      { region: "eu-central", hourUtc: 3 },
      { metadata: { owner: "ops-team" } },
    );
    assert.equal(s1.created, true);
    assert.equal(s1.handle.idempotencyKey, "sched:eu-central");

    const s1Dup = await client.schedules["nightly-audit-schedule"].create(
      { region: "eu-central", hourUtc: 5 },
      { metadata: { owner: "other" } },
    );
    assert.equal(s1Dup.created, false);
    assert.equal(s1Dup.handle.id, s1.handle.id);

    const sRowActive = await s1.handle.fetchRow();
    assert.ok(sRowActive);
    assert.equal(sRowActive.status, "active");
    assert.equal(sRowActive.expression, "0 3 * * *");
    assert.deepEqual(sRowActive.params, { region: "eu-central", hourUtc: 3 });

    assert.deepEqual(await s1.handle.pause(), { status: "paused" });
    assert.equal(
      (await s1.handle.fetchRow({ fields: { status: true } }))?.status,
      "paused",
    );

    assert.deepEqual(await s1.handle.resume(), { status: "active" });
    assert.deepEqual(await s1.handle.delete(), { status: "deleted" });
    assert.deepEqual(await s1.handle.pause(), {
      status: "already_terminal",
      current: "deleted",
    });

    // Deleted schedule moved to `_archive` and remains queryable via `find` / `fetchRow`:
    const deletedSchedules = await client.schedules[
      "nightly-audit-schedule"
    ].find((s) => eq(s.status, "deleted"), {
      fields: { status: true, nextTickAt: true, deletedAt: true },
    });
    assert.equal(deletedSchedules.length, 1);
    assert.equal(deletedSchedules[0]!.row.status, "deleted");
    assert.equal(deletedSchedules[0]!.row.nextTickAt, null);
    assert.ok(deletedSchedules[0]!.row.deletedAt instanceof Date);

    const fetchedDeleted = await s1.handle.fetchRow();
    assert.ok(fetchedDeleted);
    assert.equal(fetchedDeleted.status, "deleted");
    assert.equal(fetchedDeleted.nextTickAt, null);
    assert.ok(fetchedDeleted.deletedAt instanceof Date);

    // 2. Seed and query nested operator namespaces (halts, children, external lineage, compensations, requests, deadLetters, topic consumers, attempts)
    const { handle: parentOrder } = await client.workflows.order.start(
      {
        orderId: "ord-nested",
        path: "/orders",
        amountCents: 8000,
        dueAt: new Date("2026-09-01T00:00:00.000Z"),
        coupon: null,
        tags: [],
        lineItems: [{ sku: "item-1", qty: 4 }],
        matrix: [],
      },
      { metadata: { tenantId: "acme", priorityScore: 5, vip: false } },
    );

    const { handle: targetBilling } = await client.workflows.billing.start(
      { invoiceId: "inv-nested" },
      { metadata: undefined },
    );

    // Seed halt, child, external lineage event, step comp, request + attempt + comp, dead letter + attempt, topic consumer + attempt
    await db.query(
      `INSERT INTO "${schemaName}"."${NATALIA_TABLES.workflow_halts_live}"
       (id, workflow_id, after_seq, status, error_type, error_message)
       VALUES (1, $1, 2, 'pending', 'TypeError', 'unexpected null')`,
      [parentOrder.id],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${NATALIA_TABLES.workflows_live}"
       (id, kind, definition_name, root_id, root_definition_name, parent_id, child_slot, status, args)
       VALUES ('child-1', 'child', 'pack-shipment', $1, 'fulfill-order', $1, 'pack', 'running', $2::jsonb)`,
      [parentOrder.id, JSON.stringify({ boxCount: 3 })],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${NATALIA_TABLES.workflow_events_live}"
       (workflow_id, seq, kind, slot, payload)
       VALUES ($1, 1, 'outbound_command', 'billing', $2::jsonb)`,
      [
        parentOrder.id,
        JSON.stringify({
          cmdKind: "start_external",
          targetDefinitionName: "billing-invoice",
          targetIdempotencyKey: targetBilling.idempotencyKey,
          targetWorkflowId: targetBilling.id,
        }),
      ],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${NATALIA_TABLES.workflows_live}"
       (id, kind, definition_name, root_id, root_definition_name, parent_id, status, args)
       VALUES ('comp-step-1', 'step_compensation', 'reserveStock', $1, 'fulfill-order', $1, 'halted', $2::jsonb)`,
      [parentOrder.id, JSON.stringify({ sku: "item-1", qty: 4 })],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${NATALIA_TABLES.requests_live}"
       (id, kind, definition_name, workflow_id, workflow_definition_name, status, priority, payload)
       VALUES ('req-1', 'request', 'approveHighValue', $1, 'fulfill-order', 'manual', 15, $2::jsonb)`,
      [
        parentOrder.id,
        JSON.stringify({ orderId: "ord-nested", amountCents: 8000 }),
      ],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${NATALIA_TABLES.request_attempts_live}"
       (request_id, attempt_number, status, ended_at, manual, error_code, error_message, error_details)
       VALUES ('req-1', 1, 'failed', NOW(), TRUE, 'ReviewerOffline', 'escalated', $1::jsonb)`,
      [
        JSON.stringify({
          ok: true,
          status: "serialized",
          result: { queueDepth: 7 },
        }),
      ],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${NATALIA_TABLES.requests_live}"
       (id, kind, definition_name, forward_request_id, workflow_id, workflow_definition_name, status, payload)
       VALUES ('req-comp-1', 'compensation', 'approveHighValue', 'req-1', $1, 'fulfill-order', 'pending', $2::jsonb)`,
      [
        parentOrder.id,
        JSON.stringify({ orderId: "ord-nested", amountCents: 8000 }),
      ],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${NATALIA_TABLES.queue_messages}"
       (id, queue_name, payload, dead_letter_reason, dead_lettered_at, priority, attempt_count, created_at)
       VALUES ('dl-1', 'emailDispatch', $1::jsonb, 'max_attempts', NOW(), 5, 3, NOW())`,
      [JSON.stringify({ recipient: "ops@acme.test", subject: "Alert" })],
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${NATALIA_TABLES.queue_attempts}"
       (message_id, queue_name, attempt_number, status, ended_at, dead_letter, error_code, error_message, started_at)
       VALUES ('dl-1', 'emailDispatch', 1, 'failed', NOW(), FALSE, NULL, 'socket hang up', NOW())`,
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${NATALIA_TABLES.topic_consumers}"
       (topic_name, name, status, last_id)
       VALUES ('orderAudit', 'warehouse-proj', 'halted', 19)`,
    );
    await db.query(
      `INSERT INTO "${schemaName}"."${NATALIA_TABLES.topic_attempts}"
       (topic_name, consumer_name, from_xid, from_id, to_xid, to_id, attempt_number, status, ended_at, error_type, error_message)
       VALUES ('orderAudit', 'warehouse-proj', '1'::xid8, 19, '1'::xid8, 20, 1, 'failed', NOW(), 'Error', 'warehouse down')`,
    );

    // Query every nested namespace!
    const groundedOrder = client.workflows.order.get({
      tenantId: "acme",
      orderId: "ord-nested",
    });

    const halts = await groundedOrder.halts.find({
      fields: { status: true, errorMessage: true },
    });
    assert.equal(halts.length, 1);
    assert.equal(halts[0]!.row.errorMessage, "unexpected null");

    const children = await groundedOrder.childWorkflows.pack.find({
      fields: { status: true, args: true, attached: true },
    });
    assert.equal(children.length, 1);
    assert.equal(children[0]!.row.attached, true);
    assert.deepEqual(children[0]!.row.args, { boxCount: 3 });

    const lineage = await groundedOrder.externalWorkflows.billing.find({
      fields: { idempotencyKey: true },
    });
    assert.equal(lineage.length, 1);
    assert.equal(lineage[0]!.row.idempotencyKey, "inv:inv-nested");

    const stepComps = await groundedOrder.compensations.steps.reserveStock.find(
      (c) => eq(c.status, "halted"),
      { fields: { status: true, args: true } },
    );
    assert.equal(stepComps.length, 1);
    assert.deepEqual(stepComps[0]!.row.args, { sku: "item-1", qty: 4 });
    assert.equal(
      await client.compensations.steps.reserveStock.count(),
      1,
    );

    const manualReqs = await client.requests.approveHighValue.find(
      (r) => eq(r.status, "manual"),
      { fields: { priority: true, payload: true } },
    );
    assert.equal(manualReqs.length, 1);
    assert.equal(manualReqs[0]!.row.priority, 15);
    assert.equal(await manualReqs[0]!.attempts.count(), 1);
    const reqCompRow = await manualReqs[0]!.compensation.fetchRow({
      fields: { status: true },
    });
    assert.deepEqual(reqCompRow, { status: "pending" });
    assert.equal(
      await groundedOrder.compensations.requests.approveHighValue.count(),
      1,
    );

    const deadLetters = await client.queues.emailDispatch.deadLetters.find({
      fields: { reason: true, payload: true },
    });
    assert.equal(deadLetters.length, 1);
    assert.equal(deadLetters[0]!.row.reason, "max_attempts");
    const dlAttempts = await deadLetters[0]!.attempts.find({
      fields: { attemptNumber: true, error: true },
    });
    assert.equal(dlAttempts.length, 1);
    assert.equal(dlAttempts[0]!.row.error?.message, "socket hang up");

    const consumers = await client.topics.orderAudit.consumers.find(
      (c) => eq(c.status, "halted"),
      { fields: { name: true, lastId: true } },
    );
    assert.equal(consumers.length, 1);
    assert.equal(consumers[0]!.row.lastId, 19);
    assert.equal(await consumers[0]!.attempts.count(), 1);

    await driver.close();
  });
});
