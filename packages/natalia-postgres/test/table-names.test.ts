import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import { WorkflowEngine, defineWorkflow } from "natalia";
import { InvalidTableNameError, TableNaming } from "../src";
import { createPgliteDriver } from "../src/pglite";

function workflow(name: string) {
  return defineWorkflow({
    name,
    args: z.object({ id: z.string() }),
    metadata: z.undefined(),
    result: z.string(),
    identity: {
      schema: z.object({ id: z.string() }),
      deriveIdentity: ({ args }) => ({ id: args.id }),
      deriveIdempotencyKey: ({ id }) => id,
    },
    async execute() {
      return "ok";
    },
  });
}

describe("PostgreSQL table naming", () => {
  it("derives readable table names from definition names", () => {
    const naming = new TableNaming();
    assert.equal(naming.workflowTableNames("ship-order").live, "wf_ship_order_live");
    assert.equal(naming.workflowTableNames("Ship Order").archive, "wf_ship_order_archive");
    assert.equal(naming.queueTableNames("notifications").deadLetters, "queue_notifications_dead_letters");
    assert.equal(naming.requestTableNames("fraudApproval").live, "req_fraudapproval_live");
    assert.equal(naming.topicTableNames("order.events").consumers, "topic_order_events_consumers");
    assert.equal(naming.scheduleTableNames("nightly").live, "sched_nightly_live");
  });

  it("rejects names that cannot be used and accepts an override for them", () => {
    const longName = "a".repeat(60);
    assert.throws(
      () => new TableNaming().workflowTableNames(longName),
      (err: unknown) => err instanceof InvalidTableNameError && /too long/.test(err.message),
    );
    assert.throws(() => new TableNaming().queueTableNames("---"), InvalidTableNameError);
    assert.throws(
      () => new TableNaming({ workflows: { [longName]: "Bad Name" } }).workflowTableNames(longName),
      InvalidTableNameError,
    );
    const naming = new TableNaming({ workflows: { [longName]: "long_one" } });
    assert.equal(naming.workflowTableNames(longName).live, "wf_long_one_live");
  });

  it("refuses to start an engine whose definitions share a table name", async () => {
    const db = new PGlite();
    await db.waitReady;
    try {
      const clash = new WorkflowEngine({
        driver: createPgliteDriver({ db, schemaName: "naming_clash" }),
        workflows: { a: workflow("ship-order"), b: workflow("ship_order") },
        gcIntervalSeconds: null,
      });
      await assert.rejects(clash.start(), (err: unknown) =>
        err instanceof InvalidTableNameError &&
        err.message.includes('"ship-order"') &&
        err.message.includes('"ship_order"'),
      );
      await clash.shutdown();

      const resolved = new WorkflowEngine({
        driver: createPgliteDriver({
          db,
          schemaName: "naming_resolved",
          tableNames: { workflows: { ship_order: "ship_order_v2" } },
        }),
        workflows: { a: workflow("ship-order"), b: workflow("ship_order") },
        gcIntervalSeconds: null,
      });
      await resolved.start();
      const result = await resolved.workflows.b.execute({ id: "1" }, { metadata: undefined });
      assert.equal(result.ok, true);
      const tables = await db.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'naming_resolved' AND table_name IN ('wf_ship_order_live', 'wf_ship_order_v2_live')",
      );
      assert.equal(tables.rows.length, 2);
      await resolved.shutdown();
    } finally {
      await db.close();
    }
  });
});
