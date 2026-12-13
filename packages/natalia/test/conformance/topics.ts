import assert from "node:assert/strict";
import { and, eq, gte } from "../../src/search";
import { scenarios, type ConformanceTarget } from "./harness";
import { topicConsumerScenarios } from "./topic-consumers";
import {
  EVENTS,
  FAST_RETRY,
  PLAIN,
  cursorAt,
  definePublishWorkflow,
  pause,
  publish,
  until,
  withEngine,
} from "./topic-fixtures";

export function topicScenarios(target: ConformanceTarget): void {
  scenarios(target, "Topics", (scenario) => {
    scenario("delivers a record published by a workflow to a consumer", async (driver) => {
      await withEngine(driver, async (engine) => {
        const received: unknown[] = [];
        engine.topics[EVENTS].registerConsumer(
          "reader",
          async (ctx) => {
            received.push({
              idType: typeof ctx.id,
              record: ctx.record,
              metadata: ctx.metadata,
            });
          },
          { retryPolicy: FAST_RETRY },
        );
        await publish(engine, "one", [{ seq: 1, kind: "shipped", region: "us" }]);
        await until(() => received.length === 1);
        assert.deepEqual(received, [
          {
            idType: "number",
            record: { seq: 1, kind: "shipped" },
            metadata: { region: "us" },
          },
        ]);
      });
    });

    scenario("publishes a record without metadata on a topic that declares none", async (driver) => {
      await withEngine(driver, async (engine) => {
        const received: unknown[] = [];
        engine.topics[PLAIN].registerConsumer(
          "reader",
          async (ctx) => {
            received.push({ record: ctx.record, metadata: ctx.metadata });
          },
          { retryPolicy: FAST_RETRY },
        );
        await publish(engine, "plain", [7], "plain");
        await until(() => received.length === 1);
        assert.deepEqual(received, [{ record: { seq: 7 }, metadata: undefined }]);
      });
    });

    scenario("delivers records in publish order with increasing ids", async (driver) => {
      await withEngine(driver, async (engine) => {
        const seqs: number[] = [];
        const ids: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "reader",
          async (ctx) => {
            seqs.push(ctx.record.seq);
            ids.push(ctx.id);
          },
          { retryPolicy: FAST_RETRY },
        );
        await publish(engine, "first", [1, 2, 3]);
        await publish(engine, "second", [4, 5]);
        await publish(engine, "third", [6]);
        await until(() => seqs.length === 6);
        assert.deepEqual(seqs, [1, 2, 3, 4, 5, 6]);
        assert.deepEqual(
          ids,
          [...ids].sort((a, b) => a - b),
        );
        assert.equal(new Set(ids).size, 6);
      });
    });

    scenario("delivers records published before the consumer first registered", async (driver) => {
      await withEngine(driver, async (engine) => {
        await publish(engine, "early", [1, 2]);
        const seqs: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "late-reader",
          async (ctx) => {
            seqs.push(ctx.record.seq);
          },
          { retryPolicy: FAST_RETRY },
        );
        await until(() => seqs.length === 2);
        assert.deepEqual(seqs, [1, 2]);
      });
    });

    scenario("delivers only records matching a consumer's filter and moves its cursor past the rest", async (driver) => {
      await withEngine(driver, async (engine) => {
        const all: number[] = [];
        const filtered: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "everything",
          async (ctx) => {
            all.push(ctx.id);
          },
          { retryPolicy: FAST_RETRY },
        );
        engine.topics[EVENTS].registerConsumer(
          "eu-shipped",
          async (ctx) => {
            filtered.push(ctx.record.seq);
          },
          {
            retryPolicy: FAST_RETRY,
            filter: ({ record, metadata }) =>
              and(eq(record.kind, "shipped"), eq(metadata.region, "eu")),
          },
        );
        await publish(engine, "filter", [
          { seq: 1, kind: "created", region: "eu" },
          { seq: 2, kind: "shipped", region: "eu" },
          { seq: 3, kind: "shipped", region: "us" },
          { seq: 4, kind: "shipped", region: "eu" },
          { seq: 5, kind: "created", region: "us" },
        ]);
        await until(() => all.length === 5);
        const consumers = engine.topics[EVENTS].consumers;
        await cursorAt(consumers.get("eu-shipped"), all[4]!);
        assert.deepEqual(filtered, [2, 4]);
        assert.equal((await consumers.get("eu-shipped").fetchRow())?.status, "active");
      });
    });

    scenario("filters on a numeric record field", async (driver) => {
      await withEngine(driver, async (engine) => {
        const seqs: number[] = [];
        engine.topics[PLAIN].registerConsumer(
          "big",
          async (ctx) => {
            seqs.push(ctx.record.seq);
          },
          { retryPolicy: FAST_RETRY, filter: ({ record }) => gte(record.seq, 10) },
        );
        await publish(engine, "numeric", [2, 10, 9, 100], "plain");
        await until(() => seqs.length === 2);
        assert.deepEqual(seqs, [10, 100]);
      });
    });

    scenario("gives every consumer of a topic every record", async (driver) => {
      await withEngine(driver, async (engine) => {
        const first: number[] = [];
        const second: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "first",
          async (ctx) => {
            first.push(ctx.record.seq);
          },
          { retryPolicy: FAST_RETRY },
        );
        engine.topics[EVENTS].registerConsumer(
          "second",
          async (ctx) => {
            second.push(ctx.record.seq);
          },
          { retryPolicy: FAST_RETRY },
        );
        await publish(engine, "fan-out", [1, 2, 3]);
        await until(() => first.length === 3 && second.length === 3);
        assert.deepEqual(first, [1, 2, 3]);
        assert.deepEqual(second, [1, 2, 3]);
      });
    });

    scenario("delivers each record once when one consumer name is registered twice, and fails over", async (driver) => {
      await withEngine(driver, async (engine) => {
        const registrations = [0, 1].map(() => {
          const seen: { seq: number; id: number }[] = [];
          const unregister = engine.topics[EVENTS].registerConsumer(
            "shared",
            async (ctx) => {
              seen.push({ seq: ctx.record.seq, id: ctx.id });
            },
            { retryPolicy: FAST_RETRY },
          );
          return { seen, unregister };
        });
        const total = () =>
          registrations[0]!.seen.length + registrations[1]!.seen.length;

        await publish(engine, "shared-1", [1, 2]);
        await until(() => total() === 2);
        const active = registrations.find((r) => r.seen.length > 0)!;
        const standby = registrations.find((r) => r !== active)!;
        assert.deepEqual(
          active.seen.map((r) => r.seq),
          [1, 2],
        );
        assert.equal(standby.seen.length, 0);

        await cursorAt(engine.topics[EVENTS].consumers.get("shared"), active.seen[1]!.id);
        active.unregister();
        await publish(engine, "shared-2", [3]);
        await until(() => standby.seen.length === 1);
        assert.deepEqual(
          standby.seen.map((r) => r.seq),
          [3],
        );
      });
    });

    scenario("resumes from its cursor when a consumer registers again", async (driver) => {
      await withEngine(driver, async (engine) => {
        const before: number[] = [];
        const ids: number[] = [];
        const unregister = engine.topics[EVENTS].registerConsumer(
          "resumer",
          async (ctx) => {
            before.push(ctx.record.seq);
            ids.push(ctx.id);
          },
          { retryPolicy: FAST_RETRY },
        );
        await publish(engine, "resume-1", [1, 2, 3]);
        await until(() => before.length === 3);
        await cursorAt(engine.topics[EVENTS].consumers.get("resumer"), ids[2]!);
        unregister();

        await publish(engine, "resume-2", [4, 5]);
        const after: number[] = [];
        engine.topics[EVENTS].registerConsumer(
          "resumer",
          async (ctx) => {
            after.push(ctx.record.seq);
          },
          { retryPolicy: FAST_RETRY },
        );
        await until(() => after.length === 2);
        assert.deepEqual(before, [1, 2, 3]);
        assert.deepEqual(after, [4, 5]);
      });
    });

    scenario("flushes a batch consumer whenever maxRecords are buffered", async (driver) => {
      await withEngine(driver, async (engine) => {
        await publish(engine, "batch", [1, 2, 3, 4, 5]);
        const batches: number[][] = [];
        engine.topics[EVENTS].registerBatchConsumer(
          "batcher",
          async (ctx) => {
            batches.push(ctx.records.map((r) => r.record.seq));
          },
          { retryPolicy: FAST_RETRY, batch: { maxRecords: 2, intervalSeconds: 0.1 } },
        );
        await until(() => batches.flat().length === 5);
        assert.deepEqual(batches, [[1, 2], [3, 4], [5]]);
      });
    });

    scenario("flushes a partial batch once its oldest record has waited intervalSeconds", async (driver) => {
      await withEngine(driver, async (engine) => {
        const batches: { seqs: number[]; at: number }[] = [];
        engine.topics[EVENTS].registerBatchConsumer(
          "patient-batcher",
          async (ctx) => {
            batches.push({
              seqs: ctx.records.map((r) => r.record.seq),
              at: Date.now(),
            });
          },
          { retryPolicy: FAST_RETRY, batch: { maxRecords: 10, intervalSeconds: 0.25 } },
        );
        const startedAt = Date.now();
        await publish(engine, "partial", [1, 2]);
        await until(() => batches.length === 1);
        assert.deepEqual(batches[0]!.seqs, [1, 2]);
        // The records cannot have been buffered before they were published.
        const waited = batches[0]!.at - startedAt;
        assert.ok(waited >= 240, `flushed after ${waited}ms`);
      });
    });

    scenario("does not publish again when the workflow is replayed after passivation", async (driver) => {
      let bodyRuns = 0;
      const replayed = definePublishWorkflow(() => {
        bodyRuns += 1;
      });
      await withEngine(
        driver,
        async (engine) => {
          // Keyed by record id: delivery is at-least-once, so a record may
          // arrive twice, but a second publish would be a new record.
          const seqById = new Map<number, number>();
          engine.topics[EVENTS].registerConsumer(
            "reader",
            async (ctx) => {
              seqById.set(ctx.id, ctx.record.seq);
            },
            { retryPolicy: FAST_RETRY },
          );
          const result = await engine.workflows.publish.execute(
            {
              key: "replay",
              topic: "events",
              records: [{ seq: 1 }, { seq: 2 }],
              sleepSeconds: 0.3,
            },
            { metadata: undefined },
          );
          assert.equal(result.ok, true);
          // The body ran again from the top, so the publishes were replayed.
          assert.ok(bodyRuns >= 2, `body ran ${bodyRuns} time(s)`);
          await until(() => seqById.size >= 2);
          // Leave room for a duplicate to arrive before checking.
          await pause(100);
          assert.deepEqual([...seqById.values()], [1, 2]);
        },
        replayed,
      );
    });
  });
  topicConsumerScenarios(target);
}
