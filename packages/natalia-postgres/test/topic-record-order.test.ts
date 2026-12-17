import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { z } from "zod";
import { defineTopic } from "natalia";
import {
  STORAGE_BACKEND_SYMBOL,
  buildStorageSchemaCatalog,
} from "natalia/driver";
import { TableNaming } from "../src";
import { createPgliteDriver } from "../src/pglite";

const events = defineTopic({
  name: "events",
  record: z.object({ n: z.number() }),
  metadata: z.object({}),
  retention: 60,
});

/**
 * A topic holding two records whose transaction ids differ in length, so
 * their numeric order (998, 1001) is the reverse of their text order.
 */
async function topicAcrossDigitBoundary(schemaName: string) {
  const db = new PGlite();
  const driver = createPgliteDriver({ db, schemaName });
  await driver.ensureSchema(
    buildStorageSchemaCatalog({}, { topics: { events } }),
  );
  const tables = new TableNaming().topicTableNames("events");
  const records = `"${schemaName}"."${tables.records}"`;
  await db.query(
    `INSERT INTO ${records} (xid, id, record) VALUES
       ('998'::xid8, 3, '{"n":1}'), ('1001'::xid8, 4, '{"n":2}')`,
  );
  const backend = driver[STORAGE_BACKEND_SYMBOL];
  await backend.ensureTopicConsumer("events", "reader");
  return { db, driver, backend, meta: `"${schemaName}"."${tables.meta}"` };
}

describe("Topic record order across transaction id lengths", () => {
  it("skips an active consumer to the next record by transaction id", async () => {
    const { db, driver, backend } = await topicAcrossDigitBoundary("order_skip");
    try {
      const outcome = await driver.session((session) =>
        backend.skipTopicConsumer(session.raw, "events", "reader"),
      );
      assert.deepEqual(outcome, { status: "skipped" });

      const state = await backend.fetchTopicConsumerState("events", "reader");
      assert.deepEqual(state?.cursor, { xid: "998", id: 3 });
    } finally {
      await driver.close();
      await db.close();
    }
  });

  it("resumes an expired consumer just before the oldest surviving record", async () => {
    const { db, driver, backend, meta } =
      await topicAcrossDigitBoundary("order_expiry");
    try {
      const state = await backend.ensureTopicConsumer("events", "reader");
      const release = await backend.tryAcquireTopicConsumerLock(
        "events",
        state.lockId,
      );
      assert.ok(release, "acquired topic consumer lock");
      try {
        await backend.commitTopicConsumerCursor(
          "events",
          "reader",
          { xid: "900", id: 1 },
          null,
        );
        await db.query(
          `UPDATE ${meta} SET purged_xid = '950'::xid8, purged_id = 2`,
        );

        const result = await backend.checkAndHandleTopicOffsetExpiry(
          "events",
          "reader",
          "skip",
        );
        assert.equal(result?.expired, true);
        assert.deepEqual(result?.cursor, { xid: "998", id: 2 });
      } finally {
        await release();
      }
    } finally {
      await driver.close();
      await db.close();
    }
  });
});
