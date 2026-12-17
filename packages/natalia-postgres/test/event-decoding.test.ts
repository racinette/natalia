import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SYSTEM_CLOCK } from "natalia/driver";
import type { EngineWakeupEvent, TopicEvent } from "natalia/driver";
import { createBackendContext } from "../src/context";
import {
  createPostgresEventHub,
  decodeEngineWakeup,
  decodeTopicNotify,
} from "../src/event-hub";
import type { SqlTransport } from "../src/sql-transport";

describe("PostgreSQL NOTIFY boundary event decoding & hub synthesis", () => {
  it("decodes engine wakeup payloads into typed EngineWakeupEvent values", () => {
    assert.deepEqual(decodeEngineWakeup("abort:orders:wf-123"), {
      kind: "abort",
      workflowId: "wf-123",
    });
    assert.deepEqual(decodeEngineWakeup("sigterm:orders:wf-456"), {
      kind: "sigterm",
      workflowId: "wf-456",
    });
    assert.deepEqual(decodeEngineWakeup("inbox:orders:wf-789"), {
      kind: "inbox",
      workflowId: "wf-789",
    });
    assert.deepEqual(decodeEngineWakeup("wake:orders:wf-1"), { kind: "wake" });
    assert.deepEqual(decodeEngineWakeup("start:orders:wf-1"), { kind: "wake" });
    assert.deepEqual(decodeEngineWakeup("abort:"), { kind: "wake" });
  });

  it("decodes topic payloads while preserving colons in consumer names", () => {
    assert.deepEqual(decodeTopicNotify("published"), { kind: "wake" });
    assert.deepEqual(decodeTopicNotify("released"), { kind: "wake" });
    assert.deepEqual(decodeTopicNotify("inbox:billing:consumer-a"), {
      kind: "inbox",
      consumerName: "billing:consumer-a",
    });
    assert.deepEqual(decodeTopicNotify("skipped:billing:consumer-a"), {
      kind: "skipped",
      consumerName: "billing:consumer-a",
    });
    assert.deepEqual(decodeTopicNotify("deleted:billing:consumer-a"), {
      kind: "deleted",
      consumerName: "billing:consumer-a",
    });
    assert.deepEqual(decodeTopicNotify("deleted:"), { kind: "wake" });
  });

  it("multiplexes target subscriptions onto one LISTEN channel and routes strictly by target id", async () => {
    const channelCallbacks = new Map<string, Set<(payload: string) => void>>();
    let listenCalls = 0;
    let unlistenCalls = 0;

    const fakeTransport: SqlTransport<unknown> = {
      query: async () => ({ rows: [], rowCount: 0 }),
      execMulti: async () => undefined,
      transaction: async (fn) => fn(undefined, fakeTransport),
      session: async (fn) => fn(undefined, fakeTransport),
      reader: {
        query: async () => ({ rows: [], rowCount: 0 }),
        execMulti: async () => undefined,
      },
      executorFromRaw: () => fakeTransport,
      acquireAdvisoryLock: async () => async () => undefined,
      close: async () => undefined,
      async listen(channel, cb) {
        listenCalls += 1;
        let set = channelCallbacks.get(channel);
        if (!set) {
          set = new Set();
          channelCallbacks.set(channel, set);
        }
        set.add(cb);
        return async () => {
          unlistenCalls += 1;
          set.delete(cb);
        };
      },
    };

    const { ctx } = createBackendContext(fakeTransport, SYSTEM_CLOCK, "evt_mux");
    const hub = createPostgresEventHub(ctx);

    let hitsA = 0;
    let hitsB = 0;
    let hitsAny = 0;
    const ch = ctx.channels.workflowSettlement("orders");

    const unsubA = await hub.subscribeTarget(ch, "key-a", () => {
      hitsA += 1;
    });
    const unsubB = await hub.subscribeTarget(ch, "key-b", () => {
      hitsB += 1;
    });
    const unsubAny = await hub.subscribeTarget(ch, undefined, () => {
      hitsAny += 1;
    });

    // One LISTEN for `workers` + one shared LISTEN for `ch` despite 3 subscribers.
    assert.equal(listenCalls, 2);

    const emit = (payload: string) => {
      for (const cb of [...(channelCallbacks.get(ch) ?? [])]) cb(payload);
    };

    emit("key-a");
    assert.deepEqual([hitsA, hitsB, hitsAny], [1, 0, 1]);

    emit("key-b");
    assert.deepEqual([hitsA, hitsB, hitsAny], [1, 1, 2]);

    // Transport reconnect ("") wakes all target subscribers without exposing resync.
    emit("");
    assert.deepEqual([hitsA, hitsB, hitsAny], [2, 2, 3]);

    await unsubA();
    await unsubB();
    assert.equal(unlistenCalls, 0);
    await unsubAny();
    assert.equal(unlistenCalls, 1);
  });

  it("synthesizes real inbox, abort, and topic domain events on transport reconnect", async () => {
    const channelCallbacks = new Map<string, Set<(payload: string) => void>>();
    let topicConsumerExists = true;

    const fakeQuery = async (sqlText: string) => {
      if (sqlText.includes("_inbox") && sqlText.includes("workflow_id")) {
        return { rows: [{ workflow_id: "wf-missed-1" }], rowCount: 1 };
      }
      if (sqlText.includes("_inbox") && sqlText.includes("target_id")) {
        return { rows: [{ target_id: "req-missed-1" }], rowCount: 1 };
      }
      if (sqlText.includes("_inbox") && sqlText.includes("consumer_name")) {
        return { rows: [{ consumer_name: "c1" }], rowCount: 1 };
      }
      if (sqlText.includes("_consumers")) {
        return {
          rows: topicConsumerExists
            ? [{ name: "c1", status: "active" }]
            : [],
          rowCount: topicConsumerExists ? 1 : 0,
        };
      }
      return { rows: [], rowCount: 0 };
    };

    const fakeTransport: SqlTransport<unknown> = {
      query: fakeQuery as unknown as SqlTransport<unknown>["query"],
      execMulti: async () => undefined,
      transaction: async (fn) => fn(undefined, fakeTransport),
      session: async (fn) => fn(undefined, fakeTransport),
      reader: {
        query: async () => ({ rows: [], rowCount: 0 }),
        execMulti: async () => undefined,
      },
      executorFromRaw: () => fakeTransport,
      acquireAdvisoryLock: async () => async () => undefined,
      close: async () => undefined,
      async listen(channel, cb) {
        let set = channelCallbacks.get(channel);
        if (!set) {
          set = new Set();
          channelCallbacks.set(channel, set);
        }
        set.add(cb);
        return async () => {
          set.delete(cb);
        };
      },
    };

    const { ctx } = createBackendContext(fakeTransport, SYSTEM_CLOCK, "evt_syn");
    ctx.workflowNames.add("orders");
    const hub = createPostgresEventHub(ctx);

    const engineEvents: EngineWakeupEvent[] = [];
    const abortIds: string[] = [];
    const topicEvents: TopicEvent[] = [];

    const unsubEngine = await hub.subscribeEngineWakeup((ev) =>
      engineEvents.push(ev),
    );
    const unsubAbort = await hub.subscribeRequestAbort("charge", "request", (id) =>
      abortIds.push(id),
    );
    const unsubTopic = await hub.subscribeTopicNotify("events", "c1", (ev) =>
      topicEvents.push(ev),
    );

    const emitAll = (payload: string) => {
      for (const ch of [
        ctx.channels.engine,
        ctx.channels.request("ntra", "charge"),
        ctx.channels.topic("events"),
      ]) {
        for (const cb of [...(channelCallbacks.get(ch) ?? [])]) cb(payload);
      }
    };

    emitAll("");
    await new Promise((r) => setTimeout(r, 10));

    assert.deepEqual(engineEvents, [
      { kind: "wake" },
      { kind: "inbox", workflowId: "wf-missed-1" },
    ]);
    assert.deepEqual(abortIds, ["req-missed-1"]);
    assert.deepEqual(topicEvents, [{ kind: "wake" }, { kind: "inbox" }]);

    // Once the consumer has been observed existing, its disappearance synthesizes `deleted`.
    topicEvents.length = 0;
    topicConsumerExists = false;
    for (const cb of [...(channelCallbacks.get(ctx.channels.topic("events")) ?? [])]) {
      cb("");
    }
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(topicEvents, [{ kind: "wake" }, { kind: "deleted" }]);

    await unsubEngine();
    await unsubAbort();
    await unsubTopic();
  });
});
