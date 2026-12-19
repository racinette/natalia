import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { STORAGE_BACKEND_SYMBOL } from "natalia/driver";
import { NATALIA_TABLES } from "../src";
import { createPgliteDriver } from "../src/pglite";

/**
 * A topic holding two records whose transaction ids differ in length, so
 * their numeric order (998, 1001) is the reverse of their text order.
 */
async function topicAcrossDigitBoundary(schemaName: string) {
  const db = new PGlite();
  const driver = createPgliteDriver({ db, schemaName, retention: 60 });
  await driver.ensureSchema();
  const records = `"${schemaName}"."${NATALIA_TABLES.topic_records}"`;
  await db.query(
    `INSERT INTO ${records} (topic_name, xid, id, record) VALUES
       ('events', '998'::xid8, 3, '{"n":1}'), ('events', '1001'::xid8, 4, '{"n":2}')`,
  );
  const backend = driver[STORAGE_BACKEND_SYMBOL];
  await backend.ensureTopicConsumer("events", "reader");
  return {
    db,
    driver,
    backend,
    meta: `"${schemaName}"."${NATALIA_TABLES.topic_meta}"`,
  };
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
      await backend.ensureTopicConsumer("events", "reader");
      const lock = await backend.tryAcquireTopicConsumerLock(
        "events",
        "reader",
      );
      assert.equal(lock.status, "acquired", "acquired topic consumer lock");
      try {
        await backend.commitTopicConsumerCursor(
          "events",
          "reader",
          { xid: "900", id: 1 },
          null,
        );
        await db.query(
          `INSERT INTO ${meta} (topic_name, purged_xid, purged_id)
           VALUES ('events', '950'::xid8, 2)
           ON CONFLICT (topic_name) DO UPDATE
             SET purged_xid = EXCLUDED.purged_xid,
                 purged_id = EXCLUDED.purged_id`,
        );

        const result = await backend.checkAndHandleTopicOffsetExpiry(
          "events",
          "reader",
          "skip",
        );
        assert.equal(result?.expired, true);
        assert.deepEqual(result?.cursor, { xid: "998", id: 2 });
      } finally {
        await lock.release();
      }
    } finally {
      await driver.close();
      await db.close();
    }
  });
});
