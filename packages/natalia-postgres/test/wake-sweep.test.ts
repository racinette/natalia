import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import { createWorkflowClient, defineWorkflow, ensureClientSchema } from "natalia";
import { buildStorageSchemaCatalog, getStorageBackend } from "natalia/driver";
import { TableNaming } from "../src";
import { createPgliteDriver } from "../src/pglite";

const noop = defineWorkflow({
  name: "wake-sweep",
  args: z.object({ id: z.string() }),
  metadata: z.undefined(),
  result: z.void(),
  identity: {
    schema: z.object({ id: z.string() }),
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => id,
  },
  async execute() {},
});

describe("Garbage collection of wakes", () => {
  it("removes wake rows whose workflow is no longer live, and keeps the others", async () => {
    const db = new PGlite();
    try {
      const driver = createPgliteDriver({ db, schemaName: "wake_sweep" });
      await ensureClientSchema({ noop }, driver);
      // A started workflow no engine runs stays live.
      const client = createWorkflowClient({ noop }, driver);
      const { handle } = await client.workflows.noop.start({ id: "live" }, { metadata: undefined });
      const liveId = (await handle.fetchRow())!.id;

      const wakes = `wake_sweep.${new TableNaming().workflowTableNames("wake-sweep").wakes}`;
      await db.query(`INSERT INTO ${wakes} (workflow_id) VALUES ($1), ($2)`, [liveId, "settled-long-ago"]);

      const catalog = buildStorageSchemaCatalog({ noop });
      await getStorageBackend(driver).runGarbageCollection(catalog);

      const left = await db.query<{ workflow_id: string }>(`SELECT workflow_id FROM ${wakes}`);
      assert.deepEqual(left.rows.map((r) => r.workflow_id), [liveId]);
    } finally {
      await db.close();
    }
  });
});
