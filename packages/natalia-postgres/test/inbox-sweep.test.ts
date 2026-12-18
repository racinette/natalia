import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import {
  WorkflowEngine,
  createWorkflowClient,
  defineStep,
  defineWorkflow,
  ensureClientSchema,
} from "natalia";
import { getStorageBackend } from "natalia/driver";
import { NATALIA_TABLES } from "../src";
import { createPgliteDriver } from "../src/pglite";

const childWf = defineWorkflow({
  name: "fk-child",
  args: z.object({ n: z.number() }),
  metadata: z.undefined(),
  result: z.number(),
  async execute(ctx) {
    return ctx.args.n * 2;
  },
});

const compStep = defineStep({
  name: "fkCompStep",
  args: z.object({ id: z.string() }),
  result: z.string(),
  compensation: {
    result: z.string(),
    async undo(ctx) {
      return `undone:${ctx.args.id}`;
    },
  },
  async execute(ctx) {
    return `done:${ctx.args.id}`;
  },
});

const parentWf = defineWorkflow({
  name: "fk-parent",
  args: z.object({ id: z.string(), fail: z.boolean().optional() }),
  metadata: z.undefined(),
  result: z.number(),
  identity: {
    schema: z.object({ id: z.string() }),
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => id,
  },
  steps: { compStep },
  childWorkflows: { child: childWf },
  errors: { TriggerComp: true },
  async execute(ctx) {
    await ctx.steps.compStep({ id: ctx.args.id });
    const childOutcome = await ctx.childWorkflows.child(
      { n: 21 },
      { metadata: undefined },
    );
    if (!childOutcome.ok) throw new Error("unexpected child failure");
    if (ctx.args.fail) {
      throw ctx.errors.TriggerComp("trigger compensation");
    }
    return childOutcome.result;
  },
});

