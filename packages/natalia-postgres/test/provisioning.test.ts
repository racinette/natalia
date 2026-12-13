import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import {
  SchemaNotProvisionedError,
  WorkflowEngine,
  createWorkflowClient,
  defineWorkflow,
  ensureClientSchema,
} from "natalia";
import { createPgliteDriver } from "../src/pglite";

const greet = defineWorkflow({
  name: "provisioning-greet",
  args: z.object({ id: z.string() }),
  metadata: z.undefined(),
  result: z.string(),
  identity: {
    schema: z.object({ id: z.string() }),
    deriveIdentity: ({ args }) => ({ id: args.id }),
    deriveIdempotencyKey: ({ id }) => id,
  },
  async execute(ctx) {
    return `hello ${ctx.args.id}`;
  },
});

describe("Schema provisioning", () => {
  it("reports storage that was never provisioned, naming the fix", async () => {
    const db = new PGlite();
    try {
      const engine = new WorkflowEngine({
        driver: createPgliteDriver({ db }),
        workflows: { greet },
        gcIntervalSeconds: null,
      });
      await assert.rejects(
        engine.workflows.greet.start({ id: "a" }, { metadata: undefined }),
        (err: unknown) =>
          err instanceof SchemaNotProvisionedError &&
          /engine\.start\(\)/.test(err.message) &&
          /ensureClientSchema/.test(err.message),
      );
    } finally {
      await db.close();
    }
  });

  it("lets a client-only process provision with ensureClientSchema", async () => {
    const db = new PGlite();
    try {
      const driver = createPgliteDriver({ db });
      await ensureClientSchema({ greet }, driver);
      const client = createWorkflowClient({ greet }, driver);
      const { handle } = await client.workflows.greet.start({ id: "a" }, { metadata: undefined });
      assert.equal((await handle.fetchRow())?.status, "pending");
    } finally {
      await db.close();
    }
  });
});