describe("PostgreSQL live-table foreign key integrity", () => {
  it("rejects orphan rows on _live / inbox tables and cascades on workflow deletion", async () => {
    const db = new PGlite();
    try {
      const schemaName = "fk_integrity";
      const driver = createPgliteDriver({ db, schemaName });
      await ensureClientSchema(driver);

      const client = createWorkflowClient({ parent: parentWf }, driver);
      const { handle } = await client.workflows.parent.start(
        { id: "live-1" },
        { metadata: undefined },
      );
      const liveId = (await handle.fetchRow())!.id;

      // 1. Inserting an orphan into workflow_inbox, workflow_channels_live, workflow_events_live, or request_inbox fails with 23503.
      for (const [sqlText, params] of [
        [
          `INSERT INTO "${schemaName}"."${NATALIA_TABLES.workflow_inbox}" (workflow_id, kind) VALUES ($1, 'wake')`,
          ["nonexistent-wf"],
        ],
        [
          `INSERT INTO "${schemaName}"."${NATALIA_TABLES.workflow_channels_live}" (root_id, target_id, channel, payload) VALUES ($1, $1, 'ch', '{}'::jsonb)`,
          ["nonexistent-wf"],
        ],
        [
          `INSERT INTO "${schemaName}"."${NATALIA_TABLES.workflow_events_live}" (workflow_id, seq, kind) VALUES ($1, 1, 'step_started')`,
          ["nonexistent-wf"],
        ],
        [
          `INSERT INTO "${schemaName}"."${NATALIA_TABLES.request_inbox}" (definition_name, target, target_id, kind, payload) VALUES ('req', 'request', $1, 'cancel', '{}'::jsonb)`,
          ["nonexistent-req"],
        ],
      ] as const) {
        await assert.rejects(
          () => db.query(sqlText, [...params]),
          (err: unknown) => (err as { code?: string })?.code === "23503",
        );
      }

      // 2. Valid inbox and channel rows referencing a live root succeed, and CASCADE when the root row is deleted.
      await db.query(
        `INSERT INTO "${schemaName}"."${NATALIA_TABLES.workflow_inbox}" (workflow_id, kind) VALUES ($1, 'wake')`,
        [liveId],
      );
      await db.query(
        `INSERT INTO "${schemaName}"."${NATALIA_TABLES.workflow_channels_live}" (root_id, target_id, channel, payload) VALUES ($1, $1, 'ch', '{"ok":true}'::jsonb)`,
        [liveId],
      );
      await db.query(
        `DELETE FROM "${schemaName}"."${NATALIA_TABLES.workflows_live}" WHERE id = $1`,
        [liveId],
      );

      const inboxLeft = await db.query(
        `SELECT seq FROM "${schemaName}"."${NATALIA_TABLES.workflow_inbox}" WHERE workflow_id = $1`,
        [liveId],
      );
      const channelsLeft = await db.query(
        `SELECT seq FROM "${schemaName}"."${NATALIA_TABLES.workflow_channels_live}" WHERE root_id = $1`,
        [liveId],
      );
      assert.equal(inboxLeft.rows.length, 0);
      assert.equal(channelsLeft.rows.length, 0);
    } finally {
      await db.close();
    }
  });

  it("archives a full workflow tree (root + child + step compensation) atomically under FKs and keeps wake/send FK-safe post-archive", async () => {
    const db = new PGlite();
    try {
      const schemaName = "fk_tree_archive";
      const driver = createPgliteDriver({ db, schemaName });
      const engine = new WorkflowEngine({
        driver,
        workflows: { parent: parentWf },
        gcIntervalSeconds: null,
      });
      await engine.start();

      try {
        // Trigger a run with both an attached child workflow and a step compensation.
        const outcome = await engine.workflows.parent.execute(
          { id: "tree-1", fail: true },
          { metadata: undefined },
        );
        assert.equal(outcome.ok, false);

        const handle = engine.workflows.parent.get({ id: "tree-1" });
        const row = await handle.fetchRow();
        assert.equal(row?.status, "failed");

        // All live rows for the tree must be gone, and all 3 workflow rows (root, child, step_compensation) must be in archive.
        const liveLeft = await db.query(
          `SELECT id FROM "${schemaName}"."${NATALIA_TABLES.workflows_live}" WHERE root_id = $1`,
          [row!.id],
        );
        assert.equal(liveLeft.rows.length, 0);

        const archivedTree = await db.query<{ kind: string }>(
          `SELECT kind FROM "${schemaName}"."${NATALIA_TABLES.workflows_archive}" WHERE root_id = $1 ORDER BY kind`,
          [row!.id],
        );
        assert.deepEqual(
          archivedTree.rows.map((r) => r.kind),
          ["child", "step_compensation", "workflow"],
        );

        // Sending a channel message to an already-archived workflow must NOT trigger a 23503 FK error.
        const backend = getStorageBackend(driver);
        const sendRes = await backend.sendChannelMessage(
          undefined,
          { kind: "workflow", definitionName: "fk-parent", id: row!.id },
          "ch",
          { late: true },
        );
        assert.deepEqual(sendRes, { ok: true, status: "sent" });
      } finally {
        await engine.shutdown();
        await driver.close();
      }
    } finally {
      await db.close();
    }
  });

  it("tracks external workflow lineage from event logs across archive and does not match a recreated target after purge", async () => {
    const db = new PGlite();
    try {
      const schemaName = "ext_lineage_purge";
      const driver = createPgliteDriver({ db, schemaName, retention: 60 });

      const extTarget = defineWorkflow({
        name: "lineage-target",
        args: z.object({ key: z.string(), gen: z.number() }),
        metadata: z.undefined(),
        result: z.number(),
        identity: {
          schema: z.object({ key: z.string() }),
          deriveIdentity: ({ args }) => ({ key: args.key }),
          deriveIdempotencyKey: ({ key }) => `lt:${key}`,
        },
        async execute(ctx) {
          return ctx.args.gen;
        },
      });

      const extCaller = defineWorkflow({
        name: "lineage-caller",
        args: z.object({ id: z.string(), targetKey: z.string() }),
        metadata: z.undefined(),
        result: z.void(),
        identity: {
          schema: z.object({ id: z.string() }),
          deriveIdentity: ({ args }) => ({ id: args.id }),
          deriveIdempotencyKey: ({ id }) => `lc:${id}`,
        },
        externalWorkflows: { target: extTarget },
        async execute(ctx) {
          ctx.externalWorkflows.target.start(
            { key: ctx.args.targetKey, gen: 1 },
            { metadata: undefined },
          );
        },
      });

      const engine = new WorkflowEngine({
        driver,
        workflows: { caller: extCaller, target: extTarget },
        gcIntervalSeconds: null,
      });
      await engine.start();

      try {
        const callerRes = await engine.workflows.caller.execute(
          { id: "c-1", targetKey: "shared-k" },
          { metadata: undefined },
        );
        assert.equal(callerRes.ok, true);

        const targetHandle = engine.workflows.target.get({ key: "shared-k" });
        const targetRes = await targetHandle.wait();
        assert.deepEqual(targetRes, { ok: true, status: "completed", data: 1 });
        const firstTargetId = (await targetHandle.fetchRow())!.id;

        const callerHandle = engine.workflows.caller.get({ id: "c-1" });
        assert.equal(await callerHandle.externalWorkflows.target.count(), 1);
        const foundBefore = await callerHandle.externalWorkflows.target.find({
          fields: { id: true, args: true },
        });
        assert.equal(foundBefore[0]?.row.id, firstTargetId);
        assert.equal(foundBefore[0]?.row.args.gen, 1);

        // Backdate ONLY the first target in archive and purge it via GC, leaving caller archived.
        await db.query(
          `UPDATE "${schemaName}"."${NATALIA_TABLES.workflows_archive}"
           SET finished_at = NOW() - INTERVAL '120 seconds'
           WHERE id = $1`,
          [firstTargetId],
        );
        await engine.runGarbageCollection();

        // Recreate a brand-new workflow under the SAME idempotency key (`shared-k`, gen 2).
        const secondStart = await engine.workflows.target.start(
          { key: "shared-k", gen: 2 },
          { metadata: undefined },
        );
        assert.equal(secondStart.created, true);
        assert.notEqual(secondStart.handle.id, firstTargetId);
        assert.deepEqual(await secondStart.handle.wait(), {
          ok: true,
          status: "completed",
          data: 2,
        });

        // Caller's lineage is pinned to `targetWorkflowId` (firstTargetId), NOT the recreated gen-2 workflow!
        assert.equal(await callerHandle.externalWorkflows.target.count(), 0);
        assert.deepEqual(await callerHandle.externalWorkflows.target.find(), []);
      } finally {
        await engine.shutdown();
        await driver.close();
      }
    } finally {
      await db.close();
    }
  });
});
